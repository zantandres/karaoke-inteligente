# Transcribe lo que se canta (sobre la voz separada), para verificar que la letra corresponda a esta versión.
# Uso: python transcribir.py voz.wav salida.json
import json
import os
import sys
import warnings

warnings.filterwarnings("ignore")
import torch  # noqa: E402  (trae las librerías de CUDA que usa el transcriptor)

libdir = os.path.join(os.path.dirname(torch.__file__), "lib")
if os.path.isdir(libdir):
    os.add_dll_directory(libdir)
    os.environ["PATH"] = libdir + os.pathsep + os.environ.get("PATH", "")

import librosa  # noqa: E402
from faster_whisper import WhisperModel  # noqa: E402

y, _ = librosa.load(sys.argv[1], sr=16000, mono=True)
segs = None
for dev, ct in (("cuda", "float16"), ("cpu", "int8")):
    try:
        m = WhisperModel("small", device=dev, compute_type=ct)
        segs = [{"start": round(s.start, 2), "end": round(s.end, 2), "text": s.text.strip()}
                for s in m.transcribe(y, language="es", beam_size=5, vad_filter=True)[0]]
        break
    except Exception as e:  # noqa: BLE001
        print(f"{dev} no disponible: {e}", file=sys.stderr)
json.dump(segs or [], open(sys.argv[2], "w", encoding="utf-8"), ensure_ascii=False)
print(json.dumps({"ok": segs is not None, "frases": len(segs or [])}), flush=True)
