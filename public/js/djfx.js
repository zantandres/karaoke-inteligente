// Producción del DJ: voz "de radio", música de fondo que baja cuando habla, efecto de entrada y aplausos.

export class DJSound {
  constructor(voiceEl) {
    this.voiceEl = voiceEl;
    this.ctx = null;
  }

  #init() {
    if (this.ctx) return;
    const ctx = (this.ctx = new AudioContext());
    // Voz: más cuerpo y presencia, comprimida como locutor, con un toque de sala
    const src = ctx.createMediaElementSource(this.voiceEl);
    const low = ctx.createBiquadFilter();
    low.type = 'lowshelf'; low.frequency.value = 160; low.gain.value = 3;
    const pres = ctx.createBiquadFilter();
    pres.type = 'peaking'; pres.frequency.value = 3200; pres.Q.value = 0.9; pres.gain.value = 4;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -26; comp.ratio.value = 6; comp.attack.value = 0.003; comp.release.value = 0.2;
    const vol = ctx.createGain(); vol.gain.value = 1.5;
    src.connect(low).connect(pres).connect(comp).connect(vol).connect(ctx.destination);
    const verb = ctx.createConvolver(); verb.buffer = impulse(ctx, 1.3, 3);
    const wet = ctx.createGain(); wet.gain.value = 0.18;
    vol.connect(verb).connect(wet).connect(ctx.destination);

