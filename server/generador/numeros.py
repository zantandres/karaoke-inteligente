# Números a palabras en español ("150" -> "ciento cincuenta"), para que la letra sea cantable y alineable.
import re

U = ["cero", "uno", "dos", "tres", "cuatro", "cinco", "seis", "siete", "ocho", "nueve", "diez", "once", "doce", "trece",
     "catorce", "quince", "dieciséis", "diecisiete", "dieciocho", "diecinueve", "veinte", "veintiuno", "veintidós",
     "veintitrés", "veinticuatro", "veinticinco", "veintiséis", "veintisiete", "veintiocho", "veintinueve"]
D = {3: "treinta", 4: "cuarenta", 5: "cincuenta", 6: "sesenta", 7: "setenta", 8: "ochenta", 9: "noventa"}
C = {1: "ciento", 2: "doscientos", 3: "trescientos", 4: "cuatrocientos", 5: "quinientos", 6: "seiscientos",
     7: "setecientos", 8: "ochocientos", 9: "novecientos"}


def _menor_mil(n):
    if n < 30:
        return U[n]
    if n < 100:
        d, u = divmod(n, 10)
        return D[d] + ("" if u == 0 else " y " + U[u])
    if n == 100:
        return "cien"
    c, r = divmod(n, 100)
    return C[c] + ("" if r == 0 else " " + _menor_mil(r))


def a_palabras(n):
    if n < 1000:
        return _menor_mil(n)
    if n < 1_000_000:
        m, r = divmod(n, 1000)
        pre = "mil" if m == 1 else _menor_mil(m).replace("uno", "un") + " mil"
        return pre + ("" if r == 0 else " " + _menor_mil(r))
    return str(n)


def convertir(linea):
    """Reemplaza los números de una línea por palabras ("A 150" -> "A ciento cincuenta")."""
    def rep(m):
        txt = m.group(0)
        n = int(txt.replace(".", ""))
        return a_palabras(n)
    return re.sub(r"\d{1,3}(?:\.\d{3})+|\d+", rep, linea)


# ---- inglés ("On my way to 37 years" -> "On my way to thirty seven years"; antes el número se perdía)
EN_U = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
        "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"]
EN_D = {2: "twenty", 3: "thirty", 4: "forty", 5: "fifty", 6: "sixty", 7: "seventy", 8: "eighty", 9: "ninety"}


def _en_menor_cien(n):
    if n < 20:
        return EN_U[n]
    d, u = divmod(n, 10)
    return EN_D[d] + ("" if u == 0 else " " + EN_U[u])


def _en_menor_mil(n):
    if n < 100:
        return _en_menor_cien(n)
    c, r = divmod(n, 100)
    return EN_U[c] + " hundred" + ("" if r == 0 else " " + _en_menor_cien(r))


def a_palabras_en(n, como_anio=False):
    # años como se cantan: 1999 -> nineteen ninety nine, 1905 -> nineteen oh five, 2000-2009 -> two thousand (x)
    if como_anio and 1100 <= n <= 2099 and not (2000 <= n <= 2009):
        a, b = divmod(n, 100)
        return _en_menor_cien(a) + (" hundred" if b == 0 else (" oh " + EN_U[b] if b < 10 else " " + _en_menor_cien(b)))
    if n < 1000:
        return _en_menor_mil(n)
    if n < 1_000_000:
        m, r = divmod(n, 1000)
        return _en_menor_mil(m) + " thousand" + ("" if r == 0 else " " + _en_menor_mil(r))
    return str(n)


def convertir_en(linea):
    """Reemplaza los números de una línea en inglés por palabras ("37 years" -> "thirty seven years")."""
    def rep(m):
        txt = m.group(0).replace(",", "")
        return a_palabras_en(int(txt), como_anio=len(txt) == 4 and "," not in m.group(0))
    return re.sub(r"\d{1,3}(?:,\d{3})+|\d+", rep, linea)


if __name__ == "__main__":
    for x in ["A 150 aunque no haya prisa", "ey 2022, baby", "Las 24 horas", "21 de mayo", "1.000 veces", "100 y 101"]:
        print(convertir(x))
    for x in ["On my way to 37 years", "Summer of 1969", "back in 2005", "100 ways", "1,000 times", "24/7"]:
        print(convertir_en(x))
