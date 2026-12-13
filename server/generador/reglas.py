# Reglas de "dónde se canta cada línea" (canciones de un cantante), usadas por el generador 2.
#   1. Línea en la VOZ PRINCIPAL              -> se ubica ahí, normal.
#   2. Línea solo en los COROS (sin chocar)    -> se ubica sobre la pista de coros, normal.
#   3. Línea que se oye MUY SUAVE              -> opcional (F: se ve, no resta puntos).
#   4. Línea que no se oye en ninguna pista    -> se quita.
#   5. Coros/opcionales que chocan con la voz principal -> manda la principal (se sacan).
#   6. Partes habladas/gritadas sin melodía    -> rap (R: se puntúa el ritmo, no la nota).
#   7. Vocalizaciones (woh, oh, yeah, eh) no se exigen en la transcripción (nunca las escribe).
#   8. Coro detectado solo por volumen: exige tono de voz en la pista de coros.
#   9. REGLA DE VOZ (12-dic): una línea de la principal pasa al coro solo si el coro suena igual o más fuerte
#      (>= principal - 3 dB) y además dice mejor la letra (alineación forzada). Glum 39/39, Caramelo 61/61.
#  10. RESPUESTAS DEL CORO (12-dic): grupo de líneas cortas del coro (<= 3 palabras o <= 1,5 s) rodeado por la
#      voz principal -> opcionales (F). Objeción denegada: "¡como idiota!" (aprobado por el usuario).
#  11. CORO SOLO (13-dic): donde la voz principal calla y el coro canta fuerte (>= 1 s; p. ej. un coro con efecto que
#      el separador dejó entero en la pista de coros), la primera pasada escucha el coro para ubicar la letra.
#      Sin esto la letra se apretaba donde sí hay voz principal (Blank Space 58-66 s) y el tramo quedaba vacío.
# Lo que una regla saca se devuelve aparte (ocultas) para guardarlo invisible.
# Probado primero aparte (pruebas/reglas.py) con "Objeción denegada" (31 minutos) y aprobado por el usuario.
import difflib
import os
import re
import sys


import numpy as np
import torch

import v2
from silabas import normalizar, silabas


def _db_tramo(voz16, a, b):
    x = voz16[max(0, int(a * 16000)):max(0, int(b * 16000))].numpy()
    return float(20 * np.log10(np.sqrt((x ** 2).mean()) + 1e-9)) if len(x) else -180.0


class Legibilidad:
    """Qué tan bien dice una pista una línea de la letra: media de la seguridad del alineador fonético (MMS)
    en los cuadros con letra, alineando a la fuerza el texto en ese tramo. Más cerca de 0 = se entiende mejor."""

    def __init__(self, pistas):
        import torch
        from torchaudio.pipelines import MMS_FA as bundle

        self.torch = torch
        self.tok = bundle.get_tokenizer()
        model = bundle.get_model(with_star=False).to(v2.DEV).eval()
        self.em = {}
        for clave, y in pistas.items():
            sr, ch, mg = 16000, 30 * 16000, 2 * 16000
            partes, pos = [], 0
            with torch.inference_mode():
                while pos < len(y):
                    a, b = max(0, pos - mg), min(len(y), pos + ch + mg)
                    e, _ = model(y[a:b].unsqueeze(0).to(v2.DEV))
                    e = torch.log_softmax(e[0], -1).cpu()
                    fps = e.shape[0] / ((b - a) / sr)
                    i0 = round((pos - a) / sr * fps)
                    partes.append(e[i0:i0 + round(min(ch, len(y) - pos) / sr * fps)])
                    pos += ch
            self.em[clave] = torch.cat(partes)
            self.seg = (len(y) / sr) / self.em[clave].shape[0]
        del model

    def puntaje(self, clave, a, b, linea):
        import torchaudio.functional as AF

        palabras = [normalizar(w) for w in v2.convertir(linea).split() if normalizar(w)]
        if not palabras:
            return -9.0
        E = self.em[clave]
        f0, f1 = max(0, int(a / self.seg)), min(E.shape[0], int(b / self.seg))
        t = [x for w in self.tok(palabras) for x in w]
        if f1 - f0 < len(t) + 2:
            return -9.0
        al, sc = AF.forced_align(E[f0:f1].unsqueeze(0), self.torch.tensor([t], dtype=self.torch.int32), blank=0)
        s = sc[0][al[0] != 0]
        return float(s.mean()) if len(s) else -9.0


