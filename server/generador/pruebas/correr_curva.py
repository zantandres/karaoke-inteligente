# Uso: correr_curva.py carpeta(voz-principal, coros, melodias.pkl) entrada.txt salida.txt desde hasta
import os
import re
import sys

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ajuste  # noqa: E402
import curva  # noqa: E402
import reglas  # noqa: E402
import silabas as S  # noqa: E402
import v2  # noqa: E402

W, entrada, salida, desde, hasta = sys.argv[1], sys.argv[2], sys.argv[3], float(sys.argv[4]), float(sys.argv[5])
cab, L = ajuste.leer(entrada)
S.usar_idioma("en" if cab.get("LANGUAGE", "").startswith("Ingl") else "es")
VP, CO = v2.cargar(os.path.join(W, "voz-principal.mp3")), v2.cargar(os.path.join(W, "coros.mp3"))
n = min(len(VP), len(CO))
AMBAS = VP[:n] + CO[:n]
(mp, vp), (mc, vc) = ajuste.melodias(W, VP, CO)
midi_u, voz_u, _ = ajuste.voz_unida(mp, vp, mc, vc, None, None)
db_p, db_c = reglas._energia_db(VP), reglas._energia_db(CO)
m = min(len(db_p), len(db_c), len(voz_u))
db_u = np.maximum(db_p[:m], db_c[:m])
textos = [re.sub(r"\s+", " ", "".join(x[4] for x in ln).replace("~", "")).strip() for ln in L]
import torch  # noqa: E402

os.add_dll_directory(os.path.join(os.path.dirname(torch.__file__), "lib"))
from faster_whisper import WhisperModel  # noqa: E402

wm = WhisperModel("small", device="cuda", compute_type="float16")
N = curva.ajustar(L, textos, AMBAS, voz_u[:m], midi_u[:m], db_u, wm, desde, hasta)
ajuste.escribir(cab, N, salida)
