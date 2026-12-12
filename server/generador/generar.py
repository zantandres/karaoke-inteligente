# Generador automático de canciones UltraStar.
# Entrada: audio de la canción, voz separada y la letra (una línea por frase).
# Salida: archivo .txt de UltraStar con sílabas, tiempos y notas.
#
# Uso: python generar.py --audio cancion.mp3 --voz voz.mp3 --letra letra.txt --salida cancion.txt
#                        [--titulo T --artista A --mp3 nombre --video nombre --portada nombre]
import argparse
import json
import os
import re
import math
import sys
import warnings
from pathlib import Path

warnings.filterwarnings("ignore")
import numpy as np  # noqa: E402
import torch  # noqa: E402
import torchaudio  # noqa: E402

sys.path.insert(0, str(Path(__file__).parent))
from numeros import convertir  # noqa: E402
from silabas import normalizar, silabas  # noqa: E402

DEV = "cuda" if torch.cuda.is_available() else "cpu"


def progreso(etapa, valor):
    print(json.dumps({"etapa": etapa, "progreso": round(valor, 3)}), flush=True)


def cargar(path, sr):
    import librosa

    y, _ = librosa.load(str(path), sr=sr, mono=True)
    return torch.from_numpy(y)


# ------------------------------------------------------------ 1. alinear la letra con la voz


def alinear(voz16, palabras_norm, lineas_de):
    """Ubica cada palabra (y cada letra) en el tiempo. Devuelve por palabra la lista de (inicio, fin) por letra, en segundos.
    Entre líneas va un comodín "*": así el audio que no está en la letra (frases sueltas, gritos, coros)
    se puede saltar en vez de obligar a meter ahí palabras de la letra."""
    from torchaudio.pipelines import MMS_FA as bundle

    model = bundle.get_model(with_star=True).to(DEV).eval()
    tokenizer = bundle.get_tokenizer()
    aligner = bundle.get_aligner()
    sr = bundle.sample_rate
    # El modelo no aguanta 4 minutos de una vez: se procesa en trozos de 30 s con margen
    chunk, margin = 30 * sr, 2 * sr
    total = voz16.shape[0]
    emisiones = []
    pos = 0
    with torch.inference_mode():
        while pos < total:
            a = max(0, pos - margin)
            b = min(total, pos + chunk + margin)
            em, _ = model(voz16[a:b].unsqueeze(0).to(DEV))
            em = em[0].cpu()
            fps = em.shape[0] / ((b - a) / sr)
            i0 = round((pos - a) / sr * fps)
            i1 = i0 + round(min(chunk, total - pos) / sr * fps)
            emisiones.append(em[i0:i1])
            pos += chunk
            progreso("Ubicando la letra", min(0.9, pos / total))
    emision = torch.cat(emisiones)
    seg_por_frame = (total / sr) / emision.shape[0]
    transcript, indices = ["*"], []
    for k, w in enumerate(palabras_norm):
        if k > 0 and lineas_de[k] != lineas_de[k - 1]:
            transcript.append("*")
        indices.append(len(transcript))
        transcript.append(w)
    transcript.append("*")
    spans = aligner(emision, tokenizer(transcript))
    out, scores = [], []
    for i in indices:
        out.append([(s.start * seg_por_frame, s.end * seg_por_frame) for s in spans[i]])
        scores.append(float(np.mean([s.score for s in spans[i]])))
    progreso("Ubicando la letra", 1)

    def local(words, t0, t1):
        """Volver a ubicar unas palabras, buscándolas solo entre t0 y t1 (segundos)."""
        f0, f1 = max(0, int(t0 / seg_por_frame)), min(emision.shape[0], int(t1 / seg_por_frame))
        if f1 - f0 < 10:
            return None
        sp = aligner(emision[f0:f1], tokenizer(["*"] + words + ["*"]))
        return [[((f0 + x.start) * seg_por_frame, (f0 + x.end) * seg_por_frame) for x in sp[k + 1]] for k in range(len(words))]

    return out, scores, local


