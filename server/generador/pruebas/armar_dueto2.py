# PRUEBA "dueto 2": cada cantante toma sus notas de la pista donde está SU voz (no de la más fuerte).
#   1) Registro de cada uno en sus partes solas: si difieren >= 5 semitonos se reparte por altura; si no, por timbre
#      (resemblyzer, referencias = un tramo solo de cada uno).
#   2) Continuidad: dentro de una línea, cambios de pista o huecos cortos (< 1 s) se rellenan; notas sueltas se descartan.
#   3) Notas largas: se dividen si la curva cambia de nota de forma sostenida.
# Uso: armar_dueto2.py carpeta conjunta.txt quien.json salida.txt "Voz 1" "Voz 2" cancion_con_cabeceras.txt  refL_a refL_b refP_a refP_b
import json
import sys

import numpy as np

sys.path.insert(0, __file__.rsplit("pruebas", 1)[0])
sys.path.insert(0, __file__.rsplit("\\", 1)[0].rsplit("/", 1)[0])
import ajuste  # noqa: E402
import reglas  # noqa: E402
import v2  # noqa: E402

W, ENT, QUIEN, SAL, N1, N2, CAB = sys.argv[1:8]
RL = (float(sys.argv[8]), float(sys.argv[9]))
RP = (float(sys.argv[10]), float(sys.argv[11]))
_, L = ajuste.leer(ENT)
cab, _ = ajuste.leer(CAB)
quien = json.load(open(QUIEN, encoding="utf-8"))
VP, CO = v2.cargar(W + "/voz-principal.mp3"), v2.cargar(W + "/coros.mp3")
(mp, vp), (mc, vc) = ajuste.melodias(W, VP, CO)
n = min(len(mp), len(mc))
dp, dc = reglas._energia_db(VP)[:n], reglas._energia_db(CO)[:n]
ref = float(np.percentile(dp, 95))
PISTAS = {"p": (VP, mp, vp, dp), "c": (CO, mc, vc, dc)}
fr = lambda t: min(n, max(0, int(t / 0.01)))  # noqa: E731


# ---------- 1) registro en partes solas ----------
def registro(cual):
    xs = []
    for k, ln in enumerate(L):
        if quien[k] != cual:
            continue
        j0, j1 = fr(ln[0][1]), fr(ln[-1][2])
        s = vp[j0:j1]
        xs.extend(mp[j0:j1][s])
    return float(np.median(xs))


rL, rP = registro("1"), registro("2")
POR_ALTURA = abs(rL - rP) >= 5
print(f"registro: {N1} {rL:.1f}  {N2} {rP:.1f}  -> reparto por {'ALTURA' if POR_ALTURA else 'TIMBRE'}")

# ---------- timbre: puntaje por ventana (positivo = voz 1, negativo = voz 2) ----------
PASO, VENT = 0.25, 1.0
if not POR_ALTURA:
    from resemblyzer import VoiceEncoder, preprocess_wav

    enc = VoiceEncoder(verbose=False)

    def emb(y, a, b):
        return enc.embed_utterance(preprocess_wav(y[int(a * 16000):int(b * 16000)].numpy(), source_sr=16000))

    eL, eP = emb(VP, *RL), emb(VP, *RP)
    print(f"parecido entre referencias {float(np.dot(eL, eP)):.2f}")
    t_max = n * 0.01
    centros = np.arange(VENT / 2, t_max - VENT / 2, PASO)
    punt = {}
    for clave, (Y, m, v, d) in PISTAS.items():
        arr = np.full(len(centros), np.nan)
        for i, c in enumerate(centros):
            j0, j1 = fr(c - VENT / 2), fr(c + VENT / 2)
            if (v[j0:j1] & (d[j0:j1] > ref - 30)).mean() < 0.3:
                continue
            e = emb(Y, c - VENT / 2, c + VENT / 2)
            arr[i] = float(np.dot(e, eL) - np.dot(e, eP))
        punt[clave] = arr
    np.save(W + "/timbre.npy", np.stack([centros, punt["p"], punt["c"]]))


def lado(clave, a, b):
    """Promedio del puntaje de timbre de una pista en [a, b] (nan si no hay voz)."""
    i = (centros >= a - PASO) & (centros <= b + PASO)
    x = punt[clave][i]
    x = x[~np.isnan(x)]
    return float(np.mean(x)) if len(x) else np.nan


def pista_de(quien_canta, a, b):
    """Pista ('p'/'c') donde está la voz de ese cantante en [a, b], o None si no se le oye."""
    j0, j1 = fr(a), fr(b)
    if j1 - j0 < 2:
        return None
    if POR_ALTURA:
        ambas = vp[j0:j1] & vc[j0:j1]
        if ambas.mean() >= 0.5:
            arriba = "p" if np.median(mp[j0:j1][ambas]) > np.median(mc[j0:j1][ambas]) else "c"
            alto_es_1 = rL > rP
            return arriba if (quien_canta == "1") == alto_es_1 else ("c" if arriba == "p" else "p")
        return "p" if vp[j0:j1].mean() >= 0.5 else None
    sp, sc = lado("p", a, b), lado("c", a, b)
    signo = 1 if quien_canta == "1" else -1
    cand = [(s * signo, k) for k, s in (("p", sp), ("c", sc)) if not np.isnan(s)]
    if not cand:
        return None
    mejor, k = max(cand)
    return k if mejor > 0 else None


