// Micrófonos y detección de tono (qué nota está cantando cada jugador).

const NOTE_NAMES = ['Do', 'Do#', 'Re', 'Re#', 'Mi', 'Fa', 'Fa#', 'Sol', 'Sol#', 'La', 'La#', 'Si'];

export function midiToName(midi) {
  const m = Math.round(midi);
  return NOTE_NAMES[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
}

export function freqToMidi(f) {
  return 12 * Math.log2(f / 440) + 69;
}

/** Maneja los micrófonos abiertos. Un mismo aparato puede servir a dos jugadores (canal izq./der.). */
export class MicManager {
  constructor() {
    this.ctx = null;
    this.streams = new Map(); // deviceId -> { stream, source, splitter }
  }

  async context() {
    if (!this.ctx) this.ctx = new AudioContext({ latencyHint: 'interactive' });
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    return this.ctx;
  }

  async listDevices() {
    // Pedir permiso una vez para que aparezcan los nombres de los micrófonos
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      s.getTracks().forEach((t) => t.stop());
    } catch {}
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === 'audioinput');
  }

  async #open(deviceId) {
    if (this.streams.has(deviceId)) return this.streams.get(deviceId);
    const ctx = await this.context();
    const audio = {
      // Todo esto apagado: queremos la voz tal cual, sin "arreglos" que alteran el tono
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: { ideal: 2 },
    };
    if (deviceId && deviceId !== 'default') audio.deviceId = { exact: deviceId };
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio });
    } catch (e) {
      // El micrófono guardado ya no está: usar el predeterminado
      delete audio.deviceId;
      stream = await navigator.mediaDevices.getUserMedia({ audio });
    }
    const source = ctx.createMediaStreamSource(stream);
    const splitter = ctx.createChannelSplitter(2);
    source.connect(splitter);
    const entry = { stream, source, splitter };
    this.streams.set(deviceId, entry);
    return entry;
  }

  /** Crea una entrada para un jugador. channel: 'mix' | 'left' | 'right' */
  async input({ deviceId = 'default', channel = 'mix' } = {}) {
    const ctx = await this.context();
    const { source, splitter } = await this.#open(deviceId);
    // "tap": la voz de este jugador, para analizarla y para el retorno por parlantes
    const tap = ctx.createGain();
    if (channel === 'left') splitter.connect(tap, 0);
    else if (channel === 'right') splitter.connect(tap, 1);
    else source.connect(tap);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0;
    tap.connect(analyser);
    const inp = new PitchInput(analyser, ctx.sampleRate);
    inp.node = tap;
    inp.ctx = ctx;
    return inp;
  }

  closeAll() {
    for (const { stream, source, splitter } of this.streams.values()) {
      stream.getTracks().forEach((t) => t.stop());
      try { source.disconnect(); splitter.disconnect(); } catch {}
    }
    this.streams.clear();
  }
}

/** Lee el micrófono y entrega { freq, midi, level } (freq = null si no hay voz clara). */
export class PitchInput {
  constructor(analyser, sampleRate) {
    this.analyser = analyser;
    this.raw = new Float32Array(analyser.fftSize);
    this.sr = sampleRate / 2; // trabajamos a la mitad de muestras: más liviano, igual de preciso para voz
    this.buf = new Float32Array(analyser.fftSize / 2);
    this.minLag = Math.floor(this.sr / 1100); // nota más aguda ~1100 Hz
    this.maxLag = Math.ceil(this.sr / 70); // nota más grave ~70 Hz
    this.nsdf = new Float32Array(this.maxLag + 2);
    this.threshold = 0.012; // volumen mínimo para considerar que hay voz
    this.last = { freq: null, midi: null, level: 0 };
  }

