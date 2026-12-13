// La partida: reproduce la canción, dibuja notas y letra, y calcula el puntaje.
import { beatToMs, msToBeat } from './parser.js';
import { midiToName } from './pitch.js';

const TOLERANCE = { easy: 2, medium: 1, hard: 0 }; // semitonos de margen
// El rap no suma ni resta: solo muestra dónde y cuándo decir cada sílaba (como las notas libres).
const WEIGHT = { normal: 1, golden: 2, rap: 0, rapgolden: 0, freestyle: 0 };
export const PLAYER_COLORS = ['#3fb6ff', '#ff5d8f', '#7be07b', '#ffb547'];
const GOLD = '#ffd24a';

// Cómo se dibuja el juego en cada tema visual (el canvas no toma estilos de la página)
const GAME_THEMES = {
  neon: { display: "'Outfit', system-ui, sans-serif", body: "'Outfit', system-ui, sans-serif", gold: '#ffe14f', laneBg: 'rgba(12,4,26,.6)', laneBorder: 'rgba(0,229,255,.35)', noteStroke: '#7ef9ff', noteFill: 'rgba(0,229,255,.08)', noteRound: 1, glow: true, topBg: 'rgba(7,5,15,.8)', lyricBox: 'rgba(10,4,22,.75)', lyric: '#f5e9ff', lyricGold: '#fff3a6', accent: '#ff4fd8', players: ['#00e5ff', '#ff4fd8', '#7dff9a', '#ffe14f'], lyricScale: 1, lyricFx: 'neon', screenFx: 'neon' },
  stage: { display: "'Bebas Neue', Impact, sans-serif", body: "'Outfit', system-ui, sans-serif", gold: '#ffe08a', laneBg: 'rgba(30,9,11,.62)', laneBorder: 'rgba(233,184,102,.35)', noteStroke: '#e9b866', noteFill: 'rgba(233,184,102,.10)', noteRound: 0.25, glow: false, topBg: 'rgba(18,7,8,.85)', lyricBox: 'rgba(24,8,10,.78)', lyric: '#fbeedd', lyricGold: '#ffe8b0', accent: '#e9b866', players: ['#ffcf6b', '#ff6b5a', '#9ad97b', '#7fc8ff'], lyricScale: 1.3, letter: 1.5, lyricFx: 'stage', screenFx: 'stage' },
  retro: { display: "'Archivo Black', 'Arial Black', sans-serif", body: "'Archivo', system-ui, sans-serif", gold: '#ffe14f', laneBg: 'rgba(24,4,44,.45)', laneBorder: 'rgba(95,243,255,.5)', laneBorderW: 2, noteStroke: '#5ff3ff', noteFill: 'rgba(255,63,180,.28)', noteRound: 0.15, glow: false, topBg: 'rgba(26,6,48,.9)', lyricBox: 'rgba(20,4,36,.6)', lyric: '#5ff3ff', lyricStroke: '#c8178f', lyricGold: '#ffe14f', accent: '#ff3fb4', players: ['#ff3fb4', '#5ff3ff', '#ffe14f', '#7dff9a'], lyricScale: 1, classic: true, crt: true },
  vinyl: { display: "'Righteous', 'Arial Rounded MT Bold', sans-serif", body: "'DM Sans', system-ui, sans-serif", gold: '#f0b83a', laneBg: 'rgba(58,42,31,.88)', laneBorder: '#e0a72a', laneBorderW: 4, noteStroke: null, noteFill: 'rgba(243,230,204,.28)', noteRound: 1, glow: false, topBg: 'rgba(36,24,15,.92)', lyricBox: 'rgba(43,29,20,.9)', lyric: '#f6ead2', lyricGold: '#ffe2a0', accent: '#e2672b', players: ['#e2672b', '#1f9a93', '#e0a72a', '#c0504d'], lyricScale: 1.05, lyricFx: 'vinyl', screenFx: 'vinyl' },
};
export function gameTheme() {
  return GAME_THEMES[(typeof document !== 'undefined' && document.documentElement.dataset.theme) || 'neon'] || GAME_THEMES.neon;
}

export class Game {
  /**
   * @param {object} o
   * @param {HTMLCanvasElement} o.canvas
   * @param {HTMLAudioElement} o.audio
   * @param {HTMLVideoElement} o.video
   * @param {object} o.song   canción leída con parseSong
   * @param {Array}  o.players [{ name, input: PitchInput, track, difficulty }]
   * @param {number} o.micDelayMs
   */
  constructor(o) {
    Object.assign(this, o);
    this.h = this.song.headers;
    this.ctx2d = this.canvas.getContext('2d');
    this.running = false;
    this.paused = false;
    this.onEnd = null;
    this.videoGap = this.h.VIDEOGAP || 0;
    this.endMs = this.h.END || null;
    this.popups = [];
    this.particles = [];
    this.fxEvents = [];
    this.extraAudio = this.extraAudio || []; // p. ej. la voz guía, que sigue a la pista principal
    this.T = gameTheme();
    this.partner = { level: 0, spans: this.partnerVoice ? this.partnerSpans() : [] };

    this.players.forEach((p, i) => {
      p.color = this.T.players[i % this.T.players.length];
      p.tol = TOLERANCE[p.difficulty] ?? 1;
      // "all" = dueto cantado juntos en un micrófono: todas las líneas de ambas voces, sin repetir
      const track = p.track === 'all' ? mergeTracks(this.song.tracks) : this.song.tracks[p.track] || this.song.tracks[0];
      p.lines = track.lines.map((l) => ({
        ...l,
        notes: l.notes.map((n) => ({
          ...n,
          durMs: (n.length * 60000) / (this.h.BPM * 4),
          hitMs: 0,
          sung: [], // { b0, b1, pitch, hit } lo que cantó el jugador
        })),
        done: false,
        perf: 0,
      }));
      p.flat = p.lines.flatMap((l, li) => l.notes.map((n) => ({ n, li })));
      p.ptr = 0;
      p.totalWeight = p.flat.reduce((a, { n }) => a + WEIGHT[n.type] * n.durMs, 0) || 1;
      p.scoredLines = p.lines.filter((l) => l.notes.some((n) => WEIGHT[n.type] > 0)).length || 1;
      p.noteScore = 0;
      p.lineBonus = 0;
      p.score = 0;
      p.display = 0;
      p.lastMidi = null;
      p.stats = { perfectLines: 0, goldenHit: 0, goldenTotal: p.flat.filter(({ n }) => n.type === 'golden').length };
    });

    // Voz de ayuda: cada nota tiene una "dificultad" de 0 a 1 (ver rateDifficulty)
    for (const p of this.players) {
      p.lineMiss = 0;
      p.silentMs = 0;
    }
    this.help = { level: 0 };
    this.rateDifficulty();

    // Tramos con letra (para marcarlos en la barra de progreso)
    this.lyricSpans = [];
    for (const p of this.players) for (const l of p.lines) this.lyricSpans.push([beatToMs(this.h, l.start), beatToMs(this.h, l.end)]);

    // Separar la letra por jugador solo si cantan partes distintas (dueto)
    this.sharedLyrics = new Set(this.players.map((p) => p.track)).size === 1;
    this.firstNoteMs = Math.min(...this.players.map((p) => (p.lines[0] ? beatToMs(this.h, p.lines[0].start) : 0)));
    this.lastNoteMs = Math.max(...this.players.map((p) => {
      const l = p.lines[p.lines.length - 1];
      return l ? beatToMs(this.h, l.end) : 0;
    }));

    this.resize = this.resize.bind(this);
    this.frame = this.frame.bind(this);
  }

  async start() {
    window.addEventListener('resize', this.resize);
    this.resize();
    const startSec = this.h.START || 0;
    this.audio.currentTime = startSec;
    for (const a of this.extraAudio) a.currentTime = startSec;
    this.clock = { audioMs: startSec * 1000, perf: performance.now() };
    await this.audio.play();
    for (const a of this.extraAudio) a.play().catch(() => {});
    this.running = true;
    this.lastPerf = performance.now();
    requestAnimationFrame(this.frame);
  }

  stop() {
    this.running = false;
    this.audio.pause();
    for (const a of this.extraAudio) a.pause();
    this.video.pause();
    window.removeEventListener('resize', this.resize);
  }

  pause() {
    if (!this.running || this.paused) return;
    this.paused = true;
    this.audio.pause();
    for (const a of this.extraAudio) a.pause();
    this.video.pause();
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    this.lastPerf = performance.now();
    this.audio.play();
    for (const a of this.extraAudio) {
      a.currentTime = this.audio.currentTime;
      a.play().catch(() => {});
    }
  }