def _parecido_cerca(linea, palabras_oidas, t0, t1, margen=3.0):
    """Qué tan bien calza el texto de la línea con lo oído cerca de [t0, t1] (0 a 1), y dónde."""
    obj = " ".join(normalizar(w) for w in v2.convertir(linea).split() if normalizar(w))
    n = len(obj.split())
    cerca = [p for p in palabras_oidas if t0 - margen <= p[0] <= t1 + margen]
    mejor = (0.0, None, None)
    for i in range(len(cerca)):
        for L in (n - 1, n, n + 1):
            if L < 1 or i + L > len(cerca):
                continue
            r = difflib.SequenceMatcher(None, obj, " ".join(p[2] for p in cerca[i:i + L])).ratio()
            if r > mejor[0]:
                mejor = (r, cerca[i][0], cerca[i + L - 1][1])
    return mejor


VOCAL = re.compile(r"^(w?o+h?|u+h?|a+h?|e+h?|ey|yeah|ye+|mm+|na+|la+|ah+|uo+)$")


def es_vocalizacion(linea):
    """"Woh-oh-oh", "Oh-oh, eh", "Yeah": la transcripción nunca las escribe, no se le exigen."""
    ws = [w for w in re.split(r"[\s\-,.!¡?¿']+", linea.lower()) if w]
    return bool(ws) and all(VOCAL.match(w) for w in ws)


def _tramos_largos(m, min_len, cerrar):
    """Máscara por cuadro: cierra huecos cortos (< cerrar) y deja solo tramos de al menos min_len cuadros."""
    m = m.copy()
    idx = np.flatnonzero(np.diff(np.r_[0, m.astype(np.int8), 0]))
    ini, fin = idx[0::2], idx[1::2]
    for a, b in zip(fin[:-1], ini[1:]):
        if b - a < cerrar:
            m[a:b] = True
    idx = np.flatnonzero(np.diff(np.r_[0, m.astype(np.int8), 0]))
    for a, b in zip(idx[0::2], idx[1::2]):
        if b - a < min_len:
            m[a:b] = False
    return m


def voz_para_ubicar(VP, CO, db_p, db_c, FUERTE, log):
    """Voz principal + el coro SOLO en los tramos donde la principal calla y el coro canta fuerte (regla 11)."""
    if os.environ.get("KARAOKE_SIN_CORO_SOLO"):
        return VP
    n = min(len(db_p), len(db_c))
    solo = _tramos_largos((db_p[:n] <= FUERTE - 6) & (db_c[:n] > FUERTE), min_len=100, cerrar=40)
    if not solo.any():
        return VP
    idx = np.flatnonzero(np.diff(np.r_[0, solo.astype(np.int8), 0]))
    log("coro solo (se escucha el coro para ubicar):", [(round(a / 100, 1), round(b / 100, 1)) for a, b in zip(idx[0::2], idx[1::2])])
    suave = np.convolve(solo.astype(np.float32), np.ones(10) / 10, mode="same")  # rampa de 0,1 s
    m = np.repeat(suave, 160)
    L = min(len(VP), len(CO))
    m = np.pad(m, (0, max(0, L - len(m))))[:L]
    out = VP.clone()
    out[:L] += CO[:L] * torch.from_numpy(m)
    return out


def _energia_db(voz16):
    import librosa

    rms = librosa.feature.rms(y=voz16.numpy(), frame_length=640, hop_length=160)[0]
    return 20 * np.log10(rms + 1e-9)