def anclar_con_frases(asr, letras, palabras, realinear):
    """Frases que se escuchan claras y solas (la transcripción las capta casi exactas, p. ej. "Ya tú sabes" en
    una intro): si calzan casi igual con un trozo de la letra que quedó cerca pero corrido, esas palabras se
    vuelven a ubicar dentro del tramo de la frase. Solo con parecido alto: los coros con voces de fondo se
    transcriben mal y no calzan con nada, así que no se tocan."""
    import difflib

    def dbg(m):
        if os.environ.get("KARAOKE_DEBUG"):
            print(m, file=sys.stderr)
    toks = [p[2] for p in palabras]
    anclado = set()  # palabras ya fijadas por una frase oída (no se vuelven a mover)
    t_ini = [sp[0][0] if sp else None for sp in letras]
    t_fin = [sp[-1][1] if sp else None for sp in letras]
    arreglos = 0
    for s in asr:
        T = [w for w in (normalizar(x) for x in s["text"].split()) if w]
        # Frases de una sola palabra no sirven: en una palabra larga y sostenida ("incompreeendido") la
        # transcripción solo fecha bien el final (medido: ~1,5 s tarde respecto de la letra sincronizada)
        if len(T) < 2 or s["end"] - s["start"] > 8:
            continue
        frase = " ".join(T)
        cands = []
        for k in range(len(toks)):
            if t_ini[k] is None or abs(t_ini[k] - s["start"]) > 6:
                continue
            for L in (len(T) - 1, len(T), len(T) + 1):
                if L < 1 or (L == 1 and len(T) > 1) or k + L > len(toks) or any(t_ini[k + q] is None for q in range(L)):
                    continue
                r = difflib.SequenceMatcher(None, frase, " ".join(toks[k:k + L])).ratio()
                cands.append((r, k, L))
        if not cands:
            continue
        cands.sort(reverse=True)
        r, k, L = cands[0]
        # Parecido exigido: alto si quedó lejos; si quedó cerca (±3 s) basta uno moderado, porque la
        # transcripción entiende mal algunas palabras ("vamos, Jake" por "vamos, yeah").
        cerca = abs(t_ini[k] - s["start"]) <= 3
        if r < (0.62 if cerca else 0.8):
            if r >= 0.55:
                dbg(f"descarta '{s['text']}': parecido {r:.2f} (cerca={cerca}, quedó en {t_ini[k]:.2f})")
            continue
        # sin otro trozo distinto casi igual de parecido (coros repetidos): ahí se elige el más cercano
        # (un rival cuenta solo si comparte alguna palabra con lo oído: "vas a" se parece letra a letra
        # a "vamos jake", pero no es la misma frase)
        oidas = set(w for w in T if len(w) > 2)
        rivales = [(r2, k2) for r2, k2, L2 in cands[1:8]
                   if r2 > r - 0.08 and abs(k2 - k) > 1 and oidas & set(toks[k2:k2 + L2])]
        if rivales:
            todos = [(abs(t_ini[k] - s["start"]), k, L)] + [(abs(t_ini[k2] - s["start"]), k2, L) for _, k2 in rivales]
            todos.sort()
            if len(todos) > 1 and todos[1][0] - todos[0][0] < 2.5:
                dbg(f"descarta '{s['text']}': repetida a distancia parecida")
                continue  # dos repeticiones casi a la misma distancia: no se adivina
            _, k, L = todos[0]
        if abs(t_ini[k] - s["start"]) < 0.5:
            dbg(f"ok '{s['text']}': ya estaba bien ({t_ini[k]:.2f})")
            continue  # ya está bien ubicado
        nuevo = realinear(toks[k:k + L], s["start"] - 0.25, s["end"] + 0.4)
        if not nuevo or not all(nuevo):
            dbg(f"descarta '{s['text']}': no se pudo ubicar en su tramo")
            continue
        a, b = nuevo[0][0][0], nuevo[-1][-1][1]
        # si la palabra anterior empezó antes y solo su cola se estira encima, se le acorta la cola
        # Palabras vecinas que quedarían encima (mal ubicadas): se reacomodan en el espacio libre que queda
        # entre esta frase y lo anterior/siguiente, como haría una persona. Las ya ancladas no se mueven.
        def acomodar(idx, t0, t1):
            if not idx:
                return True
            if any(q in anclado for q in idx) or len(idx) > 10 or t1 - t0 < 0.12 * len(idx):
                return False
            # que quepan a un ritmo cantable (si no, es que la frase anclada no era la correcta)
            if sum(len(silabas(palabras[q][1])) for q in idx) / max(0.05, t1 - t0) > 7:
                return False
            sp = realinear([toks[q] for q in idx], t0, t1)
            if not sp or not all(sp):
                return False
            for q, x in zip(idx, sp):
                letras[q] = x
                t_ini[q], t_fin[q] = x[0][0], x[-1][1]
            return True

        antes, q = [], k - 1
        while q >= 0 and (t_fin[q] is None or t_fin[q] > a - 0.05):
            if t_fin[q] is not None:
                antes.insert(0, q)
            q -= 1
        piso = t_fin[q] + 0.03 if q >= 0 and t_fin[q] is not None else 0.0
        despues, q = [], k + L
        while q < len(toks) and (t_ini[q] is None or t_ini[q] < b + 0.05):
            if t_ini[q] is not None:
                despues.append(q)
            q += 1
        techo = t_ini[q] - 0.03 if q < len(toks) and t_ini[q] is not None else b + 6
        guardado = {q: (letras[q], t_ini[q], t_fin[q]) for q in antes + despues}
        if not (acomodar(antes, piso, a - 0.05) and acomodar(despues, b + 0.05, techo)):
            for q, (sp, x0, x1) in guardado.items():
                letras[q], t_ini[q], t_fin[q] = sp, x0, x1
            dbg(f"descarta '{s['text']}': las palabras vecinas no caben al lado ({a:.2f}-{b:.2f})")
            continue
        for q, sp in zip(range(k, k + L), nuevo):
            letras[q] = sp
            t_ini[q], t_fin[q] = sp[0][0], sp[-1][1]
            anclado.add(q)
        arreglos += 1
        if os.environ.get("KARAOKE_DEBUG"):
            print(f"frase '{s['text']}' ({r:.2f}) -> palabras {k}-{k + L - 1} a {a:.2f}s", file=sys.stderr)
    print(json.dumps({"ancladas_por_frase": arreglos}), file=sys.stderr, flush=True)
    ANCLADAS.update(anclado)
    return letras


ANCLADAS = set()  # palabras fijadas por una frase oída (las demás correcciones no las mueven)
LINEAS_EN_LRC = set()  # líneas que la letra sincronizada (hecha por una persona) confirma que se cantan