  read() {
    this.analyser.getFloatTimeDomainData(this.raw);
    const b = this.buf;
    let sum = 0;
    for (let i = 0; i < b.length; i++) {
      const v = (this.raw[2 * i] + this.raw[2 * i + 1]) * 0.5;
      b[i] = v;
      sum += v * v;
    }
    const level = Math.sqrt(sum / b.length);
    const freq = level >= this.threshold ? this.#detect() : null;
    this.last = { freq, midi: freq ? freqToMidi(freq) : null, level };
    return this.last;
  }

  #detect() {
    return mpm(this.buf, this.sr, this.nsdf, this.minLag, this.maxLag);
  }
}

/**
 * Método McLeod (MPM): busca cuánto se "repite" la onda para sacar su frecuencia.
 * Devuelve la frecuencia en Hz o null si el sonido no es claro.
 */
export function mpm(b, sr, nsdf = new Float32Array(Math.ceil(sr / 70) + 2), minLag = Math.floor(sr / 1100), maxLagIn = Math.ceil(sr / 70)) {
  const n = b.length;
  const maxLag = Math.min(maxLagIn, n - 1);
  for (let tau = 0; tau <= maxLag; tau++) {
    let acf = 0;
    let m = 0;
    for (let i = 0, l = n - tau; i < l; i++) {
      const a = b[i];
      const c = b[i + tau];
      acf += a * c;
      m += a * a + c * c;
    }
    nsdf[tau] = m > 0 ? (2 * acf) / m : 0;
  }
  let tau = 1;
  while (tau < maxLag && nsdf[tau] > 0) tau++;
  const peaks = [];
  let best = 0;
  while (tau < maxLag) {
    while (tau < maxLag && nsdf[tau] <= 0) tau++;
    let peak = tau;
    while (tau < maxLag && nsdf[tau] > 0) {
      if (nsdf[tau] > nsdf[peak]) peak = tau;
      tau++;
    }
    if (peak < maxLag && nsdf[peak] > 0) {
      peaks.push(peak);
      if (nsdf[peak] > best) best = nsdf[peak];
    }
  }
  if (best < 0.6) return null;
  const k = 0.88 * best;
  const p = peaks.find((x) => nsdf[x] >= k);
  if (p == null || p < minLag) return null;
  const y0 = nsdf[p - 1], y1 = nsdf[p], y2 = nsdf[p + 1];
  const d = y0 - 2 * y1 + y2;
  const shift = d !== 0 ? (0.5 * (y0 - y2)) / d : 0;
  return sr / (p + shift);
}

/**
 * Analiza una grabación completa (la voz separada) y devuelve la melodía: un valor MIDI cada 10 ms (o NaN).
 * Trabaja de a poco para no congelar la pantalla; onProgress(0..1).
 */
export async function analyzeMelody(samples, sampleRate, onProgress) {
  // bajar a ~24 kHz (suficiente para voz) promediando de a 2
  const sr = sampleRate / 2;
  const x = new Float32Array(Math.floor(samples.length / 2));
  for (let i = 0; i < x.length; i++) x[i] = (samples[2 * i] + samples[2 * i + 1]) * 0.5;
  const hop = Math.round(sr * 0.01);
  const win = 1024;
  const frames = Math.floor((x.length - win) / hop);
  const out = new Float32Array(Math.max(0, frames)).fill(NaN);
  const nsdf = new Float32Array(Math.ceil(sr / 70) + 2);
  let last = performance.now();
  for (let f = 0; f < frames; f++) {
    const seg = x.subarray(f * hop, f * hop + win);
    let e = 0;
    for (let i = 0; i < win; i += 4) e += seg[i] * seg[i];
    if (Math.sqrt(e / (win / 4)) > 0.01) {
      const hz = mpm(seg, sr, nsdf);
      if (hz) out[f] = 69 + 12 * Math.log2(hz / 440);
    }
    if (performance.now() - last > 30) {
      onProgress?.(f / frames);
      await new Promise((r) => setTimeout(r, 0));
      last = performance.now();
    }
  }
  onProgress?.(1);
  return { midi: out, step: 0.01 };
}
