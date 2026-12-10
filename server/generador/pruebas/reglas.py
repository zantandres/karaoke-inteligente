# PROTOTIPO (aparte del generador 2): reglas de "dónde se canta cada línea" para canciones de un cantante.
#   1. Línea en la VOZ PRINCIPAL              -> se ubica ahí, normal.
#   2. Línea solo en los COROS (sin chocar)    -> se ubica sobre la pista de coros, normal.
#   3. Línea que se oye MUY SUAVE              -> opcional (F: se ve, no resta puntos).
#   4. Línea que no se oye en ninguna pista    -> se quita.
#   5. Partes habladas/gritadas sin melodía    -> rap (R: se puntúa el ritmo, no la nota).
# Dos pasadas: primero se ubica todo para decidir; después se ubica solo lo que va en cada pista,
# así las líneas ausentes no empujan a las demás.
# Uso: reglas.py mezcla.mp3 voz_principal.mp3 coros.mp3 letra.txt salida.txt [cabeceras.json]
import difflib
import json
import os
import sys

import numpy as np
import torch

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import v2  # noqa: E402
from silabas import normalizar, silabas  # noqa: E402

mezcla, voz_p, coros, letra, salida = sys.argv[1:6]
cab = json.load(open(sys.argv[6], encoding="utf-8")) if len(sys.argv) > 6 else {"TITLE": "prueba", "ARTIST": "reglas"}
lineas = [l.strip() for l in open(letra, encoding="utf-8").read().splitlines() if l.strip()]
DBG = os.environ.get("KARAOKE_DEBUG")


def transcribir(voz16):
    """Frases oídas con texto y tiempos (para saber en qué pista se canta cada línea)."""
    lib = os.path.join(os.path.dirname(torch.__file__), "lib")
    if os.path.isdir(lib):
        os.add_dll_directory(lib)
    from faster_whisper import WhisperModel

    m = WhisperModel("small", device="cuda", compute_type="float16")
    segs, _ = m.transcribe(voz16.numpy(), language="es", beam_size=5, vad_filter=True, word_timestamps=True)
    pal = []
    for s in segs:
        for w in s.words or []:
            n = normalizar(w.word)
            if n:
                pal.append((w.start, w.end, n, w.probability))
    return pal


def parecido_cerca(linea, palabras_oidas, t0, t1, margen=3.0):
    """Qué tan bien calza el texto de la línea con lo oído cerca de [t0, t1] (0 a 1), y dónde."""
    obj = " ".join(normalizar(w) for w in v2.convertir(linea).split() if normalizar(w))
    n = len(obj.split())
    cerca = [p for p in palabras_oidas if t0 - margen <= p[0] <= t1 + margen]
    mejor = (0.0, None, None)
    for i in range(len(cerca)):
        for L in (n - 1, n, n + 1):
            if L < 1 or i + L > len(cerca):
                continue
            txt = " ".join(p[2] for p in cerca[i:i + L])
            r = difflib.SequenceMatcher(None, obj, txt).ratio()
            if r > mejor[0]:
                mejor = (r, cerca[i][0], cerca[i + L - 1][1])
    return mejor


def buscar_en_todo(linea, palabras_oidas, desde, hasta):
    """Busca la línea en lo oído entre dos momentos (para ubicar una línea de coros)."""
    return parecido_cerca(linea, palabras_oidas, desde, hasta, margen=0.0)


def energia_db(voz16):
    import librosa

    rms = librosa.feature.rms(y=voz16.numpy(), frame_length=640, hop_length=160)[0]
    return 20 * np.log10(rms + 1e-9)


# ---------------------------------------------------------------- pistas
VP, CO = v2.cargar(voz_p), v2.cargar(coros)
oido_p, oido_c = transcribir(VP), transcribir(CO)
db_p, db_c = energia_db(VP), energia_db(CO)
ref_db = float(np.percentile(db_p, 95))  # volumen de las partes fuertes de la voz principal
FUERTE, SUAVE = ref_db - 25, ref_db - 45  # sobre FUERTE se canta claro; entre SUAVE y FUERTE, apenas se oye

# ---------------------------------------------------------------- pasada 1 (repetida): ¿qué líneas canta la voz principal?
# Se ubica todo; las líneas que la transcripción NO oye en la voz principal se sacan y se vuelve a ubicar el
# resto (para que las ausentes no aplasten a las demás), hasta que no quede ninguna así.
oido_p4 = [(a, b, w, p) for a, b, w, p in oido_p]


