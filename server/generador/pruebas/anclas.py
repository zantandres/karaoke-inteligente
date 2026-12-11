# PROTOTIPO: anclas de la transcripción (voz principal Y coros) y ubicación de la letra por tramos entre anclas.
#   A. Cada línea que se entiende claramente en alguna pista queda anclada donde MEJOR se entiende
#      (respetando el orden de la letra: así un coro repetido no se cruza con otro).
#   C. En un tramo anclado desde los coros (o donde la voz principal casi no suena y los coros sí),
#      se ubica sobre voz principal + coros juntas: es la cantante que el separador partió en dos.
#   B. Control: una línea que quedó lejos de donde la transcripción la entendió claramente -> alerta.
import difflib
import os
import sys

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import v2  # noqa: E402
from silabas import normalizar, silabas  # noqa: E402

UMBRAL = 0.7          # desde cuánto parecido una frase oída sirve de ancla
MIN_PALABRAS = 3      # frases muy cortas ("I wonder") se repiten demasiado para anclar
SEG_SILABA = 0.12     # lo mínimo que puede durar una sílaba (para que lo que va entre anclas quepa)


def _texto(linea):
    return [normalizar(w) for w in v2.convertir(linea).split() if normalizar(w)]


def candidatos(linea, oidas, pista):
    """Lugares donde la línea se entiende (parecido >= UMBRAL), el mejor de cada zona."""
    obj = " ".join(_texto(linea))
    n = len(obj.split())
    if n < MIN_PALABRAS:
        return []
    todos = []
    for i in range(len(oidas)):
        for L in (n - 1, n, n + 1):
            if L < 2 or i + L > len(oidas):
                continue
            r = difflib.SequenceMatcher(None, obj, " ".join(p[2] for p in oidas[i:i + L])).ratio()
            if r >= UMBRAL:
                todos.append((r, oidas[i][0], oidas[i + L - 1][1], pista))
    todos.sort(reverse=True)
    elegidos = []
    for c in todos:  # el MEJOR de cada zona: si cerca se entiende mejor, ese es el lugar real
        if all(c[2] < e[1] - 1.0 or c[1] > e[2] + 1.0 for e in elegidos):
            elegidos.append(c)
    return elegidos


def elegir_anclas(lineas, ids, oido_p, oido_c):
    """Anclas en orden (la que más se entiende en total), con espacio para las líneas entre ellas."""
    cands = {li: candidatos(lineas[li], oido_p, "p") + candidatos(lineas[li], oido_c, "c") for li in ids}
    sil = {li: sum(len(silabas(w)) for w in v2.convertir(lineas[li]).split()) for li in ids}
    pos = {li: k for k, li in enumerate(ids)}
    estados = [(li, c) for li in ids for c in cands[li]]
    # programación dinámica: mejor suma de parecidos con tiempos crecientes y que quepa lo de entre medio
    mejor, desde = {}, {}
    for k, (li, c) in enumerate(estados):
        entre = sum(sil[x] for x in ids[:pos[li]])
        if c[1] >= entre * SEG_SILABA:
            mejor[k], desde[k] = c[0], None
        for j in range(k):
            lj, cj = estados[j]
            if j not in mejor or pos[lj] >= pos[li]:
                continue
            entre = sum(sil[x] for x in ids[pos[lj] + 1:pos[li]])
            if c[1] >= cj[2] - 0.2 and c[1] - cj[2] >= entre * SEG_SILABA:
                v = mejor[j] + c[0]
                if v > mejor.get(k, -1):
                    mejor[k], desde[k] = v, j
    if not mejor:
        return {}, cands
    k = max(mejor, key=mejor.get)
    anclas = {}
    while k is not None:
        li, c = estados[k]
        anclas[li] = c
        k = desde[k]
    return anclas, cands


def _act(db, a, b, umbral):
    i0, i1 = int(a * 100), max(int(a * 100) + 1, int(b * 100))
    return float(np.mean(db[i0:i1] > umbral)) if i1 <= len(db) else 0.0


