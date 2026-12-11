# PROTOTIPO: inicios por la curva de voz (lo que el usuario ve en el editor).
# Regla: una palabra nueva empieza donde ARRANCA un trozo de curva (después de un silencio) o donde hay un
# CORTE DE VOLUMEN (consonante: la "D" de "Do"). Un cambio de tono sin corte es la misma sílaba que sigue
# ("wondeeeer"). La transcripción solo confirma cuál de esos arranques es el comienzo de la línea.
import difflib
import os
import sys

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import silabas as S  # noqa: E402
import v2  # noqa: E402
from silabas import normalizar  # noqa: E402

PASO = 0.01
CONSONANTE = 0.15


def arranques(voz, db, min_silencio=0.06, caida=6.0, ancho=0.15):
    """Momentos (s) donde puede empezar una palabra: la curva arranca tras un silencio, o el volumen cae y sube."""
    out = []
    off = 0
    for j in range(1, len(voz)):
        if not voz[j]:
            off += 1
            continue
        if not voz[j - 1] and off * PASO >= min_silencio:
            out.append(j * PASO)
        off = 0
    w = int(ancho / PASO)
    for j in range(w, len(db) - w):
        if not voz[j - 2:j + 3].any():
            continue
        seg = db[j - 5:j + 6]
        if db[j] > seg.min():
            continue  # mínimo local (±0,05 s)
        if db[j] <= min(db[j - w:j].max(), db[j:j + w].max()) - caida:
            out.append((j + 2) * PASO)  # la palabra empieza al salir del corte
    return sorted(set(round(x, 2) for x in out))


def _parecido_inicio(texto, oidas, n=3):
    ws = [normalizar(w) for w in v2.convertir(texto).split() if normalizar(w)]
    oi = " ".join([normalizar(w) for w in oidas if normalizar(w)][:n])
    if not ws or not oi:
        return 0.0
    sim = lambda k: difflib.SequenceMatcher(None, " ".join(ws[k:k + n]), oi).ratio()  # noqa: E731
    r0 = sim(0)
    return r0 if r0 >= max((sim(k) for k in range(1, len(ws))), default=0) else 0.0


def _palabras(ln):
    """Agrupa las notas de una línea por palabra: [[índices de notas]] (palabra nueva = texto con espacio al inicio)."""
    out = []
    for i, x in enumerate(ln):
        if i == 0 or (x[4].startswith(" ") and x[4].strip() != "~"):
            out.append([i])
        else:
            out[-1].append(i)
    return out