  resize() {
    const dpr = window.devicePixelRatio || 1;
    const r = this.canvas.getBoundingClientRect();
    this.canvas.width = Math.round(r.width * dpr);
    this.canvas.height = Math.round(r.height * dpr);
    this.W = r.width;
    this.H = r.height;
    this.ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /** Tiempo de la canción en ms, suavizado (el reloj del audio avanza a saltos). */
  now() {
    const a = this.audio.currentTime * 1000;
    const p = performance.now();
    if (this.paused || this.audio.paused) {
      this.clock = { audioMs: a, perf: p };
      return a;
    }
    if (a !== this.clock.audioMs) this.clock = { audioMs: a, perf: p };
    const est = this.clock.audioMs + (p - this.clock.perf) * this.audio.playbackRate;
    return Math.abs(est - a) > 120 ? a : est;
  }

  frame() {
    if (!this.running) return;
    const p = performance.now();
    const dt = Math.min(100, p - this.lastPerf);
    this.lastPerf = p;
    const t = this.now();

    if (!this.paused) {
      this.syncVideo(t);
      this.syncExtra();
      if (this.helpVoice) this.updateHelp(dt);
      if (this.partnerVoice) this.updatePartner(t, dt);
      for (const pl of this.players) this.score(pl, t, dt);
      if ((this.endMs && t >= this.endMs) || this.audio.ended) {
        this.finish();
        return;
      }
    }
    this.draw(t);
    requestAnimationFrame(this.frame);
  }

  /**
   * Dificultad de cada nota (0 a 1): notas agudas, saltos grandes de tono, notas largas/doradas
   * y —si se analizó la voz original— los momentos donde el cantante canta más fuerte (clímax).
   */
  rateDifficulty(loud = null) {
    for (const p of this.players) {
      const sungNotes = p.flat.map(({ n }) => n).filter((n) => WEIGHT[n.type] > 0 && n.type !== 'rap' && n.type !== 'rapgolden');
      const pitches = sungNotes.map((n) => n.pitch).sort((a, b) => a - b);
      const q = (arr, f) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * f))] : Infinity);
      const alta = q(pitches, 0.82), muyAlta = q(pitches, 0.93);
      const vols = loud ? sungNotes.map((n) => loud.get(n) ?? -99).sort((a, b) => a - b) : [];
      const fuerte = loud ? q(vols, 0.75) : Infinity;
      let prev = null;
      for (const n of sungNotes) {
        let d = 0;
        if (n.pitch >= muyAlta) d += 0.55;
        else if (n.pitch >= alta) d += 0.35;
        if (prev && Math.abs(n.pitch - prev.pitch) >= 5) d += 0.3; // salto grande
        if (n.durMs >= 1100) d += 0.25;
        if (n.type === 'golden') d += 0.2;
        if (loud && (loud.get(n) ?? -99) >= fuerte) d += 0.35; // clímax: el cantante va con todo
        n.hard = Math.min(1, d);
        prev = n;
      }
    }
  }

  /** Mide qué tan fuerte canta el cantante original en cada nota (sobre la voz separada). */
  async analyzeLoudness(url) {
    try {
      const buf = await (await fetch(url)).arrayBuffer();
      const audio = await new OfflineAudioContext(1, 1, 8000).decodeAudioData(buf);
      const x = audio.getChannelData(0), sr = audio.sampleRate;
      const loud = new Map();
      for (const p of this.players) {
        for (const { n } of p.flat) {
          const a = Math.floor((beatToMs(this.h, n.start) / 1000) * sr), b = Math.floor((beatToMs(this.h, n.start + n.length) / 1000) * sr);
          let e = 0, c = 0;
          for (let i = Math.max(0, a); i < Math.min(x.length, b); i += 4) { e += x[i] * x[i]; c++; }
          loud.set(n, c ? 10 * Math.log10(e / c + 1e-9) : -99);
        }
      }
      this.rateDifficulty(loud);
    } catch {}
  }

  /** Voz de ayuda: entra suave en partes difíciles o cuando alguien se pierde, y se retira sola. */
  updateHelp(dt) {
    let need = 0;
    for (const pl of this.players) {
      const n = pl.curNote;
      if (!n) continue;
      if (n.hard) need = Math.max(need, 0.8 * n.hard);
      if (pl.lineMiss >= 2) need = Math.max(need, 1); // varias notas falladas seguidas
      if (pl.silentMs > 1200) need = Math.max(need, 1); // se quedó callado donde había que cantar
    }
    // sube en ~0,6 s y baja más lento (~1,5 s), para que se note poco
    const k = need > this.help.level ? dt / 600 : dt / 1500;
    this.help.level += (need - this.help.level) * Math.min(1, k * 3);
    this.helpVoice.volume = Math.max(0, Math.min(1, this.help.level * this.helpMax));
  }

  /**
   * Dueto cantando una sola parte: tramos (ms) donde canta la OTRA voz y no la tuya.
   * Ahí suena la voz original (de la pista de voces); en tus líneas, solo la música.
   */
  partnerSpans() {
    const mine = new Set(this.players.map((p) => p.track));
    if (mine.has('all') || this.song.tracks.length < 2) return [];
    const ms = (b) => beatToMs(this.h, b);
    const lineSpans = (ti, pre, post) => this.song.tracks[ti].lines.map((l) => [ms(l.start) - pre, ms(l.end) + post]);
    let spans = [];
    this.song.tracks.forEach((_, ti) => { if (!mine.has(ti)) spans.push(...lineSpans(ti, 250, 450)); });
    const busy = [];
    for (const ti of mine) busy.push(...lineSpans(ti, 120, 120));
    // restar los momentos en que te toca cantar a ti (si cantan juntos, ahí se calla)
    for (const [a, b] of busy) {
      const out = [];
      for (const [x, y] of spans) {
        if (b <= x || a >= y) { out.push([x, y]); continue; }
        if (a > x) out.push([x, a]);
        if (b < y) out.push([b, y]);
      }
      spans = out;
    }
    return spans.filter(([x, y]) => y - x > 150).sort((p, q) => p[0] - q[0]);
  }

  updatePartner(t, dt) {
    const on = this.partner.spans.some(([a, b]) => t >= a && t < b) ? 1 : 0;
    // entra y sale rápido (~0,1 s) para no cortar sílabas
    this.partner.level += (on - this.partner.level) * Math.min(1, dt / 100);
    this.partnerVoice.volume = Math.max(0, Math.min(1, this.partner.level * (this.partnerMax ?? 1)));
  }

  syncExtra() {
    for (const a of this.extraAudio) {
      if (a.readyState < 1) continue;
      if (a.paused) a.play().catch(() => {});
      // desfase chico: acelerar/frenar apenas (inaudible); saltar solo si es grande (cada salto corta el sonido)
      const d = a.currentTime - this.audio.currentTime;
      const base = this.audio.playbackRate;
      if (Math.abs(d) > 0.25) { a.currentTime = this.audio.currentTime; a.playbackRate = base; }
      else if (Math.abs(d) > 0.025) a.playbackRate = base * (d > 0 ? 0.97 : 1.03);
      else if (a.playbackRate !== base) a.playbackRate = base;
    }
  }

  syncVideo(t) {
    const v = this.video;
    if (!v.src || v.readyState < 1) return;
    const want = t / 1000 + this.videoGap;
    if (want < 0) {
      if (!v.paused) v.pause();
      if (v.currentTime !== 0) v.currentTime = 0;
      return;
    }
    if (v.duration && want > v.duration) return;
    if (v.paused) v.play().catch(() => {});
    if (Math.abs(v.currentTime - want) > 0.2) v.currentTime = want;
  }

  score(pl, t, dt) {
    const beat = msToBeat(this.h, t - this.micDelayMs);
    const r = pl.input ? pl.input.read() : { freq: null, midi: null, level: 0 };
    pl.level = r.level;
    pl.lastMidi = r.midi;

    // Avanzar hasta la nota actual
    while (pl.ptr < pl.flat.length && pl.flat[pl.ptr].n.start + pl.flat[pl.ptr].n.length <= beat) {
      const done = pl.flat[pl.ptr].n;
      // nota cantada completa: destello
      if (WEIGHT[done.type] > 0 && credit(done) >= 0.9) this.fxEvents.push({ kind: 'note', pl, n: done });
      if (WEIGHT[done.type] > 0) pl.lineMiss = credit(done) < 0.35 ? pl.lineMiss + 1 : Math.max(0, pl.lineMiss - 1);
      pl.ptr++;
    }
    pl.curNote = null;
    // Cerrar las líneas que ya terminaron
    for (const l of pl.lines) {
      if (!l.done && beat > l.end + 1) this.closeLine(pl, l);
    }

    const cur = pl.flat[pl.ptr];
    if (!cur || cur.n.start > beat) return;
    const n = cur.n;
    if (n.type === 'freestyle' || n.type === 'rap' || n.type === 'rapgolden') return; // sin puntaje ni voz dibujada

    let hit = false;
    let shown = null;
    if (n.type === 'rap' || n.type === 'rapgolden') {
      hit = r.level >= (pl.input?.threshold ?? 0.012) * 1.3;
      shown = hit ? n.pitch : null;
    } else if (r.midi != null) {
      const target = n.pitch + 60;
      let diff = r.midi - target;
      diff = ((((diff + 6) % 12) + 12) % 12) - 6; // da lo mismo la octava
      const rd = Math.round(diff);
      hit = Math.abs(rd) <= pl.tol;
      shown = hit ? n.pitch : n.pitch + rd;
    }
    if (hit) n.hitMs = Math.min(n.durMs, n.hitMs + dt);
    pl.curNote = n;
    pl.curHit = hit;
    pl.silentMs = r.level < (pl.input?.threshold ?? 0.012) ? pl.silentMs + dt : 0;
    if (shown != null) {
      const last = n.sung[n.sung.length - 1];
      const b = Math.max(n.start, Math.min(n.start + n.length, beat));
      if (last && last.pitch === shown && last.hit === hit && b - last.b1 < 1) last.b1 = b;
      else n.sung.push({ b0: Math.max(n.start, b - 0.5), b1: b, pitch: shown, hit });
    }

    // Puntaje de notas (9000 puntos máximo)
    let acc = 0;
    for (const { n: x } of pl.flat) acc += WEIGHT[x.type] * x.durMs * credit(x);
    pl.noteScore = (9000 * acc) / pl.totalWeight;
    pl.score = pl.noteScore + pl.lineBonus;
  }

  closeLine(pl, l) {
    l.done = true;
    let w = 0, got = 0;
    for (const n of l.notes) {
      w += WEIGHT[n.type] * n.durMs;
      got += WEIGHT[n.type] * n.durMs * credit(n);
      if ((n.type === 'golden' || n.type === 'rapgolden') && n.hitMs > n.durMs * 0.6) pl.stats.goldenHit++;
    }
    if (!w) return;
    l.perf = got / w;
    // Bono por línea (1000 puntos máximo en total)
    pl.lineBonus += (1000 / pl.scoredLines) * Math.max(0, Math.min(1, (l.perf - 0.2) / 0.6));
    pl.score = pl.noteScore + pl.lineBonus;
    let label = null;
    if (l.perf >= 0.9) { label = '¡Perfecto!'; pl.stats.perfectLines++; this.fxEvents.push({ kind: 'line', pl }); }
    else if (l.perf >= 0.7) label = '¡Muy bien!';
    else if (l.perf >= 0.45) label = 'Bien';
    if (label) this.popups.push({ player: pl, label, t0: performance.now() });
  }

  finish() {
    this.stop();
    for (const pl of this.players) for (const l of pl.lines) if (!l.done) this.closeLine(pl, l);
    this.onEnd?.(this.results());
  }

  results() {
    return this.players.map((pl) => {
      const hitNotes = pl.flat.filter(({ n }) => WEIGHT[n.type] > 0 && n.hitMs > n.durMs * 0.5).length;
      const scorable = pl.flat.filter(({ n }) => WEIGHT[n.type] > 0).length || 1;
      return {
        name: pl.name,
        color: pl.color,
        score: Math.round(pl.score / 10) * 10,
        notesPct: Math.round((100 * hitNotes) / scorable),
        perfectLines: pl.stats.perfectLines,
        lines: pl.scoredLines,
        goldenHit: pl.stats.goldenHit,
        goldenTotal: pl.stats.goldenTotal,
      };
    });
  }

  // ---------------------------------------------------------------- dibujo

  draw(t) {
    const g = this.ctx2d;
    const W = this.W, H = this.H;
    g.clearRect(0, 0, W, H);
    const beat = msToBeat(this.h, t);

    this.drawTopBar(g, t);

    const n = this.players.length;
    const top = 70;
    const classic = !!this.T.classic;
    const lyricsH = this.sharedLyrics ? (classic ? 200 : 120) : 0;
    // karaoke clásico: la letra manda, el carril de notas se achica
    const LH = classic ? (n === 1 ? 200 : n === 2 ? 140 : 100) : this.T.lyricFx ? (n === 1 ? 140 : 110) : 100;
    const avail = H - top - lyricsH - 20;
    const panelH = avail / n;

    // Terminada la parte cantable, la pista de notas y la letra se desvanecen (en 1,5 s) para que se vea el video
    const fuera = Math.min(1, Math.max(0, (t - this.lastNoteMs - 1000) / 1500));
    g.save();
    g.globalAlpha = 1 - fuera;
    if (fuera < 1) {
      this.players.forEach((pl, i) => {
        const y = top + i * panelH;
        const showLyrics = !this.sharedLyrics;
        const laneH = showLyrics ? panelH - LH : panelH - 16;
        this.drawLane(g, pl, beat, 40, y + 8, W - 80, laneH);
        if (showLyrics) this.drawLyrics(g, pl, beat, y + laneH + 14, pl.color, LH - 10);
      });
      if (this.sharedLyrics) this.drawLyrics(g, this.players[0], beat, H - lyricsH - 6, '#ffffff', lyricsH);
    }
    g.restore();

    // Cuenta regresiva 3-2-1 justo antes de la primera nota
    const wait = this.firstNoteMs - t;
    if (wait > 0 && wait <= 3000) this.drawCountdown(g, wait, W / 2, top + avail / 2);

    this.drawParticles(g);

    // Mensajes "¡Perfecto!" (el perfecto entra más grande y con brillo)
    const now = performance.now();
    this.popups = this.popups.filter((p) => now - p.t0 < 1400);
    for (const p of this.popups) {
      const i = this.players.indexOf(p.player);
      const k = (now - p.t0) / 1400;
      const perfect = p.label === '¡Perfecto!';
      const scale = perfect ? 1 + 0.5 * Math.max(0, 1 - k * 5) : 1;
      g.save();
      g.globalAlpha = 1 - k;
      g.translate(W - 50, top + i * panelH + 44 - k * 20);
      g.scale(scale, scale);
      g.font = `800 ${perfect ? 34 : 28}px ${this.T.display}`;
      g.textAlign = 'right';
      if (perfect) { g.shadowColor = this.T.gold; g.shadowBlur = 18; }
      g.fillStyle = perfect ? this.T.gold : p.player.color;
      g.fillText(p.label, 0, 0);
      g.restore();
    }
    if (this.T.crt) this.drawCRT(g, W, H);
    else if (this.T.screenFx) this.drawScreenFx(g, W, H);
  }

  // Ambiente de cada tema sobre el video (nunca sobre la barra de arriba)
  drawScreenFx(g, W, H) {
    const top = 62, h = H - top, fx = this.T.screenFx;
    if (!this.fxCache || this.fxCache.W !== W || this.fxCache.H !== H || this.fxCache.fx !== fx) {
      const c = document.createElement('canvas');
      c.width = W; c.height = h;
      const x = c.getContext('2d');
      if (fx === 'neon') {
        let r = x.createRadialGradient(0, 0, 0, 0, 0, W * 0.55);
        r.addColorStop(0, 'rgba(255,79,216,.16)'); r.addColorStop(1, 'rgba(255,79,216,0)');
        x.fillStyle = r; x.fillRect(0, 0, W, h);
        r = x.createRadialGradient(W, h, 0, W, h, W * 0.55);
        r.addColorStop(0, 'rgba(0,229,255,.13)'); r.addColorStop(1, 'rgba(0,229,255,0)');
        x.fillStyle = r; x.fillRect(0, 0, W, h);
      }
      const v = x.createRadialGradient(W / 2, h / 2, Math.min(W, h) * 0.5, W / 2, h / 2, Math.max(W, h) * 0.8);
      v.addColorStop(0, 'rgba(0,0,0,0)');
      v.addColorStop(1, fx === 'stage' ? 'rgba(20,0,0,.45)' : fx === 'vinyl' ? 'rgba(30,15,5,.4)' : 'rgba(5,0,15,.35)');
      x.fillStyle = v; x.fillRect(0, 0, W, h);
      if (fx === 'vinyl') { x.fillStyle = 'rgba(255,160,70,.07)'; x.fillRect(0, 0, W, h); }
      this.fxCache = { W, H, fx, c };
    }
    if (fx === 'stage') {
      // dos reflectores que se mueven lento
      const t = performance.now() / 1000;
      g.save();
      g.globalCompositeOperation = 'lighter';
      [0, 1].forEach((i) => {
        const bx = W * (i ? 0.8 : 0.2);
        const ang = (i ? 0.28 : -0.28) + Math.sin(t * 0.45 + i * 2.1) * 0.3;
        g.save();
        g.translate(bx, top);
        g.rotate(ang);
        const gr = g.createLinearGradient(0, 0, 0, h);
        gr.addColorStop(0, 'rgba(255,225,160,.22)');
        gr.addColorStop(1, 'rgba(255,225,160,0)');
        g.fillStyle = gr;
        g.beginPath();
        g.moveTo(-12, 0); g.lineTo(12, 0); g.lineTo(W * 0.16, h * 1.1); g.lineTo(-W * 0.16, h * 1.1);
        g.closePath();
        g.fill();
        g.restore();
      });
      g.restore();
    }
    g.drawImage(this.fxCache.c, 0, top);
    if (fx === 'vinyl') {
      // grano de película
      if (!this.grain) {
        const c = document.createElement('canvas');
        c.width = c.height = 200;
        const x = c.getContext('2d');
        const d = x.createImageData(200, 200);
        for (let i = 0; i < d.data.length; i += 4) { const v = Math.random() * 255; d.data[i] = d.data[i + 1] = d.data[i + 2] = v; d.data[i + 3] = 255; }
        x.putImageData(d, 0, 0);
        this.grain = g.createPattern(c, 'repeat');
      }
      g.save();
      g.globalAlpha = 0.06;
      g.translate(Math.random() * 200, Math.random() * 200);
      g.fillStyle = this.grain;
      g.fillRect(-200, top - 200, W + 200, h + 200);
      g.restore();
    }
  }

  // Letra con la personalidad de cada tema (neón que se enciende, dorado de
  // escenario con foco, cinta de vinilo con sílabas que saltan)
  drawLyricsFx(g, pl, beat, y, color, h) {
    const { line, next } = this.lineAt(pl, beat);
    if (!line) return;
    const W = this.W, T = this.T, fx = T.lyricFx;
    const fill = color === '#ffffff' ? T.players[0] : color;
    const weight = fx === 'neon' ? 800 : 400;
    const upper = fx === 'stage';
    const txt = (n) => { const t = n.text.replace(/~/g, ''); return upper ? t.toLocaleUpperCase('es') : t; };
    let size = Math.max(22, Math.min(h * 0.36, W / 30, 46)) * T.lyricScale;
    const cy = fx === 'vinyl' ? y + h * 0.31 : y + h * 0.36;
    const cy2 = y + h * 0.8;
    g.textBaseline = 'middle';
    g.textAlign = 'left';
    g.letterSpacing = fx === 'stage' ? '1.5px' : '0px';

    // fondo detrás de la letra
    if (fx === 'vinyl') {
      g.fillStyle = 'rgba(26,18,12,.85)';
      roundRect(g, 46, y + 6, W - 80, h * 0.6, h * 0.3); g.fill();
      g.fillStyle = '#f3e6cc';
      roundRect(g, 40, y, W - 80, h * 0.6, h * 0.3); g.fill();
    } else {
      const gr = g.createLinearGradient(0, y - 24, 0, y + h);
      gr.addColorStop(0, 'rgba(0,0,0,0)');
      gr.addColorStop(0.45, fx === 'stage' ? 'rgba(18,4,6,.62)' : 'rgba(6,2,14,.6)');
      gr.addColorStop(1, fx === 'stage' ? 'rgba(18,4,6,.75)' : 'rgba(6,2,14,.72)');
      g.fillStyle = gr;
      g.fillRect(0, y - 24, W, h + 24);
    }

    const sh = this.lyricShift(pl, line);
    const gapY = cy2 - cy;
    if (sh.prev) {
      g.save();
      g.globalAlpha = 1 - sh.k;
      g.font = `${weight} ${size}px ${T.display}`;
      g.textAlign = 'center';
      g.fillStyle = fx === 'vinyl' ? '#6b4a33' : fill;
      g.fillText(sh.prev.notes.map(txt).join(''), W / 2, cy - gapY * 0.7 * sh.k);
      g.restore();
      g.textAlign = 'left';
    }
    g.save();
    g.translate(0, gapY * (1 - sh.k));

    const parts = line.notes.map((n) => ({ n, text: txt(n) }));
    g.font = `${weight} ${size}px ${T.display}`;
    let widths = parts.map((p) => g.measureText(p.text).width);
    let total = widths.reduce((a, b) => a + b, 0);
    const maxW = W - (fx === 'vinyl' ? 160 : 130);
    if (total > maxW) {
      size = Math.max(14, (size * maxW) / total);
      g.font = `${weight} ${size}px ${T.display}`;
      widths = parts.map((p) => g.measureText(p.text).width);
      total = widths.reduce((a, b) => a + b, 0);
    }
    const x0 = W / 2 - total / 2;

    // aviso antes de una línea que viene tras una pausa
    const idx = pl.lines.indexOf(line);
    const tNow = beatToMs(this.h, beat);
    const tStart = beatToMs(this.h, line.start);
    const prevEnd = idx > 0 ? beatToMs(this.h, pl.lines[idx - 1].end) : 0;
    const lead = Math.min(3000, tStart - prevEnd);
    if (lead >= 1500 && tNow < tStart && tStart - tNow <= lead) {
      const frac = (tStart - tNow) / lead;
      const mw = Math.min(x0 - 70, 300), bw = mw * frac;
      g.fillStyle = fx === 'vinyl' ? 'rgba(107,74,51,.25)' : 'rgba(255,255,255,.15)';
      roundRect(g, x0 - 18 - mw, cy - 4, mw, 8, fx === 'stage' ? 1 : 4); g.fill();
      g.fillStyle = fill;
      roundRect(g, x0 - 18 - bw, cy - 4, bw, 8, fx === 'stage' ? 1 : 4); g.fill();
    }

    // foco de escenario sobre la sílaba que se está cantando
    if (fx === 'stage') {
      let xx = x0;
      parts.forEach((p, i) => {
        const prog = p.n.length ? (beat - p.n.start) / p.n.length : 0;
        if (prog > 0 && prog < 1) {
          const sx = xx + widths[i] * prog;
          const r = g.createRadialGradient(sx, cy, 0, sx, cy, size * 2.2);
          r.addColorStop(0, 'rgba(255,220,150,.35)');
          r.addColorStop(1, 'rgba(255,220,150,0)');
          g.fillStyle = r;
          g.fillRect(sx - size * 2.2, cy - size * 2.2, size * 4.4, size * 4.4);
        }
        xx += widths[i];
      });
    }

    const paint = (text, x, yy, sz, sung, golden, prog) => {
      const col = golden ? T.gold : fill;
      if (fx === 'neon') {
        if (!sung) {
          g.lineWidth = 2;
          g.strokeStyle = hexA(col, 0.8);
          g.strokeText(text, x, yy);
          g.fillStyle = 'rgba(255,255,255,.16)';
          g.fillText(text, x, yy);
        } else {
          g.save();
          if (prog < 0.18 && Math.random() < 0.35) g.globalAlpha = 0.45; // el tubo "prende" con un parpadeo
          g.shadowColor = col; g.shadowBlur = 18;
          g.lineWidth = 3; g.strokeStyle = col;
          g.strokeText(text, x, yy);
          g.fillStyle = '#fff';
          g.fillText(text, x, yy);
          g.restore();
        }
      } else if (fx === 'stage') {
        g.save();
        if (!sung) {
          g.shadowColor = 'rgba(0,0,0,.75)'; g.shadowBlur = 6;
          g.fillStyle = golden ? '#ffe8b0' : T.lyric;
        } else {
          const gr = g.createLinearGradient(0, yy - sz / 2, 0, yy + sz / 2);
          if (golden || fill === T.players[0]) { gr.addColorStop(0, '#fff6d8'); gr.addColorStop(0.5, '#f3c45e'); gr.addColorStop(1, '#c98a22'); }
          else { gr.addColorStop(0, '#fff'); gr.addColorStop(1, fill); }
          g.shadowColor = golden ? T.gold : 'rgba(255,200,110,.7)'; g.shadowBlur = 14;
          g.fillStyle = gr;
        }
        g.fillText(text, x, yy);
        g.restore();
      } else {
        g.fillStyle = sung ? (golden ? '#c9861a' : fill) : golden ? '#a8741c' : '#6b4a33';
        g.fillText(text, x, yy);
      }
    };

    let xx = x0;
    parts.forEach((p, i) => {
      const n = p.n, w = widths[i];
      const golden = n.type === 'golden' || n.type === 'rapgolden';
      const prog = n.length ? (beat - n.start) / n.length : beat >= n.start ? 1 : 0;
      // vinilo: la sílaba que suena da un saltito
      const yy = fx === 'vinyl' && prog > 0 && prog < 1 ? cy - size * 0.16 * Math.sin(prog * Math.PI) : cy;
      g.font = `${n.type === 'freestyle' || n.type === 'rap' || n.type === 'rapgolden' ? 'italic ' : ''}${weight} ${size}px ${T.display}`;
      paint(p.text, xx, yy, size, false, golden, 0);
      if (prog > 0) {
        g.save();
        g.beginPath();
        g.rect(xx - 4, yy - size, w * Math.min(1, prog) + (prog >= 1 ? 8 : 4), size * 2);
        g.clip();
        paint(p.text, xx, yy, size, true, golden, prog);
        g.restore();
      }
      xx += w;
    });

    // línea siguiente
    if (next) {
      const t2 = next.notes.map(txt).join('');
      const s2 = size * 0.6;
      g.font = `${weight} ${s2}px ${T.display}`;
      g.textAlign = 'center';
      g.globalAlpha = sh.k;
      if (fx === 'neon') {
        g.fillStyle = 'rgba(245,233,255,.6)';
        g.fillText(t2, W / 2, cy2);
      } else {
        g.fillStyle = fx === 'vinyl' ? 'rgba(246,234,210,.75)' : 'rgba(251,238,221,.55)';
        g.fillText(t2, W / 2, cy2);
      }
    }
    g.restore();
    g.letterSpacing = '0px';
    g.textAlign = 'left';
    g.textBaseline = 'alphabetic';
  }

  // Pantalla de televisor antiguo: líneas horizontales, tinte y bordes oscuros
  drawCRT(g, W, H) {
    // la barra de arriba (título, puntaje) queda sin filtro para que se lea bien
    const top = 62;
    if (!this.crtCache || this.crtCache.W !== W || this.crtCache.H !== H) {
      const c = document.createElement('canvas');
      c.width = W; c.height = H - top;
      const x = c.getContext('2d');
      const h = H - top;
      x.fillStyle = 'rgba(0,0,0,.11)';
      for (let yy = 0; yy < h; yy += 3) x.fillRect(0, yy, W, 1);
      const v = x.createRadialGradient(W / 2, h / 2, Math.min(W, h) * 0.5, W / 2, h / 2, Math.max(W, h) * 0.8);
      v.addColorStop(0, 'rgba(0,0,0,0)');
      v.addColorStop(1, 'rgba(10,0,20,.3)');
      x.fillStyle = v;
      x.fillRect(0, 0, W, h);
      x.fillStyle = 'rgba(150,30,170,.05)';
      x.fillRect(0, 0, W, h);
      this.crtCache = { W, H, c };
    }
    g.drawImage(this.crtCache.c, 0, top);
  }

  // Letra estilo karaoke clásico: dos líneas que se alternan arriba/abajo,
  // mayúsculas gruesas con borde, y el color avanza sílaba por sílaba.
  drawLyricsClassic(g, pl, beat, y, color, h) {
    const { line } = this.lineAt(pl, beat);
    if (!line) return;
    const W = this.W;
    const T = this.T;
    const idx = pl.lines.indexOf(line);
    const other = pl.lines[idx + 1] || null;
    const sungFill = color === '#ffffff' ? T.players[0] : color;
    const unsungFill = sungFill === T.lyric ? '#f6f0ff' : T.lyric;
    const sungStroke = sungFill === T.lyric ? T.lyricStroke : T.lyric;
    const slots = [y + h * 0.3, y + h * 0.74];
    const baseSize = Math.max(20, Math.min(h * 0.34, W / 20, 66));
    const tNow = beatToMs(this.h, beat);

    const drawLine = (l, cy, active, alpha = 1) => {
      g.save();
      g.globalAlpha = alpha;
      const parts = l.notes.map((n) => ({ n, text: n.text.replace(/~/g, '').toLocaleUpperCase('es') }));
      let size = baseSize;
      g.font = `400 ${size}px ${T.display}`;
      let widths = parts.map((p) => g.measureText(p.text).width);
      let total = widths.reduce((a, b) => a + b, 0);
      if (total > W - 140) {
        size = Math.max(14, (size * (W - 140)) / total);
        g.font = `400 ${size}px ${T.display}`;
        widths = parts.map((p) => g.measureText(p.text).width);
        total = widths.reduce((a, b) => a + b, 0);
      }
      let cx = W / 2 - total / 2;
      g.lineJoin = 'round';
      g.lineWidth = Math.max(3, size * 0.15);
      // puntitos de aviso antes de empezar la línea (3 · 2 · 1)
      if (active) {
        const tStart = beatToMs(this.h, l.start);
        const prevEnd = idx > 0 ? beatToMs(this.h, pl.lines[idx - 1].end) : 0;
        const lead = Math.min(3000, tStart - prevEnd);
        if (lead >= 1500 && tNow < tStart && tStart - tNow <= lead) {
          const k = Math.ceil(((tStart - tNow) / lead) * 3);
          for (let i = 0; i < k; i++) {
            g.beginPath();
            g.arc(cx - 22 - i * size * 0.42, cy, size * 0.13, 0, Math.PI * 2);
            g.fillStyle = sungFill;
            g.fill();
          }
        }
      }
      parts.forEach((p, i) => {
        const n = p.n;
        const w = widths[i];
        const golden = n.type === 'golden' || n.type === 'rapgolden';
        g.save();
        g.shadowColor = 'rgba(0,0,0,.55)';
        g.shadowBlur = 8;
        g.strokeStyle = golden ? '#b8860b' : T.lyricStroke;
        g.strokeText(p.text, cx, cy);
        g.restore();
        g.fillStyle = golden ? '#fff6b8' : unsungFill;
        g.fillText(p.text, cx, cy);
        const prog = !active ? 0 : n.length ? (beat - n.start) / n.length : beat >= n.start ? 1 : 0;
        if (prog > 0) {
          g.save();
          g.beginPath();
          g.rect(cx - g.lineWidth, cy - size, w * Math.min(1, prog) + (prog >= 1 ? g.lineWidth : 0), size * 2);
          g.clip();
          g.strokeStyle = sungStroke;
          g.strokeText(p.text, cx, cy);
          g.fillStyle = golden ? T.gold : sungFill;
          g.fillText(p.text, cx, cy);
          g.restore();
        }
        cx += w;
      });
      g.restore();
    };

    g.textBaseline = 'middle';
    g.textAlign = 'left';
    // la que se canta arriba; al terminar sube desvaneciéndose y la siguiente ocupa su lugar
    const { k, prev } = this.lyricShift(pl, line);
    const gap = slots[1] - slots[0];
    if (prev) drawLine(prev, slots[0] - gap * 0.7 * k, false, 1 - k);
    drawLine(line, slots[1] - gap * k, true);
    if (other) drawLine(other, slots[1] + gap * 0.4 * (1 - k), false, k);
    g.textBaseline = 'alphabetic';
  }

  drawCountdown(g, wait, cx, cy) {
    const style = this.T.classic ? 'retro' : this.T.lyricFx;
    const n = Math.ceil(wait / 1000);
    const k = 1 - (wait % 1000) / 1000; // 0 -> 1 durante cada segundo
    if (style === 'neon') return this.countdownNeon(g, n, k, cx, cy);
    if (style === 'stage') return this.countdownStage(g, n, k, cx, cy, wait);
    if (style === 'vinyl') return this.countdownVinyl(g, n, k, cx, cy, wait);
    if (style === 'retro') return this.countdownRetro(g, n, k, cx, cy);
    this.countdownBase(g, n, k, cx, cy);
  }

  // número que entra grande y se asienta (común a todos)
  cdScale(k) { return 1 + 0.6 * Math.pow(1 - Math.min(1, k * 2.5), 2); }
  cdAlpha(k) { return k < 0.85 ? 1 : (1 - k) / 0.15; }

  // Neón: tubo que se enciende parpadeando dentro de un aro de neón
  countdownNeon(g, n, k, cx, cy) {
    const col = ['#ffe14f', '#ff4fd8', '#00e5ff'][n - 1] || '#00e5ff';
    const R = 80;
    const on = k > 0.22 || Math.random() > 0.45; // parpadeo al encender
    g.save();
    g.fillStyle = 'rgba(6,2,14,.6)';
    g.beginPath(); g.arc(cx, cy, R + 16, 0, Math.PI * 2); g.fill();
    g.globalAlpha = on ? 1 : 0.25;
    g.shadowColor = col; g.shadowBlur = 26;
    g.strokeStyle = col; g.lineWidth = 5;
    g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2); g.stroke();
    g.lineWidth = 2; g.strokeStyle = '#fff';
    g.beginPath(); g.arc(cx, cy, R, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * (1 - k)); g.stroke();
    g.translate(cx, cy);
    const sc = this.cdScale(k); g.scale(sc, sc);
    g.globalAlpha *= this.cdAlpha(k);
    g.font = `800 120px ${this.T.display}`;
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.lineWidth = 7; g.strokeStyle = col; g.strokeText(String(n), 0, 6);
    g.lineWidth = 2.5; g.strokeStyle = '#fff'; g.strokeText(String(n), 0, 6);
    g.restore();
  }

  // Escenario: número dorado bajo un foco, ampolletas que se van apagando
  countdownStage(g, n, k, cx, cy, wait) {
    const R = 84;
    g.save();
    // foco desde arriba
    const gr = g.createLinearGradient(0, cy - 240, 0, cy + R);
    gr.addColorStop(0, 'rgba(255,225,160,0)'); gr.addColorStop(1, 'rgba(255,225,160,.22)');
    g.fillStyle = gr;
    g.beginPath(); g.moveTo(cx - 16, cy - 260); g.lineTo(cx + 16, cy - 260); g.lineTo(cx + R + 30, cy + R * 0.6); g.lineTo(cx - R - 30, cy + R * 0.6); g.closePath(); g.fill();
    g.fillStyle = 'rgba(20,5,7,.72)';
    g.beginPath(); g.arc(cx, cy, R + 14, 0, Math.PI * 2); g.fill();
    // 24 ampolletas: se apagan a medida que pasa el tiempo
    const lit = Math.ceil((wait / 3000) * 24);
    for (let i = 0; i < 24; i++) {
      const a = -Math.PI / 2 + (i / 24) * Math.PI * 2;
      const on = i < lit;
      g.beginPath(); g.arc(cx + Math.cos(a) * R, cy + Math.sin(a) * R, 4.5, 0, Math.PI * 2);
      g.fillStyle = on ? '#fff3c4' : '#5a3a1a';
      g.shadowColor = on ? '#ffcf6b' : 'transparent'; g.shadowBlur = on ? 10 : 0;
      g.fill();
    }
    g.shadowBlur = 0;
    g.translate(cx, cy);
    const sc = this.cdScale(k); g.scale(sc, sc);
    g.globalAlpha = this.cdAlpha(k);
    g.font = `400 140px ${this.T.display}`;
    g.textAlign = 'center'; g.textBaseline = 'middle';
    const tg = g.createLinearGradient(0, -55, 0, 55);
    tg.addColorStop(0, '#fff6d8'); tg.addColorStop(0.5, '#f3c45e'); tg.addColorStop(1, '#b97b1c');
    g.shadowColor = 'rgba(255,200,110,.8)'; g.shadowBlur = 20;
    g.fillStyle = tg; g.fillText(String(n), 0, 8);
    g.restore();
  }

  // Vinilo: disco girando con el número en la etiqueta
  countdownVinyl(g, n, k, cx, cy, wait) {
    const R = 92, L = 54;
    const col = ['#e0a72a', '#1f9a93', '#e2672b'][n - 1] || '#e2672b';
    const rot = ((3000 - wait) / 1000) * Math.PI * 1.6;
    g.save();
    g.translate(cx, cy);
    g.fillStyle = 'rgba(0,0,0,.35)';
    g.beginPath(); g.arc(6, 8, R, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#1c1918';
    g.beginPath(); g.arc(0, 0, R, 0, Math.PI * 2); g.fill();
    g.strokeStyle = 'rgba(255,255,255,.07)'; g.lineWidth = 1;
    for (let r = L + 6; r < R - 3; r += 5) { g.beginPath(); g.arc(0, 0, r, 0, Math.PI * 2); g.stroke(); }
    g.rotate(rot);
    g.strokeStyle = 'rgba(255,255,255,.16)'; g.lineWidth = 10;
    g.beginPath(); g.arc(0, 0, R - 20, -0.5, 0.2); g.stroke();
    g.beginPath(); g.arc(0, 0, R - 20, Math.PI - 0.5, Math.PI + 0.2); g.stroke();
    g.rotate(-rot);
    g.fillStyle = col;
    g.beginPath(); g.arc(0, 0, L, 0, Math.PI * 2); g.fill();
    const sc = this.cdScale(k) * 0.9; g.scale(sc, sc);
    g.globalAlpha = this.cdAlpha(k);
    g.font = `400 84px ${this.T.display}`;
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillStyle = '#f6ead2'; g.fillText(String(n), 0, 4);
    g.restore();
  }

  // Karaoke clásico: cuenta de cine antiguo con barrido y mira
  countdownRetro(g, n, k, cx, cy) {
    const R = 84;
    g.save();
    g.fillStyle = 'rgba(26,6,48,.85)';
    g.fillRect(cx - R - 22, cy - R - 22, (R + 22) * 2, (R + 22) * 2);
    g.strokeStyle = '#5ff3ff'; g.lineWidth = 3;
    g.strokeRect(cx - R - 22, cy - R - 22, (R + 22) * 2, (R + 22) * 2);
    // barrido tipo radar
    g.fillStyle = 'rgba(255,63,180,.35)';
    g.beginPath(); g.moveTo(cx, cy); g.arc(cx, cy, R, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * k); g.closePath(); g.fill();
    g.strokeStyle = 'rgba(95,243,255,.55)'; g.lineWidth = 2;
    g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2); g.stroke();
    g.beginPath(); g.arc(cx, cy, R * 0.72, 0, Math.PI * 2); g.stroke();
    g.beginPath(); g.moveTo(cx - R - 22, cy); g.lineTo(cx + R + 22, cy); g.moveTo(cx, cy - R - 22); g.lineTo(cx, cy + R + 22); g.stroke();
    g.translate(cx, cy);
    const sc = this.cdScale(k); g.scale(sc, sc);
    g.globalAlpha = this.cdAlpha(k);
    g.font = `400 112px ${this.T.display}`;
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.lineJoin = 'round'; g.lineWidth = 12; g.strokeStyle = '#c8178f'; g.strokeText(String(n), 0, 6);
    g.fillStyle = '#5ff3ff'; g.fillText(String(n), 0, 6);
    g.restore();
  }

  countdownBase(g, n, k, cx, cy) {
    const col = [this.T.players[0], this.T.accent, this.T.gold][3 - n] || this.T.accent;
    const R = 78;
    g.save();
    // fondo para que el número se lea sobre las notas
    g.fillStyle = 'rgba(0,0,0,.55)';
    g.beginPath();
    g.arc(cx, cy, R + 14, 0, Math.PI * 2);
    g.fill();
    // anillo que se va cerrando
    g.globalAlpha = 0.9 * (1 - k * 0.6);
    g.lineWidth = 8;
    g.strokeStyle = col;
    if (this.T.glow) { g.shadowColor = col; g.shadowBlur = 24; }
    g.beginPath();
    g.arc(cx, cy, R, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * (1 - k));
    g.stroke();
    // número que entra grande y se asienta
    const scale = 1 + 0.6 * Math.pow(1 - Math.min(1, k * 2.5), 2);
    g.globalAlpha = k < 0.85 ? 1 : (1 - k) / 0.15;
    g.translate(cx, cy);
    g.scale(scale, scale);
    g.font = `900 ${this.T.letter ? 130 : 110}px ${this.T.display}`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillStyle = '#fff';
    g.shadowColor = col;
    g.shadowBlur = 30;
    g.fillText(String(n), 0, 6);
    g.restore();
    // un destello al cambiar de número
    if (k < 0.08) this.emit(cx, cy, { color: col, count: 3, speed: 5, size: 3, life: 500, star: true });
  }

  // ---------------------------------------------------------------- efectos

  emit(x, y, { color = this.T.gold, count = 10, speed = 2.5, size = 3, life = 700, star = false, up = 0 } = {}) {
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const v = speed * (0.4 + Math.random());
      this.particles.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v - up, life, t0: performance.now(), color, size: size * (0.6 + Math.random() * 0.8), star });
    }
    if (this.particles.length > 700) this.particles.splice(0, this.particles.length - 700);
  }

  drawParticles(g) {
    const now = performance.now();
    this.particles = this.particles.filter((p) => now - p.t0 < p.life);
    for (const p of this.particles) {
      const k = (now - p.t0) / p.life;
      p.x += p.vx;
      p.y += p.vy;
      p.vy += 0.06; // un poco de gravedad
      p.vx *= 0.98;
      g.globalAlpha = 1 - k;
      g.fillStyle = p.color;
      if (p.star) {
        const r = p.size * (1.4 - k);
        g.beginPath();
        for (let j = 0; j < 8; j++) {
          const rr = j % 2 ? r * 0.35 : r;
          const a = (j * Math.PI) / 4 + now / 300;
          g[j ? 'lineTo' : 'moveTo'](p.x + Math.cos(a) * rr, p.y + Math.sin(a) * rr);
        }
        g.closePath();
        g.fill();
      } else {
        g.beginPath();
        g.arc(p.x, p.y, p.size * (1 - k * 0.5), 0, Math.PI * 2);
        g.fill();
      }
    }
    g.globalAlpha = 1;
  }

  drawTopBar(g, t) {
    const W = this.W;
    g.fillStyle = this.T.topBg;
    g.fillRect(0, 0, W, 56);
    g.textAlign = 'left';
    g.fillStyle = '#fff';
    g.font = `700 ${this.T.letter ? 22 : 18}px ${this.T.display}`;
    g.fillText(this.h.TITLE || '', 20, 24);
    g.fillStyle = 'rgba(255,255,255,.65)';
    g.font = `15px ${this.T.body}`;
    g.fillText(this.h.ARTIST || '', 20, 44);

    // Puntajes
    let x = W - 20;
    g.textAlign = 'right';
    for (let i = this.players.length - 1; i >= 0; i--) {
      const pl = this.players[i];
      pl.display += (pl.score - pl.display) * 0.15;
      g.fillStyle = pl.color;
      g.font = `800 ${this.T.letter ? 30 : 24}px ${this.T.display}`;
      const s = String(Math.round(pl.display / 10) * 10).padStart(5, ' ');
      g.fillText(s, x, 30);
      g.font = `12px ${this.T.body}`;
      g.fillStyle = 'rgba(255,255,255,.7)';
      const name = pl.name + (pl.lastMidi != null ? '  ·  ' + midiToName(pl.lastMidi) : '');
      g.fillText(name, x, 47);
      // Nivel del micrófono
      const lv = Math.min(1, (pl.level || 0) * 12);
      g.fillStyle = 'rgba(255,255,255,.15)';
      g.fillRect(x - 110, 51, 110, 3);
      g.fillStyle = pl.color;
      g.fillRect(x - 110, 51, 110 * lv, 3);
      x -= 150;
    }

    // Progreso de la canción
    const dur = (this.endMs || (this.audio.duration * 1000) || this.lastNoteMs || 1);
    g.fillStyle = 'rgba(255,255,255,.10)';
    g.fillRect(0, 56, W, 5);
    // dónde hay letra
    g.fillStyle = 'rgba(63,182,255,.45)';
    for (const [a, b] of this.lyricSpans) g.fillRect((W * a) / dur, 57, Math.max(1, (W * (b - a)) / dur), 3);
    g.fillStyle = 'rgba(255,255,255,.6)';
    g.fillRect(0, 56, (W * Math.max(0, t)) / dur, 5);
  }

  /** La línea que corresponde mostrar en este momento. */
  /** Transición al cambiar de línea: la cantada sube y se desvanece, la siguiente sube a su lugar. */
  lyricShift(pl, line) {
    const s = pl._ly || (pl._ly = { line: null, prev: null, t0: 0 });
    if (s.line !== line) { s.prev = s.line; s.line = line; s.t0 = performance.now(); }
    const k = s.prev ? Math.min(1, (performance.now() - s.t0) / 380) : 1;
    return { k: 1 - Math.pow(1 - k, 3), prev: k < 1 ? s.prev : null };
  }

  lineAt(pl, beat) {
    for (let i = 0; i < pl.lines.length; i++) {
      const l = pl.lines[i];
      const until = l.breakBeat ?? l.end + 32;
      if (beat < until) return { line: l, next: pl.lines[i + 1] || null };
    }
    return { line: null, next: null };
  }

  drawLane(g, pl, beat, x, y, w, h) {
    // Fondo
    g.fillStyle = this.T.laneBg;
    roundRect(g, x, y, w, h, this.T.noteRound < 0.2 ? 3 : 14 * (this.T.noteRound > 0.5 ? 1.4 : 0.5));
    g.fill();
    if (this.T.laneBorder) {
      g.strokeStyle = this.T.laneBorder;
      g.lineWidth = this.T.laneBorderW || 1;
      g.stroke();
    }

    const { line } = this.lineAt(pl, beat);
    if (!line) return;

    let lo = Infinity, hi = -Infinity;
    for (const n of line.notes) { lo = Math.min(lo, n.pitch); hi = Math.max(hi, n.pitch); }
    const span = Math.max(12, hi - lo + 4);
    const mid = (lo + hi) / 2;
    const step = (h - 24) / span;
    const barH = Math.max(10, Math.min(26, step * 1.6));
    const pad = 20;
    const b0 = line.start, b1 = Math.max(line.end, line.start + 1);
    const bx = (b) => x + pad + ((b - b0) / (b1 - b0)) * (w - pad * 2);
    const py = (p) => y + h / 2 - (p - mid) * step;

    // Líneas guía
    g.strokeStyle = 'rgba(255,255,255,.06)';
    g.lineWidth = 1;
    for (let k = 1; k < 6; k++) {
      const yy = y + (h * k) / 6;
      g.beginPath(); g.moveTo(x + 8, yy); g.lineTo(x + w - 8, yy); g.stroke();
    }

    for (const n of line.notes) {
      const nx = bx(n.start), nw = Math.max(6, bx(n.start + n.length) - nx);
      const ny = py(n.pitch) - barH / 2;
      const golden = n.type === 'golden';
      const rap = n.type === 'rap' || n.type === 'rapgolden' || n.type === 'freestyle';
      if (rap) {
        // opcional (y rap, que es lo mismo): barra punteada que se va llenando mientras pasa; no se evalúa
        roundRect(g, nx, ny, nw, barH, (barH / 2) * this.T.noteRound);
        const fr = Math.max(0, Math.min(1, (beat - n.start) / n.length));
        if (fr > 0) {
          g.save(); g.clip();
          g.fillStyle = 'rgba(255,255,255,.28)';
          g.fillRect(nx, ny, nw * fr, barH);
          g.restore();
        }
        roundRect(g, nx, ny, nw, barH, (barH / 2) * this.T.noteRound);
        g.setLineDash([3, 3]);
        g.strokeStyle = 'rgba(255,255,255,.7)';
        g.lineWidth = 2;
        g.stroke();
        g.setLineDash([]);
        continue;
      }
      roundRect(g, nx, ny, nw, barH, (barH / 2) * this.T.noteRound);
      if (n.type === 'freestyle') {
        g.setLineDash([5, 4]);
        g.strokeStyle = 'rgba(255,255,255,.45)';
        g.lineWidth = 2;
        g.stroke();
        g.setLineDash([]);
        continue;
      }
      const now = performance.now();
      g.fillStyle = golden ? 'rgba(255,210,74,.25)' : this.T.noteFill;
      g.fill();
      if (golden) {
        // las doradas laten y brillan
        g.save();
        g.shadowColor = this.T.gold;
        g.shadowBlur = 10 + 8 * Math.sin(now / 180);
        g.strokeStyle = this.T.gold;
        g.lineWidth = rap ? 3 : 2.5;
        if (rap) g.setLineDash([3, 3]);
        g.stroke();
        g.restore();
        // destellos que recorren la nota
        const sp = (now / 900) % 1;
        g.fillStyle = 'rgba(255,255,230,.9)';
        for (const off of [0, 0.5]) {
          const xx = nx + ((sp + off) % 1) * nw;
          star(g, xx, ny + barH / 2, barH * 0.32, now / 250);
        }
      } else if (this.T.noteStroke) {
        g.save();
        g.strokeStyle = this.T.noteStroke;
        g.lineWidth = rap ? 3 : 2;
        if (this.T.glow) { g.shadowColor = this.T.noteStroke; g.shadowBlur = 8; }
        if (rap) g.setLineDash([3, 3]);
        g.stroke();
        g.restore();
      }
      // destello al completar bien la nota: un reflejo blanco la recorre y el borde se ilumina
      if (n.flash && now - n.flash < 450) {
        const k = (now - n.flash) / 450;
        g.save();
        roundRect(g, nx, ny, nw, barH, (barH / 2) * this.T.noteRound);
        g.clip();
        const sx = nx - nw * 0.4 + k * nw * 1.6;
        const grd = g.createLinearGradient(sx - 30, 0, sx + 30, 0);
        grd.addColorStop(0, 'rgba(255,255,255,0)');
        grd.addColorStop(0.5, 'rgba(255,255,255,.85)');
        grd.addColorStop(1, 'rgba(255,255,255,0)');
        g.fillStyle = grd;
        g.fillRect(nx, ny, nw, barH);
        g.restore();
        g.save();
        g.globalAlpha = 1 - k;
        g.shadowColor = golden ? this.T.gold : pl.color;
        g.shadowBlur = 25;
        g.strokeStyle = '#fff';
        g.lineWidth = 3;
        roundRect(g, nx - 3 * k, ny - 3 * k, nw + 6 * k, barH + 6 * k, (barH / 2) * this.T.noteRound);
        g.stroke();
        g.restore();
      }

      // Lo que cantó el jugador
      for (const s of n.sung) {
        const sx = bx(s.b0), sw = Math.max(2, bx(s.b1) - sx);
        const sy = py(s.pitch) - barH / 2 + (s.hit ? 0 : barH * 0.2);
        const sh = s.hit ? barH : barH * 0.6;
        g.fillStyle = s.hit ? (golden ? this.T.gold : pl.color) : hexA(pl.color, 0.35);
        roundRect(g, sx, sy, sw, sh, (sh / 2) * this.T.noteRound);
        if (s.hit) {
          // lo cantado bien brilla un poco
          g.save();
          g.shadowColor = golden ? this.T.gold : pl.color;
          g.shadowBlur = 10;
          g.fill();
          g.restore();
        } else g.fill();
      }
    }

    // Efectos pendientes de este carril (notas completas, línea perfecta)
    const now = performance.now();
    this.fxEvents = this.fxEvents.filter((ev) => {
      if (ev.pl !== pl) return true;
      if (ev.kind === 'note') {
        ev.n.flash = now;
        const golden = ev.n.type === 'golden' || ev.n.type === 'rapgolden';
        if (line.notes.includes(ev.n)) {
          this.emit(bx(ev.n.start + ev.n.length), py(ev.n.pitch), { color: golden ? this.T.gold : pl.color, count: golden ? 22 : 8, star: golden, size: golden ? 5 : 3 });
          if (!golden) this.emit(bx(ev.n.start + ev.n.length), py(ev.n.pitch), { color: '#fff', count: 3, star: true, size: 4, speed: 1.6, life: 600 });
        }
      } else if (ev.kind === 'line') {
        pl.laneFlash = now;
        for (let k = 0; k < 5; k++) this.emit(x + w * (0.1 + 0.2 * k), y + h * 0.2, { color: [this.T.gold, pl.color, '#fff'][k % 3], count: 14, speed: 4, star: true, size: 5, life: 1100, up: 2 });
      }
      return false;
    });
    if (pl.laneFlash && now - pl.laneFlash < 800) {
      const k = (now - pl.laneFlash) / 800;
      g.save();
      g.globalAlpha = 1 - k;
      g.shadowColor = this.T.gold;
      g.shadowBlur = 30;
      g.strokeStyle = this.T.gold;
      g.lineWidth = 4;
      roundRect(g, x, y, w, h, 14);
      g.stroke();
      g.restore();
    }

    // Cursor
    if (beat >= b0 - 2 && beat <= b1 + 2) {
      const cx = bx(Math.max(b0, Math.min(b1, beat)));
      // chispas mientras se canta bien (más en las doradas)
      if (pl.curHit && pl.curNote && line.notes.includes(pl.curNote)) {
        const golden = pl.curNote.type === 'golden' || pl.curNote.type === 'rapgolden';
        if (golden || Math.random() < 0.25) this.emit(cx, py(pl.curNote.pitch), { color: golden ? this.T.gold : pl.color, count: golden ? 2 : 1, speed: 1.4, size: golden ? 3.5 : 2, life: 500, star: golden });
      }
      g.strokeStyle = hexA(pl.color, 0.9);
      g.lineWidth = 2;
      g.beginPath(); g.moveTo(cx, y + 6); g.lineTo(cx, y + h - 6); g.stroke();
    }

    // Nombre del jugador
    g.font = `600 13px ${this.T.body}`;
    g.textAlign = 'left';
    g.fillStyle = hexA(pl.color, 0.9);
    g.fillText(pl.name, x + 14, y + 20);
  }

  drawLyrics(g, pl, beat, y, color, h = 90) {
    if (this.T.classic) return this.drawLyricsClassic(g, pl, beat, y, color, h);
    if (this.T.lyricFx) return this.drawLyricsFx(g, pl, beat, y, color, h);
    const { line, next } = this.lineAt(pl, beat);
    const W = this.W;
    g.fillStyle = this.T.lyricBox;
    roundRect(g, 40, y, W - 80, 90, 14);
    g.fill();
    if (!line) return;

    const fill = color === '#ffffff' ? this.T.players[0] : color;
    g.textBaseline = 'middle';
    // Línea actual, sílaba por sílaba
    let big = Math.max(22, Math.min(38, W / 34)) * this.T.lyricScale;
    g.font = `700 ${big}px ${this.T.display}`;
    const parts = line.notes.map((n) => ({ n, text: n.text.replace(/~/g, '') }));
    let widths = parts.map((p) => g.measureText(p.text).width);
    let total = widths.reduce((a, b) => a + b, 0);
    if (total > W - 130) {
      // Línea muy larga: achicar la letra para que quepa
      big = Math.max(14, (big * (W - 130)) / total);
      g.font = `700 ${big}px ${this.T.display}`;
      widths = parts.map((p) => g.measureText(p.text).width);
      total = widths.reduce((a, b) => a + b, 0);
    }
    let cx = W / 2 - total / 2;
    const cy = y + 32;
    const sh = this.lyricShift(pl, line);
    const gapY = 38;
    if (sh.prev) {
      g.save();
      g.globalAlpha = 1 - sh.k;
      g.textAlign = 'center';
      g.fillStyle = fill;
      g.fillText(sh.prev.notes.map((n) => n.text.replace(/~/g, '')).join(''), W / 2, cy - gapY * 0.6 * sh.k);
      g.restore();
    }
    g.save();
    g.translate(0, gapY * (1 - sh.k));

    // Aviso: barra que se acerca cuando la línea viene después de una pausa
    const idx = pl.lines.indexOf(line);
    const tNow = beatToMs(this.h, beat);
    const tStart = beatToMs(this.h, line.start);
    const prevEnd = idx > 0 ? beatToMs(this.h, pl.lines[idx - 1].end) : 0;
    const lead = Math.min(3000, tStart - prevEnd);
    if (lead >= 1500 && tNow < tStart && tStart - tNow <= lead) {
      const frac = (tStart - tNow) / lead; // 1 -> 0
      const maxW = Math.min(cx - 70, 320);
      const bw = maxW * frac;
      g.fillStyle = 'rgba(255,255,255,.15)';
      roundRect(g, cx - 18 - maxW, cy - 5, maxW, 10, 5);
      g.fill();
      g.fillStyle = fill;
      roundRect(g, cx - 18 - bw, cy - 5, bw, 10, 5);
      g.fill();
    }
    g.textAlign = 'left';
    parts.forEach((p, i) => {
      const n = p.n;
      const w = widths[i];
      const golden = n.type === 'golden' || n.type === 'rapgolden';
      g.font = `${n.type === 'freestyle' || n.type === 'rap' || n.type === 'rapgolden' ? 'italic ' : ''}700 ${big}px ${this.T.display}`;
      g.fillStyle = golden ? this.T.lyricGold : this.T.lyric;
      g.fillText(p.text, cx, cy);
      const prog = n.length ? (beat - n.start) / n.length : beat >= n.start ? 1 : 0;
      if (prog > 0) {
        g.save();
        g.beginPath();
        g.rect(cx, cy - big, w * Math.min(1, prog), big * 2);
        g.clip();
        g.fillStyle = golden ? this.T.gold : fill;
        g.fillText(p.text, cx, cy);
        g.restore();
      }
      cx += w;
    });

    // Línea siguiente
    if (next) {
      g.font = `500 ${big * 0.62}px ${this.T.display}`;
      g.textAlign = 'center';
      g.fillStyle = 'rgba(255,255,255,.55)';
      g.globalAlpha = sh.k;
      g.fillText(next.notes.map((n) => n.text.replace(/~/g, '')).join(''), W / 2, y + 70);
    }
    g.restore();
    g.textBaseline = 'alphabetic';
  }
}

