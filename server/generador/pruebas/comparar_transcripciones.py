# PRUEBA: qué transcripción da tiempos más precisos. No toca el generador.
#   1 actual        Whisper small (lo que usa el método base hoy, oidas-bien.pkl)
#   2 grande        Whisper large-v3 (stable-ts transcribe)
#   3 grande+ref    la 2 refinada: silencia trozos y ve si la palabra se sigue oyendo
#   4 mms-letra     alineador fonético MMS con la letra conocida (sin pistas)
#   5 alinear+ref   Whisper large-v3 alinea la letra conocida y luego refina
# Guarda cada una en <carpeta>/transcripciones/<n>.json: [{"w","a","b","p"}] (segundos de la canción).
# Uso: comparar_transcripciones.py carpeta letra.txt [referencia.txt desde hasta]
import json
import os
import pickle
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import v2  # noqa: E402
from silabas import normalizar  # noqa: E402

RAIZ = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
MODELOS = os.path.join(RAIZ, "Herramientas", "modelos", "whisper")


def guardar(W, nombre, palabras):
    os.makedirs(os.path.join(W, "transcripciones"), exist_ok=True)
    with open(os.path.join(W, "transcripciones", nombre + ".json"), "w", encoding="utf-8") as f:
        json.dump([{"w": w, "a": round(a, 3), "b": round(b, 3), "p": round(float(p), 3)} for a, b, w, p in palabras],
                  f, ensure_ascii=False)
    print(f"  {nombre}: {len(palabras)} palabras", flush=True)


def de_resultado(res):
    return [(w.start, w.end, w.word.strip(), w.probability) for s in res.segments for w in (s.words or []) if w.word.strip()]


def main():
    W, letra_f = sys.argv[1], sys.argv[2]
    lineas = [l.strip() for l in open(letra_f, encoding="utf-8").read().splitlines() if l.strip()]
    VP = v2.cargar(os.path.join(W, "voz-principal.mp3"))
    t0 = time.time()
    # 1 actual
    o = pickle.load(open(os.path.join(W, "oidas-bien.pkl"), "rb"))
    guardar(W, "1-actual", [(a, b, w, p) for a, b, w, p in o])
    # 4 MMS con la letra
    u = v2.ubicar(VP, lineas, pistas=False, palabras_oidas=[], castigo_silencio=0.0)
    guardar(W, "4-mms-letra", [(sp[0][0], sp[-1][1], w, 1.0) for li, w, sp in u if sp])
    print(f"  ({time.time() - t0:.0f} s)", flush=True)
    import torch
    import stable_whisper

    m = stable_whisper.load_model("large-v3", device="cuda", download_root=MODELOS)
    audio = VP.numpy()
    # 2 grande
    r = m.transcribe(audio, language="en", word_timestamps=True, condition_on_previous_text=False, verbose=None)
    guardar(W, "2-grande", de_resultado(r))
    print(f"  ({time.time() - t0:.0f} s)", flush=True)
    # 3 grande + refinar
    m.refine(audio, r, precision=0.05, verbose=None)
    guardar(W, "3-grande-refinada", de_resultado(r))
    print(f"  ({time.time() - t0:.0f} s)", flush=True)
    # 5 alinear la letra + refinar
    a = m.align(audio, "\n".join(lineas), language="en", verbose=None)
    guardar(W, "5a-alinear-letra", de_resultado(a))
    m.refine(audio, a, precision=0.05, verbose=None)
    guardar(W, "5-alinear-letra-refinada", de_resultado(a))
    print(f"  total {time.time() - t0:.0f} s", flush=True)
    del m
    torch.cuda.empty_cache()


if __name__ == "__main__":
    main()