def ubicar_anclado(VP, CO, lineas, ids, oido_p, oido_c, db_p, db_c, fuerte, log=lambda *a: None):
    """Como v2.ubicar(VP, [lineas[i] for i in ids]) pero por tramos entre anclas.
    Devuelve (resultado como v2.ubicar con índices locales a ids, anclas)."""
    anclas, _ = elegir_anclas(lineas, ids, oido_p, oido_c)
    total = len(VP) / 16000
    n = min(len(VP), len(CO))
    AMBAS = VP[:n] + CO[:n]
    # tramos: cada línea anclada es un tramo; las no ancladas entre dos anclas comparten el hueco
    tramos, actual = [], []
    for li in ids:
        if li in anclas:
            if actual:
                tramos.append(("libre", actual))
                actual = []
            tramos.append(("ancla", [li]))
        else:
            actual.append(li)
    if actual:
        tramos.append(("libre", actual))
    # límites de tiempo de cada tramo
    lim = []
    for k, (tipo, ls) in enumerate(tramos):
        if tipo == "ancla":
            c = anclas[ls[0]]
            a, b = c[1] - 0.4, c[2] + 0.5
        else:
            a = anclas[tramos[k - 1][1][0]][2] + 0.5 if k > 0 else 0.0
            b = anclas[tramos[k + 1][1][0]][1] - 0.4 if k + 1 < len(tramos) else total
        lim.append([a, b])
    # que no se pisen: un tramo empieza donde termina el anterior
    for k in range(1, len(lim)):
        if lim[k][0] < lim[k - 1][1]:
            medio = (lim[k][0] + lim[k - 1][1]) / 2
            lim[k - 1][1] = lim[k][0] = medio
    pos = {li: k for k, li in enumerate(ids)}
    salida = []
    for (tipo, ls), (a, b) in zip(tramos, lim):
        a, b = max(0.0, a), min(total, b)
        if b - a < 0.3:
            continue
        # C: anclada desde los coros, o la voz principal casi no suena y los coros sí -> las dos juntas
        desde_coros = tipo == "ancla" and anclas[ls[0]][3] == "c"
        debil = _act(db_p, a, b, fuerte) < 0.3 and _act(db_c, a, b, fuerte) >= 0.3
        voz = AMBAS if (desde_coros or debil) else VP
        clip = voz[int(a * 16000):int(b * 16000)]
        oidas = [(x - a, y - a, w, p) for x, y, w, p in (oido_c if voz is AMBAS else oido_p) if a <= x < b]
        u = v2.ubicar(clip, [lineas[i] for i in ls], pistas=True, palabras_oidas=oidas)
        for k, w, sp in u:
            salida.append((pos[ls[k]], w, [(x + a, y + a) for x, y in sp]))
        if voz is AMBAS:
            log(f"  tramo {a:.1f}-{b:.1f} con voz principal + coros: {lineas[ls[0]][:30]}")
    log(f"anclas: {len(anclas)} de {len(ids)} líneas")
    return salida, anclas


def control(lineas, notas, oido_p, oido_c, umbral=0.85, lejos=2.0, cerca=6.0):
    """B: líneas que quedaron lejos (> lejos s) de TODOS los lugares donde se entienden muy claro."""
    alertas = []
    for li in sorted(set(n[0] for n in notas)):
        ns = [n for n in notas if n[0] == li]
        t0 = min(n[1] for n in ns)
        cs = [c for c in candidatos(lineas[li], oido_p, "p") + candidatos(lineas[li], oido_c, "c") if c[0] >= umbral]
        cs = [c for c in cs if abs(c[1] - t0) <= cerca]  # solo cerca: los coros repetidos lejos no cuentan
        if cs and min(abs(c[1] - t0) for c in cs) > lejos:
            c = min(cs, key=lambda c: abs(c[1] - t0))
            alertas.append({"t": round(t0, 2), "linea": lineas[li], "motivo": f"se entiende en {c[1]:.1f} s y quedó en {t0:.1f} s"})
    return alertas


def alarmas_forma(lineas, notas, max_silaba=6.0, max_ritmo=9.0):
    """D: solo avisos (no cambian nada): sílabas larguísimas o líneas demasiado apretadas."""
    alertas = []
    for li in sorted(set(n[0] for n in notas)):
        ns = sorted((n for n in notas if n[0] == li), key=lambda n: n[1])
        t0, t1 = ns[0][1], ns[-1][2]
        sil = sum(len(silabas(w)) for w in v2.convertir(lineas[li]).split())
        largas = [n for n in ns if n[2] - n[1] > max_silaba]
        if largas:
            alertas.append({"t": round(t0, 2), "linea": lineas[li], "motivo": f"una sílaba dura {largas[0][2] - largas[0][1]:.1f} s"})
        elif t1 > t0 and sil / (t1 - t0) > max_ritmo:
            alertas.append({"t": round(t0, 2), "linea": lineas[li], "motivo": f"muy apretada ({sil / (t1 - t0):.0f} sílabas por segundo)"})
    return alertas


def transcribir_trozos(voz16, trozo=30.0, paso=25.0):
    """Transcripción por trozos de 30 s, sin filtro de voz y sin arrastrar contexto: entera de una vez se
    'salta' partes (Glum: no oía nada entre 103 y 110 s). De cada trozo se usa solo su parte central."""
    import torch

    lib = os.path.join(os.path.dirname(torch.__file__), "lib")
    if os.path.isdir(lib):
        os.add_dll_directory(lib)
    from faster_whisper import WhisperModel

    import silabas as _s

    m = WhisperModel("small", device="cuda" if v2.DEV == "cuda" else "cpu", compute_type="float16" if v2.DEV == "cuda" else "int8")
    y = voz16.numpy()
    n = len(y) / 16000
    borde = (trozo - paso) / 2
    out, t = [], 0.0
    while t < n:
        segs, _ = m.transcribe(y[int(t * 16000):int((t + trozo) * 16000)], language=_s.IDIOMA, beam_size=5,
                               vad_filter=False, condition_on_previous_text=False, word_timestamps=True)
        for s in segs:
            for w in s.words or []:
                a = w.start + t
                if (t == 0 or a >= t + borde) and (a < t + trozo - borde or t + paso >= n):
                    nw = normalizar(w.word)
                    if nw:
                        out.append((a, w.end + t, nw, w.probability))
        t += paso
    return sorted(out)
