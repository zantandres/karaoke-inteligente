# Prueba chica del generador 2: un clip, varias versiones, error de cada palabra contra una referencia.
# Uso: clip.py referencia.txt desde hasta letra.txt N_lineas
import difflib
import json
import re
import sys
import time

sys.path.insert(0, r"C:\Users\zanta\Karaoke\server\generador")
import v2  # noqa: E402
from silabas import normalizar  # noqa: E402

ref_txt, desde, hasta, letra_txt, n_lin = sys.argv[1], float(sys.argv[2]), float(sys.argv[3]), sys.argv[4], int(sys.argv[5])
P = r"C:\Users\zanta\Karaoke\Datos\prueba-v2"
lineas = [l.strip() for l in open(letra_txt, encoding="utf-8").read().splitlines() if l.strip()][:n_lin]


def referencia(path):
    """Inicio de cada palabra en la canción de referencia (segundos), dentro del clip."""
    txt = open(path, encoding="utf-8-sig").read()
    h = {m.group(1): m.group(2) for m in re.finditer(r"^#([A-Z]+):(.*)$", txt, re.M)}
    bpm, gap = float(h["BPM"].replace(",", ".")), float(h["GAP"].replace(",", "."))
    T = lambda b: (gap + b * 60000 / (bpm * 4)) / 1000  # noqa: E731
    pal, nueva = [], True
    for l in txt.splitlines():
        if l.startswith("-"):
            nueva = True
            continue
        m = re.match(r"^[:*FRG] (-?\d+) \d+ -?\d+ (.*)$", l)
        if not m:
            continue
        t, x = T(int(m.group(1))), m.group(2)
        if x.strip() == "~":
            continue
        if nueva or x.startswith(" "):
            pal.append([t, normalizar(x)])
        else:
            pal[-1][1] += normalizar(x)
        nueva = False
    return [(t - desde, w) for t, w in pal if desde - 0.5 <= t <= hasta]


ref = referencia(ref_txt)


def medir(nombre, ubicadas):
    pred = [(sp[0][0], normalizar(w)) for _, w, sp in ubicadas if sp]
    sm = difflib.SequenceMatcher(a=[w for _, w in ref], b=[w for _, w in pred], autojunk=False)
    err = []
    for a, b, n in sm.get_matching_blocks():
        for k in range(n):
            err.append((pred[b + k][0] - ref[a + k][0], ref[a + k][1], ref[a + k][0] + desde))
    e = np.abs([x[0] for x in err])
    peores = sorted(err, key=lambda x: -abs(x[0]))[:6]
    print(f"{nombre:42s} palabras {len(err):3d} | error mediano {np.median(e):.2f}s | <0,15s {np.mean(e < 0.15):4.0%} | <0,3s {np.mean(e < 0.3):4.0%} | >1s {int(np.sum(e > 1))}")
    print("      peores: " + "  ".join(f"{w}@{t:.1f}s({d:+.1f})" for d, w, t in peores))
    return err


import numpy as np  # noqa: E402

t0 = time.time()
import os
voz_coros = v2.cargar(os.environ.get("VOZ_COROS", P + r"\voz-con-coros.mp3"), desde=desde, dur=hasta - desde)
voz_principal = v2.cargar(os.environ.get("VOZ_PRINCIPAL", P + r"\voz-principal.mp3"), desde=desde, dur=hasta - desde)
oidas, frases = v2.transcribir_palabras(voz_principal)
print(f"(clip {desde:.0f}-{hasta:.0f}s, {len(lineas)} líneas, {len(ref)} palabras de referencia, {len(oidas)} palabras oídas)")
medir("1. actual: voz con coros, sin pistas", v2.ubicar(voz_coros, lineas, pistas=False))
medir("2. voz principal sola, sin pistas", v2.ubicar(voz_principal, lineas, pistas=False))
medir("3. NUEVO: voz principal + pistas", v2.ubicar(voz_principal, lineas, pistas=True, palabras_oidas=oidas, frases_oidas=frases))
print(f"tiempo total {time.time() - t0:.0f}s")