def compactar_lineas(letras, palabras, realinear, voiced, paso, confirmadas=()):
    """Líneas "desarmadas": una palabra partida en dos con segundos de por medio, o pausas largas entre palabras
    seguidas (pasa cuando unas voces de fondo cantan encima y el ubicador se va tras ellas). Se vuelve a ubicar
    la línea en un tramo compacto desde su comienzo, y se acepta solo si no queda menos voz bajo las palabras."""
    n_fr = len(voiced)

    def voz(t0, t1):
        i0 = max(0, min(n_fr - 1, int(t0 / paso)))
        i1 = max(i0 + 1, min(n_fr, int(t1 / paso)))
        return float(voiced[i0:i1].mean())

    por_linea = {}
    for k, (li, _, _) in enumerate(palabras):
        if letras[k]:
            por_linea.setdefault(li, []).append(k)
    orden = sorted(por_linea)
    arreglos = 0
    for j, li in enumerate(orden):
        ix = por_linea[li]
        if any(k in ANCLADAS for k in ix):
            continue
        def pausas():
            dentro = max((b[0] - a[1] for k in ix for a, b in zip(letras[k], letras[k][1:])), default=0)
            entre = max((letras[q][0][0] - letras[p][-1][1] for p, q in zip(ix, ix[1:])), default=0)
            return dentro, entre

        dentro, entre = pausas()
        # solo pausas claramente anormales (las naturales de una frase son de menos de ~1 s)
        if dentro < 1.2 and entre < 1.3:
            continue
        sil = sum(len(silabas(palabras[k][1])) for k in ix)
        t0 = letras[ix[0]][0][0]
        sig = letras[por_linea[orden[j + 1]][0]][0][0] if j + 1 < len(orden) else t0 + 30
        antes = [letras[k] for k in ix]
        voz_antes = np.mean([voz(letras[k][0][0], letras[k][-1][1]) for k in ix])
        tf = letras[ix[-1]][-1][1]
        prev_fin = max((letras[k][-1][1] for q in orden[:j] for k in por_linea[q]), default=0.0)
        mejor = None
        # Tramos cada vez más ajustados (~3, ~4 y ~5,5 sílabas por segundo), apretando hacia el comienzo
        # de la línea o hacia su final (a veces la que quedó mal es la primera palabra, no las últimas).
        # Se queda con el que deje la línea armada y con más voz debajo.
        for por_sil, extra in ((0.32, 1.0), (0.24, 0.6), (0.18, 0.4)):
            largo = por_sil * sil + extra
            ventanas = [(t0 - 0.1, min(sig - 0.05, t0 + largo))]
            if li not in confirmadas:  # si la letra con tiempos confirma el comienzo, no se mueve
                ventanas.append((max(prev_fin + 0.05, tf - largo), tf + 0.1))
            for a, b in ventanas:
                if b - a < 0.15 * sil:
                    continue
                nuevo = realinear([palabras[k][2] for k in ix], a, b)
                if not nuevo or not all(nuevo):
                    continue
                for k, sp in zip(ix, nuevo):
                    letras[k] = sp
                d2, e2 = pausas()
                v = np.mean([voz(letras[k][0][0], letras[k][-1][1]) for k in ix])
                # se prefiere apretar hacia el comienzo; hacia el final solo si hay claramente más voz
                bono = 0.0 if a < t0 else -0.08
                if d2 < 1.2 and e2 < 1.3 and v + 0.05 >= voz_antes and (mejor is None or v + bono > mejor[0] + mejor[4]):
                    mejor = (v, [letras[k] for k in ix], a, b, bono)
            if mejor:
                break
        if not mejor:
            for k, sp in zip(ix, antes):
                letras[k] = sp
            continue
        voz_despues, sps, t0, t1, _ = mejor
        for k, sp in zip(ix, sps):
            letras[k] = sp
        arreglos += 1
        if os.environ.get("KARAOKE_DEBUG"):
            print(f"compacta linea {li}: '{palabras[ix[0]][1]}…' pausa interna {max(dentro, entre):.1f}s -> tramo {t0:.1f}-{t1:.1f}s (voz {voz_antes:.2f} -> {voz_despues:.2f})", file=sys.stderr)
    print(json.dumps({"lineas_compactadas": arreglos}), file=sys.stderr, flush=True)
    return letras