def pulir(notas, ocultas, decision, lineas, db_p, db_c, FUERTE, log):
    """Últimos retoques (12-dic, Arcángel):
    b) (primero) cada sílaba (con sus "~") se recorta al tramo donde suena a <= 12 dB de su punto más fuerte:
       corta colas que se apagan (eco/efecto), arrastres que casi no se oyen y sílabas puestas sobre silencio.
    a) adlibs: línea de <= 2 palabras separada de las demás (>= 0,6 s) -> opcional; si además suena bajito -> invisible.
    c) un "~" encima de una línea invisible se quita (lo invisible no se rellena con la nota de al lado)."""
    import numpy as np

    def db_de(li):
        return db_c if decision[li][0] == "coros" else db_p

    def seg(d, a, b):
        x = d[int(a * 100):max(int(a * 100) + 1, int(b * 100))]
        return x if len(x) else np.array([-200.0])

    notas = sorted(notas, key=lambda n: (n[1], n[0]))
    # b) cada sílaba a donde suena
    nuevas, cambios = [], 0
    i = 0
    while i < len(notas):
        j = i + 1
        while j < len(notas) and notas[j][0] == notas[i][0] and notas[j][4].strip().startswith("~"):
            j += 1
        grupo = notas[i:j]
        i = j
        a, b = grupo[0][1], grupo[-1][2]
        d = db_de(grupo[0][0])
        x = seg(d, a, b)
        pico = float(x.max())
        on = x >= max(pico - 12, FUERTE - 15)
        # solo cuenta lo que suena seguido (>= 0,05 s): un instante suelto es la cola de la sílaba vecina
        fuerte, k0 = [], None
        for k in range(len(on) + 1):
            if k < len(on) and on[k]:
                k0 = k if k0 is None else k0
            elif k0 is not None:
                if k - k0 >= 5:
                    fuerte += list(range(k0, k))
                k0 = None
        if pico < FUERTE - 15 or not len(fuerte):
            nuevas += grupo  # no se oye nada claro: se deja como está
            continue
        a2 = max(a, a + fuerte[0] / 100)
        b2 = min(b, a + (fuerte[-1] + 1) / 100)
        if b2 - a2 < 0.08:
            b2 = min(b, a2 + 0.08)
        if a2 - a < 0.05 and b - b2 < 0.1:
            nuevas += grupo
            continue
        cambios += 1
        texto = grupo[0][4]
        resto = []
        for n in grupo:
            na, nb = max(n[1], a2), min(n[2], b2)
            if nb - na >= 0.04:
                resto.append((n[0], na, nb, n[3], n[4], n[5]))
        if not resto:
            resto = [(grupo[0][0], a2, b2, grupo[0][3], texto, grupo[0][5])]
        if resto[0][4] != texto:  # la sílaba conserva su texto aunque su primera parte se haya ido
            resto[0] = resto[0][:4] + (texto,) + resto[0][5:]
        nuevas += resto
    if cambios:
        log(f"sílabas ajustadas a donde suenan: {cambios}")
    notas = sorted(nuevas, key=lambda n: (n[1], n[0]))

    # d) primera sílaba casi muda (>= 12 dB bajo el resto de la línea): quedó adelantada sobre silencio;
    #    se pega justo antes de la sílaba siguiente (p. ej. el "Es" de "Escalade").
    movidas = 0
    for li in sorted(set(n[0] for n in notas)):
        idx = [k for k, n in enumerate(notas) if n[0] == li]
        if len(idx) < 3 or notas[idx[1]][4].strip().startswith("~"):
            continue
        n0, n1 = notas[idx[0]], notas[idx[1]]
        d = db_de(li)
        p = float(np.median(seg(d, n0[1], n0[2])))
        r = float(np.median(np.concatenate([seg(d, notas[k][1], notas[k][2]) for k in idx[1:]])))
        largo = n0[2] - n0[1]
        nuevo_ini = n1[1] - 0.05 - largo
        if r - p >= 12 and nuevo_ini - n0[1] > 0.1:
            notas[idx[0]] = (n0[0], nuevo_ini, nuevo_ini + largo) + n0[3:]
            movidas += 1
    if movidas:
        log(f"primeras sílabas mudas pegadas a la siguiente: {movidas}")

    # a) adlibs
    lineas_v = sorted(set(n[0] for n in notas))
    rango = {li: (min(n[1] for n in notas if n[0] == li), max(n[2] for n in notas if n[0] == li)) for li in lineas_v}
    adlib_f, adlib_fuera = set(), set()
    corta = {li: len(v2.convertir(lineas[li]).split()) <= 2 for li in lineas_v}
    k = 0
    while k < len(lineas_v):
        if not corta[lineas_v[k]]:
            k += 1
            continue
        j = k
        while j + 1 < len(lineas_v) and corta[lineas_v[j + 1]]:
            j += 1  # varias líneas cortas seguidas (p. ej. "Yeah" / "Bizarrap") se evalúan juntas
        grupo = lineas_v[k:j + 1]
        a, b = rango[grupo[0]][0], rango[grupo[-1]][1]
        antes = a - rango[lineas_v[k - 1]][1] if k > 0 else 9
        despues = rango[lineas_v[j + 1]][0] - b if j + 1 < len(lineas_v) else 9
        k = j + 1
        # e) suelta lejos de todo (> 5 s de silencio antes o después, sin contar el inicio/fin de la canción):
        #    suele ser una palabra que quedó lejos de donde se canta (p. ej. "Yeah / Bizarrap" del final) -> invisible
        primera, ultima = k - len(grupo) == 0, j + 1 >= len(lineas_v)
        if max(0 if primera else antes, 0 if ultima else despues) > 5:
            adlib_fuera.update(grupo)
            continue
        if antes < 0.6 or despues < 0.6:
            continue
        for li in grupo:
            # volumen donde hay notas (no en los silencios entre sílabas)
            nivel = float(np.median(np.concatenate([seg(db_de(li), n[1], n[2]) for n in notas if n[0] == li])))
            (adlib_fuera if nivel < FUERTE - 10 else adlib_f).add(li)  # solo lo casi inaudible queda invisible
    if adlib_f or adlib_fuera:
        log("adlibs -> opcional:", [lineas[i][:25] for i in sorted(adlib_f)], "| invisibles:", [lineas[i][:25] for i in sorted(adlib_fuera)])
    ocultas = ocultas + [n for n in notas if n[0] in adlib_fuera]
    notas = [(n[0], n[1], n[2], n[3], n[4], "F") if n[0] in adlib_f else n for n in notas if n[0] not in adlib_fuera]
    for li in adlib_fuera:
        decision[li] = ("adlib", decision[li][1])

    # c) "~" encima de lo invisible
    tramos_o = []
    for li in set(n[0] for n in ocultas):
        ns = [n for n in ocultas if n[0] == li]
        tramos_o.append((min(n[1] for n in ns), max(n[2] for n in ns)))
    antes = len(notas)
    notas = [n for n in notas if not (n[4].strip().startswith("~") and any(
        min(n[2], y) - max(n[1], x) > 0.5 * (n[2] - n[1]) for x, y in tramos_o))]
    if len(notas) < antes:
        log(f"'~' quitados por pisar lo invisible: {antes - len(notas)}")
    return notas, ocultas


