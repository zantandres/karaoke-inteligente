# PROTOTIPO: MÉTODO BASE (como lo definió el usuario).
#   1. Transcribo su voz (principal + coros) por trozos, con el tiempo de cada palabra.
#   2. Calzo transcripción y letra palabra por palabra, en orden: lo que se oyó claro queda donde se oyó.
#   3. Las palabras no oídas van entre sus vecinas oídas, en proporción a sus sílabas.
#   4. Con el sonido ajusto: inicio al arranque de curva más cercano (consonante antes), fin hasta la palabra
#      siguiente dejando un respiro mínimo (o donde se acaba la voz), tono = la curva; si la curva cambia de
#      tono dentro de la sílaba, "~".
#   5. Parche: una línea sin ninguna palabra oída queda como estaba en la versión anterior.
# Uso: base.py carpeta letra.txt anterior.txt salida.txt
import difflib
import os
import pickle
import re
import sys

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ajuste  # noqa: E402
import anclas  # noqa: E402
import curva  # noqa: E402
import reglas  # noqa: E402
import silabas as S  # noqa: E402
import v2  # noqa: E402
from silabas import normalizar, silabas  # noqa: E402

PASO = 0.01
RESPIRO = 0.05      # espacio mínimo entre sílabas para que la voz alcance a cambiar
SIMILAR = 0.6       # desde cuánto una palabra oída "es" la de la letra


def calzar(letra_w, oidas):
    """Alineación en orden (como un diff con parecido): índice de palabra de la letra -> palabra oída."""
    n, m = len(letra_w), len(oidas)
    sim = lambda i, j: difflib.SequenceMatcher(None, letra_w[i], oidas[j][2]).ratio()  # noqa: E731
    # programación dinámica por bandas (letra y transcripción avanzan juntas)
    INF = -1e9
    best = np.full((n + 1, m + 1), INF)
    best[0, :] = 0
    best[:, 0] = 0
    paso = {}
    for i in range(1, n + 1):
        lo = max(1, int(i * m / n) - 120)
        hi = min(m, int(i * m / n) + 120)
        for j in range(lo, hi + 1):
            s = sim(i - 1, j - 1)
            op = [(best[i - 1, j], "l"), (best[i, j - 1], "o")]
            if s >= SIMILAR:
                op.append((best[i - 1, j - 1] + s, "m"))
            v, o = max(op)
            best[i, j], paso[(i, j)] = v, o
    i, j = n, int(np.argmax(best[n]))
    par = {}
    while i > 0 and j > 0:
        o = paso.get((i, j), "l")
        if o == "m":
            par[i - 1] = j - 1
            i, j = i - 1, j - 1
        elif o == "l":
            i -= 1
        else:
            j -= 1
    return par


def despegar(oidas, ons, db, log=print):
    """Whisper adelanta el inicio de una palabra cuando la anterior se sostiene o se apaga despacio:
    1) PEGADA ("shiiine" ... "I've"): sale imposiblemente larga y empieza justo donde termina la otra -> empieza en
       el ÚLTIMO arranque de curva dentro de lo que Whisper le dio (o cerca de su final si no hay).
    2) EN LA COLA ("alone" ... "That"): empieza donde casi no suena (>= 12 dB bajo lo más fuerte de la palabra,
       al menos 0,2 s) -> empieza donde el volumen llega a 6 dB de su máximo.
    Devuelve las oídas y el conjunto de las que se movieron por volumen (su arranque se busca hacia adelante)."""
    out, por_volumen = [], set()
    for i, (a, b, w, p) in enumerate(oidas):
        k = max(1, len(silabas(w)))
        pegada = i > 0 and abs(a - oidas[i - 1][1]) <= 0.05
        if pegada and b - a > 0.6 * k + 0.4:
            dentro = [c for c in ons if a + 0.15 < c <= b + 0.1]
            a2 = max(dentro) if dentro else b - 0.25 * k
            log(f"  despegada '{w}': {a:.2f} -> {a2:.2f} (Whisper le daba {b - a:.1f} s)")
            a = a2
        else:
            j0, j1 = int(a / PASO), min(len(db), int(b / PASO))
            seg = db[j0:j1]
            if len(seg) >= 25:
                tope = float(seg.max())
                llega = int(np.argmax(seg >= tope - 6.0))
                if llega >= 20 and float(seg[:10].mean()) <= tope - 12.0:
                    log(f"  en la cola '{w}': {a:.2f} -> {a + llega * PASO:.2f} (empezaba {tope - seg[:10].mean():.0f} dB abajo)")
                    a = a + llega * PASO
                    por_volumen.add(len(out))
        out.append((a, b, w, p))
    return out, por_volumen