def ajustar_a_la_voz(letras, palabras, realinear, voiced, rms, paso):
    """Palabras que quedaron donde NO hay voz (p. ej. "Oye, ya tú sabes": la letra junta en una línea un "Oye"
    y un "ya tú sabes" que se canta 2 s después). Si la voz aparece más adelante, antes de la línea siguiente,
    esa palabra y las que siguen en la línea se vuelven a ubicar desde donde empieza la voz.
    Solo se acepta si queda más voz bajo las palabras (lo mismo que revisa el editor)."""
    actividad = voiced  # voz con tono: lo mismo que muestra el editor (los puntos naranjos)
    n_fr = len(actividad)

    def voz(t0, t1):
        i0, i1 = int(t0 / paso), max(int(t0 / paso) + 1, int(t1 / paso))
        i0, i1 = max(0, min(n_fr - 1, i0)), max(1, min(n_fr, i1))
        return float(actividad[i0:i1].mean()) if i1 > i0 else 0.0

    def rango(k):
        sp = letras[k]
        return (sp[0][0], max(sp[-1][1], sp[0][0] + 0.12)) if sp else None

    por_linea = {}
    for k, (li, _, _) in enumerate(palabras):
        por_linea.setdefault(li, []).append(k)
    orden = sorted(por_linea)
    arreglos = 0
    for j, li in enumerate(orden):
        ix = [k for k in por_linea[li] if letras[k]]
        sig = next((rango(por_linea[orden[q]][0]) for q in range(j + 1, len(orden)) if letras[por_linea[orden[q]][0]]), None)
        limite = sig[0] - 0.05 if sig else (n_fr * paso)
        p = 0
        while p < len(ix):
            a, b = rango(ix[p])
            if voz(a, b) >= 0.3:
                p += 1
                continue
            # buscar dónde empieza la voz (sostenida al menos 0,15 s) más adelante, sin pasar a la otra línea
            inicio = None
            t = b
            while t < min(limite, a + 4.0):
                if voz(t, t + 0.15) >= 0.7:
                    inicio = t
                    break
                t += paso
            if inicio is None or inicio - a < 0.4:
                p += 1
                continue
            resto = ix[p:]
            antes = np.mean([voz(*rango(k)) for k in resto])
            nuevo = realinear([palabras[k][2] for k in resto], max(a, inicio - 0.15), limite)
            if nuevo:
                guardado = [letras[k] for k in resto]
                for k, sp in zip(resto, nuevo):
                    letras[k] = sp
                despues = np.mean([voz(*rango(k)) for k in resto])
                if despues >= antes + 0.2:
                    arreglos += 1
                    if os.environ.get("KARAOKE_DEBUG"):
                        print(f"ajuste linea {li}: '{palabras[resto[0]][1]}' {a:.2f}s -> {letras[resto[0]][0][0]:.2f}s (voz {antes:.2f} -> {despues:.2f})", file=sys.stderr)
                    break
                for k, sp in zip(resto, guardado):
                    letras[k] = sp
            p += 1
    print(json.dumps({"ajuste_a_la_voz": arreglos}), file=sys.stderr, flush=True)
    return letras


def leer_lrc(path):
    """Letra con tiempos: '[01:23.45] texto' -> [(segundos, texto)]."""
    out = []
    for l in Path(path).read_text(encoding="utf-8").splitlines():
        m = re.match(r"^\[(\d+):(\d+(?:\.\d+)?)\]\s*(.*)$", l.strip())
        if m and m.group(3).strip():
            out.append((int(m.group(1)) * 60 + float(m.group(2)), m.group(3).strip()))
    return out


def guiar_con_tiempos(lrc_path, lineas, palabras, letras, realinear, confirmadas=None):
    """Usa la letra con tiempos como guía: si una línea quedó lejos de su tiempo, o apretada, se vuelve a buscar
    solo en su ventana. El desfase entre el video y la letra se calcula solo."""
    import difflib

    lrc = leer_lrc(lrc_path)
    if len(lrc) < 3:
        return letras
    # misma limpieza que la letra (sin paréntesis de voces de fondo, números en palabras), para que calcen
    norm_l = [normalizar(convertir(re.sub(r"\([^)]*\)|\[[^\]]*\]", "", t))) for _, t in lrc]
    norm_m = [normalizar(l) for l in lineas]
    ancla = {}
    for a, b, size in difflib.SequenceMatcher(a=norm_m, b=norm_l, autojunk=False).get_matching_blocks():
        for k in range(size):
            ancla[a + k] = lrc[b + k][0]
    if len(ancla) < 3:
        return letras
    # palabras de cada línea
    por_linea = {}
    for idx, (li, w, n) in enumerate(palabras):
        por_linea.setdefault(li, []).append(idx)
    inicio = {li: letras[ix[0]][0][0] for li, ix in por_linea.items() if letras[ix[0]]}
    desfase = float(np.median([inicio[li] - t for li, t in ancla.items() if li in inicio]))
    orden = sorted(ancla)
    arreglos = 0
    for j, li in enumerate(orden):
        if li not in por_linea:
            continue
        ix = por_linea[li]
        esperado = ancla[li] + desfase
        siguiente = ancla[orden[j + 1]] + desfase if j + 1 < len(orden) else esperado + 8
        fin = letras[ix[-1]][-1][1]
        sil = sum(len(silabas(palabras[k][1])) for k in ix)
        apretada = sil >= 3 and sil / max(0.05, fin - inicio.get(li, fin)) > 9.5
        if os.environ.get("KARAOKE_DEBUG"):
            print(f"linea {li:>3} quedo {inicio.get(li, -1):7.1f} esperado {esperado:7.1f} apretada {apretada} | {lineas[li][:40]}", file=sys.stderr)
        if abs(inicio.get(li, 1e9) - esperado) > 1.5 or apretada:
            nuevo = realinear([palabras[k][2] for k in ix], esperado - 0.8, max(siguiente, esperado + 1.5) + 0.5)
            if nuevo:
                for k, spans in zip(ix, nuevo):
                    letras[k] = spans
                arreglos += 1
    LINEAS_EN_LRC.update(ancla)  # estas líneas se cantan (lo dice la letra sincronizada por una persona)
    if confirmadas is not None:
        for li, t in ancla.items():
            ix = por_linea.get(li)
            if ix and letras[ix[0]] and abs(letras[ix[0]][0][0] - (t + desfase)) <= 2.0:
                confirmadas.add(li)
    print(json.dumps({"guia_tiempos": True, "desfase_s": round(desfase, 2), "lineas_ancladas": len(ancla), "lineas_reubicadas": arreglos}), file=sys.stderr, flush=True)
    return letras