def ubicar_con_reglas(VP, CO, lineas, oido_p, oido_c, dbg=False):
    """VP/CO: voz principal y coros (16 kHz). oido_*: palabras oídas (inicio, fin, palabra, prob).
    Devuelve (notas, decisiones): notas = [(línea, inicio, fin, midi, texto, tipo)]."""
    log = (lambda *a: print(*a, file=sys.stderr)) if dbg else (lambda *a: None)
    db_p, db_c = _energia_db(VP), _energia_db(CO)
    ref_db = float(np.percentile(db_p, 95))  # volumen de las partes fuertes de la voz principal
    FUERTE, SUAVE = ref_db - 25, ref_db - 45  # sobre FUERTE se canta claro; entre SUAVE y FUERTE, apenas se oye
    VPu = voz_para_ubicar(VP, CO, db_p, db_c, FUERTE, log)  # regla 11

    # ---- pasada 1 (repetida): ¿qué líneas canta la voz principal? Las que la transcripción NO oye en la voz
    # principal se sacan y se vuelve a ubicar el resto (para que no aplasten a las demás).
    def evaluar(ids):
        ub = v2.ubicar(VPu, [lineas[i] for i in ids], pistas=True, palabras_oidas=oido_p)
        por = {}
        for k, w, sp in ub:
            if sp:
                por.setdefault(ids[k], []).append(sp)
        res = {}
        for li in ids:
            sps = por.get(li, [])
            if not sps:
                res[li] = (False, None, 0.0)
                continue
            t0, t1 = sps[0][0][0], sps[-1][-1][1]
            i0, i1 = int(t0 * 100), max(int(t0 * 100) + 1, int(t1 * 100))
            act = float(np.mean(db_p[i0:i1] > FUERTE))
            sil = sum(len(silabas(w)) for w in v2.convertir(lineas[li]).split())
            ritmo = sil / max(0.05, t1 - t0)
            r_p, _, _ = _parecido_cerca(lineas[li], oido_p, t0, t1)
            ok = act >= 0.4 and ritmo <= 9 and (r_p >= 0.45 or len(lineas[li].split()) <= 2 or es_vocalizacion(lineas[li]))
            res[li] = (ok, (t0, t1, act, ritmo, r_p), r_p)
        return res

    ids = list(range(len(lineas)))
    for vuelta in range(4):
        res = evaluar(ids)
        sacar = [li for li in ids if not res[li][0] and (res[li][2] < 0.45 or es_vocalizacion(lineas[li]))]
        log(f"vuelta {vuelta + 1}: se sacan {len(sacar)} líneas no oídas en la voz principal")
        if not sacar:
            break
        ids = [li for li in ids if li not in sacar]
    decision = {li: ("principal" if (li in res and res[li][0]) else "?", res[li][1] if li in res else None) for li in range(len(lineas))}

    # ---- líneas que no están en la voz principal: ¿coros? ¿suave? ¿nada?
    # ---- regla de voz: la principal manda si suena; pasa al coro solo si el coro suena igual o más fuerte Y dice
    # mejor la letra (p. ej. la principal grita encima del coro que lleva la letra)
    try:
        leg = Legibilidad({"p": VP, "c": CO})
        for li in [l for l in decision if decision[l][0] == "principal"]:
            t0, t1 = decision[li][1][0], decision[li][1][1]
            a, b = t0 - 0.2, t1 + 0.2
            dbp, dbc = _db_tramo(VP, a, b), _db_tramo(CO, a, b)
            if dbc >= dbp - 3:
                sp, sc = leg.puntaje("p", a, b, lineas[li]), leg.puntaje("c", a, b, lineas[li])
                if sc > sp + 0.3:
                    decision[li] = ("coros", (t0, t1, 1.0))
                    log(f"regla de voz -> coros: {lineas[li][:40]} (vol P {dbp:.0f} C {dbc:.0f}, letra P {sp:.2f} C {sc:.2f})")
        del leg
    except Exception as e:  # sin la regla de voz se sigue como antes
        log(f"regla de voz no disponible: {e}")
    principales = [li for li in decision if decision[li][0] == "principal"]

    def ventana(li_a, li_b):
        prev = max((p for p in principales if p < li_a), default=None)
        nxt = min((p for p in principales if p > li_b), default=None)
        desde = decision[prev][1][1] - 0.1 if prev is not None else 0.0
        hasta = decision[nxt][1][0] + 0.1 if nxt is not None else len(db_p) / 100
        return desde, hasta

    _tono_c = {}

    def tono_coros(a, b):
        """Fracción del tramo en que la pista de coros tiene tono de voz (y no solo ruido o restos de música)."""
        if "m" not in _tono_c:
            _tono_c["m"] = v2.melodia(CO)
        _, vz, ps = _tono_c["m"]
        i0, i1 = int(a / ps), max(int(a / ps) + 1, int(b / ps))
        return float(vz[i0:i1].mean()) if i1 <= len(vz) else 0.0

    for li, l in enumerate(lineas):
        if decision[li][0] != "?":
            continue
        desde, hasta = ventana(li, li)
        i0, i1 = int(desde * 100), max(int(desde * 100) + 1, int(hasta * 100))
        r_c, a_c, b_c = _parecido_cerca(l, oido_c, desde, hasta, margen=0.0)
        coro_fuerte = db_c[i0:i1] > FUERTE
        if r_c >= 0.5:
            decision[li] = ("coros", (a_c, b_c, r_c))
        elif coro_fuerte.mean() >= 0.3 and np.mean(db_p[i0:i1] > FUERTE) < 0.5 and tono_coros(desde, hasta) >= 0.3:
            # el coro suena fuerte y con tono de voz donde la voz principal no: es del coro (aunque no se entienda)
            f = np.where(coro_fuerte)[0]
            decision[li] = ("coros", (desde + f[0] / 100, desde + (f[-1] + 1) / 100, 0.0))
        else:
            suave = max(float(np.mean(db_p[i0:i1] > SUAVE)), float(np.mean(db_c[i0:i1] > SUAVE)))
            decision[li] = ("opcional", (desde, hasta, suave)) if suave >= 0.15 else ("quitar", (desde, hasta, suave))
    for li, l in enumerate(lineas):
        log(f"{li:2d} {decision[li][0]:9s} {l[:50]}")

    # ---- pasada 2: ubicar cada grupo en su pista
    notas = []
    midi_p, voz_p_arr, paso = v2.melodia(VP)
    idx_p = [li for li in range(len(lineas)) if decision[li][0] == "principal"]
    if idx_p:
        ub2 = v2.ubicar(VP, [lineas[li] for li in idx_p], pistas=True, palabras_oidas=oido_p)
        sils = [(t, a, b, pr, idx_p[li]) for t, a, b, pr, li in v2.silabas_con_tiempo(ub2)]
        notas += [n + (":",) for n in v2.armar_notas(sils, midi_p, voz_p_arr, paso)]

    mel = {}

    def bloque(voz, clave, ids_b, a, b):
        """Varias líneas seguidas, juntas y en orden, dentro de [a, b] de una pista (no se pisan entre ellas)."""
        a, b = max(0.0, a - 0.2), b + 0.3
        clip = voz[int(a * 16000):int(b * 16000)]
        if len(clip) < 1600:
            return []
        u = v2.ubicar(clip, [lineas[i] for i in ids_b], pistas=True, palabras_oidas=[])
        s = [(t, x + a, y + a, pr, ids_b[k]) for t, x, y, pr, k in v2.silabas_con_tiempo(u)]
        if clave not in mel:
            mel[clave] = v2.melodia(voz)
        return v2.armar_notas(s, *mel[clave])

    grupos, actual = [], []
    for li in range(len(lineas)):
        if decision[li][0] in ("coros", "opcional"):
            actual.append(li)
        else:
            if actual:
                grupos.append(actual)
            actual = []
    if actual:
        grupos.append(actual)
    for g in grupos:
        desde, hasta = ventana(g[0], g[-1])
        i0, i1 = int(desde * 100), max(int(desde * 100) + 1, int(hasta * 100))
        usar_coro = any(decision[li][0] == "coros" for li in g) or np.mean(db_c[i0:i1]) > np.mean(db_p[i0:i1])
        tipos = {li: (":" if decision[li][0] == "coros" else "F") for li in g}
        for n in bloque(CO if usar_coro else VP, "c" if usar_coro else "p", g, desde, hasta):
            notas.append(n + (tipos[n[0]],))

    # ---- prioridad de la voz principal: lo que quede encima de ella se saca
    tramos_p = [(n[1], n[2]) for n in notas if decision[n[0]][0] == "principal"]
    sacadas = set()
    for li in set(n[0] for n in notas if decision[n[0]][0] != "principal"):
        ns = [n for n in notas if n[0] == li]
        a, z = min(n[1] for n in ns), max(n[2] for n in ns)
        if sum(max(0.0, min(z, y) - max(a, x)) for x, y in tramos_p) > 0.1:
            sacadas.add(li)
    ocultas = [n for n in notas if n[0] in sacadas]
    notas = [n for n in notas if n[0] not in sacadas]
    for li in sacadas:
        decision[li] = ("chocaba", decision[li][1])
    if sacadas:
        log("se sacan por quedar encima de la voz principal:", [lineas[i][:30] for i in sorted(sacadas)])
    # opción (variable KARAOKE_SIN_COROS=1): solo la voz principal; lo del coro queda guardado invisible
    if os.environ.get("KARAOKE_SIN_COROS"):
        fuera = set(n[0] for n in notas if decision[n[0]][0] != "principal")
        ocultas += [n for n in notas if n[0] in fuera]
        notas = [n for n in notas if n[0] not in fuera]
        log("sin coros: se dejan fuera", [lineas[i][:30] for i in sorted(fuera)])

    # ---- partes habladas/gritadas sin melodía: rap
    notas.sort(key=lambda n: (n[1], n[0]))
    for li in set(n[0] for n in notas):
        ns = [n for n in notas if n[0] == li and n[5] == ":"]
        if not ns or decision[li][0] != "principal":
            continue
        t0, t1 = ns[0][1], ns[-1][2]
        i0, i1 = int(t0 / paso), max(int(t0 / paso) + 1, int(t1 / paso))
        con_tono = float(voz_p_arr[i0:i1].mean()) if i1 > i0 else 0
        con_volumen = float(np.mean(db_p[int(t0 * 100):int(t1 * 100)] > FUERTE)) if t1 > t0 else 0
        if con_volumen >= 0.5 and con_tono < 0.35:
            notas = [(n[0], n[1], n[2], n[3], n[4], "F") if n[0] == li else n for n in notas]
            log(f"rap: {lineas[li][:40]} (tono {con_tono:.2f}, volumen {con_volumen:.2f})")
    notas.sort(key=lambda n: (n[1], n[0]))
    # ---- respuestas del coro: grupos de líneas cortas del coro rodeados por la voz principal -> opcionales
    con_notas = sorted(set(n[0] for n in notas))
    quien = {li: ("C" if decision[li][0] == "coros" else "P" if decision[li][0] == "principal" else "-") for li in con_notas}

    def corta(li):
        ns = [n for n in notas if n[0] == li]
        return len(v2.convertir(lineas[li]).split()) <= 3 or (max(n[2] for n in ns) - min(n[1] for n in ns)) <= 1.5

    k = 0
    while k < len(con_notas):
        li = con_notas[k]
        if quien[li] == "C" and corta(li):
            j = k
            while j < len(con_notas) and quien[con_notas[j]] == "C" and corta(con_notas[j]):
                j += 1
            if k > 0 and quien[con_notas[k - 1]] == "P" and j < len(con_notas) and quien[con_notas[j]] == "P":
                grupo = set(con_notas[k:j])
                notas = [(n[0], n[1], n[2], n[3], n[4], "F") if n[0] in grupo else n for n in notas]
                for g in grupo:
                    decision[g] = ("respuesta", decision[g][1])
                log("respuestas del coro -> opcionales:", [lineas[g][:25] for g in sorted(grupo)])
            k = j
        else:
            k += 1
    notas, ocultas = pulir(notas, ocultas, decision, lineas, db_p, db_c, FUERTE, log)
    cuenta = {}
    for li in range(len(lineas)):
        cuenta[decision[li][0]] = cuenta.get(decision[li][0], 0) + 1
    return notas, cuenta, decision, ocultas
