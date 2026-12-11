# División en sílabas para español (reglas ortográficas básicas).
import re
import unicodedata

VOCALES = "aeiouáéíóúü"
FUERTES = "aeoáéíóú"  # vocales abiertas + débiles con tilde (forman hiato)
GRUPOS = {"bl", "br", "cl", "cr", "dr", "fl", "fr", "gl", "gr", "kl", "kr", "pl", "pr", "tr", "tl", "ch", "ll", "rr"}


def _es_vocal(c):
    return c.lower() in VOCALES


def _hiato(a, b):
    a, b = a.lower(), b.lower()
    # dos vocales fuertes, o una débil acentuada junto a otra vocal
    return (a in FUERTES and b in FUERTES) or a in "íú" or b in "íú"


def _silabas_es(palabra):
    """Devuelve las sílabas de una palabra (español) conservando mayúsculas y signos pegados."""
    m = re.match(r"^([^\wáéíóúüñÁÉÍÓÚÜÑ]*)(.*?)([^\wáéíóúüñÁÉÍÓÚÜÑ]*)$", palabra)
    pre, w, post = m.group(1), m.group(2), m.group(3)
    if not w:
        return [palabra]
    low = w.lower()
    # núcleos vocálicos
    nucleos = []
    i = 0
    while i < len(low):
        if _es_vocal(low[i]):
            j = i + 1
            while j < len(low) and _es_vocal(low[j]) and not _hiato(low[j - 1], low[j]):
                j += 1
            # "qu" / "gu" + e/i: la u no es vocal
            nucleos.append([i, j])
            i = j
        else:
            i += 1
    if len(nucleos) <= 1:
        return [pre + w + post]
    cortes = []
    for (a0, a1), (b0, b1) in zip(nucleos, nucleos[1:]):
        cons = low[a1:b0]
        n = len(cons)
        if n == 0:
            cortes.append(a1)  # hiato
        elif n == 1:
            cortes.append(a1)
        elif n == 2:
            cortes.append(a1 if cons in GRUPOS else a1 + 1)
        elif n == 3:
            cortes.append(a1 + 1 if cons[1:] in GRUPOS else a1 + 2)
        else:
            cortes.append(a1 + 2)
    partes = []
    prev = 0
    for c in cortes:
        partes.append(w[prev:c])
        prev = c
    partes.append(w[prev:])
    partes = [p for p in partes if p]
    partes[0] = pre + partes[0]
    partes[-1] = partes[-1] + post
    return partes


# ------------------------------------------------------------------ idioma

IDIOMA = "es"
_PAL_ES = set("que de la el en y a los se no me te mi tu lo por con para una un yo es como pero más mas si ya le las del al todo cuando quiero sin hay soy estoy amor nada vida".split())
_PAL_EN = set("the you i and to a me my it in of your is that on for be all we so but no love what don't i'm just like know can't when this with oh baby it's never i've can feel".split())


def detectar_idioma(lineas):
    """'es' o 'en' según las palabras más comunes de la letra."""
    ws = [re.sub(r"[^a-záéíóúüñ']", "", w.lower()) for l in lineas for w in l.split()]
    es = sum(w in _PAL_ES for w in ws) + 2 * sum(any(c in w for c in "ñáéíóú") for w in ws)
    en = sum(w in _PAL_EN for w in ws)
    return "en" if en > es else "es"


def usar_idioma(idioma):
    global IDIOMA
    IDIOMA = "en" if idioma == "en" else "es"


def silabas(palabra):
    """Sílabas de una palabra en el idioma de la canción (ver usar_idioma)."""
    return _silabas_en(palabra) if IDIOMA == "en" else _silabas_es(palabra)


# ------------------------------------------------------------------ inglés (reglas aproximadas, sin diccionario)

_EN_V = "aeiou"
_EN_JUNTAS = {"th", "sh", "ch", "ph", "wh", "gh", "bl", "br", "cl", "cr", "dr", "fl", "fr", "gl", "gr", "pl", "pr", "tr", "sc", "sk", "sl", "sm", "sn", "sp", "st", "sw", "qu", "wr"}
_EN_ATRAS = {"ck", "ng", "nk"}  # se quedan con la sílaba anterior
_EN_SUFIJOS_E = ("ly", "ful", "less", "ness", "ment")
_EN_COMPUESTOS = ("one", "body", "thing", "where", "time", "times", "day", "way", "light", "night", "more", "self")