def ajustar(lineas, textos, AMBAS, voz_u, midi_u, db_u, wm, desde=0.0, hasta=1e9, log=print):
    ons = np.array(arranques(voz_u, db_u))
    nuevas = [list(l) for l in lineas]
    for k, ln in enumerate(lineas):
        a, b = ln[0][1], ln[-1][2]
        if not (desde <= a <= hasta) or all(x[0] == "F" for x in ln):
            continue
        lo = max((nuevas[k - 1][0][1] + 0.3) if k > 0 else 0.0, a - 2.0)
        hi = min(a + 2.0, lineas[k + 1][0][1] - 0.3 if k + 1 < len(lineas) else a + 2.0)
        cands = [c for c in ons if lo <= c <= hi]
        # 1) inicio de la línea: el ÚLTIMO arranque donde todavía se oye completo el comienzo de la línea
        vistos = []
        for c in cands:
            # la consonante suena ANTES de que arranque la curva (que marca la vocal): se escucha desde 0,15 s antes
            clip = AMBAS[int((c - CONSONANTE) * 16000):int((c + 2.5) * 16000)].numpy()
            if len(clip) < 3200:
                continue
            segs, _ = wm.transcribe(clip, language=S.IDIOMA, beam_size=3, vad_filter=False, condition_on_previous_text=False)
            oido = " ".join(s.text for s in segs).split()
            vistos.append((c, _parecido_inicio(textos[k], oido), " ".join(oido[:4])))
        buenos = [v for v in vistos if v[1] >= 0.5]
        if not buenos:
            log(f"  {a:6.1f}  sin arranque confirmado  {textos[k][:35]}")
            continue
        top = max(v[1] for v in buenos)
        c0, r, oido = max((v for v in buenos if v[1] >= top - 0.05), key=lambda v: v[0])
        primera = normalizar(textos[k].split()[0]) if textos[k].split() else ""
        c0 = round(c0 - (0.1 if primera[:1] not in "aeiou" else 0.03), 2)  # la nota empieza con la consonante
        # 2) cambio mínimo: solo se corrige lo que estaba mal
        if abs(c0 - a) < 0.15 or (abs(c0 - a) < 0.4 and r < 0.9):
            continue  # ya estaba bien (o el cambio es chico y no está claramente confirmado): no se toca
        d = c0 - a
        if d < 0:
            # toda la línea estaba atrasada: se corre completa
            nuevo = [(t, x + d, z + d, p, txt) for t, x, z, p, txt in ln]
        else:
            # empezaba muy temprano (encima de lo que seguía sonando antes): se corren solo las palabras que quedan
            # antes del nuevo comienzo; las demás se quedan donde estaban
            pals = _palabras(ln)
            nuevo, lim = [], c0
            for w, p in enumerate(pals):
                ini0 = ln[p[0]][1]
                if w == 0 or ini0 < lim - 0.01:  # solo las que quedarían antes del nuevo comienzo
                    fin_p = ln[p[-1]][2]
                    sig_w = ln[pals[w + 1][0]][1] if w + 1 < len(pals) else fin_p + d
                    ini = lim
                    fin = max(ini + 0.1 * len(p), fin_p if w + 1 == len(pals) else sig_w - 0.02)  # la última no se alarga
                    if w + 1 < len(pals) and ln[pals[w + 1][0]][1] < fin + 0.02:
                        fin = ini + 0.1 * len(p)
                    for i in p:
                        t, x, z, pi, txt = ln[i]
                        f = lambda q: ini + (q - ini0) / max(1e-3, fin_p - ini0) * (fin - ini)  # noqa: E731
                        nuevo.append((t, f(x), f(z), pi, txt))
                    lim = fin + 0.02
                else:
                    nuevo += [ln[i] for i in p]
        # tono de las notas movidas: lo que canta ahí (curva naranja o verde)
        for i, (t, x, z, pi, txt) in enumerate(nuevo):
            sv = voz_u[int(x / PASO):int(z / PASO)]
            if sv.any() and (x, z) not in [(q[1], q[2]) for q in ln]:
                nuevo[i] = (t, x, z, int(round(float(np.median(midi_u[int(x / PASO):int(z / PASO)][sv])))), txt)
        # 3) el hueco que queda antes: si la curva sigue sonando, es la línea anterior sostenida -> "~"
        if k > 0 and d > 0:
            q = nuevas[k - 1][-1]
            j0, j1 = int(q[2] / PASO), int((nuevo[0][1] - 0.05) / PASO)
            sigue = voz_u[j0:j1]
            if j1 - j0 >= 20 and sigue.mean() > 0.7:
                fin_v = j0 + int(np.where(sigue)[0][-1]) + 1
                tono = int(round(float(np.median(midi_u[j0:fin_v][voz_u[j0:fin_v]]))))
                if abs(tono - q[3]) <= 1:
                    nuevas[k - 1][-1] = (q[0], q[1], fin_v * PASO, q[3], q[4])
                else:
                    nuevas[k - 1].append((q[0] if q[0] != "*" else ":", q[2], fin_v * PASO, tono, "~"))
        nuevas[k] = nuevo
        if k > 0 and nuevas[k - 1][-1][2] > c0 - 0.05:  # la cola de la anterior no pisa
            q = nuevas[k - 1][-1]
            nuevas[k - 1][-1] = (q[0], q[1], max(q[1] + 0.1, c0 - 0.05), q[3], q[4])
        log(f"  {a:6.1f} -> {c0:6.1f}  oído '{oido}' ({r:.2f})  {textos[k][:35]}")
    return nuevas
