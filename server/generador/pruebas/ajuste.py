# PROTOTIPO: medir y ajustar fino una canción ya generada.
#   medir: qué tanto las notas tapan la curva de voz (lo que el usuario ve en el editor).
#   ajuste fino: cada línea se pega a donde EMPIEZA la voz y se confirma transcribiendo ese pedacito.
# Uso: ajuste.py carpeta(voz-principal.mp3, coros.mp3) entrada.txt salida.txt desde hasta [--medir]
import difflib
import os
import pickle
import re
import sys

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import silabas as S  # noqa: E402
import v2  # noqa: E402
from silabas import normalizar  # noqa: E402

PASO = 0.01


def leer(txt):
    """UltraStar -> cabeceras, líneas [[(tipo, inicio_s, fin_s, midi, texto)]]."""
    cab, lineas, actual = {}, [], []
    bpm = gap = None
    for l in open(txt, encoding="utf-8-sig").read().splitlines():
        if l.startswith("#"):
            k, _, v = l[1:].partition(":")
            cab[k] = v
            continue
        if bpm is None:
            bpm, gap = float(cab["BPM"].replace(",", ".")), float(cab.get("GAP", "0").replace(",", "."))
        seg = 60 / (bpm * 4)
        if l.startswith("-") or l.startswith("E"):
            if actual:
                lineas.append(actual)
            actual = []
            continue
        m = re.match(r"^([:*FRG]) (-?\d+) (\d+) (-?\d+) ?(.*)$", l)
        if m:
            t, b, n, p, txt_ = m.groups()
            a = gap / 1000 + int(b) * seg
            actual.append((t, a, a + int(n) * seg, int(p) + 60, txt_))
    if actual:
        lineas.append(actual)
    return cab, lineas


def melodias(W, VP, CO):
    f = os.path.join(W, "melodias.pkl")
    if os.path.exists(f):
        return pickle.load(open(f, "rb"))
    r = (v2.melodia(VP)[:2], v2.melodia(CO)[:2])
    pickle.dump(r, open(f, "wb"))
    return r


def voz_unida(mp, vp, mc, vc, db_p, db_c):
    """Curva de voz que ve el usuario + la de los coros donde la voz principal no está (el separador la partió)."""
    n = min(len(mp), len(mc))
    mp, vp, mc, vc = mp[:n], vp[:n], mc[:n], vc[:n]
    usar_c = (~vp) & vc
    return np.where(usar_c, mc, mp), vp | vc, usar_c


def medir(lineas, midi, voz, desde, hasta, etiqueta=""):
    i0, i1 = int(desde / PASO), min(len(voz), int(hasta / PASO))
    tapa = np.zeros(i1 - i0, bool)
    sobre_silencio = tono_ok = total_n = 0
    for ln in lineas:
        for t, a, z, p, _ in ln:
            if z < desde or a > hasta or t == "F":
                continue
            j0, j1 = max(i0, int(a / PASO)), min(i1, int(z / PASO))
            if j1 <= j0:
                continue
            tapa[j0 - i0:j1 - i0] = True
            v = voz[j0:j1]
            total_n += j1 - j0
            sobre_silencio += int((~v).sum())
            if v.any():
                d = np.abs(midi[j0:j1][v] - p)
                d = np.minimum(d, np.abs(d - 12))  # una octava de diferencia no cuenta como error
                tono_ok += int((d <= 1.5).sum())
    vz = voz[i0:i1]
    cubierta = float((tapa & vz).sum() / max(1, vz.sum()))
    r = {"voz tapada": round(100 * cubierta), "notas sobre silencio": round(100 * sobre_silencio / max(1, total_n)),
         "tono bien": round(100 * tono_ok / max(1, total_n - sobre_silencio))}
    # inicio de cada línea vs inicio de la voz más cercana
    errs = []
    for ln in lineas:
        a = ln[0][1]
        if not (desde <= a <= hasta):
            continue
        k = int(a / PASO)
        ini = [j for j in range(max(1, k - 150), min(len(voz), k + 150)) if voz[j] and not voz[j - 1]]
        if ini:
            errs.append(min(abs(j - k) for j in ini) * PASO)
    r["inicio de línea vs inicio de voz (s, promedio)"] = round(float(np.mean(errs)), 2) if errs else None
    print(f"{etiqueta:10s} {r}")
    return r


