# PRUEBA "dueto 3": reparto por tramos de tiempo, no por líneas.
#   Voz fuerte (pista principal): quién es lo decide el timbre (resemblyzer, timbre.npy de armar_dueto2).
#     Cambios de cantante de menos de 1 s dentro de una línea se ignoran; notas sin timbre claro heredan del vecino;
#     a mitad de línea solo se cambia si el timbre del tramo nuevo es claro (>= 0,07), si no sigue quien venía.
#   Voz de fondo (el otro cantante): canta si la pista de coros tiene voz y está a <= 6 dB de la principal
#     (promedio en ~1 s). Calibrado con el oído del usuario (2:15 sí, 2:27/2:36/2:41/3:13/1:21 no).
#     Continuidad: huecos < 1 s se rellenan, se completa la palabra, grupos cortos sueltos fuera.
#     Nota: la de la pista de coros si va a otro tono; si no, la misma de la voz fuerte (unísono).
# Uso: armar_dueto3.py carpeta conjunta.txt salida.txt "Voz 1" "Voz 2" cancion_con_cabeceras.txt
import sys

import numpy as np

sys.path.insert(0, __file__.rsplit("pruebas", 1)[0])
sys.path.insert(0, __file__.rsplit("\\", 1)[0].rsplit("/", 1)[0])
import ajuste  # noqa: E402
import reglas  # noqa: E402
import v2  # noqa: E402

W, ENT, SAL, N1, N2, CAB = sys.argv[1:7]
UMBRAL_DB, ZONA_TIMBRE, CAMBIO_CLARO = 6.0, 0.04, 0.07
_, L = ajuste.leer(ENT)
cab, _ = ajuste.leer(CAB)
VP, CO = v2.cargar(W + "/voz-principal.mp3"), v2.cargar(W + "/coros.mp3")
(mp, vp), (mc, vc) = ajuste.melodias(W, VP, CO)
n = min(len(mp), len(mc))
dp, dc = reglas._energia_db(VP)[:n], reglas._energia_db(CO)[:n]
centros, tp, _tc = np.load(W + "/timbre.npy")
fr = lambda t: min(n, max(0, int(t / 0.01)))  # noqa: E731

notas = [(k, i, *x) for k, ln in enumerate(L) for i, x in enumerate(ln)]  # (linea, idx, tipo, a, b, p, txt)
N = len(notas)

# ---------- voz fuerte ----------
def timbre(a, b):
    s = (centros >= a - 0.25) & (centros <= b + 0.25)
    x = tp[s]
    x = x[~np.isnan(x)]
    return float(np.mean(x)) if len(x) else np.nan


fuerte = []
for _, _, _, a, b, _, _ in notas:
    s = timbre(a, b)
    fuerte.append(None if np.isnan(s) or abs(s) < ZONA_TIMBRE else ("1" if s > 0 else "2"))
# sin decisión: hereda del vecino más cercano en tiempo (dentro de la misma línea si hay)
for j in range(N):
    if fuerte[j] is None:
        cand = sorted((abs(notas[x][3] - notas[j][3]) + (0 if notas[x][0] == notas[j][0] else 100), x)
                      for x in range(N) if fuerte[x] is not None)
        fuerte[j] = fuerte[cand[0][1]] if cand else "1"
# cambios de menos de 1 s dentro de una línea se ignoran
for k in range(len(L)):
    idx = [j for j in range(N) if notas[j][0] == k]
    i = 0
    while i < len(idx):
        j = i
        while j + 1 < len(idx) and fuerte[idx[j + 1]] == fuerte[idx[i]]:
            j += 1
        dur = notas[idx[j]][4] - notas[idx[i]][3]
        if dur < 1.0 and (i > 0 or j < len(idx) - 1):
            vecino = fuerte[idx[i - 1]] if i > 0 else fuerte[idx[j + 1]]
            for x in range(i, j + 1):
                fuerte[idx[x]] = vecino
        i = j + 1
    # cambio a mitad de línea solo si el timbre del tramo nuevo es claro; si no, sigue quien venía cantando
    i = 1
    while i < len(idx):
        if fuerte[idx[i]] != fuerte[idx[i - 1]]:
            j = i
            while j + 1 < len(idx) and fuerte[idx[j + 1]] == fuerte[idx[i]]:
                j += 1
            s = timbre(notas[idx[i]][3], notas[idx[j]][4])
            if np.isnan(s) or abs(s) < CAMBIO_CLARO:
                for x in range(i, j + 1):
                    fuerte[idx[x]] = fuerte[idx[i - 1]]
            i = j + 1
        else:
            i += 1


# ---------- voz de fondo ----------
def se_oye(a, b):
    m = (a + b) / 2
    a1, b1 = min(a, m - 0.5), max(b, m + 0.5)
    j0, j1 = fr(a1), fr(b1)
    k0, k1 = fr(a), fr(b)
    if k1 - k0 < 2 or vc[k0:k1].mean() < 0.5:
        return False
    return dp[j0:j1].mean() - dc[j0:j1].mean() <= UMBRAL_DB


