# PRUEBA: optimizador "letra a letra" (idea del usuario, 11-dic-2026). No toca el generador.
#
#   Escucha: el alineador fonético dice, cada 0,02 s, qué tan probable es cada letra (sin la opción "sigue igual").
#   Optimizador: recorre la letra EN ORDEN y decide en qué instante empieza y termina cada letra, con estas reglas:
#     1. Primero solo la voz principal. Cada palabra queda encontrada o "no encontrada aquí" (no se fuerza).
#     2. Las no encontradas tienen que estar en el hueco entre sus vecinas encontradas: se buscan en la pista de
#        coros SOLO dentro de ese hueco.
#     3. Lo que suena y no es letra (eco, efecto, coro que se adelanta) puede ir a "otra cosa", con un costo.
#     4. Nitidez: la voz débil (muy por debajo de la más fuerte del momento) cuenta poco; el silencio no es letra.
#     5. Familias de sonidos: D~T~CH, S~TH~H, O~A~U, Y~I... (se escribe distinto de como suena).
#     6. Una palabra empieza donde arranca el sonido (curva que empieza o volumen que sube): si no, cuesta.
# Uso: optimizador.py carpeta letra.txt   -> transcripciones/8-optimizador.json
import json
import os
import sys

import numpy as np
import torch

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ajuste  # noqa: E402
import curva  # noqa: E402
import reglas  # noqa: E402
import silabas as S  # noqa: E402
import v2  # noqa: E402
from silabas import normalizar  # noqa: E402

PARECIDOS = {
    "a": "oue", "e": "iay", "i": "eyj", "o": "auw", "u": "owy", "y": "iej",
    "d": "tcj", "t": "dch", "s": "hzct", "c": "ksth", "k": "cgq", "q": "kc", "g": "kj", "j": "ydcg",
    "h": "stf", "f": "vph", "v": "fbw", "b": "pv", "p": "bf", "w": "uv", "l": "rn", "r": "l", "n": "ml", "m": "n",
    "z": "s", "x": "ks",
}
PESO_PARECIDO = 0.5
OTRA_COSA = np.log(0.06)       # costo de decir "esto que suena no es letra"
SILENCIO_LETRA = np.log(1e-3)  # poner una letra donde no hay voz
SALTAR = 8.0                   # dejar una palabra "no encontrada aquí"
SIN_ARRANQUE = 0.8             # empezar palabra donde no arranca el sonido
CON_ARRANQUE = 0.8             # premio por empezar justo en un arranque


def escucha(y, model, sr=16000):
    """Probabilidad de cada letra por cuadro (sin 'nada'), en trozos de 30 s con margen."""
    chunk, margen = 30 * sr, 2 * sr
    partes, pos, total = [], 0, len(y)
    with torch.inference_mode():
        while pos < total:
            a, b = max(0, pos - margen), min(total, pos + chunk + margen)
            em, _ = model(y[a:b].unsqueeze(0).to("cuda"))
            pr = torch.softmax(em[0], -1).cpu()
            fps = pr.shape[0] / ((b - a) / sr)
            i0 = round((pos - a) / sr * fps)
            partes.append(pr[i0:i0 + round(min(chunk, total - pos) / sr * fps)])
            pos += chunk
    pr = torch.cat(partes)
    pr[:, 0] = 0
    pr = pr / pr.sum(1, keepdim=True).clamp(min=1e-9)
    return pr.numpy(), (total / sr) / pr.shape[0]


def a_cuadros(x, paso_x, n, seg):
    """Lleva una serie (cada paso_x s) a los cuadros del alineador."""
    idx = np.minimum(len(x) - 1, (np.arange(n) * seg / paso_x).astype(int))
    return x[idx]