def refinar_duo(voces, notas, voz16):
    """En las líneas marcadas "ambos", ¿suena claramente a uno solo de los dos? Se compara la voz de cada línea
    con la de las líneas que sí están marcadas para cada cantante (en la misma canción)."""
    try:
        from resemblyzer import VoiceEncoder, preprocess_wav
    except Exception:
        return voces
    enc = VoiceEncoder("cpu", verbose=False)
    y = voz16.numpy()
    tramos = {}
    for (li, t0, t1, p, tx) in notas:
        a, b = tramos.get(li, (t0, t1))
        tramos[li] = (min(a, t0), max(b, t1))
    def emb(li):
        a, b = tramos[li]
        w = preprocess_wav(y[int(a * 16000):int(b * 16000)], source_sr=16000)
        return enc.embed_utterance(w) if len(w) > 16000 else None
    refs = []
    for k in (0, 1):
        es = [e for e in (emb(li) for li in tramos if li < len(voces) and voces[li] == k) if e is not None]
        if len(es) < 2:
            return voces
        r = np.mean(es, 0)
        refs.append(r / np.linalg.norm(r))
    nuevas = list(voces)
    cambios = 0
    for li in tramos:
        if li >= len(voces) or voces[li] != 2:
            continue
        e = emb(li)
        if e is None:
            continue
        s0, s1 = float(e @ refs[0]), float(e @ refs[1])
        if abs(s0 - s1) >= 0.1:  # solo si suena CLARAMENTE a uno
            nuevas[li] = 0 if s0 > s1 else 1
            cambios += 1
    print(json.dumps({"duo_refinado": cambios}), file=sys.stderr, flush=True)
    return nuevas


# ------------------------------------------------------------ 2. tono de la voz


def tono(voz16):
    import torchcrepe

    hop = 160  # 10 ms
    x = voz16.unsqueeze(0)
    f0, per = torchcrepe.predict(
        x, 16000, hop, 65, 1000, "full", batch_size=1024, device=DEV, return_periodicity=True, decoder=torchcrepe.decode.viterbi
    )
    f0 = f0[0].cpu().numpy()
    per = per[0].cpu().numpy()
    per = torchcrepe.filter.median(torch.from_numpy(per)[None], 3)[0].numpy()
    midi = 69 + 12 * np.log2(np.maximum(f0, 1) / 440.0)
    # Volumen por cuadro (ventana de 40 ms centrada en cada cuadro del tono). OJO: el detector de tono devuelve
    # un cuadro de más que el audio; antes eso hacía que el volumen quedara fijo en 1 y que cualquier eco casi
    # mudo con tono contara como "voz" (sílabas puestas donde no se canta).
    x_np = voz16.numpy().astype(np.float64)
    pad = np.pad(x_np, (2 * hop, len(midi) * hop + 2 * hop - len(x_np) if len(midi) * hop + 2 * hop > len(x_np) else 0))
    vent = np.lib.stride_tricks.sliding_window_view(pad, 4 * hop)[::hop][: len(midi)]
    rms = np.sqrt((vent**2).mean(axis=1))
    db = 20 * np.log10(rms + 1e-9)
    # voz = con tono Y con volumen de canto: no más de ~25 dB bajo las partes fuertes de la canción
    umbral = max(-48.0, float(np.percentile(db, 95)) - 25.0)
    voiced = (per > 0.45) & (db > umbral)
    if os.environ.get("KARAOKE_FILTRO_VIEJO"):  # solo para pruebas: como era antes (sin filtro de volumen)
        voiced = per > 0.45
    progreso("Detectando notas", 1)
    return midi, voiced, rms, 0.01


# ------------------------------------------------------------ 3. armar notas


def notas_de_silaba(t0, t1, midi, voiced, paso):
    """Nota(s) de una sílaba entre t0 y t1. Si la voz cambia de nota sostenidamente, se divide (melisma)."""
    i0, i1 = int(t0 / paso), max(int(t0 / paso) + 1, int(t1 / paso))
    seg = midi[i0:i1]
    v = voiced[i0:i1]
    if v.sum() < 3:
        return [(t0, t1, None)]
    vals = seg[v]
    # Segmentar por cambios de nota estables (>= 2 semitonos durante >= 120 ms)
    notas = np.round(seg).astype(int)
    partes = []
    inicio = i0
    actual = None
    run_start = None
    for k in range(i1 - i0):
        if not v[k]:
            continue
        n = notas[k]
        if actual is None:
            actual = n
            run_start = k
            continue
        if abs(n - actual) >= 2:
            # ¿es un cambio sostenido?
            ventana = notas[k : k + 12][v[k : k + 12]]
            if len(ventana) >= 8 and abs(np.median(ventana) - actual) >= 2:
                partes.append((inicio, i0 + k))
                inicio = i0 + k
                actual = int(np.median(ventana))
    partes.append((inicio, i1))
    res = []
    for a, b in partes:
        vv = voiced[a:b]
        p = int(round(np.median(midi[a:b][vv]))) if vv.sum() >= 2 else int(round(np.median(vals)))
        res.append((a * paso, b * paso, p))
    # unir partes demasiado cortas (< 90 ms) con la anterior
    limpio = []
    for r in res:
        if limpio and r[1] - r[0] < 0.09:
            limpio[-1] = (limpio[-1][0], r[1], limpio[-1][2])
        else:
            limpio.append(r)
    return limpio