// Fracción acertada de una nota. Con acertar el 90 % ya cuenta completa
// (el comienzo de cada sílaba suele ser una consonante sin tono).
function credit(n) {
  return n.durMs ? Math.min(1, n.hitMs / (n.durMs * 0.9)) : 0;
}

function mergeTracks(tracks) {
  const seen = new Set();
  const lines = [];
  for (const t of tracks) for (const l of t.lines) {
    const key = l.start + '|' + l.notes.map((n) => n.text).join('');
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(l);
  }
  lines.sort((a, b) => a.start - b.start);
  // que cada línea se muestre hasta que empiece la siguiente
  return { name: tracks.map((t) => t.name).join(' y '), lines: lines.map((l, i) => ({ ...l, breakBeat: lines[i + 1] ? Math.min(l.breakBeat ?? Infinity, lines[i + 1].start) : l.breakBeat })) };
}

function star(g, x, y, r, rot = 0) {
  g.beginPath();
  for (let j = 0; j < 8; j++) {
    const rr = j % 2 ? r * 0.35 : r;
    const a = (j * Math.PI) / 4 + rot;
    g[j ? 'lineTo' : 'moveTo'](x + Math.cos(a) * rr, y + Math.sin(a) * rr);
  }
  g.closePath();
  g.fill();
}

function roundRect(g, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

function hexA(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