def altura(clave, a, b, guia):
    m, v = PISTAS[clave][1], PISTAS[clave][2]
    j0, j1 = fr(a), fr(b)
    s = v[j0:j1]
    if s.sum() < 2:
        return guia
    h = int(round(float(np.median(m[j0:j1][s]))))
    return guia + ((h - guia + 6) % 12 - 6)  # octava cercana a la nota conjunta


# ---------- 3) dividir notas largas ----------
def dividir(nota, clave):
    t, a, b, p, txt = nota
    if b - a < 0.6:
        return [nota]
    m, v = PISTAS[clave][1], PISTAS[clave][2]
    tramos, pasos = [], np.arange(a, b - 0.1, 0.1)
    for x in pasos:
        j0, j1 = fr(x), fr(x + 0.1)
        s = v[j0:j1]
        tramos.append(int(round(float(np.median(m[j0:j1][s])))) if s.sum() >= 3 else None)
    # nota por tramo, plegada a la octava cercana; cambios sostenidos >= 0,2 s
    tramos = [None if h is None else p + ((h - p + 6) % 12 - 6) for h in tramos]
    cortes, actual, inicio = [], p, a
    i = 0
    while i < len(tramos):
        h = tramos[i]
        if h is not None and h != actual and i + 1 < len(tramos) and tramos[i + 1] == h:
            x = pasos[i]
            if x - inicio >= 0.15 and b - x >= 0.2:
                cortes.append((inicio, x, actual))
                inicio, actual = x, h
            i += 2
            continue
        i += 1
    cortes.append((inicio, b, actual))
    if len(cortes) == 1:
        return [(t, a, b, cortes[0][2], txt)]
    return [(t, x0, x1, h, txt if j == 0 else "~") for j, (x0, x1, h) in enumerate(cortes)]


# ---------- armar cada voz ----------
def voz(cual):
    lineas, cont = [], {"propia": 0, "otra_pista": 0, "rellenada": 0, "dividida": 0, "descartada": 0}
    for k, ln in enumerate(L):
        q = quien[k]
        suya = q in (cual, "ambos")
        elec = [pista_de(cual, a, b) for _, a, b, _, _ in ln]
        if suya:
            # su línea: siempre canta; si no se le oye, la pista elegida en la línea (o la principal)
            vistas = [e for e in elec if e]
            defecto = max(set(vistas), key=vistas.count) if vistas else "p"
            elec = [e or defecto for e in elec]
        else:
            # línea del otro: solo donde se le oye; rellenar huecos < 1 s entre notas oídas
            idx = [i for i, e in enumerate(elec) if e]
            for i0, i1 in zip(idx, idx[1:]):
                if i1 - i0 > 1 and ln[i1][1] - ln[i0][2] < 1.0:
                    for i in range(i0 + 1, i1):
                        elec[i] = elec[i0]
                        cont["rellenada"] += 1
            # notas sueltas (grupo de una sola nota corta) fuera
            grupos, g = [], []
            for i, e in enumerate(elec):
                if e:
                    g.append(i)
                elif g:
                    grupos.append(g); g = []
            if g:
                grupos.append(g)
            for g in grupos:
                if len(g) == 1 and ln[g[0]][2] - ln[g[0]][1] < 0.6:
                    elec[g[0]] = None
                    cont["descartada"] += 1
        # continuidad de pista dentro de la línea: tramos de pista < 1 s entre la misma pista se igualan
        corr = list(elec)
        i = 0
        while i < len(corr):
            if corr[i] is None:
                i += 1; continue
            j = i
            while j + 1 < len(corr) and corr[j + 1] == corr[i]:
                j += 1
            antes = next((corr[x] for x in range(i - 1, -1, -1) if corr[x]), None)
            despues = next((corr[x] for x in range(j + 1, len(corr)) if corr[x]), None)
            if antes and antes == despues and antes != corr[i] and ln[j][2] - ln[i][1] < 1.0:
                for x in range(i, j + 1):
                    corr[x] = antes
            i = j + 1
        nueva = []
        for nota, e in zip(ln, corr):
            if not e:
                continue
            t, a, b, p, txt = nota
            if e == "p":
                cont["propia"] += 1
            else:
                cont["otra_pista"] += 1
            h = altura(e, a, b, p)
            partes = dividir((t, a, b, h, txt), e)
            cont["dividida"] += len(partes) > 1
            nueva.extend(partes)
        if nueva:
            # si la primera nota oída no empieza la palabra, quitarle el espacio inicial no importa: se lee igual
            lineas.append(nueva)
    return lineas, cont


v1, c1 = voz("1")
v2_, c2 = voz("2")
print(f"{N1}: {len(v1)} líneas {c1}")
print(f"{N2}: {len(v2_)} líneas {c2}")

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
cab["TITLE"] = cab.get("TITLE", "").replace(" (prueba dueto)", "") + " (prueba dueto 2)"
lin = ["#" + k + ":" + v for k, v in cab.items()]
lin += [f"#P1:{N1}", f"#P2:{N2}", "#BPM:600", f"#GAP:{int(round(gap * 1000))}", "P1"] + bloque(v1) + ["P2"] + bloque(v2_) + ["E"]
open(SAL, "w", encoding="utf-8-sig", newline="\r\n").write("\n".join(lin) + "\n")
print("listo:", SAL)