def generar(args):
    progreso("Cargando audio", 0)
    voz16 = cargar(args.voz, 16000)
    duracion = voz16.shape[0] / 16000

    # Letra: líneas -> palabras -> sílabas
    # Números a palabras: "A 150" se canta "A ciento cincuenta" (y el alineador solo entiende letras)
    lineas = [convertir(l.strip()) for l in Path(args.letra).read_text(encoding="utf-8").splitlines() if l.strip()]
    import silabas as _sil

    _sil.usar_idioma(_sil.detectar_idioma(lineas))  # sílabas en el idioma de la letra
    palabras = []  # (linea, palabra_original, norm)
    for li, l in enumerate(lineas):
        for w in l.split():
            n = normalizar(w)
            if n:
                palabras.append((li, w, n))
            elif palabras:  # signo suelto: pegarlo a la palabra anterior
                pl = palabras[-1]
                palabras[-1] = (pl[0], pl[1] + " " + w, pl[2])

    letras, confianza, realinear = alinear(voz16, [p[2] for p in palabras], [p[0] for p in palabras])
    confirmadas = set()  # líneas que quedaron donde la letra con tiempos dice que van
    if args.lrc:
        letras = guiar_con_tiempos(args.lrc, lineas, palabras, letras, realinear, confirmadas)
    if args.asr and Path(args.asr).exists() and not os.environ.get("KARAOKE_SIN_FRASES"):
        try:
            letras = anclar_con_frases(json.loads(Path(args.asr).read_text(encoding="utf-8")), letras, palabras, realinear)
        except Exception as e:  # noqa: BLE001  (si falla, se sigue con lo que había)
            print(json.dumps({"ancladas_por_frase": "error", "detalle": str(e)}), file=sys.stderr, flush=True)
    conf_l = {}
    for (li, w, n), c in zip(palabras, confianza):
        conf_l.setdefault(li, []).append(c)
    conf_l = {li: float(np.mean(v)) for li, v in conf_l.items()}
    conf_med = float(np.median(list(conf_l.values()))) if conf_l else 0
    if args.confianza:
        conf_linea = {}
        for (li, w, n), c in zip(palabras, confianza):
            conf_linea.setdefault(li, []).append(c)
        Path(args.confianza).write_text(json.dumps({str(li): [float(np.mean(v)), float(np.min(v)), lineas[li]] for li, v in conf_linea.items()}, ensure_ascii=False), encoding="utf-8")
    midi, voiced, rms, paso = tono(voz16)
    letras = ajustar_a_la_voz(letras, palabras, realinear, voiced, rms, paso)
    if not os.environ.get("KARAOKE_SIN_FRASES"):
        letras = compactar_lineas(letras, palabras, realinear, voiced, paso, confirmadas)

    # Sílabas con tiempos: el inicio de cada sílaba es el de su primera letra
    sil = []  # dict(line, text, t0, word_start)
    for (li, w, n), spans in zip(palabras, letras):
        partes = silabas(w)
        # mapear cada sílaba a su rango de letras normalizadas
        pos = 0
        for k, parte in enumerate(partes):
            largo = len(normalizar(parte))
            if largo == 0:
                continue
            a = min(pos, len(spans) - 1)
            b = min(pos + largo - 1, len(spans) - 1)
            sil.append({"line": li, "text": parte, "t0": spans[a][0], "t1": spans[b][1], "first": k == 0})
            pos += largo

    # Fin de cada sílaba: hasta la siguiente, recortando cuando la voz se apaga
    for i, s in enumerate(sil):
        nxt = sil[i + 1]["t0"] if i + 1 < len(sil) else s["t1"] + 1.0
        # DENTRO de una frase la sílaba sigue mientras se siga cantando: hasta 8 s (gritos con adornos) y sin
        # cortarse en las micro-pausas sin tono (si la voz vuelve en menos de 0,2 s, sigue); así no quedan huecos.
        # La ÚLTIMA sílaba de la línea, en cambio, se corta como siempre (3 s y en la primera pausa): si no, se
        # alarga por el tramo instrumental y agarra coros/adornos de otra octava (pasó en "Míranos": "telón").
        misma_linea = i + 1 < len(sil) and sil[i + 1]["line"] == s["line"]
        vieja = bool(os.environ.get("KARAOKE_SILABA_VIEJA")) or not misma_linea
        limite = min(nxt, s["t0"] + (3.0 if vieja else 8.0))
        fin = max(s["t1"], s["t0"] + 0.08)
        k = int(fin / paso)
        while vieja and k * paso < limite and k < len(voiced) and voiced[k]:
            k += 1
        while not vieja and k * paso < limite and k < len(voiced):
            if voiced[k]:
                k += 1
                continue
            j = k
            while j < len(voiced) and j * paso < limite and not voiced[j] and (j - k) * paso < 0.2:
                j += 1
            if j < len(voiced) and j * paso < limite and voiced[j]:
                k = j
            else:
                break
        s["t1"] = min(limite - 0.02, max(fin, k * paso))
        if s["t1"] <= s["t0"]:
            s["t1"] = s["t0"] + 0.05

    # ¿Cada línea es cantada o rapeada? En el rap el tono de cada sílaba no se sostiene (como al hablar).
    feats = {}
    for s in sil:
        i0, i1 = int(s["t0"] / paso), max(int(s["t0"] / paso) + 2, int(s["t1"] / paso))
        seg, v = midi[i0:i1], voiced[i0:i1]
        if v.sum() >= 3:
            med = np.median(seg[v])
            estable = float(np.mean(np.abs(seg[v] - med) < 0.7)) * float(v.mean())
        else:
            estable = 0.0
        f = feats.setdefault(s["line"], {"estable": [], "dur": []})
        f["estable"].append(estable)
        f["dur"].append(s["t1"] - s["t0"])
    tipo_linea = {}
    for li, f in feats.items():
        e, d = float(np.mean(f["estable"])), float(np.median(f["dur"]))
        f["e"], f["d"] = e, d
        # Medido con canciones hechas a mano: tono poco estable y sílabas cortas = rap
        # (la rapidez sola no basta: el reguetón/pop con autotune es rápido pero de tono muy estable = cantado)
        tipo_linea[li] = "R" if (e < 0.52 and d < 0.18) or (d < 0.144 and e < 0.6) else ":"
    # Solo es "canción con rap" si una parte importante lo es; si no, todo cantado (evita falsos rap en baladas)
    if args.modo == "canto" or (args.modo == "auto" and sum(t == "R" for t in tipo_linea.values()) < 0.25 * max(1, len(tipo_linea))):
        tipo_linea = {k: ":" for k in tipo_linea}
    elif args.modo == "rap":
        tipo_linea = {k: "R" for k in tipo_linea}
    if args.debug:
        Path(args.debug).write_text(json.dumps({str(k): {"e": v["e"], "d": v["d"]} for k, v in feats.items()}), encoding="utf-8")

    # Notas
    notas = []  # (line, t0, t1, pitch, text)
    ultimo = 60
    for s in sil:
        partes = notas_de_silaba(s["t0"], s["t1"], midi, voiced, paso)
        for j, (a, b, p) in enumerate(partes):
            if p is None:
                p = ultimo
            ultimo = p
            texto = (" " if s["first"] and notas and notas[-1][0] == s["line"] else "") + s["text"] if j == 0 else "~"
            notas.append((s["line"], a, b, p, texto))
            if tipo_linea.get(s["line"]) == "R":
                break  # en rap, una nota por sílaba
    # Líneas imposibles: si quedaron donde casi no hay voz, o apretadas a más de 9,5 sílabas por segundo
    # (el rap más rápido medido llega a ~7,5), es que esa parte de la letra NO se canta ahí
    # (p. ej. frases de la intro que la letra de internet pone al final). Se eliminan en vez de forzarlas.
    eliminadas = set()
    # Si hay transcripción: líneas cuyas palabras no se escuchan cerca de donde quedaron = no se cantan en esta versión
    asr = []
    if args.asr and Path(args.asr).exists():
        asr = json.loads(Path(args.asr).read_text(encoding="utf-8"))
    def palabras_de(t):
        return [w for w in (normalizar(x) for x in t.split()) if len(w) > 2]
    if asr:
        oidas = set(w for s in asr for w in palabras_de(s["text"]))
        de_letra = [w for l in lineas for w in palabras_de(l)]
        cobertura = sum(1 for w in de_letra if w in oidas) / max(1, len(de_letra))
        largo_medio = float(np.median([s["end"] - s["start"] for s in asr]))
        if cobertura < 0.55 or largo_medio > 12:
            print(json.dumps({"transcripcion": "poco confiable, no se usa", "cobertura": round(cobertura, 2), "frase_media_s": round(largo_medio, 1)}), file=sys.stderr, flush=True)
            asr = []
    por_linea = {}
    for (li, t0, t1, p, texto) in notas:
        por_linea.setdefault(li, []).append((t0, t1, texto))
    for li, ns in por_linea.items():
        a, b = ns[0][0], ns[-1][1]
        i0, i1 = int(a / paso), max(int(a / paso) + 1, int(b / paso))
        voz_pct = float(voiced[i0:i1].mean()) if i1 > i0 else 0
        sil = sum(1 for x in ns if x[2].strip() != "~")
        ritmo = sil / max(0.05, b - a)
        poca_confianza = conf_l.get(li, 1) < 0.35 * conf_med
        no_se_escucha = False
        if asr and li not in confirmadas and li not in LINEAS_EN_LRC:
            pals = palabras_de(lineas[li])
            cerca = set(w for s in asr if s["end"] >= a - 4 and s["start"] <= b + 4 for w in palabras_de(s["text"]))
            if len(pals) >= 4:
                encontradas = sum(1 for w in pals if w in cerca or any(len(w) > 4 and (w[:-1] in c or c[:-1] in w) for c in cerca))
                no_se_escucha = encontradas / len(pals) < 0.2
        if (voz_pct < 0.35 and li not in confirmadas) or (sil >= 3 and ritmo > 9.5) or (sil >= 3 and ritmo > 7.5 and poca_confianza) or no_se_escucha:
            eliminadas.add(li)
            print(json.dumps({"elimina": lineas[li], "voz": round(voz_pct, 2), "ritmo": round(ritmo, 1), "conf": round(conf_l.get(li, 0) / max(1e-9, conf_med), 3)}, ensure_ascii=False), file=sys.stderr)
    notas = [n for n in notas if n[0] not in eliminadas]
    dudosas = set()

    # Notas doradas: sílabas completas, largas y con la voz FIRME en una nota (no deslizándose),
    # cerca de 1 de cada 20 sílabas cantadas. Se marca la sílaba entera (con sus "~").
    grupos = []
    for k, n in enumerate(notas):
        if n[4].strip() != "~" or not grupos:
            grupos.append([k])
        else:
            grupos[-1].append(k)
    cand = []
    for g in grupos:
        li = notas[g[0]][0]
        if tipo_linea.get(li) == "R" or li in dudosas:
            continue
        if len({notas[k][3] for k in g}) > 1:
            continue  # la sílaba cambia de nota (adorno): no
        t0, t1, p = notas[g[0]][1], notas[g[-1]][2], notas[g[0]][3]
        # tiene que ser una nota que se SOSTIENE (un momento lucidor), no una sílaba más de un flow rápido
        if t1 - t0 < 0.7:
            continue
        i0, i1 = int(t0 / paso), int(t1 / paso)
        seg, v = midi[i0:i1], voiced[i0:i1]
        if v.sum() < 15:
            continue
        vals = seg[v]
        firme = float(np.mean(np.abs(vals - p) < 0.5)) * float(v.mean())
        rango = float(np.percentile(vals, 90) - np.percentile(vals, 10))
        if firme > 0.5 and rango < 1.8:  # el vibrato de las baladas ondula ~1 semitono
            cand.append(((t1 - t0) * firme, g))
    doradas = set()
    for _, g in sorted(cand, key=lambda x: -x[0])[: max(1, len(grupos) // 20)]:
        doradas.update(g)
    progreso("Armando notas", 1)

    # Tempo: rejilla fina alineada con el ritmo de la canción
    import librosa

    y, sr = librosa.load(str(args.audio), sr=22050, mono=True, duration=min(duracion, 120))
    tempo, beats = librosa.beat.beat_track(y=y, sr=sr)
    tempo = float(np.atleast_1d(tempo)[0]) or 120.0
    bpm = tempo
    while bpm < 250:
        bpm *= 2
    bpm = round(bpm, 2)
    beat_seg = 60.0 / (bpm * 4)
    primer = notas[0][1]
    gap = primer
    if len(beats):
        bt = librosa.frames_to_time(beats, sr=sr)
        cerca = bt[np.argmin(np.abs(bt - primer))]
        gap = cerca - math.ceil((cerca - primer) / beat_seg) * beat_seg if cerca > primer else cerca
        gap = max(0.0, gap)
    a_beat = lambda t: int(round((t - gap) / beat_seg))  # noqa: E731

    # Escribir
    out = []
    h = {
        "TITLE": args.titulo,
        "ARTIST": args.artista,
        "LANGUAGE": {"en": "Inglés"}.get(_sil.IDIOMA, "Español"),
        "YEAR": args.anio,
        "GENRE": args.genero,
        "CREATOR": "Karaoke (generado automáticamente)",
        "MP3": args.mp3,
        "COVER": args.portada,
        "VIDEO": args.video,
        "INSTRUMENTAL": args.instrumental,
        "VOCALS": args.vocals,
        "BPM": f"{bpm:.2f}".replace(".", ","),
        "GAP": str(int(round(gap * 1000))),
    }
    for k, v in h.items():
        if v:
            out.append(f"#{k}:{v}")
    # Dueto (solo si la letra venía marcada con quién canta): P1 = primera voz, P2 = segunda; 2 = ambos
    voces = None
    if args.voces:
        vj = json.loads(Path(args.voces).read_text(encoding="utf-8"))
        voces = vj["voices"]
        out.insert(2, f"#P1:{vj['names'][0]}")
        out.insert(3, f"#P2:{vj['names'][1]}")
    if voces and args.refinar_duo:
        voces = refinar_duo(voces, notas, voz16)
    pistas = [(0, 2), (1, 2)] if voces else [None]
    for pista, quienes in enumerate(pistas):
      if quienes:
          out.append(f"P{pista + 1}")
      prev_line = None
      prev_end = None
      for k, (li, t0, t1, p, texto) in enumerate(notas):
        if quienes and (voces[li] if li < len(voces) else 2) not in quienes:
            continue
        b0 = a_beat(t0)
        largo = max(1, a_beat(t1) - b0)
        if prev_end is not None and b0 < prev_end:
            b0 = prev_end
        if prev_line is not None and li != prev_line:
            out.append(f"- {prev_end + max(0, (b0 - prev_end) // 2) if b0 - prev_end > 4 else prev_end}")
        tipo = tipo_linea.get(li, ":")
        if k in doradas:
            tipo = "*"
        if li in dudosas:
            tipo = "F"
        if tipo == "R":
            tipo = "F"  # rap = opcional (no se evalúa)
        out.append(f"{tipo} {b0} {largo} {p - 60} {texto}")
        prev_line = li
        prev_end = b0 + largo
    out.append("E")
    Path(args.salida).write_text("\n".join(out) + "\n", encoding="utf-8-sig")
    progreso("Listo", 1)
    print(json.dumps({"ok": True, "notas": len(notas), "bpm": bpm, "gap_ms": int(gap * 1000), "eliminadas": [lineas[i] for i in sorted(eliminadas)]}), flush=True)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--audio", required=True)
    ap.add_argument("--voz", required=True)
    ap.add_argument("--letra", required=True)
    ap.add_argument("--salida", required=True)
    ap.add_argument("--titulo", default="Sin título")
    ap.add_argument("--artista", default="Desconocido")
    ap.add_argument("--mp3", default="")
    ap.add_argument("--video", default="")
    ap.add_argument("--portada", default="")
    ap.add_argument("--instrumental", default="")
    ap.add_argument("--vocals", default="")
    ap.add_argument("--anio", default="")
    ap.add_argument("--genero", default="")
    ap.add_argument("--modo", default="auto", choices=["auto", "canto", "rap"])
    ap.add_argument("--debug", default="")
    ap.add_argument("--confianza", default="")
    ap.add_argument("--asr", default="", help="transcripción (JSON) para verificar la letra")
    ap.add_argument("--voces", default="", help="JSON con quién canta cada línea (dueto)")
    ap.add_argument("--refinar-duo", action="store_true", help="revisar con la voz las líneas marcadas 'ambos'")
    ap.add_argument("--lrc", default="", help="letra con tiempos (LRC), como guía")
    generar(ap.parse_args())