def _silabas_en(palabra):
    m = re.match(r"^([^\w']*)(.*?)([^\w']*)$", palabra)
    pre, w, post = m.group(1), m.group(2), m.group(3)
    low = w.lower()
    if len(re.sub(r"[^a-z]", "", low)) <= 2:
        return [palabra]
    # palabras compuestas: some+one, every+thing, no+body (cada parte con sus reglas)
    for suf in _EN_COMPUESTOS:
        if low.endswith(suf) and len(low) - len(suf) >= 2 and re.search(r"[aeiouy]", low[:-len(suf)]):
            a = _silabas_en(w[:-len(suf)])
            b = _silabas_en(w[-len(suf):])
            return [pre + a[0]] + a[1:-1] + ([a[-1]] if len(a) > 1 else []) + b[:-1] + [b[-1] + post] if len(a) > 1 else [pre + a[0]] + b[:-1] + [b[-1] + post]

    def vocal(i):
        c = low[i]
        if c in _EN_V:
            return True
        return c == "y" and i > 0 and low[i - 1] not in _EN_V + "'"

    nuc, i = [], 0
    while i < len(low):
        if vocal(i):
            j = i + 1
            while j < len(low) and vocal(j):
                par = low[j - 1:j + 1]
                # vocales que se separan: pi-a-no, go-ing, cre-ate (no en -tion, -sion, -cial)
                if par in ("ia", "io", "iu") and not (j >= 2 and low[j - 2] in "tscxg"):
                    break
                if low.startswith("ing", j) and j + 3 == len(low):
                    break
                j += 1
            nuc.append([i, j])
            i = j
        else:
            i += 1
    if len(nuc) > 1:
        a, b = nuc[-1]
        fin = low[a:]
        if fin == "e" and low[a - 1] not in _EN_V and not (low[a - 1] == "l" and a >= 2 and low[a - 2] not in _EN_V):
            nuc.pop()  # e muda final: ma-ke -> make
        elif fin in ("ed", "es") and len(nuc) > 1:
            antes = low[a - 1]
            muda = (fin == "ed" and antes not in "td") or (fin == "es" and antes not in "sxzcg" and low[a - 2:a] not in ("ch", "sh"))
            if muda:
                nuc.pop()
    # e muda interna antes de sufijos: lone-ly, some-thing
    for suf in _EN_SUFIJOS_E:
        k = low.rfind("e" + suf)
        if k > 1 and low[k - 1] not in _EN_V and k + 1 + len(suf) == len(low):
            nuc = [n for n in nuc if n != [k, k + 1]]
    if len(nuc) <= 1:
        return [palabra]
    cortes = []
    for (a0, a1), (b0, b1) in zip(nuc, nuc[1:]):
        cons = low[a1:b0]
        n = len(cons)
        if n <= 1:
            c = a1
        elif low[b0:] == "e" and low[b0 - 1] == "l" and n >= 2:
            c = b0 - 2  # lit-tle, ta-ble
        elif cons[-2:] in _EN_JUNTAS and cons[-2:] not in _EN_ATRAS:
            c = b0 - 2
        elif cons[:2] in _EN_ATRAS:
            c = a1 + 2
        else:
            c = b0 - 1
        cortes.append(c)
    partes, prev = [], 0
    for c in cortes:
        partes.append(w[prev:c])
        prev = c
    partes.append(w[prev:])
    partes = [p for p in partes if p]
    partes[0] = pre + partes[0]
    partes[-1] = partes[-1] + post
    return partes


def normalizar(texto):
    """Minúsculas sin tildes, solo letras a-z y apóstrofo (lo que entiende el alineador)."""
    t = unicodedata.normalize("NFD", texto.lower())
    t = "".join(c for c in t if unicodedata.category(c) != "Mn")
    return re.sub(r"[^a-z']", "", t)


if __name__ == "__main__":
    for p in ["arrepiento", "teléfono", "perdón", "quieras", "aún", "lograr", "construcción", "pingüino", "Austin,", "¿Cómo", "ahora", "río", "transporte"]:
        print(p, silabas(p))
