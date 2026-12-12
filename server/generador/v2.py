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
import silabas as _sil  # noqa: E402
from numeros import convertir as _convertir_es, convertir_en as _convertir_en  # noqa: E402
from silabas import normalizar, silabas  # noqa: E402

IDIOMAS = {"es": "Español", "en": "Inglés"}


def convertir(linea):
    """Números a palabras, en el idioma de la letra (antes en inglés se perdían: "37 years" -> "years")."""
    return _convertir_es(linea) if _sil.IDIOMA == "es" else _convertir_en(linea)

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
    segs, _ = m.transcribe(voz16.numpy(), language=_sil.IDIOMA, beam_size=5, vad_filter=True, word_timestamps=True)
    segs = list(segs)
    palabras = [(w.start, w.end, normalizar(w.word), w.probability) for s in segs for w in (s.words or []) if normalizar(w.word)]
    frases = [(s.start, s.end) for s in segs if s.words]
    return palabras, frases


# ------------------------------------------------------------ ubicación global


def ubicar(voz16, lineas, pistas=True, palabras_oidas=None, castigo_silencio=3.0, premio_oido=1.5, frases_oidas=None, premio_corte=0.0):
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
        # 3) donde la transcripción oye que EMPIEZA una frase, el corte entre líneas ("*") queda favorecido justo
        #    antes (así una vocal larga de la línea anterior no se confunde con el comienzo de la siguiente).
        #    Si ese punto cae a mitad de una línea no pasa nada: ahí no hay corte que favorecer.
        estrella = dic["*"]
        for (t0, _t1) in frases_oidas or []:
            f0, f1 = max(0, int((t0 - 1.2) / seg)), max(0, int((t0 - 0.05) / seg))
            if f1 > f0:
                em[f0:f1, estrella] += premio_corte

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


# ------------------------------------------------------------ melodía y notas


def melodia(voz16):
    """Tono (MIDI) y voz real por cuadro de 10 ms, sobre la voz principal (con filtro de volumen)."""
    import torchcrepe
    import librosa

    hop = 160
    f0, per = torchcrepe.predict(voz16.unsqueeze(0), 16000, hop, 65, 1000, "full", batch_size=1024, device=DEV,
                                 return_periodicity=True, decoder=torchcrepe.decode.viterbi)
    f0, per = f0[0].cpu().numpy(), per[0].cpu().numpy()
    per = torchcrepe.filter.median(torch.from_numpy(per)[None], 3)[0].numpy()
    midi = 69 + 12 * np.log2(np.maximum(f0, 1) / 440.0)
    rms = librosa.feature.rms(y=voz16.numpy(), frame_length=640, hop_length=hop)[0]
    rms = np.pad(rms, (0, max(0, len(midi) - len(rms))))[: len(midi)]
    db = 20 * np.log10(rms + 1e-9)
    umbral = max(-48.0, float(np.percentile(db, 95)) - 25.0)
    voz = (per > 0.45) & (db > umbral)
    return midi, voz, 0.01


def _corregir_octavas(midi, voz, ventana=150):
    """El detector a veces salta una octava: si un tramo queda ~12 semitonos lejos de la mediana cercana, se vuelve."""
    m = midi.copy()
    idx = np.where(voz)[0]
    if len(idx) < 10:
        return m
    for i in idx:
        vec = idx[(idx > i - ventana) & (idx < i + ventana)]
        med = np.median(midi[vec])
        for k in (-12, 12):
            if abs(m[i] + k - med) < abs(m[i] - med) - 6:
                m[i] += k
    return m


