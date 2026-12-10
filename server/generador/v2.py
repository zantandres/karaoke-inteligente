# Generador 2 (en construcción): ubica la letra con UNA optimización global sobre la voz principal.
#
# Idea: el ubicador de sonidos (MMS, alineación forzada) ya busca la mejor ubicación de todas las letras a la vez
# (algoritmo de Viterbi). Aquí, antes de esa búsqueda, se le suman "pistas" a su tabla de evidencias:
#   - donde NO hay voz principal real (silencio, eco), cuesta caro poner letras;
#   - donde la transcripción oyó una palabra, las letras de esa palabra quedan favorecidas.
# Así la decisión sigue siendo una sola y global (respeta el orden y el contexto), no parches uno tras otro.
import os
import sys

import numpy as np
import torch

AQUI = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, AQUI)
from numeros import convertir  # noqa: E402
from silabas import normalizar, silabas  # noqa: E402

DEV = "cuda" if torch.cuda.is_available() else "cpu"


def cargar(path, sr=16000, desde=0.0, dur=None):
    import librosa

    y, _ = librosa.load(str(path), sr=sr, mono=True, offset=desde, duration=dur)
    return torch.from_numpy(y)


# ------------------------------------------------------------ evidencias


def emisiones(voz16):
    """Tabla de evidencias del ubicador: para cada cuadro (~20 ms), qué tan probable es cada letra."""
    from torchaudio.pipelines import MMS_FA as bundle

    model = bundle.get_model(with_star=True).to(DEV).eval()
    sr = bundle.sample_rate
    chunk, margin = 30 * sr, 2 * sr
    total = voz16.shape[0]
    partes, pos = [], 0
    with torch.inference_mode():
        while pos < total:
            a, b = max(0, pos - margin), min(total, pos + chunk + margin)
            em, _ = model(voz16[a:b].unsqueeze(0).to(DEV))
            em = torch.log_softmax(em[0], dim=-1).cpu()
            fps = em.shape[0] / ((b - a) / sr)
            i0 = round((pos - a) / sr * fps)
            i1 = i0 + round(min(chunk, total - pos) / sr * fps)
            partes.append(em[i0:i1])
            pos += chunk
    em = torch.cat(partes)
    return em, (total / sr) / em.shape[0]


def actividad_voz(voz16, n_cuadros, seg_cuadro):
    """1 donde hay voz principal REAL (con volumen de canto), 0 en silencio/ecos. Por cuadro del ubicador."""
    import librosa

    y = voz16.numpy()
    hop = 160
    rms = librosa.feature.rms(y=y, frame_length=640, hop_length=hop)[0]
    db = 20 * np.log10(rms + 1e-9)
    umbral = max(-48.0, float(np.percentile(db, 95)) - 25.0)
    t_rms = np.arange(len(db)) * hop / 16000
    t = np.arange(n_cuadros) * seg_cuadro
    return (np.interp(t, t_rms, db) > umbral).astype(np.float32)


def transcribir_palabras(voz16):
    """Palabras oídas con su tiempo (faster-whisper, con filtro de voz)."""
    lib = os.path.join(os.path.dirname(torch.__file__), "lib")
    if os.path.isdir(lib):
        os.add_dll_directory(lib)
    from faster_whisper import WhisperModel

    m = WhisperModel("small", device="cuda" if DEV == "cuda" else "cpu", compute_type="float16" if DEV == "cuda" else "int8")
    segs, _ = m.transcribe(voz16.numpy(), language="es", beam_size=5, vad_filter=True, word_timestamps=True)
    return [(w.start, w.end, normalizar(w.word), w.probability) for s in segs for w in (s.words or []) if normalizar(w.word)]


# ------------------------------------------------------------ ubicación global


def ubicar(voz16, lineas, pistas=True, palabras_oidas=None, castigo_silencio=3.0, premio_oido=1.5):
    """Devuelve, por cada palabra de la letra, (línea, palabra, [(inicio, fin) por letra])."""
    from torchaudio.pipelines import MMS_FA as bundle

    em, seg = emisiones(voz16)
    dic = bundle.get_dict(star="*")
    tok = bundle.get_tokenizer()
    aligner = bundle.get_aligner()

    palabras = []  # (línea, original, normalizada)
    for li, l in enumerate(lineas):
        for w in convertir(l).split():
            n = normalizar(w)
            if n:
                palabras.append((li, w, n))

    if pistas:
        letras_idx = [i for c, i in dic.items() if c not in ("*", "-") and i != 0]
        act = torch.from_numpy(actividad_voz(voz16, em.shape[0], seg))
        # 1) poner letras donde no hay voz principal cuesta caro
        em[:, letras_idx] -= castigo_silencio * (1 - act)[:, None]
        # 2) las letras de las palabras que la transcripción oyó ahí quedan favorecidas
        for (t0, t1, w, p) in palabras_oidas or []:
            f0, f1 = max(0, int((t0 - 0.15) / seg)), min(em.shape[0], int((t1 + 0.15) / seg) + 1)
            idx = sorted(set(dic[c] for c in w if c in dic))
            if idx and f1 > f0:
                em[f0:f1, idx] += premio_oido * float(p)

    transcript, indices = ["*"], []
    for k, (li, w, n) in enumerate(palabras):
        if k > 0 and li != palabras[k - 1][0]:
            transcript.append("*")
        indices.append(len(transcript))
        transcript.append(n)
    transcript.append("*")
    spans = aligner(em, tok(transcript))
    return [(li, w, [(s.start * seg, s.end * seg) for s in spans[i]]) for (li, w, n), i in zip(palabras, indices)]


def silabas_con_tiempo(ubicadas):
    """Sílabas (texto, inicio, fin, primera_de_palabra, línea) a partir de las letras ubicadas."""
    out = []
    for li, w, sp in ubicadas:
        pos = 0
        for k, parte in enumerate(silabas(w)):
            largo = len(normalizar(parte))
            if not largo or not sp:
                continue
            a, b = min(pos, len(sp) - 1), min(pos + largo - 1, len(sp) - 1)
            out.append((parte, sp[a][0], sp[b][1], k == 0, li))
            pos += largo
    return out
