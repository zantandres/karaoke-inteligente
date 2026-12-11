# PRUEBA 9: dos niveles. No toca el generador.
#   Global: dónde empieza cada línea = anclas de Whisper (palabras oídas seguras, de duración posible, que calzan
#           con la letra). Líneas sin anclas: repartidas entre sus vecinas por sílabas.
#   Local:  dentro de la ventana de cada línea (desde un poco antes de su ancla, nunca antes de donde terminó la
#           anterior, hasta donde empieza la siguiente), el optimizador letra a letra: principal y, si faltan
#           palabras, la pista de coros en ese hueco.
# Uso: lineas_ancladas.py carpeta letra.txt   -> transcripciones/9-lineas-ancladas.json
import json
import os
import pickle
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ajuste  # noqa: E402
import optimizador as O  # noqa: E402
import reglas  # noqa: E402
import silabas as S  # noqa: E402
import v2  # noqa: E402
from base import calzar  # noqa: E402
from silabas import normalizar, silabas  # noqa: E402

ANTES = 1.0  # cuánto antes de su ancla se puede empezar a buscar una línea


def anclas_de_linea(lineas, pal, oidas):
    """Inicio estimado de cada línea según lo que Whisper oyó con seguridad."""
    par = calzar([p[2] for p in pal], oidas)
    t = {}
    for i, j in par.items():
        a, b, w, p = oidas[j]
        if p >= 0.5 and b - a <= 0.6 * max(1, len(silabas(pal[i][2]))) + 0.4:
            t[i] = a
    ini = {}
    for li in range(len(lineas)):
        idx = [i for i, p in enumerate(pal) if p[0] == li]
        an = [i for i in idx if i in t]
        if an:
            # lo que hay antes de la primera palabra anclada se estima a ~0,25 s por sílaba
            sil_antes = sum(len(silabas(pal[i][2])) for i in idx if i < an[0])
            ini[li] = t[an[0]] - 0.25 * sil_antes
    # líneas sin ancla: entre sus vecinas, en proporción a las sílabas
    sil = [sum(len(silabas(p[2])) for p in pal if p[0] == li) for li in range(len(lineas))]
    for li in range(len(lineas)):
        if li in ini:
            continue
        a = max([k for k in ini if k < li], default=None)
        b = min([k for k in ini if k > li], default=None)
        if a is None or b is None:
            ini[li] = (ini[b] - 2.0 * (b - li)) if a is None else (ini[a] + 2.5 * (li - a))
        else:
            ini[li] = ini[a] + (ini[b] - ini[a]) * sum(sil[a:li]) / max(1, sum(sil[a:b]))
    return [max(0.0, ini[li]) for li in range(len(lineas))], len(t)


def main():
    W, letra_f = sys.argv[1], sys.argv[2]
    lineas = [l.strip() for l in open(letra_f, encoding="utf-8").read().splitlines() if l.strip()]
    S.usar_idioma(S.detectar_idioma(lineas))
    VP, CO = v2.cargar(os.path.join(W, "voz-principal.mp3")), v2.cargar(os.path.join(W, "coros.mp3"))
    (mp, vp), (mc, vc) = ajuste.melodias(W, VP, CO)
    from torchaudio.pipelines import MMS_FA as bundle

    model = bundle.get_model(with_star=False).to("cuda").eval()
    dic = bundle.get_dict(star=None)
    import numpy as np

    db_p, db_c = reglas._energia_db(VP), reglas._energia_db(CO)
    m = min(len(db_p), len(db_c))
    db_u = np.maximum(db_p[:m], db_c[:m])
    P_ = O.Pista(VP, vp, db_p, model, dic, db_u)
    C_ = O.Pista(CO, vc, db_c, model, dic, db_u)
    pal = [(li, w, normalizar(w)) for li, l in enumerate(lineas) for w in v2.convertir(l).split() if normalizar(w)]
    oidas = pickle.load(open(os.path.join(W, "oidas-bien.pkl"), "rb"))
    ini, n_anclas = anclas_de_linea(lineas, pal, oidas)
    print(f"  anclas: {n_anclas} palabras", flush=True)
    total = P_.n * P_.seg
    filas, fin_prev = [], 0.0
    for li in range(len(lineas)):
        idx = [i for i, p in enumerate(pal) if p[0] == li]
        a = max(fin_prev + 0.02, ini[li] - ANTES)
        b = ini[li + 1] - 0.05 if li + 1 < len(lineas) else total
        b = max(b, a + 0.3 * len(idx))
        f0, f1 = int(a / P_.seg), min(P_.n, int(b / P_.seg))
        ws = [pal[i][2] for i in idx]
        r = O.optimizar(P_, ws, f0, f1)
        # huecos -> coros, solo dentro del hueco
        k = 0
        while k < len(r):
            if r[k] is not None:
                k += 1
                continue
            j = k
            while j < len(r) and r[j] is None:
                j += 1
            ha = r[k - 1][1] if k > 0 else a
            hb = r[j][0] if j < len(r) else b
            g0, g1 = int(ha / C_.seg), min(C_.n, int(hb / C_.seg))
            if g1 - g0 > 5:
                rc = O.optimizar(C_, ws[k:j], g0, g1, saltar=30.0)
                for q, x in enumerate(rc):
                    r[k + q] = x
            k = j
        for i, x in zip(idx, r):
            if x:
                filas.append({"w": pal[i][1], "a": round(x[0], 3), "b": round(x[1], 3), "p": 1.0})
        hechos = [x for x in r if x]
        if hechos:
            fin_prev = max(fin_prev, hechos[-1][1])
    json.dump(filas, open(os.path.join(W, "transcripciones", "9-lineas-ancladas.json"), "w", encoding="utf-8"), ensure_ascii=False)
    print(f"  9-lineas-ancladas: {len(filas)} de {len(pal)} palabras", flush=True)


if __name__ == "__main__":
    main()