def main():
    W, letra_f, anterior_f, salida = sys.argv[1:5]
    lineas = [l.strip() for l in open(letra_f, encoding="utf-8").read().splitlines() if l.strip()]
    S.usar_idioma(S.detectar_idioma(lineas))
    cab, ANT = ajuste.leer(anterior_f)
    VP, CO = v2.cargar(os.path.join(W, "voz-principal.mp3")), v2.cargar(os.path.join(W, "coros.mp3"))
    n = min(len(VP), len(CO))
    AMBAS = VP[:n] + CO[:n]
    (mp, vp), (mc, vc) = ajuste.melodias(W, VP, CO)
    midi_u, voz_u, _ = ajuste.voz_unida(mp, vp, mc, vc, None, None)
    db_p, db_c = reglas._energia_db(VP), reglas._energia_db(CO)
    m = min(len(db_p), len(db_c), len(voz_u))
    midi_u, voz_u, db_u = midi_u[:m], voz_u[:m], np.maximum(db_p[:m], db_c[:m])
    ons = np.array(curva.arranques(voz_u, db_u))
    # 1. transcripción de su voz completa (guardada para no repetirla)
    f = os.path.join(W, "oidas-bien.pkl")
    if os.path.exists(f):
        oidas = pickle.load(open(f, "rb"))
    else:
        import torch

        os.add_dll_directory(os.path.join(os.path.dirname(torch.__file__), "lib"))
        from faster_whisper import WhisperModel

        wm = WhisperModel("small", device="cuda", compute_type="float16")
        oidas = transcribir_bien(VP, CO, vp, wm, log=print)
        pickle.dump(oidas, open(f, "wb"))
    oidas, por_volumen = despegar(oidas, ons, db_u)
    # palabras de la letra: (línea, texto original, normalizada, sílabas)
    P = []
    for li, l in enumerate(lineas):
        for w in v2.convertir(l).split():
            if normalizar(w):
                P.append([li, w, normalizar(w), silabas(w)])
    # 2. calzar
    par = calzar([p[2] for p in P], oidas)
    t = [None] * len(P)
    adelante = set()
    for i, j in par.items():
        t[i] = oidas[j][0]
        if j in por_volumen:
            adelante.add(i)
    # 3. no oídas: entre vecinas oídas, en proporción a las sílabas (parche: líneas sin ninguna oída)
    oidas_por_linea = {}
    for i, p in enumerate(P):
        if t[i] is not None:
            oidas_por_linea[p[0]] = oidas_por_linea.get(p[0], 0) + 1
    for li in range(len(lineas)):
        if li not in oidas_por_linea and li < len(ANT):  # parche: como estaba antes
            idx = [i for i, p in enumerate(P) if p[0] == li]
            ws = curva._palabras(ANT[li])
            for k, i in enumerate(idx):
                if k < len(ws):
                    t[i] = ANT[li][ws[k][0]][1]
    conocidos = [i for i in range(len(P)) if t[i] is not None]
    for i in range(len(P)):
        if t[i] is None:
            a = max([x for x in conocidos if x < i], default=None)
            b = min([x for x in conocidos if x > i], default=None)
            if a is None or b is None:
                t[i] = (t[b] - 0.3 * (b - i)) if a is None else (t[a] + 0.3 * (i - a))
            else:
                sa = sum(len(P[x][3]) for x in range(a, i))
                sb = sum(len(P[x][3]) for x in range(a, b))
                t[i] = t[a] + (t[b] - t[a]) * sa / max(1, sb)
    # 4. ajustar con el sonido: inicio al arranque de curva más cercano (consonante antes), en orden
    for i in range(len(P)):
        cerca = [c for c in ons if (t[i] - 0.05 if i in adelante else t[i] - 0.3) <= c <= t[i] + 0.3]
        if cerca:
            c = min(cerca, key=lambda c: abs(c - t[i]))
            t[i] = c - (0.1 if P[i][2][:1] not in "aeiou" else 0.03)
        if i > 0 and t[i] < t[i - 1] + 0.08 * len(P[i - 1][3]):
            t[i] = t[i - 1] + 0.08 * len(P[i - 1][3])
    notas = []
    for i, (li, w, nw, sils) in enumerate(P):
        ini = t[i]
        fin_max = (t[i + 1] - RESPIRO) if i + 1 < len(P) else ini + 1.5
        if i + 1 == len(P) or P[i + 1][0] != li:
            fin_max = min(fin_max, ini + 4.0)
        # fin: donde se acaba la voz (sin pasar a la palabra siguiente)
        j0, j1 = int(ini / PASO), int(fin_max / PASO)
        # solo cuenta la voz que suena de verdad: un soplido 20 dB bajo lo más fuerte de la palabra ya no es ella
        tope = float(db_u[j0:j1].max()) if j1 > j0 else -99.0
        seg = voz_u[j0:j1] & (db_u[j0:j1] >= tope - 20.0)
        if seg.any():
            ult = j0 + int(np.where(seg)[0][-1]) + 1
            fin = max(ini + 0.08 * len(sils), min(fin_max, ult * PASO))
        else:
            fin = min(fin_max, ini + 0.25 * len(sils))
        # sílabas: cortes en arranques internos de la curva si los hay; si no, partes iguales
        k = len(sils)
        # el arranque de la propia palabra no es corte, ni uno en la cola casi muda
        internos = [c for c in ons if ini + 0.15 < c < fin - 0.06 and db_u[int(c / PASO):int(c / PASO) + 10].max() >= tope - 15.0]
        if len(internos) >= k - 1 and k > 1:
            cortes = sorted(internos, key=lambda c: -abs(db_u[int(c / PASO) - 2] - db_u[int(c / PASO)]))[:k - 1]
            cortes = sorted(cortes)
        else:
            cortes = [ini + (fin - ini) * q / k for q in range(1, k)]
        bordes = [ini] + cortes + [fin]
        for q, s in enumerate(sils):
            a, b = bordes[q], bordes[q + 1] - (RESPIRO if q + 1 < k else 0)
            texto = (" " if q == 0 and notas and notas[-1][0] == li else "") + s
            partes = v2.notas_de_tramo(a, max(a + 0.05, b), midi_u, voz_u, PASO)
            for z, (x, y, nota) in enumerate(partes):
                if nota is None:
                    nota = notas[-1][3] if notas else 60
                notas.append((li, x, y, int(nota), texto if z == 0 else "~"))
    cab = {k: v for k, v in cab.items() if k not in ("BPM", "GAP")}
    cab["TITLE"] = cab.get("TITLE", "").replace("(prueba anclas)", "(prueba base)")
    v2.escribir_ultrastar(notas, cab, salida)
    oid = sum(1 for x in t if x is not None)
    print(f"palabras de la letra: {len(P)} | calzadas con lo oído: {len(par)} | líneas sin nada oído (parche): {len(lineas) - len(oidas_por_linea)}")