def evaluar(ids):
    ub = v2.ubicar(VP, [lineas[i] for i in ids], pistas=True, palabras_oidas=oido_p4)
    por = {}
    for k, w, sp in ub:
        if sp:
            por.setdefault(ids[k], []).append(sp)
    res = {}
    for li in ids:
        sps = por.get(li, [])
        if not sps:
            res[li] = (False, None, 0.0)
            continue
        t0, t1 = sps[0][0][0], sps[-1][-1][1]
        i0, i1 = int(t0 * 100), max(int(t0 * 100) + 1, int(t1 * 100))
        act = float(np.mean(db_p[i0:i1] > FUERTE))
        sil = sum(len(silabas(w)) for w in v2.convertir(lineas[li]).split())
        ritmo = sil / max(0.05, t1 - t0)
        r_p, _, _ = parecido_cerca(lineas[li], oido_p, t0, t1)
        ok = act >= 0.4 and ritmo <= 9 and (r_p >= 0.45 or len(lineas[li].split()) <= 2)
        res[li] = (ok, (t0, t1, act, ritmo, r_p), r_p)
    return res


ids = list(range(len(lineas)))
for vuelta in range(4):
    res = evaluar(ids)
    sacar = [li for li in ids if not res[li][0] and res[li][2] < 0.45]
    if DBG:
        print(f"vuelta {vuelta + 1}: se sacan {len(sacar)} líneas no oídas en la voz principal", file=sys.stderr)
    if not sacar:
        break
    ids = [li for li in ids if li not in sacar]
decision = {li: ("principal" if (li in res and res[li][0]) else "?", res[li][1] if li in res else None) for li in range(len(lineas))}

# líneas que no están en la voz principal: ¿coros? ¿suave? ¿nada?
principales = [li for li in decision if decision[li][0] == "principal"]
for li, l in enumerate(lineas):
    if decision[li][0] != "?":
        continue
    # ventana: entre la línea principal anterior y la siguiente
    prev = max((p for p in principales if p < li), default=None)
    nxt = min((p for p in principales if p > li), default=None)
    desde = decision[prev][1][1] - 0.1 if prev is not None else 0.0
    hasta = decision[nxt][1][0] + 0.1 if nxt is not None else len(db_p) / 100
    i0, i1 = int(desde * 100), max(int(desde * 100) + 1, int(hasta * 100))
    r_c, a_c, b_c = buscar_en_todo(l, oido_c, desde, hasta)
    coro_fuerte = db_c[i0:i1] > FUERTE
    if r_c >= 0.5:
        decision[li] = ("coros", (a_c, b_c, r_c))
        continue
    if coro_fuerte.mean() >= 0.3 and np.mean(db_p[i0:i1] > FUERTE) < 0.5:
        # el coro suena fuerte donde la voz principal no: la línea es del coro (aunque no se entienda)
        f = np.where(coro_fuerte)[0]
        decision[li] = ("coros", (desde + f[0] / 100, desde + (f[-1] + 1) / 100, 0.0))
        continue
    # ¿se oye aunque sea suave en alguna pista dentro de su ventana?
    suave = max(float(np.mean(db_p[i0:i1] > SUAVE)), float(np.mean(db_c[i0:i1] > SUAVE)))
    decision[li] = ("opcional", (desde, hasta, suave)) if suave >= 0.15 else ("quitar", (desde, hasta, suave))

if DBG:
    for li, l in enumerate(lineas):
        print(f"{li:2d} {decision[li][0]:9s} {l[:50]}", file=sys.stderr)

# ---------------------------------------------------------------- pasada 2: ubicar cada grupo en su pista
notas = []  # (línea, inicio, fin, midi, texto, tipo)
midi_p, voz_p_arr, paso = v2.melodia(VP)
idx_p = [li for li in range(len(lineas)) if decision[li][0] == "principal"]
ub2 = v2.ubicar(VP, [lineas[li] for li in idx_p], pistas=True, palabras_oidas=[(a, b, w, p) for a, b, w, p in oido_p])
sils = [(t, a, b, pr, idx_p[li]) for t, a, b, pr, li in v2.silabas_con_tiempo(ub2)]
for n in v2.armar_notas(sils, midi_p, voz_p_arr, paso):
    notas.append(n + (":",))


MEL = {}


def melodia_de(voz_entera, clave):
    if clave not in MEL:
        MEL[clave] = v2.melodia(voz_entera)
    return MEL[clave]


def ubicar_bloque(voz_entera, clave, ids, a, b):
    """Ubica VARIAS líneas seguidas juntas (en orden) dentro de [a, b] de una pista, con sus notas."""
    a, b = max(0.0, a - 0.2), b + 0.3
    clip = voz_entera[int(a * 16000):int(b * 16000)]
    if len(clip) < 1600:
        return []
    u = v2.ubicar(clip, [lineas[i] for i in ids], pistas=True, palabras_oidas=[])
    s = [(t, x + a, y + a, pr, ids[k]) for t, x, y, pr, k in v2.silabas_con_tiempo(u)]
    m, v, ps = melodia_de(voz_entera, clave)
    return v2.armar_notas(s, m, v, ps)


