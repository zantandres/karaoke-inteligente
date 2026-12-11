# PRUEBA 7: alineador fonético sobre la canción entera con las pistas (voz principal + coros) JUNTAS, premiando que
# cada palabra quede donde la oyó Whisper (v2.ubicar con pistas). No toca el generador.
# Uso: global_pistas.py carpeta letra.txt
import json
import os
import pickle
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import silabas as S  # noqa: E402
import v2  # noqa: E402

W, letra_f = sys.argv[1], sys.argv[2]
lineas = [l.strip() for l in open(letra_f, encoding="utf-8").read().splitlines() if l.strip()]
S.usar_idioma(S.detectar_idioma(lineas))
VP, CO = v2.cargar(os.path.join(W, "voz-principal.mp3")), v2.cargar(os.path.join(W, "coros.mp3"))
n = min(len(VP), len(CO))
oidas = pickle.load(open(os.path.join(W, "oidas-bien.pkl"), "rb"))
u = v2.ubicar(VP[:n] + CO[:n], lineas, pistas=True, palabras_oidas=oidas)
filas = [{"w": w, "a": round(sp[0][0], 3), "b": round(sp[-1][1], 3), "p": 1.0} for li, w, sp in u if sp]
json.dump(filas, open(os.path.join(W, "transcripciones", "7-global-pistas.json"), "w", encoding="utf-8"), ensure_ascii=False)
print("7-global-pistas:", len(filas))