def notas_de_tramo(t0, t1, midi, voz, paso, min_dur=0.12):
    """Divide [t0, t1] en notas estables siguiendo la melodía. Devuelve [(inicio, fin, nota_midi|None)]."""
    i0, i1 = int(t0 / paso), max(int(t0 / paso) + 1, int(t1 / paso))
    seg, v = midi[i0:i1], voz[i0:i1]
    if v.sum() < 3:
        return [(t0, t1, None)]
    # nota redondeada, suavizada (mediana de 70 ms) solo donde hay voz
    r = np.full(len(seg), np.nan)
    r[v] = seg[v]
    s = np.array([np.nanmedian(r[max(0, k - 3):k + 4]) if not np.all(np.isnan(r[max(0, k - 3):k + 4])) else np.nan for k in range(len(r))])
    q = np.round(s)
    # tramos de la misma nota (los huecos sin voz se pegan al tramo anterior)
    tramos, ini, cur = [], 0, None
    for k in range(len(q)):
        val = q[k] if not np.isnan(q[k]) else cur
        if cur is None:
            cur = val
        elif val is not None and abs(val - cur) >= 1:
            tramos.append([ini, k, cur])
            ini, cur = k, val
    tramos.append([ini, len(q), cur])
    # tramos muy cortos (vibrato, pasos fugaces) se juntan con el vecino más parecido
    minf = int(min_dur / paso)
    cambio = True
    while cambio and len(tramos) > 1:
        cambio = False
        for j, (a, b, n) in enumerate(tramos):
            if b - a < minf or n is None:
                k = j - 1 if j > 0 and (j == len(tramos) - 1 or tramos[j - 1][2] is None or n is None
                                         or abs(tramos[j - 1][2] - n) <= abs(tramos[j + 1][2] - n)) else j + 1
                tramos[k][0], tramos[k][1] = min(tramos[k][0], a), max(tramos[k][1], b)
                if tramos[k][2] is None:
                    tramos[k][2] = n
                tramos.pop(j)
                cambio = True
                break
    # vibrato de ±1 semitono entre tramos vecinos: una sola nota (la mediana)
    out = []
    for a, b, n in tramos:
        if out and n is not None and out[-1][2] is not None and abs(out[-1][2] - n) <= 1 and (b - a) * paso < 0.25:
            out[-1][1] = b
        else:
            out.append([a, b, n])
    return [(t0 + a * paso, min(t1, t0 + b * paso), None if n is None else int(n)) for a, b, n in out]


def fin_de_silaba(t0, t_sig, voz, paso, final_de_linea, midi=None):
    """Hasta dónde se sostiene la sílaba: mientras siga la voz, tolerando bajas breves (0,2 s dentro de una
    frase, 0,35 s al final de una línea), hasta 8 s. Al final de una línea además se exige que la voz siga en
    la MISMA zona de notas: si salta lejos (otra voz, un coro una octava arriba) se corta ahí."""
    tope = min(t_sig, t0 + 8.0)
    k = int(t0 / paso)
    n = len(voz)
    ultimo_con_voz = k
    tol = 0.35 if final_de_linea else 0.2
    ref = None
    while k * paso < tope and k < n:
        if voz[k]:
            if final_de_linea and midi is not None:
                if ref is None and k - int(t0 / paso) >= 5:
                    v0 = voz[int(t0 / paso):k]
                    ref = float(np.median(midi[int(t0 / paso):k][v0])) if v0.any() else None
                if ref is not None and abs(midi[k] - ref) > 7:
                    break  # la voz saltó lejos: ya no es esta sílaba
            ultimo_con_voz = k
            k += 1
            continue
        j = k
        while j < n and j * paso < tope and not voz[j] and (j - k) * paso < tol:
            j += 1
        if j < n and j * paso < tope and voz[j]:
            k = j
        else:
            break
    return max(t0 + 0.08, min(tope - 0.03, (ultimo_con_voz + 1) * paso))


def armar_notas(sils, midi, voz, paso):
    """De sílabas con tiempo a notas: [(línea, inicio, fin, nota_midi, texto)] (melismas con "~")."""
    midi = _corregir_octavas(midi, voz)
    notas, ultimo = [], 60
    for i, (txt, t0, t1, primera, li) in enumerate(sils):
        sig = sils[i + 1] if i + 1 < len(sils) else None
        final = sig is None or sig[4] != li
        t_sig = sig[1] if sig else t0 + 6
        fin = max(t1, fin_de_silaba(t0, t_sig - 0.02, voz, paso, final, midi))
        partes = notas_de_tramo(t0, fin, midi, voz, paso)
        for j, (a, b, p) in enumerate(partes):
            p = ultimo if p is None else p
            ultimo = p
            texto = ((" " if primera and notas and notas[-1][0] == li else "") + txt) if j == 0 else "~"
            notas.append((li, a, max(b, a + 0.04), p, texto))
    return notas


# ------------------------------------------------------------ escribir la canción


