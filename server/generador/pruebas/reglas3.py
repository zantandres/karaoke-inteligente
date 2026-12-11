# Reglas de "dónde se canta cada línea" (canciones de un cantante), usadas por el generador 2.
#   1. Línea en la VOZ PRINCIPAL              -> se ubica ahí, normal.
#   2. Línea solo en los COROS (sin chocar)    -> se ubica sobre la pista de coros, normal.
#   3. Línea que se oye MUY SUAVE              -> opcional (F: se ve, no resta puntos).
#   4. Línea que no se oye en ninguna pista    -> se quita.
#   5. Coros/opcionales que chocan con la voz principal -> manda la principal (se sacan).
#   6. Partes habladas/gritadas sin melodía    -> rap (R: se puntúa el ritmo, no la nota).
#   7. Vocalizaciones (woh, oh, yeah, eh) no se exigen en la transcripción (nunca las escribe).
#   8. Coro detectado solo por volumen: exige tono de voz en la pista de coros.
# Lo que una regla saca se devuelve aparte (ocultas) para guardarlo invisible.
# Probado primero aparte (pruebas/reglas.py) con "Objeción denegada" (31 minutos) y aprobado por el usuario.
import difflib
import os
import re
import sys


import numpy as np

import v2
import anclas as _anc
from silabas import normalizar, silabas


def _parecido_cerca(linea, palabras_oidas, t0, t1, margen=3.0):
    """Qué tan bien calza el texto de la línea con lo oído cerca de [t0, t1] (0 a 1), y dónde."""
    obj = " ".join(normalizar(w) for w in v2.convertir(linea).split() if normalizar(w))
    n = len(obj.split())
    cerca = [p for p in palabras_oidas if t0 - margen <= p[0] <= t1 + margen]
    mejor = (0.0, None, None)
    for i in range(len(cerca)):
        for L in (n - 1, n, n + 1):
            if L < 1 or i + L > len(cerca):
                continue
            r = difflib.SequenceMatcher(None, obj, " ".join(p[2] for p in cerca[i:i + L])).ratio()
            if r > mejor[0]:
                mejor = (r, cerca[i][0], cerca[i + L - 1][1])
    return mejor


VOCAL = re.compile(r"^(w?o+h?|u+h?|a+h?|e+h?|ey|yeah|ye+|mm+|na+|la+|ah+|uo+)$")


def es_vocalizacion(linea):
    """"Woh-oh-oh", "Oh-oh, eh", "Yeah": la transcripción nunca las escribe, no se le exigen."""
    ws = [w for w in re.split(r"[\s\-,.!¡?¿']+", linea.lower()) if w]
    return bool(ws) and all(VOCAL.match(w) for w in ws)


def _energia_db(voz16):
    import librosa

    rms = librosa.feature.rms(y=voz16.numpy(), frame_length=640, hop_length=160)[0]
    return 20 * np.log10(rms + 1e-9)


