# Le da más energía a la voz del DJ: exagera la entonación (las subidas suben más,
# las bajadas bajan más) y las frases con "¡...!" salen más agudas, rápidas y fuertes.
import re
import wave
import numpy as np
import parselmouth
from parselmouth.praat import call


def split_sentences(text):
    parts = re.findall(r"[¡¿]?[^.!?…]+[.!?…]*", text)
    return [p.strip() for p in parts if p.strip()]


def is_excl(s):
    return "!" in s or "¡" in s


def expand_pitch(samples, sr, k=1.5, semitones=0.0, floor=75, ceil=500):
    """Multiplica la distancia de cada punto de tono al promedio (en semitonos) por k."""
    snd = parselmouth.Sound(samples.astype(np.float64), sampling_frequency=sr)
    manip = call(snd, "To Manipulation", 0.01, floor, ceil)
    tier = call(manip, "Extract pitch tier")
    try:
        mean = call(tier, "Get mean (points)", 0, 0)
    except Exception:
        return samples
    if not mean or mean != mean:
        return samples
    shift = 2 ** (semitones / 12)
    call(tier, "Formula", f"{mean}*exp(ln(self/{mean})*{k})*{shift}")
    call([tier, manip], "Replace pitch tier")
    out = call(manip, "Get resynthesis (overlap-add)")
    return out.values[0].astype(np.float32)


def read_wav(path):
    with wave.open(path, "rb") as w:
        sr = w.getframerate()
        data = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768
    return data, sr


def write_wav(path, data, sr):
    peak = np.max(np.abs(data)) or 1
    data = data / peak * 0.95
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes((data * 32767).astype(np.int16).tobytes())


def synth_energetic(voice, text, out, syn_config_factory, energy=1.0):
    """energy 0 = plano (como antes), 1 = animado, 1.5 = muy intenso."""
    import io
    chunks, sr = [], None
    for s in split_sentences(text):
        excl = is_excl(s)
        cfg = syn_config_factory(excl)
        buf = io.BytesIO()
        with wave.open(buf, "wb") as wf:
            voice.synthesize_wav(s, wf, syn_config=cfg)
        buf.seek(0)
        with wave.open(buf, "rb") as w:
            sr = w.getframerate()
            data = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768
        if energy > 0:
            k = 1 + (0.55 if excl else 0.3) * energy
            st = (1.6 if excl else 0.4) * energy
            data = expand_pitch(data, sr, k=k, semitones=st)
            data = data * (1.0 if excl else 0.82)  # las exclamaciones suenan más fuerte
        chunks.append(data)
        chunks.append(np.zeros(int(sr * (0.06 if excl else 0.1)), dtype=np.float32))
    write_wav(out, np.concatenate(chunks) if chunks else np.zeros(1, np.float32), sr)