def escribir_ultrastar(notas, cabeceras, salida, bpm=600.0):
    """Archivo UltraStar con tiempos absolutos. BPM 600 = cada pulso dura 25 ms (precisión fina)."""
    ms = 60000 / (bpm * 4)
    gap = int(round(notas[0][1] * 1000))
    b = lambda t: int(round((t * 1000 - gap) / ms))  # noqa: E731
    out = [f"#{k}:{v}" for k, v in cabeceras.items() if v not in (None, "")]
    out += [f"#BPM:{str(bpm).replace('.', ',')}", f"#GAP:{gap}"]
    prev_li, prev_fin = None, None
    largos = sorted(((n[2] - n[1]), k) for k, n in enumerate(notas) if n[4].strip() != "~")
    doradas = set(k for d, k in largos[-max(1, len(largos) // 20):] if d >= 0.7)  # ~1 de cada 20, las más largas
    for k, n in enumerate(notas):
        li, a, z, p, txt = n[:5]
        tipo = n[5] if len(n) > 5 else ":"  # ":" normal, "F" opcional (también lo hablado/rapeado)
        tipo = "F" if tipo in ("R", "G") else tipo
        b0 = max(b(a), prev_fin or 0)
        largo = max(1, b(z) - b0)
        if prev_li is not None and li != prev_li:
            out.append(f"- {prev_fin}")
        out.append(f"{'*' if (k in doradas and tipo == ':') else tipo} {b0} {largo} {p - 60} {txt}")
        prev_li, prev_fin = li, b0 + largo
    out.append("E")
    open(salida, "w", encoding="utf-8").write("﻿" + "\n".join(out) + "\n")
    return salida


# ------------------------------------------------------------ canción completa


def separar_voz_principal(audio, carpeta):
    """Voz principal sola (sin coros ni ecos), con el modelo "karaoke". Devuelve la ruta del archivo."""
    import logging

    from audio_separator.separator import Separator

    s = Separator(log_level=logging.ERROR, output_dir=carpeta, output_format="MP3",
                  model_file_dir=os.path.join(AQUI, "..", "..", "Herramientas", "modelos", "separador"))
    s.load_model("mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt")
    s.separate(str(audio), {"Vocals": "voz-principal", "Instrumental": "resto"})
    return os.path.join(carpeta, "voz-principal.mp3")


def separar_coros(resto, carpeta):
    """Coros y voces de fondo SIN música: Demucs sobre el "resto" del separador karaoke."""
    import subprocess

    base = os.path.splitext(os.path.basename(resto))[0]
    subprocess.run([sys.executable, "-m", "demucs", "--two-stems", "vocals", "-n", "htdemucs", "--mp3",
                    "-o", os.path.join(carpeta, "demucs"), resto], check=True, capture_output=True)
    hecho = os.path.join(carpeta, "demucs", "htdemucs", base, "vocals.mp3")
    final = os.path.join(carpeta, "coros.mp3")
    os.replace(hecho, final)
    return final


def dar_respiro(notas, respiro=0.3, min_nota=0.2, larga=0.4):
    """Nota final larga pegada a la línea siguiente: se acorta para dejar `respiro` s libres (no cambia inicios)."""
    notas = sorted(notas, key=lambda n: (n[1], n[0]))
    for k in range(len(notas) - 1):
        n, sig = notas[k], notas[k + 1]
        if n[0] != sig[0] and n[2] - n[1] >= larga and sig[1] - n[2] < respiro:
            fin = max(n[1] + min_nota, sig[1] - respiro)
            if fin < n[2]:
                notas[k] = (n[0], n[1], fin) + tuple(n[3:])
    return notas


def guardar_ocultas(salida, lineas, notas, decision, chocaban, quitado):
    """Lo que alguna regla sacó de la LETRA (nunca lo transcrito), invisible, para poder activarlo en el editor."""
    import json

    fin = {}
    for n in notas:
        fin[n[0]] = max(fin.get(n[0], 0), n[2])
    out = [{"texto": q["texto"], "motivo": "entre paréntesis", "cerca_de": round(fin.get(q["despues_de_linea"], 0), 2)}
           for q in (quitado or [])]
    for li in sorted(set(n[0] for n in chocaban)):
        ns = [n for n in chocaban if n[0] == li]
        motivo = {"adlib": "adlib que se oye bajito", "coros": "coro (generada sin coros)", "opcional": "coro (generada sin coros)",
                  "respuesta": "coro (generada sin coros)"}.get(decision.get(li, ("",))[0], "choca con la voz principal")
        out.append({"texto": lineas[li], "motivo": motivo, "desde": round(ns[0][1], 2),
                    "notas": [[round(n[1], 3), round(n[2], 3), n[3], n[4]] for n in ns]})
    out += [{"texto": lineas[li], "motivo": "no se oye"} for li, (d, _) in decision.items() if d == "quitar"]
    f = os.path.splitext(salida)[0] + ".ocultas.json"
    if out:
        json.dump(out, open(f, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    return len(out)


def generar_cancion(audio, lineas, salida, cabeceras, voz_principal=None, carpeta_trabajo=None, quitado=None):
    import tempfile

    trabajo = carpeta_trabajo or tempfile.mkdtemp(prefix="gen2-")
    # idioma de la letra: sílabas, transcripción y números en ese idioma
    idioma = _sil.detectar_idioma(lineas)
    _sil.usar_idioma(idioma)
    if not cabeceras.get("LANGUAGE"):
        cabeceras["LANGUAGE"] = IDIOMAS[idioma]
    voz_principal = voz_principal or separar_voz_principal(audio, trabajo)
    voz16 = cargar(voz_principal)
    palabras_oidas, _frases = transcribir_palabras(voz16)
    # Reglas de dónde se canta cada línea (voz principal / coros / opcional / quitar / rap).
    resto = os.path.join(os.path.dirname(voz_principal), "resto.mp3")
    try:
        import reglas

        coros = os.path.join(trabajo, "coros.mp3")
        if not os.path.exists(coros):
            coros = separar_coros(resto, trabajo)
        co16 = cargar(coros)
        oido_c, _ = transcribir_palabras(co16)
        notas, cuenta, decision, chocaban = reglas.ubicar_con_reglas(voz16, co16, lineas, palabras_oidas, oido_c,
                                                                     dbg=bool(os.environ.get("KARAOKE_DEBUG")))
        notas = dar_respiro(notas)
        escribir_ultrastar(notas, cabeceras, salida)
        ocultas = guardar_ocultas(salida, lineas, notas, decision, chocaban, quitado)
        return {"notas": len(notas), "lineas": len(lineas), "voz_principal": voz_principal, "reglas": cuenta, "ocultas": ocultas}
    except Exception as e:  # sin coros o algo falló: el camino de antes (todas las líneas en la voz principal)
        print(f"reglas no disponibles ({e}); se ubica todo en la voz principal", file=sys.stderr)
    ubic = ubicar(voz16, lineas, pistas=True, palabras_oidas=palabras_oidas)
    sils = silabas_con_tiempo(ubic)
    midi, voz, paso = melodia(voz16)
    notas = dar_respiro(armar_notas(sils, midi, voz, paso))
    escribir_ultrastar(notas, cabeceras, salida)
    guardar_ocultas(salida, lineas, notas, {}, [], quitado)
    return {"notas": len(notas), "lineas": len(lineas), "voz_principal": voz_principal}


if __name__ == "__main__":
    import argparse
    import json

    ap = argparse.ArgumentParser(description="Generador 2: crea una canción UltraStar desde el audio y la letra")
    ap.add_argument("--audio", required=True)
    ap.add_argument("--letra", required=True, help="texto, una línea de la canción por renglón")
    ap.add_argument("--salida", required=True)
    ap.add_argument("--voz-principal", default=None, help="si ya está separada")
    ap.add_argument("--trabajo", default=None, help="carpeta para archivos intermedios (voz principal separada)")
    ap.add_argument("--quitado", default=None, help="json con lo que se quitó de la letra (paréntesis), para guardarlo invisible")
    for k in ("titulo", "artista", "mp3", "video", "portada", "instrumental", "vocals", "anio", "genero"):
        ap.add_argument("--" + k, default="")
    a = ap.parse_args()
    lineas = [l.strip() for l in open(a.letra, encoding="utf-8").read().splitlines() if l.strip()]
    cab = {"TITLE": a.titulo, "ARTIST": a.artista, "LANGUAGE": "", "YEAR": a.anio, "GENRE": a.genero,
           "CREATOR": "Karaoke (generador 2)", "MP3": a.mp3, "COVER": a.portada, "VIDEO": a.video,
           "INSTRUMENTAL": a.instrumental, "VOCALS": a.vocals}
    if a.trabajo:
        os.makedirs(a.trabajo, exist_ok=True)
    print(json.dumps({"ok": True, **generar_cancion(a.audio, lineas, a.salida, cab, a.voz_principal, a.trabajo,
                                                     json.load(open(a.quitado, encoding="utf-8")) if a.quitado else None)}, ensure_ascii=False))