fondo = [se_oye(a, b) for _, _, _, a, b, _, _ in notas]
cont = {"fondo_medido": sum(fondo)}
# palabra de cada nota (nueva palabra si empieza con espacio o es inicio de línea)
palabra, w = [], -1
for j, (k, i, _, _, _, _, txt) in enumerate(notas):
    if i == 0 or txt.startswith(" "):
        w += 1
    palabra.append(w)
for k in range(len(L)):
    idx = [j for j in range(N) if notas[j][0] == k]
    on = [j for j in idx if fondo[j]]
    # huecos < 1 s
    for x0, x1 in zip(on, on[1:]):
        if notas[x1][3] - notas[x0][4] < 1.0:
            for x in range(x0 + 1, x1):
                fondo[x] = True
    # completar palabra
    for j in idx:
        if fondo[j]:
            for x in idx:
                if palabra[x] == palabra[j]:
                    fondo[x] = True
    # grupos sueltos: una sola palabra y < 0,6 s -> fuera
    grupos, g = [], []
    for j in idx:
        if fondo[j]:
            g.append(j)
        elif g:
            grupos.append(g); g = []
    if g:
        grupos.append(g)
    for g in grupos:
        if len({palabra[x] for x in g}) == 1 and notas[g[-1]][4] - notas[g[0]][3] < 0.6:
            for x in g:
                fondo[x] = False
            cont["suelta_fuera"] = cont.get("suelta_fuera", 0) + 1
cont["fondo_final"] = sum(fondo)


def nota_fondo(a, b, p):
    j0, j1 = fr(a), fr(b)
    s = vc[j0:j1]
    if s.sum() < 3:
        return p
    h = int(round(float(np.median(mc[j0:j1][s]))))
    d = (h - p + 6) % 12 - 6
    return p if abs(d) <= 1 else p + d


# MODO "unisono" (prueba 4): si la voz de coros copia la forma de la melodía (armonía paralela) se funde y se oye
# como una sola voz -> el de fondo canta al unísono. Solo si las dos melodías se mueven distinto (se cruzan,
# cambia el intervalo) el de fondo canta su propia línea.
MODO = sys.argv[7] if len(sys.argv) > 7 else ""
propia = [False] * N
if MODO == "unisono":
    inter = []
    for _, _, _, a, b, p, _ in notas:
        h = nota_fondo(a, b, p)
        j0, j1 = fr(a), fr(b)
        inter.append(np.nan if vc[j0:j1].sum() < 3 else h - p)
    for j in range(N):
        if not fondo[j]:
            continue
        a = notas[j][3]
        vec = [inter[x] for x in range(N) if fondo[x] and abs(notas[x][3] - a) <= 1.0 and not np.isnan(inter[x])]
        if len(vec) >= 3:
            med = np.median(vec)
            propia[j] = np.mean([abs(v - med) <= 1 for v in vec]) < 0.7
    # tramos de "propia" de menos de 0,8 s se igualan al entorno
    i = 0
    while i < N:
        j = i
        while j + 1 < N and propia[j + 1] == propia[i] and fondo[j + 1]:
            j += 1
        if propia[i] and notas[j][4] - notas[i][3] < 0.8:
            for x in range(i, j + 1):
                propia[x] = False
        i = j + 1
    cont["propia_linea"] = sum(propia)


# ---------- armar ----------
def voz(cual):
    lineas = []
    for k, ln in enumerate(L):
        nueva = []
        for j in range(N):
            if notas[j][0] != k:
                continue
            _, _, t, a, b, p, txt = notas[j]
            if fuerte[j] == cual:
                nueva.append((t, a, b, p, txt))
            elif fondo[j]:
                nueva.append((t, a, b, nota_fondo(a, b, p) if (MODO != "unisono" or propia[j]) else p, txt))
        if nueva:
            if nueva[0][4].startswith(" "):
                nueva[0] = nueva[0][:4] + (nueva[0][4].lstrip(),)
            lineas.append(nueva)
    return lineas


v1, v2_ = voz("1"), voz("2")
print(f"{N1}: {len(v1)} líneas, {sum(len(x) for x in v1)} notas | {N2}: {len(v2_)} líneas, {sum(len(x) for x in v2_)} notas")
print("modo:", MODO or "armonía verde")
print("notas con voz fuerte:", {c: fuerte.count(c) for c in "12"}, cont)
# resumen por línea: quién lleva la voz fuerte y dónde entra el otro
for k, ln in enumerate(L):
    idx = [j for j in range(N) if notas[j][0] == k]
    s = "".join(("L" if fuerte[j] == "1" else "P") + (("*" if propia[j] else "+") if fondo[j] else "") + " " for j in idx)
    t = ln[0][1]
    print(f"{int(t // 60)}:{t % 60:04.1f} {''.join(x[4] for x in ln)[:40]:40s} {s}")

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
cab["TITLE"] = cab.get("TITLE", "").split(" (prueba dueto")[0] + (" (prueba dueto 4)" if MODO == "unisono" else " (prueba dueto 3)")
lin = ["#" + k + ":" + v for k, v in cab.items()]
lin += [f"#P1:{N1}", f"#P2:{N2}", "#BPM:600", f"#GAP:{int(round(gap * 1000))}", "P1"] + bloque(v1) + ["P2"] + bloque(v2_) + ["E"]
open(SAL, "w", encoding="utf-8-sig", newline="\r\n").write("\n".join(lin) + "\n")
print("listo:", SAL)
