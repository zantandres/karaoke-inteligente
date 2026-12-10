# Prueba de clip del generador 2 COMPLETO (ubicación + notas), comparado con la versión actual de la canción.
# Uso: clip2.py cancion_actual.txt voz_principal.mp3 desde hasta letra.txt n_lineas [primera_linea]
#   cancion_actual.txt sirve de referencia SOLO donde el usuario la dio por buena; el resto de las medidas
#   (cobertura de la voz, notas sobre silencio, sílabas apretadas, saltos de octava) no dependen de ella.
import difflib
import re
import sys
import time

import numpy as np

sys.path.insert(0, r"C:\Users\zanta\Karaoke\server\generador")
import v2  # noqa: E402
from silabas import normalizar  # noqa: E402

ref_txt, voz_path, desde, hasta, letra_txt, n_lin = sys.argv[1], sys.argv[2], float(sys.argv[3]), float(sys.argv[4]), sys.argv[5], int(sys.argv[6])
primera = int(sys.argv[7]) if len(sys.argv) > 7 else 0
lineas = [l.strip() for l in open(letra_txt, encoding="utf-8").read().splitlines() if l.strip()][primera:primera + n_lin]


def leer(path, corrimiento=0.0):
    """Notas de un UltraStar: [(inicio, fin, midi, texto, nueva_linea)] en segundos del clip."""
    txt = open(path, encoding="utf-8-sig").read()
    h = {m.group(1): m.group(2) for m in re.finditer(r"^#([A-Z0-9]+):(.*)$", txt, re.M)}
    bpm, gap = float(h["BPM"].replace(",", ".")), float(h["GAP"].replace(",", "."))
    T = lambda b: (gap + b * 60000 / (bpm * 4)) / 1000 - corrimiento  # noqa: E731
    out, nueva = [], True
    for l in txt.splitlines():
        if l.startswith("-"):
            nueva = True
            continue
        m = re.match(r"^[:*FRG] (-?\d+) (\d+) (-?\d+) ?(.*)$", l)
        if m:
            a = T(int(m.group(1)))
            out.append((a, T(int(m.group(1)) + int(m.group(2))), int(m.group(3)) + 60, m.group(4), nueva))
            nueva = False
    return out


def palabras(notas):
    pal = []
    for a, z, p, x, nueva in notas:
        if x.strip() == "~":
            continue
        if nueva or x.startswith(" ") or not pal:
            pal.append([a, normalizar(x)])
        else:
            pal[-1][1] += normalizar(x)
    return pal


def medidas(nombre, notas, midi, voz, paso, ref=None, dur=None):
    notas = [n for n in notas if -0.3 <= n[0] <= dur]
    # cobertura: de la voz cantada dentro de las líneas, cuánta tiene nota encima
    cubierto = np.zeros(len(voz), bool)
    for a, z, p, x, _ in notas:
        cubierto[max(0, int(a / paso)):max(0, int(z / paso))] = True
    ini, fin = int(max(0, notas[0][0]) / paso), int(notas[-1][1] / paso)
    vz = voz[ini:fin]
    cob = cubierto[ini:fin][vz].mean() if vz.any() else 0
    silencio = 1 - voz[cubierto].mean() if cubierto.any() else 0
    cortas = sum(1 for a, z, p, x, _ in notas if z - a < 0.06)
    # tono: nota escrita vs lo que se canta (misma nota o a 1 semitono, sin importar la octava)
    ok = tot = 0
    for a, z, p, x, _ in notas:
        i0, i1 = int(a / paso), int(z / paso)
        v = voz[i0:i1]
        if v.sum() >= 3:
            d = ((np.median(midi[i0:i1][v]) - p + 6) % 12) - 6
            tot += 1
            ok += abs(d) <= 1.5
    linea = f"{nombre:26s} voz cubierta {cob:4.0%} | notas sobre silencio {silencio:4.0%} | tono ok {ok / max(1, tot):4.0%} | sílabas <60ms {cortas:2d}"
    if ref is not None:
        p_ref, p_nue = palabras(ref), palabras(notas)
        sm = difflib.SequenceMatcher(a=[w for _, w in p_ref], b=[w for _, w in p_nue], autojunk=False)
        e = np.array([abs(p_nue[b + k][0] - p_ref[a + k][0]) for a, b, n in sm.get_matching_blocks() for k in range(n)])
        linea += f" | palabras a <0,15s de la referencia {np.mean(e < 0.15):4.0%} (>1s: {int(np.sum(e > 1))})"
    print(linea)


t0 = time.time()
voz16 = v2.cargar(voz_path, desde=desde, dur=hasta - desde)
oidas, frases = v2.transcribir_palabras(voz16)
ubic = v2.ubicar(voz16, lineas, pistas=True, palabras_oidas=oidas, frases_oidas=frases)
sils = v2.silabas_con_tiempo(ubic)
midi, voz, paso = v2.melodia(voz16)
nuevas = v2.armar_notas(sils, midi, voz, paso)
salida = r"C:\Users\zanta\Karaoke\Datos\prueba-v2\clip-v2.txt"
v2.escribir_ultrastar(nuevas, {"TITLE": "clip", "ARTIST": "v2"}, salida)
ref = [n for n in leer(ref_txt, desde) if -0.3 <= n[0] <= hasta - desde]
print(f"(clip {desde:.0f}-{hasta:.0f}s, {len(lineas)} líneas)")
medidas("VERSIÓN ACTUAL", ref, midi, voz, paso, dur=hasta - desde)
medidas("GENERADOR 2", leer(salida), midi, voz, paso, ref=ref if "--con-ref" in sys.argv else None, dur=hasta - desde)
print(f"tiempo {time.time() - t0:.0f}s")
