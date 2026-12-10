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


if __name__ == "__main__":
    for x in ["A 150 aunque no haya prisa", "ey 2022, baby", "Las 24 horas", "21 de mayo", "1.000 veces", "100 y 101"]:
        print(convertir(x))