def transcribir_bien(VP, CO, vp, wm, trozo=30.0, paso=25.0, log=lambda *a: None):
    """Cada pista POR SEPARADO (sumadas, Whisper no oye nada). Voz principal manda; coros solo donde la principal
    no canta. Whisper dice QUÉ y CUÁNDO aproximado; el alineador fonético afina el cuándo dentro de cada frase
    (si difieren en más de 0,4 s, gana Whisper: su texto traía basura)."""
    out = []
    for nombre, aud in (("p", VP), ("c", CO)):
        y = aud.numpy()
        total, t, borde = len(y) / 16000, 0.0, (trozo - paso) / 2
        while t < total:
            clip = aud[int(t * 16000):int((t + trozo) * 16000)]
            segs, _ = wm.transcribe(clip.numpy(), language=S.IDIOMA, beam_size=5, vad_filter=False,
                                    condition_on_previous_text=False, word_timestamps=True)
            for s in segs:
                ws = [w for w in s.words or [] if normalizar(w.word)]
                if not ws:
                    continue
                a, b = max(0.0, s.start - 0.3), min(len(clip) / 16000, s.end + 0.3)
                try:
                    u = v2.ubicar(clip[int(a * 16000):int(b * 16000)], [" ".join(w.word.strip() for w in ws)],
                                  pistas=False, palabras_oidas=[], castigo_silencio=0.0)
                except Exception:
                    u = []
                fina = {i: sp[0][0] + a for i, (li, w, sp) in enumerate(u) if sp}
                for i, w in enumerate(ws):
                    tw = w.start
                    if i in fina and abs(fina[i] - tw) <= 0.4:
                        tw = fina[i]
                    tw += t
                    if (t == 0 or tw >= t + borde) and (tw < t + trozo - borde or t + paso >= total):
                        out.append((tw, w.end + t, normalizar(w.word), w.probability, nombre))
            t += paso
    # coros solo donde la voz principal no canta
    final = []
    for x in out:
        j = int(x[0] / PASO)
        if x[4] == "p" or vp[max(0, j - 20):j + 40].mean() < 0.3:
            final.append(x)
    final.sort()
    log(f"oídas: {len(final)} (principal {sum(1 for x in final if x[4] == 'p')}, coros {sum(1 for x in final if x[4] == 'c')})")
    return [x[:4] for x in final]


if __name__ == "__main__":
    main()