class Pista:
    def __init__(self, y, voz10, db10, model, dic, db_ref10=None):
        self.pr, self.seg = escucha(y, model)
        n = self.pr.shape[0]
        self.n = n
        db = a_cuadros(db10, 0.01, n, self.seg)
        # "hay sonido" se mide por VOLUMEN, no por la curva de tono: las consonantes (s, sh, f, v) no tienen tono
        # pero suenan. Nitidez: 1 si suena fuerte (cerca de lo más fuerte de los ±2 s), 0 si está 30 dB abajo.
        # lo más fuerte del momento se mide con TODA la voz (principal y coros): un residuo débil en una pista
        # casi vacía no es "nítido" solo porque esa pista no tenga nada más fuerte
        ref = db if db_ref10 is None else a_cuadros(db_ref10, 0.01, n, self.seg)
        w = int(2.0 / self.seg)
        tope = np.array([ref[max(0, i - w):i + w].max() for i in range(n)])
        piso = max(-60.0, float(np.percentile(db, 95)) - 40.0)
        self.voz = (db > piso) & (db > tope - 30.0)
        self.nit = np.clip((db - (tope - 30.0)) / 15.0, 0, 1) * self.voz
        ar = curva.arranques(voz10, db10)
        self.arranque = np.zeros(n, bool)
        for t in ar:
            i = int(t / self.seg)
            self.arranque[max(0, i - 3):i + 4] = True
        self.dic = dic

    def puntaje_letra(self, c):
        """log-puntaje por cuadro de que suene la letra c (con sus parecidas), según nitidez."""
        p = self.pr[:, self.dic[c]].copy()
        for q in PARECIDOS.get(c, ""):
            if q in self.dic:
                p += PESO_PARECIDO * self.pr[:, self.dic[q]]
        lp = np.log(np.clip(p, 1e-4, 1))
        # voz nítida: lo que oye; sin voz: casi imposible; débil: entre medio
        return self.nit * lp + (1 - self.nit) * SILENCIO_LETRA * (1 - self.voz * 0.7)


def optimizar(pista, palabras, f0, f1, saltar=SALTAR):
    """palabras: [(texto normalizado, ...)]. Devuelve por palabra (inicio_s, fin_s) o None si no se encontró."""
    letras, de_palabra, primera, ultima = [], [], [], []
    for k, w in enumerate(palabras):
        cs = [c for c in w if c in pista.dic and c != "'"] or ["a"]
        primera.append(len(letras))
        for c in cs:
            letras.append(c)
            de_palabra.append(k)
        ultima.append(len(letras) - 1)
    L, N = len(letras), len(palabras)
    T = f1 - f0
    cache = {}
    em = np.zeros((T, L))
    for j, c in enumerate(letras):
        if c not in cache:
            cache[c] = pista.puntaje_letra(c)[f0:f1]
        em[:, j] = cache[c]
    otra = np.where(pista.voz[f0:f1], OTRA_COSA, 0.0)  # silencio = pausa gratis; voz que no es letra = costo
    arr = pista.arranque[f0:f1]
    NEG = -1e18
    # estados: huecos G_0..G_N (antes de cada palabra; G_N = después de la última) y letras
    G = np.full(N + 1, NEG)
    G[0] = 0.0
    Lt = np.full(L, NEG)
    bpG = np.zeros((T, N + 1), np.int32)   # >=0: vino de G_i (mismo i) o letra última; codificado abajo
    bpL = np.zeros((T, L), np.int8)        # 0 = se quedó, 1 = avanzó de la letra anterior, 2 = entró desde G
    saltoG = np.zeros((T, N + 1), np.int32)
    prim = np.array(primera)
    ult = np.array(ultima)
    es_prim = np.zeros(L, bool)
    es_prim[prim] = True
    for t in range(T):
        bonus = CON_ARRANQUE if arr[t] else -SIN_ARRANQUE
        # letras
        quedar = Lt
        avanzar = np.full(L, NEG)
        avanzar[1:] = Lt[:-1]
        avanzar[es_prim] = NEG  # la primera letra de una palabra no viene de la letra anterior...
        # ...sino del hueco G_k o directo desde la última letra de la palabra anterior
        entrar = np.full(L, NEG)
        entrar[prim] = G[:N] + bonus
        directo = np.full(L, NEG)
        directo[prim[1:]] = Lt[ult[:-1]] + bonus
        mejor = np.stack([quedar, avanzar, entrar, directo])  # 0 quedarse, 1 avanzar, 2 desde pausa, 3 pegada
        arg = mejor.argmax(0)
        nuevoL = mejor.max(0) + em[t]
        # huecos: quedarse (otra cosa / silencio) o llegar desde la última letra de la palabra anterior
        dG = np.full(N + 1, NEG)
        dG[1:] = Lt[ult]
        g_arg = np.where(G >= dG, -1, 1)
        nuevoG = np.maximum(G, dG) + otra[t]
        # saltar palabras en el mismo instante: G_j = max_i<=j (G_i - (j-i)*saltar)
        acc = nuevoG + np.arange(N + 1) * saltar
        idx = np.zeros(N + 1, np.int32)
        best, bi = NEG, 0
        for j in range(N + 1):
            if acc[j] >= best:
                best, bi = acc[j], j
            idx[j] = bi
        best_g = np.array([acc[idx[j]] - j * saltar for j in range(N + 1)])
        saltoG[t] = idx
        bpG[t] = g_arg
        bpL[t] = arg
        Lt, G = nuevoL, best_g
    # retroceso desde G_N al final
    res_ini = [None] * N
    res_fin = [None] * N
    estado = ("G", N)
    t = T - 1
    while t >= 0:
        tipo, i = estado
        if tipo == "G":
            src = saltoG[t][i]
            if src != i:
                estado = ("G", src)
                continue
            if bpG[t][i] == 1 and i > 0:  # llegó desde la última letra de la palabra i-1
                j = ult[i - 1]
                res_fin[i - 1] = (t) * pista.seg
                estado = ("L", j)
                t -= 1
                continue
            t -= 1
        else:
            k = de_palabra[i]
            a = bpL[t][i]
            if res_fin[k] is None:
                res_fin[k] = (t + 1) * pista.seg
            if a == 0:
                t -= 1
            elif a == 1:
                estado = ("L", i - 1)
                t -= 1
            elif a == 2:
                res_ini[k] = t * pista.seg
                estado = ("G", k)
                t -= 1
            else:  # pegada a la palabra anterior
                res_ini[k] = t * pista.seg
                res_fin[k - 1] = t * pista.seg
                estado = ("L", ult[k - 1])
                t -= 1
    off = f0 * pista.seg
    return [(res_ini[k] + off, res_fin[k] + off) if res_ini[k] is not None else None for k in range(N)]


