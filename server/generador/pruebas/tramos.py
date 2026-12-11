# PRUEBA (no toca el generador):
#   0 · escucha cruda: qué letra oye el alineador fonético en cada cuadro de 0,02 s (las repetidas se agrupan)
#   6 · por tramos: cada línea de la letra se ubica con el alineador SOLO dentro de su ventana, marcada por las
#       anclas de Whisper (palabras oídas con seguridad, de duración posible, que calzan con la letra).
#       Un tropiezo queda encerrado en su línea y no arrastra al resto de la canción.
# Uso: tramos.py carpeta letra.txt   (deja transcripciones/0-cruda.json y 6-tramos.json)
import json
import os
import pickle
import sys

import numpy as np
import torch

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import silabas as S  # noqa: E402
import v2  # noqa: E402
from base import calzar  # noqa: E402
from silabas import normalizar, silabas  # noqa: E402


def guardar(W, nombre, filas):
    os.makedirs(os.path.join(W, "transcripciones"), exist_ok=True)
    json.dump([{"w": w, "a": round(a, 3), "b": round(b, 3), "p": round(float(p), 3)} for a, b, w, p in filas],
              open(os.path.join(W, "transcripciones", nombre + ".json"), "w", encoding="utf-8"), ensure_ascii=False)
    print(f"  {nombre}: {len(filas)}", flush=True)


def cruda(em, seg, dic):
    """Cada cuadro: la letra más probable (sin contar "nada" ni el comodín) si pasa de 0,2. Las seguidas se agrupan."""
    inv = {i: c for c, i in dic.items()}
    pr = em.exp().clone()
    pr[:, 0] = 0
    pr[:, dic["*"]] = 0
    pr = pr / (1 - em.exp()[:, dic["*"]]).clamp(min=1e-6)[:, None]  # el comodín no cuenta: se renormaliza sin él
    prob, idx = pr.max(dim=1)
    prob, idx = prob.numpy(), idx.numpy()
    out, k = [], 0
    while k < len(idx):
        j = k
        while j < len(idx) and idx[j] == idx[k] and prob[j] > 0.2:
            j += 1
        if j == k:
            k += 1
            continue
        out.append((k * seg, j * seg, inv.get(int(idx[k]), "?").upper(), float(prob[k:j].mean())))
        k = j
    return out


def main():
    W, letra_f = sys.argv[1], sys.argv[2]
    lineas = [l.strip() for l in open(letra_f, encoding="utf-8").read().splitlines() if l.strip()]
    S.usar_idioma(S.detectar_idioma(lineas))
    # se escuchan las DOS pistas juntas: en coros doblados el separador reparte la voz y la principal sola queda
    # casi muda para el alineador (Glum 0:40-0:52: 8 letras oídas sola, 34 sumada)
    VP, CO = v2.cargar(os.path.join(W, "voz-principal.mp3")), v2.cargar(os.path.join(W, "coros.mp3"))
    n = min(len(VP), len(CO))
    em, seg = v2.emisiones(VP[:n] + CO[:n])
    from torchaudio.pipelines import MMS_FA as bundle

    dic = bundle.get_dict(star="*")
    tok, aligner = bundle.get_tokenizer(), bundle.get_aligner()
    guardar(W, "0-cruda", cruda(em, seg, dic))

    # palabras de la letra y anclas
    P = []  # (línea, original, normalizada)
    for li, l in enumerate(lineas):
        for w in v2.convertir(l).split():
            if normalizar(w):
                P.append((li, w, normalizar(w)))
    oidas = pickle.load(open(os.path.join(W, "oidas-bien.pkl"), "rb"))
    par = calzar([p[2] for p in P], oidas)
    ancla = {}
    for i, j in par.items():
        a, b, w, p = oidas[j]
        if p >= 0.5 and b - a <= 0.6 * max(1, len(silabas(P[i][2]))) + 0.4:
            ancla[i] = (a, b)
    print(f"  anclas: {len(ancla)} de {len(P)} palabras", flush=True)

    # núcleo de cada línea (de sus anclas, estirado por las palabras sin ancla a cada lado)
    nucleo = {}
    for li in range(len(lineas)):
        idx = [i for i, p in enumerate(P) if p[0] == li]
        an = [i for i in idx if i in ancla]
        if an:
            antes, despues = an[0] - idx[0], idx[-1] - an[-1]
            nucleo[li] = (ancla[an[0]][0] - 0.4 * antes, ancla[an[-1]][1] + 0.5 * despues)
    total = em.shape[0] * seg
    filas = []
    for li in range(len(lineas)):
        prev = max([nucleo[k][1] for k in nucleo if k < li], default=0.0)
        sig = min([nucleo[k][0] for k in nucleo if k > li], default=total)
        if li in nucleo:
            a, b = nucleo[li]
            a, b = max(a - 0.8, prev - 0.3), min(b + 0.8, sig + 0.3)
        else:
            a, b = prev - 0.3, sig + 0.3
        a, b = max(0.0, a), min(total, max(b, a + 1.0))
        f0, f1 = int(a / seg), int(b / seg)
        pal = [p for p in P if p[0] == li]
        transcript = ["*"] + [p[2] for p in pal] + ["*"]
        try:
            spans = aligner(em[f0:f1].clone(), tok(transcript))
        except Exception as e:  # ventana muy corta para la línea
            print(f"  línea {li + 1}: no se pudo ({e})", flush=True)
            continue
        for k, p in enumerate(pal):
            sp = spans[k + 1]
            if sp:
                filas.append((a + sp[0].start * seg, a + sp[-1].end * seg, p[1], float(np.mean([s.score for s in sp]))))
    guardar(W, "6-tramos", filas)


if __name__ == "__main__":
    main()
