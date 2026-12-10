# Locutor del DJ: carga las voces una vez y convierte frases en audio.
# Recibe por la entrada estándar líneas JSON: {"id", "text", "voice", "out", "speed"}
# Responde por la salida estándar: {"id", "ok", "error"?}
import json
import sys
import wave
import warnings

warnings.filterwarnings("ignore")
from piper import PiperVoice, SynthesisConfig  # noqa: E402

sys.stdin.reconfigure(encoding="utf-8")
sys.stdout.reconfigure(encoding="utf-8")
voices = {}


def get_voice(path):
    if path not in voices:
        voices[path] = PiperVoice.load(path)
    return voices[path]


for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        job = json.loads(line)
    except Exception:
        continue
    try:
        voice = get_voice(job["voice"])
        # Más rápido y con más variación de entonación = suena con más energía
        cfg = SynthesisConfig(
            length_scale=job.get("speed", 0.88),
            noise_scale=job.get("expr", 0.8),
            noise_w_scale=job.get("rhythm", 0.95),
            sentence_silence=0.08,
        )
        with wave.open(job["out"], "wb") as wf:
            voice.synthesize_wav(job["text"], wf, syn_config=cfg)
        print(json.dumps({"id": job.get("id"), "ok": True}), flush=True)
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"id": job.get("id"), "ok": False, "error": str(e)}), flush=True)