def main():
    W, letra_f = sys.argv[1], sys.argv[2]
    lineas = [l.strip() for l in open(letra_f, encoding="utf-8").read().splitlines() if l.strip()]
    S.usar_idioma(S.detectar_idioma(lineas))
    VP, CO = v2.cargar(os.path.join(W, "voz-principal.mp3")), v2.cargar(os.path.join(W, "coros.mp3"))
    (mp, vp), (mc, vc) = ajuste.melodias(W, VP, CO)
    db_p, db_c = reglas._energia_db(VP), reglas._energia_db(CO)
    from torchaudio.pipelines import MMS_FA as bundle

    model = bundle.get_model(with_star=False).to("cuda").eval()
    dic = bundle.get_dict(star=None)
    P_ = Pista(VP, vp, db_p, model, dic)
    C_ = Pista(CO, vc, db_c, model, dic)
    pal = []
    for li, l in enumerate(lineas):
        for w in v2.convertir(l).split():
            if normalizar(w):
                pal.append((li, w, normalizar(w)))
    # 1) solo la voz principal
    r = optimizar(P_, [p[2] for p in pal], 0, P_.n)
    print(f"  principal: {sum(x is not None for x in r)} de {len(pal)} palabras", flush=True)
    # 2) huecos -> pista de coros, solo dentro del hueco
    k = 0
    while k < len(pal):
        if r[k] is not None:
            k += 1
            continue
        j = k
        while j < len(pal) and r[j] is None:
            j += 1
        a = r[k - 1][1] if k > 0 else 0.0
        b = r[j][0] if j < len(pal) else P_.n * P_.seg
        f0, f1 = int(a / C_.seg), min(C_.n, int(b / C_.seg))
        if f1 - f0 > 5:
            rc = optimizar(C_, [p[2] for p in pal[k:j]], f0, f1, saltar=30.0)
            for q, x in enumerate(rc):
                r[k + q] = x
            print(f"  hueco {a:6.1f}-{b:6.1f} s ({j - k} palabras: {' '.join(p[1] for p in pal[k:j])[:50]}) -> coros: "
                  f"{sum(x is not None for x in rc)}", flush=True)
        k = j
    filas = [{"w": p[1], "a": round(x[0], 3), "b": round(x[1], 3), "p": 1.0} for p, x in zip(pal, r) if x]
    os.makedirs(os.path.join(W, "transcripciones"), exist_ok=True)
    json.dump(filas, open(os.path.join(W, "transcripciones", "8-optimizador.json"), "w", encoding="utf-8"), ensure_ascii=False)
    print(f"  8-optimizador: {len(filas)} palabras ubicadas", flush=True)


if __name__ == "__main__":
    main()