def tramos_de_voz(voz, min_silencio=0.12, min_largo=0.1):
    """[(inicio, fin)] en segundos donde hay voz (une huecos cortos)."""
    tr, ini, hueco = [], None, 0
    for j, v in enumerate(np.append(voz, False)):
        if v:
            if ini is None:
                ini = j
            hueco = 0
        elif ini is not None:
            hueco += 1
            if hueco * PASO >= min_silencio or j == len(voz):
                fin = j - hueco + 1
                if (fin - ini) * PASO >= min_largo:
                    tr.append((ini * PASO, fin * PASO))
                ini, hueco = None, 0
    return tr


def _parecido_inicio(linea, oidas, n=3):
    """¿Lo primero que se oye es el COMIENZO de la línea? (si calza mejor con otra parte de la línea, no)."""
    ws = [normalizar(w) for w in v2.convertir(linea).split() if normalizar(w)]
    oi = " ".join([normalizar(w) for w in oidas if normalizar(w)][:n])
    if not ws or not oi:
        return 0.0
    sim = lambda k: difflib.SequenceMatcher(None, " ".join(ws[k:k + n]), oi).ratio()  # noqa: E731
    r0 = sim(0)
    return r0 if r0 >= max((sim(k) for k in range(1, len(ws))), default=0) else 0.0


def ajustar(lineas, textos, VP, CO, mp, vp, mc, vc, db_p, desde=0.0, hasta=1e9, log=print):
    """Ajuste fino: cada línea empieza donde empieza la voz que mejor calza con sus primeras palabras."""
    import torch

    lib = os.path.join(os.path.dirname(torch.__file__), "lib")
    if os.path.isdir(lib):
        os.add_dll_directory(lib)
    from faster_whisper import WhisperModel

    wm = WhisperModel("small", device="cuda", compute_type="float16")
    n = min(len(VP), len(CO))
    AMBAS = VP[:n] + CO[:n]
    ref = np.percentile(db_p, 95) - 25
    midi_u, voz_u, _ = voz_unida(mp, vp, mc, vc, None, None)
    nuevas = [list(l) for l in lineas]
    for k, ln in enumerate(lineas):
        a, b = ln[0][1], ln[-1][2]
        if not (desde <= a <= hasta) or all(x[0] == "F" for x in ln):
            continue
        # se puede empezar antes del fin de la línea anterior recortando su última nota (la cola)
        prev_fin = (nuevas[k - 1][-1][1] + 0.15) if k > 0 else 0.0
        sig_ini = lineas[k + 1][0][1] if k + 1 < len(lineas) else b + 3
        # ¿la voz principal canta esta línea o el separador la dejó en los coros?
        act = float(np.mean(db_p[int(a * 100):max(int(a * 100) + 1, int(b * 100))] > ref))
        debil = act < 0.3
        voz = voz_u if debil else vp
        midi = midi_u if debil else mp
        audio = AMBAS if debil else VP
        # candidatos: donde empieza la voz cerca del inicio actual (y el inicio actual)
        # candidatos: cada 0,15 s desde 2 s antes hasta 0,6 s después (y donde empieza la voz)
        lo = max(prev_fin - 0.05, a - 2.0, 0.0)
        cands = {round(a, 2)} | {round(x, 2) for x in np.arange(lo, a + 0.6, 0.15)}
        for x, y in tramos_de_voz(voz[int(lo / PASO):int((a + 0.8) / PASO)]):
            cands.add(round(lo + x, 2))
        vistos = []
        for c in sorted(cands):
            clip = audio[int(c * 16000):int(min(c + 2.5, sig_ini + 0.3) * 16000)].numpy()
            if len(clip) < 3200:
                continue
            segs, _ = wm.transcribe(clip, language=S.IDIOMA, beam_size=3, vad_filter=False, condition_on_previous_text=False)
            oido = " ".join(s.text for s in segs).split()
            r = _parecido_inicio(textos[k], oido)
            vistos.append((c, r, " ".join(oido[:4])))
            if os.environ.get('KARAOKE_DEBUG'):
                log(f'      {textos[k][:22]:22s} candidato {c:6.1f}: oído "{" ".join(oido[:5])}" ({r:.2f})')
        mejor = None
        if vistos:
            top = max(r for _, r, _ in vistos)
            # el ÚLTIMO punto donde todavía se oyen completas las primeras palabras: más tarde ya corta la primera
            c, r, o = max((x for x in vistos if x[1] >= top - 0.05), key=lambda x: x[0])
            actual = max((x[1] for x in vistos if abs(x[0] - a) < 0.08), default=0.0)
            # vale si se entiende el comienzo (>= 0,35) y claramente mejor que donde está ahora
            if r >= 0.35 and r >= actual + 0.2:
                mejor = (r, max(lo, c - 0.15), 1.0, o)
            elif r >= 0.5:
                mejor = (r, max(lo, c - 0.15), r, o)
            confirmado = mejor is not None and r >= 0.35 and r >= actual + 0.2
        if mejor is None or mejor[2] < 0.5 or abs(mejor[1] - a) < 0.08:
            continue
        c = mejor[1]
        fin = min(sig_ini - 0.05 if sig_ini > c + (b - a) else c + (b - a) + 0.3, c + (b - a) + 0.3)  # mismo largo: no se puede correr
        # correr la línea entera al inicio encontrado (su ritmo interno se mantiene), tono recalculado ahí
        d = c + 0.15 - a if c + 0.15 < a else c - a  # c ya trae 0,15 s de margen antes de la voz
        nuevo = []
        for t, x, z, p, txt in ln:
            x2, z2 = x + d, z + d
            seg = voz[int(x2 / PASO):int(z2 / PASO)]
            if seg.any():
                m = float(np.median(midi[int(x2 / PASO):int(z2 / PASO)][seg]))
                p = int(round(m))
            nuevo.append((t, x2, z2, p, txt))
        if k + 1 < len(lineas) and nuevo[-1][2] > sig_ini - 0.05:  # no pisar la línea siguiente
            q = nuevo[-1]
            nuevo[-1] = (q[0], q[1], max(q[1] + 0.1, sig_ini - 0.05), q[3], q[4])
        # se acepta solo si tapa más voz y pone menos notas sobre silencio que antes
        def puntos(l):  # su voz en cualquiera de las dos pistas
            tap = sum(int(voz_u[int(q[1] / PASO):int(q[2] / PASO)].sum()) for q in l)
            sil = sum(int((~voz_u[int(q[1] / PASO):int(q[2] / PASO)]).sum()) for q in l)
            return tap - sil
        # confirmado por la transcripción (comienzo oído ahí y no donde estaba): se acepta; si es dudoso, que tape más voz
        if confirmado or puntos(nuevo) > puntos(ln):
            nuevas[k] = nuevo
            if k > 0 and nuevas[k - 1][-1][2] > c - 0.05:  # recortar la cola de la línea anterior
                q = nuevas[k - 1][-1]
                nuevas[k - 1][-1] = (q[0], q[1], max(q[1] + 0.1, c - 0.05), q[3], q[4])
            log(f"  {a:6.1f} -> {c:6.1f}  oído: '{mejor[3]}' ({mejor[2]:.2f})  {textos[k][:35]}{' [coros]' if debil else ''}")
        else:
            log(f"  {a:6.1f}    (no mejora en {c:.1f})  {textos[k][:35]}")
    return nuevas


