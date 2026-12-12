# PRUEBA: dueto "cada uno su parte" a partir de la versión conjunta (generador 2) + pista de coros (armonía).
#   Voz 1: líneas suyas y de ambos (melodía de la principal).
#   Voz 2: líneas suyas, de ambos y, en las de la voz 1, SOLO las notas donde suena la armonía en la pista de coros.
#          Donde armoniza, la nota sale de la línea verde; donde canta al unísono, comparte la de la voz 1.
# Uso: armar_dueto.py carpeta conjunta.txt quien.json salida.txt "Voz 1" "Voz 2" cancion_con_cabeceras.txt
import json
import sys

import numpy as np

sys.path.insert(0, __file__.rsplit("pruebas", 1)[0])
sys.path.insert(0, __file__.rsplit("\\", 1)[0].rsplit("/", 1)[0])
import ajuste  # noqa: E402
import v2  # noqa: E402

W, ENT, QUIEN, SAL, N1, N2 = sys.argv[1:7]
_, L = ajuste.leer(ENT)
cab, _ = ajuste.leer(sys.argv[7])
quien = json.load(open(QUIEN, encoding="utf-8"))  # por línea: "1", "2" o "ambos"
VP, CO = v2.cargar(W + "/voz-principal.mp3"), v2.cargar(W + "/coros.mp3")
(mp, vp), (mc, vc) = ajuste.melodias(W, VP, CO)
n = min(len(mp), len(mc))
import reglas  # noqa: E402

db_c = reglas._energia_db(CO)
ref = float(np.percentile(reglas._energia_db(VP), 95))


def armonia(a, b):
    """Si en [a, b] suena la segunda voz en la pista de coros: su nota (MIDI) o None."""
    j0, j1 = int(a / 0.01), min(n, int(b / 0.01))
    if j1 - j0 < 3:
        return None
    sv = vc[j0:j1] & (db_c[j0:j1] > ref - 25)
    if sv.mean() < 0.5:
        return None
    return int(round(float(np.median(mc[j0:j1][sv]))))


v1, v2_, cont = [], [], {"armonia": 0, "unisono": 0}
for k, ln in enumerate(L):
    q = quien[k]
    if q in ("1", "ambos"):
        v1.append(ln)
    linea2 = []
    for t, a, b, p, txt in ln:
        h = armonia(a, b)
        if h is not None:
            # misma nota que la melodía (a la octava) = unísono; si no, la nota de la armonía (octava cercana a la melodía)
            d = (h - p + 6) % 12 - 6
            if abs(d) <= 1:
                linea2.append((t, a, b, p, txt)); cont["unisono"] += 1
            else:
                linea2.append((t, a, b, p + d, txt)); cont["armonia"] += 1
        elif q in ("2", "ambos"):
            linea2.append((t, a, b, p, txt)); cont["unisono"] += 1
    if q in ("2", "ambos"):
        v2_.append(ln if q == "2" else linea2)
    elif linea2:
        # la primera nota que canta lleva el texto pegado de lo anterior (para que se lea la palabra)
        v2_.append(linea2)

seg = 60 / (600.0 * 4)
gap = min(x[1] for l in L for x in l)


def bloque(lineas):
    out = []
    for i, ln in enumerate(lineas):
        if i:
            out.append(f"- {int(round((ln[0][1] - gap) / seg))}")
        for t, a, b, p, txt in ln:
            out.append(f"{t} {int(round((a - gap) / seg))} {max(1, int(round((b - a) / seg)))} {p - 60} {txt}")
    return out


cab = {k: v for k, v in cab.items() if k not in ("BPM", "GAP", "P1", "P2", "DUETSINGERP1", "DUETSINGERP2")}
cab["TITLE"] = cab.get("TITLE", "") + " (prueba dueto)"
lin = ["#" + k + ":" + v for k, v in cab.items()]
lin += [f"#P1:{N1}", f"#P2:{N2}", "#BPM:600", f"#GAP:{int(round(gap * 1000))}", "P1"] + bloque(v1) + ["P2"] + bloque(v2_) + ["E"]
open(SAL, "w", encoding="utf-8-sig", newline="\r\n").write("\n".join(lin) + "\n")
print(f"voz 1: {len(v1)} líneas | voz 2: {len(v2_)} líneas, notas en armonía {cont['armonia']}, al unísono {cont['unisono']}")
