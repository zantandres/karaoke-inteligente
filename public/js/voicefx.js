// Retorno: tu voz por los parlantes, con efectos (eco, reverberación).
// Más adelante aquí se suma el autotune.

export const VOICE_PRESETS = {
  // Sin la voz directa: solo la "sala". Con retraso de audio, se siente como eco natural y no molesta.
  ambiente: { label: 'Solo ambiente', dry: 0, reverb: 0.7, echo: 0.12, echoTime: 0.3, bright: 2 },
  natural: { label: 'Natural', reverb: 0.12, echo: 0, echoTime: 0.3, bright: 0 },
  suave: { label: 'Eco suave', reverb: 0.3, echo: 0.08, echoTime: 0.25, bright: 2 },
  balada: { label: 'Balada', reverb: 0.5, echo: 0.18, echoTime: 0.38, bright: 3 },
  estadio: { label: 'Estadio', reverb: 0.65, echo: 0.3, echoTime: 0.5, bright: 2 },
  seco: { label: 'Sin efectos', reverb: 0, echo: 0, echoTime: 0.3, bright: 0 },
};

export class VoiceFX {
  /** @param {AudioContext} ctx */
  constructor(ctx) {
    this.ctx = ctx;
    this.input = ctx.createGain();

    // Limpieza: quitar zumbido grave y dar un poco de brillo
    this.hp = ctx.createBiquadFilter();
    this.hp.type = 'highpass';
    this.hp.frequency.value = 90;
    this.presence = ctx.createBiquadFilter();
    this.presence.type = 'peaking';
    this.presence.frequency.value = 3500;
    this.presence.Q.value = 0.8;
    this.input.connect(this.hp).connect(this.presence);

    this.dry = ctx.createGain();
    this.reverbSend = ctx.createGain();
    this.echoSend = ctx.createGain();
    this.presence.connect(this.dry);
    this.presence.connect(this.reverbSend);
    this.presence.connect(this.echoSend);

    this.convolver = ctx.createConvolver();
    this.convolver.buffer = makeImpulse(ctx, 2.6, 3.2);
    this.reverbSend.connect(this.convolver);

    this.delay = ctx.createDelay(1.5);
    this.feedback = ctx.createGain();
    this.feedback.gain.value = 0.32;
    const echoTone = ctx.createBiquadFilter();
    echoTone.type = 'lowpass';
    echoTone.frequency.value = 3000;
    this.echoSend.connect(this.delay);
    this.delay.connect(echoTone).connect(this.feedback).connect(this.delay);

    // Salida con compresor (evita saltos de volumen y que "reviente")
    this.mix = ctx.createGain();
    this.dry.connect(this.mix);
    this.convolver.connect(this.mix);
    echoTone.connect(this.mix);
    this.comp = ctx.createDynamicsCompressor();
    this.comp.threshold.value = -20;
    this.comp.ratio.value = 4;
    this.comp.attack.value = 0.005;
    this.comp.release.value = 0.15;
    this.out = ctx.createGain();
    this.out.gain.value = 0;
    this.mix.connect(this.comp).connect(this.out).connect(ctx.destination);

    this.setPreset('natural');
  }

  setPreset(name) {
    const p = VOICE_PRESETS[name] || VOICE_PRESETS.natural;
    const t = this.ctx.currentTime;
    this.dry.gain.setTargetAtTime(p.dry ?? 1, t, 0.05);
    this.reverbSend.gain.setTargetAtTime(p.reverb, t, 0.05);
    this.echoSend.gain.setTargetAtTime(p.echo, t, 0.05);
    this.delay.delayTime.setTargetAtTime(p.echoTime, t, 0.05);
    this.presence.gain.setTargetAtTime(p.bright, t, 0.05);
  }

  /** 0 a 1 */
  setVolume(v) {
    this.out.gain.setTargetAtTime(Math.max(0, v) * 1.6, this.ctx.currentTime, 0.05);
  }

  disconnect() {
    try { this.out.disconnect(); this.input.disconnect(); } catch {}
  }
}

/** Respuesta de una sala: ruido que se apaga de a poco (reverberación). */
function makeImpulse(ctx, seconds, decay) {
  const len = Math.floor(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < len; i++) {
      const k = i / len;
      // pre-retardo corto y caída exponencial
      d[i] = i < ctx.sampleRate * 0.012 ? 0 : (Math.random() * 2 - 1) * Math.pow(1 - k, decay) * 0.6;
    }
  }
  return buf;
}