    // Música de fondo
    this.bedEl = new Audio();
    this.bedEl.preload = 'auto';
    this.bedGain = ctx.createGain(); this.bedGain.gain.value = 0;
    ctx.createMediaElementSource(this.bedEl).connect(this.bedGain).connect(ctx.destination);
    this.fxOut = ctx.createGain(); this.fxOut.gain.value = 0.9;
    this.fxOut.connect(ctx.destination);
  }

  async resume() {
    this.#init();
    if (this.ctx.state === 'suspended') await this.ctx.resume();
  }

  /** Música de fondo desde cierto segundo, entrando suave. */
  async startBed(url, startSec = 0, level = 0.35) {
    await this.resume();
    const el = this.bedEl;
    el.src = url;
    await new Promise((r) => {
      el.addEventListener('loadedmetadata', r, { once: true });
      el.addEventListener('error', r, { once: true });
    });
    if (el.duration) el.currentTime = Math.min(startSec, Math.max(0, el.duration - 30));
    const t = this.ctx.currentTime;
    this.bedGain.gain.cancelScheduledValues(t);
    this.bedGain.gain.setValueAtTime(0, t);
    this.bedGain.gain.linearRampToValueAtTime(level, t + 1.2);
    el.play().catch(() => {});
  }

  /** Bajar la música mientras habla el DJ. */
  duck(on) {
    if (!this.ctx) return;
    this.bedGain.gain.setTargetAtTime(on ? 0.1 : 0.32, this.ctx.currentTime, 0.15);
  }

  stopBed(fade = 1.2) {
    if (!this.ctx || !this.bedEl) return;
    const t = this.ctx.currentTime;
    this.bedGain.gain.cancelScheduledValues(t);
    this.bedGain.gain.setValueAtTime(this.bedGain.gain.value, t);
    this.bedGain.gain.linearRampToValueAtTime(0, t + fade);
    const el = this.bedEl;
    setTimeout(() => el.pause(), fade * 1000 + 50);
  }

  /** Efecto de entrada: subida de ruido + golpe grave. Dura ~1,4 s. */
  async stinger() {
    await this.resume();
    const ctx = this.ctx, t = ctx.currentTime + 0.02;
    // subida
    const n = ctx.createBufferSource(); n.buffer = noise(ctx, 1.3);
    const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.Q.value = 3;
    bp.frequency.setValueAtTime(300, t); bp.frequency.exponentialRampToValueAtTime(7000, t + 1.1);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.5, t + 1.05); g.gain.exponentialRampToValueAtTime(0.0001, t + 1.25);
    n.connect(bp).connect(g).connect(this.fxOut); n.start(t);
    // golpe
    const o = ctx.createOscillator(); o.type = 'sine';
    o.frequency.setValueAtTime(130, t + 1.1); o.frequency.exponentialRampToValueAtTime(38, t + 1.7);
    const og = ctx.createGain();
    og.gain.setValueAtTime(0.0001, t + 1.1); og.gain.exponentialRampToValueAtTime(0.9, t + 1.12); og.gain.exponentialRampToValueAtTime(0.0001, t + 1.9);
    o.connect(og).connect(this.fxOut); o.start(t + 1.1); o.stop(t + 2);
    await new Promise((r) => setTimeout(r, 1350));
  }

  /** Ambiente de público de fondo (murmullo suave). */
  async startAmbience(level = 0.07) {
    await this.resume();
    const ctx = this.ctx;
    this.stopAmbience();
    const src = ctx.createBufferSource();
    src.buffer = noise(ctx, 4);
    src.loop = true;
    const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 700; bp.Q.value = 0.6;
    const g = ctx.createGain(); g.gain.value = 0;
    // el murmullo sube y baja un poco, como gente conversando
    const lfo = ctx.createOscillator(); lfo.frequency.value = 0.35;
    const lg = ctx.createGain(); lg.gain.value = level * 0.35;
    lfo.connect(lg).connect(g.gain);
    src.connect(bp).connect(g).connect(this.fxOut);
    g.gain.setValueAtTime(0, ctx.currentTime);
    g.gain.linearRampToValueAtTime(level, ctx.currentTime + 1);
    src.start(); lfo.start();
    this.amb = { src, lfo, g };
  }

  stopAmbience() {
    if (!this.amb || !this.ctx) return;
    const { src, lfo, g } = this.amb;
    const t = this.ctx.currentTime;
    g.gain.cancelScheduledValues(t);
    g.gain.setValueAtTime(g.gain.value, t);
    g.gain.linearRampToValueAtTime(0, t + 0.8);
    setTimeout(() => { try { src.stop(); lfo.stop(); } catch {} }, 900);
    this.amb = null;
  }

  /** Aplausos de público (sintetizados). */
  async applause(seconds = 4, intensity = 1) {
    await this.resume();
    const ctx = this.ctx, t0 = ctx.currentTime + 0.05;
    const clap = noise(ctx, 0.05);
    const total = Math.floor(seconds * 55 * intensity);
    for (let i = 0; i < total; i++) {
      const k = i / total;
      // más denso al principio, se apaga al final
      const at = t0 + seconds * Math.pow(Math.random(), 1.4);
      const env = Math.max(0.05, 1 - (at - t0) / seconds);
      const s = ctx.createBufferSource(); s.buffer = clap; s.playbackRate.value = 0.8 + Math.random() * 0.5;
      const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = 900 + Math.random() * 2200; f.Q.value = 1.2;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, at); g.gain.exponentialRampToValueAtTime(0.12 * env * (0.5 + Math.random()), at + 0.002); g.gain.exponentialRampToValueAtTime(0.0001, at + 0.03 + Math.random() * 0.03);
      const pan = ctx.createStereoPanner(); pan.pan.value = Math.random() * 2 - 1;
      s.connect(f).connect(g).connect(pan).connect(this.fxOut); s.start(at); s.stop(at + 0.08);
      void k;
    }
    // murmullo de fondo
    const m = ctx.createBufferSource(); m.buffer = noise(ctx, seconds);
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 900;
    const mg = ctx.createGain();
    mg.gain.setValueAtTime(0.0001, t0); mg.gain.exponentialRampToValueAtTime(0.08, t0 + 0.3); mg.gain.exponentialRampToValueAtTime(0.0001, t0 + seconds);
    m.connect(lp).connect(mg).connect(this.fxOut); m.start(t0);
  }
}

function noise(ctx, seconds) {
  const b = ctx.createBuffer(1, Math.floor(ctx.sampleRate * seconds), ctx.sampleRate);
  const d = b.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  return b;
}

function impulse(ctx, seconds, decay) {
  const len = Math.floor(ctx.sampleRate * seconds);
  const b = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let c = 0; c < 2; c++) {
    const d = b.getChannelData(c);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay) * 0.5;
  }
  return b;
}