def ubicar_con_reglas(VP, CO, lineas, oido_p, oido_c, dbg=False):
    """VP/CO: voz principal y coros (16 kHz). oido_*: palabras oídas (inicio, fin, palabra, prob).
    Devuelve (notas, decisiones): notas = [(línea, inicio, fin, midi, texto, tipo)]."""
    log = (lambda *a: print(*a, file=sys.stderr)) if dbg else (lambda *a: None)
    db_p, db_c = _energia_db(VP), _energia_db(CO)
    ref_db = float(np.percentile(db_p, 95))  # volumen de las partes fuertes de la voz principal
    FUERTE, SUAVE = ref_db - 25, ref_db - 45  # sobre FUERTE se canta claro; entre SUAVE y FUERTE, apenas se oye

    # ---- pasada 1 (repetida): ¿qué líneas canta la voz principal? Las que la transcripción NO oye en la voz
    # principal se sacan y se vuelve a ubicar el resto (para que no aplasten a las demás).
    def evaluar(ids):
        ub, anc = _anc.ubicar_anclado(VP, CO, lineas, ids, oido_p, oido_c, db_p, db_c, FUERTE, log)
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
            # C: la voz de una línea anclada puede estar repartida entre las dos pistas (el separador la partió)
            m_ = min(len(db_p), len(db_c))
            db_l = np.maximum(db_p[:m_], db_c[:m_]) if li in anc else db_p  # anclada: se entiende ahí, cuentan las dos pistas
            act = float(np.mean(db_l[i0:i1] > FUERTE))
            sil = sum(len(silabas(w)) for w in v2.convertir(lineas[li]).split())
            ritmo = sil / max(0.05, t1 - t0)
            r_p, _, _ = _parecido_cerca(lineas[li], oido_p, t0, t1)
            ok = act >= 0.4 and ritmo <= 9 and (li in anc or r_p >= 0.45 or len(lineas[li].split()) <= 2 or es_vocalizacion(lineas[li]))  # anclada = ya se sabe que se canta ahí
            res[li] = (ok, (t0, t1, act, ritmo, r_p), r_p)
        return res

    ids = list(range(len(lineas)))
    for vuelta in range(4):
        res = evaluar(ids)
        sacar = [li for li in ids if not res[li][0] and (res[li][2] < 0.45 or es_vocalizacion(lineas[li]))]
        log(f"vuelta {vuelta + 1}: se sacan {len(sacar)} líneas no oídas en la voz principal")
        if not sacar:
            break
        ids = [li for li in ids if li not in sacar]
    decision = {li: ("principal" if (li in res and res[li][0]) else "?", res[li][1] if li in res else None) for li in range(len(lineas))}

    # ---- líneas que no están en la voz principal: ¿coros? ¿suave? ¿nada?
    principales = [li for li in decision if decision[li][0] == "principal"]

    def ventana(li_a, li_b):
        prev = max((p for p in principales if p < li_a), default=None)
        nxt = min((p for p in principales if p > li_b), default=None)
        desde = decision[prev][1][1] - 0.1 if prev is not None else 0.0
        hasta = decision[nxt][1][0] + 0.1 if nxt is not None else len(db_p) / 100
        return desde, hasta

    _tono_c = {}

    def tono_coros(a, b):
        """Fracción del tramo en que la pista de coros tiene tono de voz (y no solo ruido o restos de música)."""
        if "m" not in _tono_c:
            _tono_c["m"] = v2.melodia(CO)
        _, vz, ps = _tono_c["m"]
        i0, i1 = int(a / ps), max(int(a / ps) + 1, int(b / ps))
        return float(vz[i0:i1].mean()) if i1 <= len(vz) else 0.0

    for li, l in enumerate(lineas):
        if decision[li][0] != "?":
            continue
        desde, hasta = ventana(li, li)
        i0, i1 = int(desde * 100), max(int(desde * 100) + 1, int(hasta * 100))
        r_c, a_c, b_c = _parecido_cerca(l, oido_c, desde, hasta, margen=0.0)
        coro_fuerte = db_c[i0:i1] > FUERTE
        if r_c >= 0.5:
            decision[li] = ("coros", (a_c, b_c, r_c))
        elif coro_fuerte.mean() >= 0.3 and np.mean(db_p[i0:i1] > FUERTE) < 0.5 and tono_coros(desde, hasta) >= 0.3:
            # el coro suena fuerte y con tono de voz donde la voz principal no: es del coro (aunque no se entienda)
            f = np.where(coro_fuerte)[0]
            decision[li] = ("coros", (desde + f[0] / 100, desde + (f[-1] + 1) / 100, 0.0))
        else:
            suave = max(float(np.mean(db_p[i0:i1] > SUAVE)), float(np.mean(db_c[i0:i1] > SUAVE)))
            decision[li] = ("opcional", (desde, hasta, suave)) if suave >= 0.15 else ("quitar", (desde, hasta, suave))
    for li, l in enumerate(lineas):
        log(f"{li:2d} {decision[li][0]:9s} {l[:50]}")

    # ---- pasada 2: ubicar cada grupo en su pista
    notas = []
    debiles = set()

    def _act(db, a, b):
        i0, i1 = int(a * 100), max(int(a * 100) + 1, int(b * 100))
        return float(np.mean(db[i0:i1] > FUERTE)) if i1 <= len(db) else 0.0

    midi_p, voz_p_arr, paso = v2.melodia(VP)
    idx_p = [li for li in range(len(lineas)) if decision[li][0] == "principal"]
    if idx_p:
        ub2, _ = _anc.ubicar_anclado(VP, CO, lineas, idx_p, oido_p, oido_c, db_p, db_c, FUERTE, log)
        sils = [(t, a, b, pr, idx_p[li]) for t, a, b, pr, li in v2.silabas_con_tiempo(ub2)]
        # C: en las líneas donde la voz principal casi no suena (el separador la dejó en los coros),
        # el tono sale de los coros; en el resto, solo de la voz principal (sin ecos)
        midi_c, voz_c_arr, _ = v2.melodia(CO)
        m_ = min(len(midi_p), len(midi_c))
        midi_u, voz_u = midi_p.copy(), voz_p_arr.copy()
        for li in idx_p:
            ts = [(a, b) for t, a, b, pr, l2 in sils if l2 == li]
            if not ts:
                continue
            t0, t1 = ts[0][0], ts[-1][1]
            if _act(db_p, t0, t1) < 0.4 and _act(db_c, t0, t1) >= 0.4:
                i0, i1 = int(t0 / paso), min(m_, int(t1 / paso) + 30)
                midi_u[i0:i1], voz_u[i0:i1] = midi_c[i0:i1], voz_c_arr[i0:i1]
                debiles.add(li)
                log(f"tono desde los coros: {lineas[li][:40]}")
        notas += [n + (":",) for n in v2.armar_notas(sils, midi_u, voz_u, paso)]

    mel = {}

    def bloque(voz, clave, ids_b, a, b):
        """Varias líneas seguidas, juntas y en orden, dentro de [a, b] de una pista (no se pisan entre ellas)."""
        a, b = max(0.0, a - 0.2), b + 0.3
        clip = voz[int(a * 16000):int(b * 16000)]
        if len(clip) < 1600:
            return []
        u = v2.ubicar(clip, [lineas[i] for i in ids_b], pistas=True, palabras_oidas=[])
        s = [(t, x + a, y + a, pr, ids_b[k]) for t, x, y, pr, k in v2.silabas_con_tiempo(u)]
        if clave not in mel:
            mel[clave] = v2.melodia(voz)
        return v2.armar_notas(s, *mel[clave])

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
        desde, hasta = ventana(g[0], g[-1])
        i0, i1 = int(desde * 100), max(int(desde * 100) + 1, int(hasta * 100))
        usar_coro = any(decision[li][0] == "coros" for li in g) or np.mean(db_c[i0:i1]) > np.mean(db_p[i0:i1])
        tipos = {li: (":" if decision[li][0] == "coros" else "F") for li in g}
        for n in bloque(CO if usar_coro else VP, "c" if usar_coro else "p", g, desde, hasta):
            notas.append(n + (tipos[n[0]],))

    # ---- prioridad de la voz principal: lo que quede encima de ella se saca
    tramos_p = [(n[1], n[2]) for n in notas if decision[n[0]][0] == "principal"]
    sacadas = set()
    for li in set(n[0] for n in notas if decision[n[0]][0] != "principal"):
        ns = [n for n in notas if n[0] == li]
        a, z = min(n[1] for n in ns), max(n[2] for n in ns)
        if sum(max(0.0, min(z, y) - max(a, x)) for x, y in tramos_p) > 0.1:
            sacadas.add(li)
    ocultas = [n for n in notas if n[0] in sacadas]
    notas = [n for n in notas if n[0] not in sacadas]
    for li in sacadas:
        decision[li] = ("chocaba", decision[li][1])
    if sacadas:
        log("se sacan por quedar encima de la voz principal:", [lineas[i][:30] for i in sorted(sacadas)])

    # ---- partes habladas/gritadas sin melodía: rap
    notas.sort(key=lambda n: (n[1], n[0]))
    for li in set(n[0] for n in notas):
        ns = [n for n in notas if n[0] == li and n[5] == ":"]
        if not ns or decision[li][0] != "principal" or li in debiles:  # cantada en los coros: no es rap
            continue
        t0, t1 = ns[0][1], ns[-1][2]
        i0, i1 = int(t0 / paso), max(int(t0 / paso) + 1, int(t1 / paso))
        con_tono = float(voz_p_arr[i0:i1].mean()) if i1 > i0 else 0
        if idx_p and i1 <= len(voz_c_arr):  # si los coros cantan con tono ahí, tampoco es rap
            con_tono = max(con_tono, float(voz_c_arr[i0:i1].mean()) if i1 > i0 else 0)
        con_volumen = float(np.mean(db_p[int(t0 * 100):int(t1 * 100)] > FUERTE)) if t1 > t0 else 0
        if con_volumen >= 0.5 and con_tono < 0.35:
            notas = [(n[0], n[1], n[2], n[3], n[4], "R") if n[0] == li else n for n in notas]
            log(f"rap: {lineas[li][:40]} (tono {con_tono:.2f}, volumen {con_volumen:.2f})")
    notas.sort(key=lambda n: (n[1], n[0]))
    cuenta = {}
    for li in range(len(lineas)):
        cuenta[decision[li][0]] = cuenta.get(decision[li][0], 0) + 1
    return notas, cuenta, decision, ocultas
