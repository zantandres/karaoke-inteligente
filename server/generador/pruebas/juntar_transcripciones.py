# Junta <carpeta>/transcripciones/*.json en "<canción>.transcripciones.json" (lo lee el editor: "Lo que se oye")
# y mide cada una contra una referencia corregida a mano (inicio de cada palabra en un tramo).
# Uso: juntar_transcripciones.py carpeta cancion.txt [referencia.txt desde hasta]
import difflib
import glob
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from silabas import normalizar  # noqa: E402

NOMBRES = {
    "0-cruda": "0 · Escucha cruda (letra cada 0,02 s)",
    "1-actual": "1 · Whisper small (la actual)",
    "6-tramos": "6 · Alineador fonético por tramos (anclas de Whisper)",
    "7-global-pistas": "7 · Alineador fonético, canción entera guiada por Whisper",
    "8-optimizador": "8 · Optimizador letra a letra (principal y luego coros en los huecos)",
    "9-lineas-ancladas": "9 · Líneas ancladas por Whisper + optimizador dentro de cada línea",
    "2-grande": "2 · Whisper grande",
    "3-grande-refinada": "3 · Whisper grande + refinar",
    "4-mms-letra": "4 · Alineador fonético con la letra",
    "5a-alinear-letra": "5a · Whisper grande alinea la letra",
    "5-alinear-letra-refinada": "5 · Whisper grande alinea la letra + refinar",
}


def palabras_ref(txt, desde, hasta):
    import ajuste

    _, L = ajuste.leer(txt)
    out, cur = [], None
    for ln in L:
        for i, x in enumerate(ln):
            t = x[4]
            if t.strip() == "~":
                continue
            if i == 0 or t.startswith(" ") or cur is None:
                cur = [x[1], t.strip()]
                out.append(cur)
            else:
                cur[1] += t.strip()
    return [(a, normalizar(w)) for a, w in out if desde <= a <= hasta and normalizar(w)]


def medir(ref, pal):
    err, faltan = [], 0
    for t, w in ref:
        cand = [(abs(p["a"] - t), p) for p in pal if abs(p["a"] - t) <= 3.0
                and difflib.SequenceMatcher(None, normalizar(p["w"]), w).ratio() >= 0.6]
        if not cand:
            faltan += 1
            continue
        err.append(min(cand, key=lambda c: c[0])[0])
    if not err:
        return "sin coincidencias"
    err.sort()
    med = err[len(err) // 2]
    return (f"error típico {med:.2f} s · <0,1 s: {sum(e < 0.1 for e in err)}/{len(ref)} · <0,25 s: "
            f"{sum(e < 0.25 for e in err)}/{len(ref)} · >0,5 s: {sum(e > 0.5 for e in err)} · no la oyó: {faltan}")


def main():
    W, cancion = sys.argv[1], sys.argv[2]
    todo = {}
    for f in sorted(glob.glob(os.path.join(W, "transcripciones", "*.json"))):
        k = os.path.splitext(os.path.basename(f))[0]
        todo[NOMBRES.get(k, k)] = json.load(open(f, encoding="utf-8"))
    salida = cancion[:-4] + ".transcripciones.json"
    json.dump(todo, open(salida, "w", encoding="utf-8"), ensure_ascii=False)
    print(f"guardado: {salida} ({len(todo)} transcripciones)")
    if len(sys.argv) > 3:
        ref = palabras_ref(sys.argv[3], float(sys.argv[4]), float(sys.argv[5]))
        print(f"referencia: {len(ref)} palabras corregidas a mano")
        for k, pal in todo.items():
            print(f"  {k:48s} {medir(ref, pal)}")


if __name__ == "__main__":
    main()