# grupos de líneas seguidas que no son de la voz principal (comparten el mismo hueco entre principales):
# se ubican JUNTAS y en orden, así no pueden quedar unas encima de otras
grupos, actual = [], []
for li in range(len(lineas)):
    if decision[li][0] in ("coros", "opcional"):
        actual.append(li)
    else:
        if actual:
            grupos.append(actual)
        actual = []
if actual:
    grupos.append(actual)
for g in grupos:
    prev = max((p for p in principales if p < g[0]), default=None)
    nxt = min((p for p in principales if p > g[-1]), default=None)
    desde = decision[prev][1][1] - 0.1 if prev is not None else 0.0
    hasta = decision[nxt][1][0] + 0.1 if nxt is not None else len(db_p) / 100
    i0, i1 = int(desde * 100), max(int(desde * 100) + 1, int(hasta * 100))
    hay_coro = any(decision[li][0] == "coros" for li in g)
    usar_coro = hay_coro or np.mean(db_c[i0:i1]) > np.mean(db_p[i0:i1])
    tipos = {li: (":" if decision[li][0] == "coros" else "F") for li in g}
    for n in ubicar_bloque(CO if usar_coro else VP, "c" if usar_coro else "p", g, desde, hasta):
        notas.append(n + (tipos[n[0]],))

# Prioridad de la voz principal: una línea de coros/opcional que quede ENCIMA de la voz principal se saca
tramos_p = [(n[1], n[2]) for n in notas if decision[n[0]][0] == "principal"]
sacadas = set()
for li in set(n[0] for n in notas if decision[n[0]][0] != "principal"):
    ns = [n for n in notas if n[0] == li]
    a, z = min(n[1] for n in ns), max(n[2] for n in ns)
    encima = sum(max(0.0, min(z, y) - max(a, x)) for x, y in tramos_p)
    if encima > 0.1:  # cualquier choque real con la voz principal: manda la principal
        sacadas.add(li)
notas = [n for n in notas if n[0] not in sacadas]
if DBG and sacadas:
    print("se sacan por quedar encima de la voz principal:", [lineas[i][:30] for i in sorted(sacadas)], file=sys.stderr)

# ---------------------------------------------------------------- partes habladas/gritadas: rap
notas.sort(key=lambda n: (n[1], n[0]))
for li in set(n[0] for n in notas):
    ns = [n for n in notas if n[0] == li and n[5] == ":"]
    if not ns:
        continue
    t0, t1 = ns[0][1], ns[-1][2]
    i0, i1 = int(t0 / paso), max(int(t0 / paso) + 1, int(t1 / paso))
    con_tono = float(voz_p_arr[i0:i1].mean()) if i1 > i0 else 0
    con_volumen = float(np.mean(db_p[int(t0 * 100):int(t1 * 100)] > FUERTE)) if t1 > t0 else 0
    if decision[li][0] == "principal" and con_volumen >= 0.5 and con_tono < 0.35:
        notas = [(n[0], n[1], n[2], n[3], n[4], "R") if n[0] == li else n for n in notas]
        if DBG:
            print(f"rap: {lineas[li][:40]} (tono {con_tono:.2f}, volumen {con_volumen:.2f})", file=sys.stderr)

# ---------------------------------------------------------------- escribir (con tipos)
notas.sort(key=lambda n: (n[1], n[0]))
ms = 60000 / (600.0 * 4)
gap = int(round(notas[0][1] * 1000))
B = lambda t: int(round((t * 1000 - gap) / ms))  # noqa: E731
out = [f"#{k}:{v}" for k, v in cab.items() if v not in (None, "")] + ["#BPM:600,0", f"#GAP:{gap}"]
prev_li, prev_fin = None, None
for li, a, z, p, txt, tipo in notas:
    b0 = max(B(a), prev_fin or 0)
    largo = max(1, B(z) - b0)
    if prev_li is not None and li != prev_li:
        out.append(f"- {prev_fin}")
    out.append(f"{tipo} {b0} {largo} {p - 60} {txt}")
    prev_li, prev_fin = li, b0 + largo
out.append("E")
open(salida, "w", encoding="utf-8").write("﻿" + "\n".join(out) + "\n")
cuenta = {}
for li in range(len(lineas)):
    cuenta[decision[li][0]] = cuenta.get(decision[li][0], 0) + 1
print(json.dumps({"ok": True, "lineas": cuenta, "notas": len(notas)}, ensure_ascii=False))
