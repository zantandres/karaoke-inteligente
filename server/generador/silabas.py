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


def silabas(palabra):
    """Devuelve las sílabas de una palabra conservando mayúsculas y signos pegados."""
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


def normalizar(texto):
    """Minúsculas sin tildes, solo letras a-z y apóstrofo (lo que entiende el alineador)."""
    t = unicodedata.normalize("NFD", texto.lower())
    t = "".join(c for c in t if unicodedata.category(c) != "Mn")
    return re.sub(r"[^a-z']", "", t)


if __name__ == "__main__":
    for p in ["arrepiento", "teléfono", "perdón", "quieras", "aún", "lograr", "construcción", "pingüino", "Austin,", "¿Cómo", "ahora", "río", "transporte"]:
        print(p, silabas(p))