def escribir(cab, lineas, salida, bpm=600.0):
    notas = [(k, x[1], x[2], x[3], x[4], x[0]) for k, ln in enumerate(lineas) for x in ln]
    cab = {k: v for k, v in cab.items() if k not in ("BPM", "GAP")}
    v2.escribir_ultrastar(sorted(notas, key=lambda n: (n[1], n[0])), cab, salida, bpm)


if __name__ == "__main__":
    W, entrada, salida, desde, hasta = sys.argv[1], sys.argv[2], sys.argv[3], float(sys.argv[4]), float(sys.argv[5])
    cab, L = leer(entrada)
    S.usar_idioma("en" if cab.get("LANGUAGE", "").startswith("Ingl") else "es")
    VP, CO = v2.cargar(os.path.join(W, "voz-principal.mp3")), v2.cargar(os.path.join(W, "coros.mp3"))
    (mp, vp), (mc, vc) = melodias(W, VP, CO)
    import reglas

    db_p = reglas._energia_db(VP)
    textos = [re.sub(r"\s+", " ", "".join(x[4] for x in ln).replace("~", "")).strip() for ln in L]
    medir(L, mp, vp, desde, hasta, "antes")
    N = ajustar(L, textos, VP, CO, mp, vp, mc, vc, db_p, desde, hasta)
    medir(N, mp, vp, desde, hasta, "después")
    escribir(cab, N, salida)
