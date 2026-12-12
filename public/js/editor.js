// Editor de canciones: notas sobre la línea de tiempo, con la melodía real del cantante detrás.
import { parseSong, serializeSong, toEditable } from './parser.js';
import { analyzeMelody, midiToName } from './pitch.js';

const TYPES = [
  ['normal', 'Normal'],
  ['golden', 'Dorada ⭐'],
  ['rap', 'Rap'],
  ['rapgolden', 'Rap dorado'],
  ['freestyle', 'Libre (sin puntaje)'],
];
const COLORS = { normal: '#3fb6ff', golden: '#ffd24a', rap: '#b57bff', rapgolden: '#ffb547', freestyle: '#8a8aa8' };
// dueto: color de cada cantante y de las notas que cantan los dos
const VOICE = ['#3fb6ff', '#ff8a3d'];
const BOTH = '#5fe08a';
const nkey = (n) => n.start + '|' + n.text;
const LEFT = 46; // espacio para los nombres de las notas
const LYR = 46; // franja de la letra abajo
const TRB = 28; // franja de "lo que se oye" (transcripción), encima de la letra
const melodyCache = new Map();

export class Editor {
  constructor(root, { api, fileUrl, onPlayInGame, onStatus }) {
    this.root = root;
    this.api = api;
    this.fileUrl = fileUrl;
    this.onPlayInGame = onPlayInGame;
    this.onStatus = onStatus || (() => {});
    this.canvas = root.querySelector('.ed-canvas');
    this.g = this.canvas.getContext('2d');
    this.over = root.querySelector('.ed-overview');
    this.og = this.over.getContext('2d');
    this.audio = new Audio();
    this.audio.preload = 'auto';
    this.actx = null;
    this.tones = true;
    this.sel = new Set();
    this.undo = [];
    this.redo = [];
    this.dirty = false;
    this.viewStart = 0;
    this.pxPerSec = 260;
    this.melody = null;
    this.mode = null;
    this.active = false;
    this.cur = 0; // línea en revisión
    this.reviewed = new WeakSet(); // primeras notas de las líneas ya revisadas
    this.#bindUI();
    this.frame = this.frame.bind(this);
  }

  // ---------------------------------------------------------------- cargar

  async open(songId) {
    const full = await this.api(`/api/song/${songId}`);
    this.song = full;
    this.text = full.text;
    const parsed = parseSong(full.text);
    this.h = { BPM: parsed.headers.BPM, GAP: parsed.headers.GAP || 0 };
    this.duetMode = /^jun|^tog/i.test(parsed.headers.DUETMODE || '') ? 'together' : 'separate';
    this.tracks = toEditable(parsed);
    this.ti = 0;
    this.alertas = [];
    this.alertaCur = -1;
    try { const a = await this.api(`/api/song/${songId}/alertas`); this.alertas = Array.isArray(a) ? a.sort((x, y) => x.t - y.t) : []; } catch {}
    this.ocultas = [];
    try { const o = await this.api(`/api/song/${songId}/ocultas`); this.ocultas = Array.isArray(o) ? o : []; } catch {}
    this.trans = {};
    try { const tr = await this.api(`/api/song/${songId}/transcripciones`); this.trans = tr && !Array.isArray(tr) ? tr : {}; } catch {}
    const trSel = this.root.querySelector('.ed-trans');
    const trNames = Object.keys(this.trans);
    trSel.innerHTML = '<option value="">(ninguna)</option>' + trNames.map((k) => `<option value="${k}">${k}</option>`).join('');
    trSel.value = trNames.includes(this.transSel) ? this.transSel : trNames[0] || '';
    this.transSel = trSel.value;
    trSel.parentElement.hidden = !trNames.length;
    this.sel.clear();
    this.undo = [];
    this.redo = [];
    this.dirty = false;
    this.melody = melodyCache.get(songId) || null;
    this.melodyCoros = melodyCache.get(songId + '|coros') || null;
    this.root.querySelector('.ed-title').textContent = `${full.artist} — ${full.title}`;
    const trackSel = this.root.querySelector('.ed-track');
    trackSel.innerHTML = this.tracks.map((t, i) => `<option value="${i}">${t.name}</option>`).join('');
    trackSel.parentElement.style.display = this.tracks.length > 1 ? '' : 'none';
    // Fuentes de audio
    const st = full.instrumental ? { status: 'ready', instrumental: this.fileUrl(full.id, full.instrumental), vocals: full.vocals ? this.fileUrl(full.id, full.vocals) : null } : await this.api(`/api/song/${songId}/stems`);
    this.stems = st;
    this.#setSource(this.root.querySelector('.ed-source').value || 'original');
    this.viewStart = Math.max(0, this.noteTime(this.notes[0]?.start ?? 0) - 1);
    this.active = true;
    this.#resize();
    this.reviewed = new WeakSet();
    this.focusLine(0);
    this.#renderSide();
    this.#renderLines();
    this.#renderOcultas();
    this.#renderAlertas();
    this.#status();
    requestAnimationFrame(this.frame);
    if (!this.melody) this.#loadMelody();
    if (!this.melodyCoros) this.#loadCoros();
  }

  /** Si al crear se marcó "es dueto", dejarla lista para repartir las líneas. */
  startDuetIfNeeded() {
    if (this.tracks.length < 2) {
      this.#toDuet();
      this.onStatus('👥 Dueto: en cada línea elige quién canta (Voz 1, Voz 2 o Ambos). Las líneas van pasando solas.');
    }
  }

  close() {
    this.active = false;
    this.audio.pause();
  }

  get notes() {
    return this.tracks[this.ti].notes;
  }

  // ---------------------------------------------------------------- tiempos

  get beatSec() {
    return 60 / (this.h.BPM * 4);
  }
  noteTime(beat) {
    return this.h.GAP / 1000 + beat * this.beatSec;
  }
  x(t) {
    return LEFT + (t - this.viewStart) * this.pxPerSec;
  }
  tAt(x) {
    return this.viewStart + (x - LEFT) / this.pxPerSec;
  }
  beatAt(x) {
    return (this.tAt(x) - this.h.GAP / 1000) / this.beatSec;
  }

  // ---------------------------------------------------------------- melodía del cantante

  /** Curva de los coros (verde): si junto a la canción está "<nombre> [COROS].mp3" (el generador la deja ahí). */
  async #loadCoros() {
    const v = this.stems?.vocals;
    if (!v || !/%5BVOC%5D|\[VOC\]/.test(v)) return;
    const url = v.replace('%5BVOC%5D', '%5BCOROS%5D').replace('[VOC]', '[COROS]');
    const id = this.song.id;
    try {
      const r = await fetch(url);
      if (!r.ok) return;
      const audio = await new OfflineAudioContext(1, 1, 48000).decodeAudioData(await r.arrayBuffer());
      const ch0 = audio.getChannelData(0);
      const ch1 = audio.numberOfChannels > 1 ? audio.getChannelData(1) : ch0;
      const mono = new Float32Array(ch0.length);
      for (let i = 0; i < mono.length; i++) mono[i] = (ch0[i] + ch1[i]) * 0.5;
      const m = await analyzeMelody(mono, audio.sampleRate, () => {});
      melodyCache.set(id + '|coros', m);
      if (this.song.id === id) this.melodyCoros = m;
      const msg = this.root.querySelector('.ed-melody-msg');
      if (msg && !msg.textContent) msg.innerHTML = '<span style="color:#ff7850">━ voz principal</span> · <span style="color:#50dcaa">━ coros</span>';
      this.needsDraw = true;
    } catch {}
  }

  async #loadMelody() {
    const msg = this.root.querySelector('.ed-melody-msg');
    const url = this.stems?.status === 'ready' ? this.stems.vocals : null;
    if (!url) {
      msg.innerHTML = this.stems?.status === 'processing'
        ? 'Separando la voz…'
        : `Para ver la melodía del cantante hay que separar la voz. <button class="btn ghost sm ed-sep">✂ Separar voz</button>`;
      return;
    }
    msg.textContent = 'Analizando la melodía del cantante… 0 %';
    try {
      const buf = await (await fetch(url)).arrayBuffer();
      const ctx = new OfflineAudioContext(1, 1, 48000);
      const audio = await ctx.decodeAudioData(buf);
      const ch0 = audio.getChannelData(0);
      const ch1 = audio.numberOfChannels > 1 ? audio.getChannelData(1) : ch0;
      const mono = new Float32Array(ch0.length);
      for (let i = 0; i < mono.length; i++) mono[i] = (ch0[i] + ch1[i]) * 0.5;
      const id = this.song.id;
      const m = await analyzeMelody(mono, audio.sampleRate, (p) => (msg.textContent = `Analizando la melodía del cantante… ${Math.round(p * 100)} %`));
      melodyCache.set(id, m);
      if (this.song.id === id) this.melody = m;
      msg.textContent = '';
      if (this.melodyCoros) msg.innerHTML = '<span style="color:#ff7850">━ voz principal</span> · <span style="color:#50dcaa">━ coros</span>';
      this.#renderReview();
      this.#renderLines();
    } catch (e) {
      msg.textContent = 'No se pudo analizar la melodía: ' + e.message;
    }
    this.needsDraw = true;
  }

  async #separate() {
    const msg = this.root.querySelector('.ed-melody-msg');
    let st = await this.api(`/api/song/${this.song.id}/stems`, { method: 'POST' });
    while (st.status === 'processing') {
      msg.textContent = `Separando la voz… ${Math.round((st.progress || 0) * 100)} %`;
      await new Promise((r) => setTimeout(r, 1000));
      st = await this.api(`/api/song/${this.song.id}/stems`);
    }
    this.stems = st;
    this.#loadMelody();
  }

  // ---------------------------------------------------------------- audio

  #setSource(kind) {
    const t = this.audio.currentTime || 0;
    const playing = !this.audio.paused;
    const ready = this.stems?.status === 'ready';
    let url = this.fileUrl(this.song.id, this.song.audio);
    if (kind === 'vocals' && ready && this.stems.vocals) url = this.stems.vocals;
    if (kind === 'instrumental' && ready) url = this.stems.instrumental;
    if (this.audio.getAttribute('src') === url) return;
    this.audio.src = url;
    this.audio.addEventListener('loadedmetadata', () => {
      this.audio.currentTime = t;
      if (playing) this.audio.play();
    }, { once: true });
  }

  togglePlay() {
    if (this.audio.paused) {
      this.stopAt = null;
      this.lastToneT = this.audio.currentTime;
      this.audio.play();
    } else this.audio.pause();
  }

  /** Solo la sílaba (o las notas) elegidas: para comprobar de oído que se cantan justo ahí. */
  playSyllable() {
    const s = this.selected();
    if (!s.length) return;
    const t0 = Math.min(...s.map((n) => this.noteTime(n.start)));
    const t1 = Math.max(...s.map((n) => this.noteTime(n.start + n.length)));
    this.playRange(t0 - 0.03, t1 + 0.03);
  }

  /** Reproducir sin parar desde un punto. */
  playFrom(t) {
    this.stopAt = null;
    this.audio.currentTime = Math.max(0, t);
    this.lastToneT = this.audio.currentTime;
    this.audio.play();
    this.needsDraw = true;
  }

  playRange(t0, t1) {
    this.audio.currentTime = Math.max(0, t0);
    this.stopAt = t1;
    this.lastToneT = t0;
    this.audio.play();
  }

  /** Pitido con la nota escrita, para comparar con lo que se canta. */
  #tone(n) {
    if (!this.tones) return;
    if (!this.actx) this.actx = new AudioContext();
    const ctx = this.actx;
    const midi = n.pitch + 60;
    const f = 440 * Math.pow(2, (midi - 69) / 12);
    const dur = Math.max(0.08, n.length * this.beatSec);
    const o = ctx.createOscillator();
    o.type = 'triangle';
    o.frequency.value = f;
    const g = ctx.createGain();
    const t = ctx.currentTime;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.12, t + 0.015);
    g.gain.setValueAtTime(0.12, t + Math.max(0.02, dur - 0.04));
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(ctx.destination);
    o.start(t);
    o.stop(t + dur + 0.02);
  }

  // ---------------------------------------------------------------- edición (con deshacer)

  #snapshot() {
    return JSON.stringify({ tracks: this.tracks, h: this.h, ocultas: this.ocultas });
  }
  begin() {
    this.undo.push(this.#snapshot());
    if (this.undo.length > 200) this.undo.shift();
    this.redo = [];
  }
  changed() {
    this.dirty = true;
    this.needsDraw = true;
    this.#renderSide();
    this.#renderLines();
    this.#renderReview();
    this.#status();
  }
  #restore(snap) {
    const s = JSON.parse(snap);
    this.tracks = s.tracks;
    this.h = s.h;
    this.ocultas = s.ocultas || [];
    this.#renderOcultas();
    this.sel = new Set([...this.sel].filter((i) => i < this.notes.length));
    this.changed();
  }
  doUndo() {
    if (!this.undo.length) return;
    this.redo.push(this.#snapshot());
    this.#restore(this.undo.pop());
  }
  doRedo() {
    if (!this.redo.length) return;
    this.undo.push(this.#snapshot());
    this.#restore(this.redo.pop());
  }

  selected() {
    return [...this.sel].sort((a, b) => a - b).map((i) => this.notes[i]).filter(Boolean);
  }

  #sortKeepSel() {
    const chosen = new Set(this.selected());
    this.notes.sort((a, b) => a.start - b.start);
    this.sel = new Set(this.notes.map((n, i) => (chosen.has(n) ? i : -1)).filter((i) => i >= 0));
    // el primer elemento nunca lleva salto de línea
    if (this.notes[0]) this.notes[0].br = false;
  }

  moveSel(dBeat, dPitch, dLen = 0) {
    const s = this.selected();
    if (!s.length) return;
    this.begin();
    for (const n of s) {
      n.start = Math.max(0, n.start + dBeat);
      n.pitch += dPitch;
      n.length = Math.max(1, n.length + dLen);
    }
    this.#sortKeepSel();
    this.changed();
  }

  setType(type) {
    const s = this.selected();
    if (!s.length) return;
    this.begin();
    for (const n of s) n.type = n.type === type ? 'normal' : type;
    this.changed();
  }

  toggleBreak() {
    const s = this.selected();
    if (!s.length) return;
    this.begin();
    for (const n of s) if (n !== this.notes[0]) n.br = !n.br;
    this.changed();
  }

  deleteSel() {
    const s = new Set(this.selected());
    if (!s.size) return;
    this.begin();
    this.tracks[this.ti].notes = this.notes.filter((n) => !s.has(n));
    this.sel.clear();
    if (this.notes[0]) this.notes[0].br = false;
    this.changed();
  }

  /** Divide la nota elegida en dos (la segunda queda como "~", continuación). */
  splitSel() {
    const [n] = this.selected();
    if (!n || n.length < 2) return;
    this.begin();
    const half = Math.floor(n.length / 2);
    const m = { ...n, start: n.start + half, length: n.length - half, text: '~', br: false };
    n.length = half;
    this.notes.push(m);
    this.#sortKeepSel();
    this.changed();
  }

  /** Une la nota elegida con la siguiente. */
  mergeSel() {
    const [n] = this.selected();
    if (!n) return;
    const i = this.notes.indexOf(n);
    const m = this.notes[i + 1];
    if (!m) return;
    this.begin();
    n.length = m.start + m.length - n.start;
    const t = m.text.replace(/^~/, '');
    n.text = (n.text + t).replace(/\s+$/, (x) => x) || n.text;
    this.notes.splice(i + 1, 1);
    this.sel = new Set([i]);
    this.changed();
  }

  /** Nueva nota en el punto donde está la reproducción. */
  addNoteAtPlayhead() {
    const beat = Math.max(0, Math.round((this.audio.currentTime - this.h.GAP / 1000) / this.beatSec));
    const prev = [...this.notes].reverse().find((n) => n.start <= beat);
    this.begin();
    const n = { type: 'normal', start: beat, length: 4, pitch: prev ? prev.pitch : 0, text: ' la', br: false };
    this.notes.push(n);
    this.#sortKeepSel();
    this.sel = new Set([this.notes.indexOf(n)]);
    this.changed();
  }

  // ---------------------------------------------------------------- invisibles (lo que el generador sacó de la letra)

  // ---------------------------------------------------------------- alertas (líneas para revisar)

  #renderAlertas() {
    const box = this.root.querySelector('.ed-alertas-box');
    if (!box) return;
    box.hidden = !this.alertas.length;
    const k = this.alertaCur;
    box.querySelector('.ed-alertas-n').textContent = k >= 0 ? `${k + 1} de ${this.alertas.length}` : `(${this.alertas.length})`;
    box.querySelector('.ed-alertas-motivo').textContent = k >= 0 ? `"${this.alertas[k].linea}": ${this.alertas[k].motivo}` : 'Líneas donde el generador no quedó seguro. Revísalas una por una.';
  }

  /** Ir a la alerta siguiente (+1) o anterior (-1): enfoca su línea en el editor. */
  irAlerta(d) {
    if (!this.alertas.length) return;
    const n = this.alertas.length;
    this.alertaCur = this.alertaCur < 0 ? (d > 0 ? 0 : n - 1) : (this.alertaCur + d + n) % n;
    const t = this.alertas[this.alertaCur].t;
    const lines = this.lines();
    let mejor = 0;
    lines.forEach(([i0], k) => { if (Math.abs(this.noteTime(this.notes[i0].start) - t) < Math.abs(this.noteTime(this.notes[lines[mejor][0]].start) - t)) mejor = k; });
    this.focusLine(mejor);
    this.#renderAlertas();
    this.onStatus(`⚠ ${this.alertaCur + 1}/${n}: ${this.alertas[this.alertaCur].motivo}`);
  }

  #ocultaT(o) {
    return o.desde ?? (o.cerca_de > 0 ? o.cerca_de : null);
  }

  #renderOcultas() {
    const box = this.root.querySelector('.ed-ocultas-box');
    if (!box) return;
    box.hidden = !this.ocultas.length;
    box.querySelector('.ed-ocultas-n').textContent = `(${this.ocultas.length})`;
    const mmss = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
    box.querySelector('.ed-ocultas').innerHTML = this.ocultas.map((o, k) => {
      const t = this.#ocultaT(o);
      return `<div class="ed-oculta"><div><b>${escAttr(o.texto)}</b><span class="muted small"> · ${escAttr(o.motivo || '')}${t != null ? ' · ' + mmss(t) : ''}</span></div>
        <div class="row">${t != null ? `<button class="btn ghost sm" data-ir="${k}" title="Ir y escuchar">▶</button>` : ''}<button class="btn ghost sm" data-mostrar="${k}">👁 Mostrar</button></div></div>`;
    }).join('');
  }

  /** Vuelve visible una parte oculta: la pone como línea propia donde iba (o donde está la reproducción). */
  mostrarOculta(k) {
    const o = this.ocultas[k];
    if (!o) return;
    const gap = this.h.GAP / 1000;
    const B = (t) => Math.max(0, Math.round((t - gap) / this.beatSec));
    let nuevas;
    if (o.notas?.length) {
      nuevas = o.notas.map(([a, z, midi, txt]) => ({ type: 'normal', start: B(a), length: Math.max(1, B(z) - B(a)), pitch: midi - 60, text: txt, br: false }));
    } else {
      const t0 = (this.#ocultaT(o) ?? this.audio.currentTime) + 0.05;
      const prev = [...this.notes].reverse().find((n) => n.start <= B(t0));
      nuevas = o.texto.split(/\s+/).filter(Boolean).map((w, i) => ({
        type: 'normal', start: B(t0 + i * 0.28), length: Math.max(1, Math.round(0.25 / this.beatSec)), pitch: prev ? prev.pitch : 0, text: (i ? ' ' : '') + w, br: false,
      }));
    }
    if (!nuevas.length) return;
    this.begin();
    nuevas[0].br = true;
    this.notes.push(...nuevas);
    this.ocultas.splice(k, 1);
    this.#sortKeepSel();
    // la nota que sigue al bloque empieza su propia línea
    const fin = nuevas.at(-1);
    const sig = this.notes[this.notes.indexOf(fin) + 1];
    if (sig) sig.br = true;
    this.sel = new Set(nuevas.map((n) => this.notes.indexOf(n)));
    this.viewStart = Math.max(0, this.noteTime(nuevas[0].start) - 1.5);
    this.#renderOcultas();
    this.changed();
    this.onStatus(`👁 "${o.texto}" ahora es visible. Ajústala si hace falta y guarda.`);
  }

  /** Correr toda la letra en el tiempo (si quedó adelantada o atrasada). */
  shiftAll(ms) {
    this.begin();
    this.h.GAP = Math.max(0, this.h.GAP + ms);
    this.changed();
  }

  async save() {
    const heads = { BPM: this.h.BPM, GAP: this.h.GAP };
    if (this.tracks.length > 1) { heads.P1 = this.tracks[0].name; heads.P2 = this.tracks[1].name; heads.DUETMODE = this.duetMode === 'together' ? 'juntos' : 'separados'; }
    const text = serializeSong(this.text, heads, this.tracks.filter((t) => t.notes.length).map((t) => ({ notes: t.notes })));
    const r = await this.api(`/api/song/${this.song.id}/save`, { method: 'POST', body: JSON.stringify({ text }) });
    if (r.ok) await this.api(`/api/song/${this.song.id}/ocultas`, { method: 'POST', body: JSON.stringify({ ocultas: this.ocultas }) }).catch(() => {});
    if (r.ok) {
      this.text = text;
      this.dirty = false;
      this.onStatus('Guardado ✓' + (r.backup ? ` (el original quedó respaldado)` : ''));
    } else this.onStatus('No se pudo guardar: ' + (r.error || ''));
    this.#status();
    return !!r.ok;
  }

  // ---------------------------------------------------------------- dibujo

  #resize() {
    const dpr = window.devicePixelRatio || 1;
    for (const [c, g] of [[this.canvas, this.g], [this.over, this.og]]) {
      const r = c.getBoundingClientRect();
      c.width = Math.max(10, Math.round(r.width * dpr));
      c.height = Math.max(10, Math.round(r.height * dpr));
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    this.needsDraw = true;
  }

  /** Rango de notas a mostrar: se ajusta a lo que está en pantalla (con un mínimo de 16 semitonos). */
  #pitchRange() {
    const t0 = this.viewStart, t1 = this.tAt(this.canvas.clientWidth);
    let lo = Infinity, hi = -Infinity;
    for (const n of this.notes) {
      const a = this.noteTime(n.start);
      if (a > t1 || a + n.length * this.beatSec < t0) continue;
      lo = Math.min(lo, n.pitch);
      hi = Math.max(hi, n.pitch);
    }
    // sin notas a la vista (p. ej. la otra voz canta sola): se mantiene el último rango TAL CUAL. Antes se le volvía
    // a sumar el margen en cada cuadro y la vista se abría sin parar (Do-1 a Do8).
    if (!isFinite(lo)) return this.lastRange || (this.lastRange = [-11, 15]);
    lo -= 3; hi += 3;
    if (hi - lo < 16) { const c = (hi + lo) / 2; lo = Math.floor(c - 8); hi = lo + 16; }
    // suavizar el cambio para que no salte
    if (this.lastRange) {
      const [a, b] = this.lastRange;
      if (Math.abs(a - lo) < 3 && Math.abs(b - hi) < 3) [lo, hi] = [a, b];
    }
    this.lastRange = [lo, hi];
    return [lo, hi];
  }

  frame() {
    if (!this.active) return;
    const t = this.audio.currentTime;
    if (!this.audio.paused) {
      if (this.stopAt != null && t >= this.stopAt) { this.audio.pause(); this.stopAt = null; }
      // pitidos de las notas que empiezan ahora
      if (this.tones && this.lastToneT != null) {
        for (const n of this.notes) {
          const nt = this.noteTime(n.start);
          if (nt > this.lastToneT && nt <= t && n.type !== 'freestyle') this.#tone(n);
        }
      }
      this.lastToneT = t;
      // seguir la reproducción
      const w = this.canvas.clientWidth - LEFT;
      if (this.x(t) > LEFT + w * 0.85 || this.x(t) < LEFT) this.viewStart = t - (w * 0.15) / this.pxPerSec;
      this.needsDraw = true;
    }
    if (this.needsDraw) {
      this.needsDraw = false;
      this.draw();
    }
    requestAnimationFrame(this.frame);
  }

  draw() {
    const g = this.g;
    const W = this.canvas.clientWidth, H = this.canvas.clientHeight;
    const [lo, hi] = this.#pitchRange();
    this.lo = lo; this.hi = hi;
    const trW = this.#transWords();
    const trb = trW ? TRB : 0;
    const rowH = (H - LYR - trb - 8) / (hi - lo + 1);
    this.rowH = rowH;
    const y = (p) => 4 + (hi - p) * rowH;
    this.yOf = y;
    g.clearRect(0, 0, W, H);
    g.fillStyle = '#0e0e1a';
    g.fillRect(0, 0, W, H);

    // filas (notas Do resaltadas) y nombres
    g.font = '10px system-ui, sans-serif';
    g.textBaseline = 'middle';
    for (let p = lo; p <= hi; p++) {
      const name = midiToName(p + 60);
      const black = name.includes('#');
      g.fillStyle = black ? 'rgba(255,255,255,.025)' : 'rgba(255,255,255,.05)';
      g.fillRect(LEFT, y(p), W - LEFT, rowH - 1);
      if (name.startsWith('Do') && !black) {
        g.fillStyle = 'rgba(255,255,255,.55)';
        g.fillText(name, 4, y(p) + rowH / 2);
      }
    }

    // rejilla de tiempo (cada segundo)
    const t0 = this.viewStart, t1 = this.tAt(W);
    g.strokeStyle = 'rgba(255,255,255,.07)';
    g.fillStyle = 'rgba(255,255,255,.35)';
    for (let s = Math.ceil(t0); s <= t1; s++) {
      const xx = this.x(s);
      g.beginPath(); g.moveTo(xx, 0); g.lineTo(xx, H - LYR); g.stroke();
      if (s % 5 === 0) g.fillText(`${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`, xx + 3, 10);
    }

    // melodía real: coros en verde (debajo) y voz principal en naranja (encima), ajustadas a la octava de las notas
    for (const [mel, color] of [[this.melodyCoros, 'rgba(80, 220, 170, .75)'], [this.melody, 'rgba(255, 120, 80, .85)']]) {
      if (!mel) continue;
      const { midi, step } = mel;
      const i0 = Math.max(0, Math.floor(t0 / step)), i1 = Math.min(midi.length, Math.ceil(t1 / step));
      let ref = 0;
      g.fillStyle = color;
      let ni = 0;
      const notes = this.notes;
      for (let i = i0; i < i1; i++) {
        const m = midi[i];
        if (!(m > 0)) continue;
        const tt = i * step;
        while (ni < notes.length - 1 && this.noteTime(notes[ni + 1].start) <= tt) ni++;
        if (notes[ni]) ref = notes[ni].pitch;
        let p = m - 60;
        p += 12 * Math.round((ref - p) / 12);
        g.fillRect(this.x(tt), y(p) + rowH / 2 - 1.5, Math.max(1.5, step * this.pxPerSec), 3);
      }
    }

    // separadores de línea
    for (const n of this.notes) {
      if (!n.br) continue;
      const xx = this.x(this.noteTime(n.start)) - 3;
      g.strokeStyle = 'rgba(255,255,255,.35)';
      g.setLineDash([4, 4]);
      g.beginPath(); g.moveTo(xx, 0); g.lineTo(xx, H - LYR); g.stroke();
      g.setLineDash([]);
    }

    // dueto: notas de la otra voz (transparentes, con su color) para ver la canción completa
    const duo = this.tracks.length > 1;
    const other = duo ? this.tracks[1 - this.ti].notes : [];
    const otherKeys = new Set(other.map(nkey));
    if (duo) {
      const mine = new Set(this.notes.map(nkey));
      g.setLineDash([3, 3]);
      for (const n of other) {
        if (mine.has(nkey(n))) continue;
        const xa = this.x(this.noteTime(n.start)), xb = this.x(this.noteTime(n.start + n.length));
        if (xb < 0 || xa > W) continue;
        const yy = y(n.pitch);
        g.fillStyle = VOICE[1 - this.ti];
        g.globalAlpha = 0.28;
        roundRect(g, xa, yy + 1, Math.max(3, xb - xa - 1), rowH - 2, 4);
        g.fill();
        g.globalAlpha = 0.8;
        g.strokeStyle = VOICE[1 - this.ti];
        g.stroke();
        g.globalAlpha = 1;
      }
      g.setLineDash([]);
    }

    // notas
    this.notes.forEach((n, i) => {
      const xa = this.x(this.noteTime(n.start));
      const xb = this.x(this.noteTime(n.start + n.length));
      if (xb < 0 || xa > W) return;
      const yy = y(n.pitch);
      const sel = this.sel.has(i);
      const golden = n.type === 'golden' || n.type === 'rapgolden';
      g.fillStyle = duo ? (otherKeys.has(nkey(n)) ? BOTH : VOICE[this.ti]) : COLORS[n.type] || COLORS.normal;
      g.globalAlpha = n.type === 'freestyle' ? 0.45 : 0.8;
      roundRect(g, xa, yy + 1, Math.max(3, xb - xa - 1), rowH - 2, 4);
      g.fill();
      g.globalAlpha = 1;
      if (duo && golden) { g.strokeStyle = COLORS.golden; g.lineWidth = 2; g.stroke(); g.lineWidth = 1; }
      if (sel) {
        g.strokeStyle = '#fff';
        g.lineWidth = 2;
        g.stroke();
        g.lineWidth = 1;
      }
      if (xb - xa > 18 && rowH > 11) {
        g.fillStyle = '#05121c';
        g.font = '600 11px system-ui, sans-serif';
        g.fillText(n.text.trim().slice(0, Math.floor((xb - xa) / 7)), xa + 4, yy + rowH / 2);
      }
    });

    // lo que se oye: cada palabra en el tiempo que dio la transcripción (más tenue = menos segura)
    if (trW) {
      const top = H - LYR - TRB;
      g.fillStyle = '#10101f';
      g.fillRect(0, top, W, TRB);
      g.font = '600 12px system-ui, sans-serif';
      g.textBaseline = 'middle';
      for (const w of trW) {
        const xa = this.x(w.a), xb = this.x(w.b);
        if (xb < 0 || xa > W) continue;
        const on = this.transHit === w;
        g.globalAlpha = on ? 1 : 0.35 + 0.6 * Math.max(0, Math.min(1, w.p));
        g.strokeStyle = 'rgba(190,150,255,.35)';
        g.beginPath(); g.moveTo(xa, 0); g.lineTo(xa, top); g.stroke();
        g.fillStyle = on ? '#ffd24a' : '#8f6bff';
        roundRect(g, xa, top + 4, Math.max(3, xb - xa - 1), TRB - 8, 4);
        g.fill();
        g.fillStyle = '#0b0718';
        g.save();
        g.beginPath(); g.rect(xa, top, Math.max(3, xb - xa - 1), TRB); g.clip();
        g.fillText(w.w, xa + 3, top + TRB / 2);
        g.restore();
        if (xb - xa < g.measureText(w.w).width + 6) { g.fillStyle = '#c9b8ff'; g.fillText(w.w, xb + 2, top + TRB / 2); }
        g.globalAlpha = 1;
      }
      g.textBaseline = 'alphabetic';
    }

    // franja de letra
    g.fillStyle = '#141426';
    g.fillRect(0, H - LYR, W, LYR);
    g.font = '600 14px system-ui, sans-serif';
    let lastEnd = [-1e9, -1e9];
    this.notes.forEach((n, i) => {
      const xa = this.x(this.noteTime(n.start));
      if (xa < -80 || xa > W) return;
      const txt = n.text.trim();
      const w = g.measureText(txt).width;
      // dos alturas: si no cabe en la de arriba, va abajo
      const row = xa > lastEnd[0] + 3 ? 0 : xa > lastEnd[1] + 3 ? 1 : (lastEnd[0] < lastEnd[1] ? 0 : 1);
      lastEnd[row] = xa + w;
      g.fillStyle = this.sel.has(i) ? '#ffd24a' : txt === '~' ? 'rgba(255,255,255,.35)' : '#e8e8f4';
      g.fillText(txt, xa, H - LYR + 13 + row * 20);
      if (n.br) {
        g.fillStyle = 'rgba(255,255,255,.4)';
        g.fillRect(xa - 4, H - LYR + 4, 2, LYR - 8);
      }
    });

    // invisibles: dónde irían (texto tenue arriba, con una línea punteada)
    if (this.ocultas?.length) {
      g.font = 'italic 600 12px system-ui, sans-serif';
      g.textBaseline = 'top';
      g.setLineDash([3, 4]);
      for (const o of this.ocultas) {
        const t = this.#ocultaT(o);
        if (t == null) continue;
        const xa = this.x(t);
        if (xa < -80 || xa > W) continue;
        g.strokeStyle = 'rgba(200,200,230,.25)';
        g.beginPath(); g.moveTo(xa, 38); g.lineTo(xa, H - LYR); g.stroke();
        g.fillStyle = 'rgba(200,200,230,.55)';
        g.fillText('👻 ' + o.texto, xa + 3, 22);
      }
      g.setLineDash([]);
      g.textBaseline = 'alphabetic';
    }

    if (duo) {
      g.font = '600 12px system-ui, sans-serif';
      g.textBaseline = 'middle';
      let lx = W - 12;
      const items = [[BOTH, 'Ambos'], [VOICE[1], this.tracks[1].name], [VOICE[0], this.tracks[0].name]];
      for (const [col, name] of items) {
        const w = g.measureText(name).width;
        lx -= w;
        g.fillStyle = 'rgba(14,14,26,.8)';
        g.fillRect(lx - 20, 4, w + 24, 18);
        g.fillStyle = '#e8e8f4';
        g.fillText(name, lx, 13);
        g.fillStyle = col;
        g.fillRect(lx - 16, 8, 11, 11);
        lx -= 30;
      }
    }

    // cursor de reproducción
    const px = this.x(this.audio.currentTime);
    g.strokeStyle = '#ff5d8f';
    g.lineWidth = 2;
    g.beginPath(); g.moveTo(px, 0); g.lineTo(px, H); g.stroke();
    g.lineWidth = 1;

    // rectángulo de selección
    if (this.mode?.kind === 'box' && this.mode.moved) {
      const { x0, y0, x1, y1 } = this.mode;
      g.strokeStyle = '#3fb6ff';
      g.setLineDash([4, 3]);
      g.strokeRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
      g.setLineDash([]);
    }
    this.#drawOverview();
  }

  #drawOverview() {
    const g = this.og;
    const W = this.over.clientWidth, H = this.over.clientHeight;
    const dur = this.audio.duration || this.noteTime((this.notes.at(-1)?.start || 0) + 40);
    this.dur = dur;
    g.clearRect(0, 0, W, H);
    g.fillStyle = '#141426';
    g.fillRect(0, 0, W, H);
    const [lo, hi] = [this.lo, this.hi];
    const tr = this.tracks.length > 1 ? this.tracks : [{ notes: this.notes }];
    const k1 = new Set(tr.length > 1 ? tr[1].notes.map(nkey) : []);
    tr.forEach((t, ti) => {
      for (const n of t.notes) {
        if (ti === 1 && this.tracks[0].notes.some((m) => nkey(m) === nkey(n))) continue;
        g.fillStyle = tr.length > 1 ? (ti === 0 && k1.has(nkey(n)) ? BOTH : VOICE[ti]) : '#3fb6ff';
        const xa = (this.noteTime(n.start) / dur) * W;
        const w = Math.max(1, ((n.length * this.beatSec) / dur) * W);
        g.fillRect(xa, H - 4 - ((n.pitch - lo) / (hi - lo)) * (H - 8), w, 2);
      }
    });
    const v0 = (this.viewStart / dur) * W, v1 = (this.tAt(this.canvas.clientWidth) / dur) * W;
    g.strokeStyle = 'rgba(255,255,255,.7)';
    g.strokeRect(v0, 1, Math.max(4, v1 - v0), H - 2);
    // barra de avance: lo ya reproducido, el punto actual y el tiempo
    g.fillStyle = 'rgba(255,93,143,.13)';
    g.fillRect(0, 0, (this.audio.currentTime / dur) * W, H);
    g.fillStyle = '#ff5d8f';
    g.fillRect((this.audio.currentTime / dur) * W - 1, 0, 2, H);
    const mmss = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
    const txt = `${mmss(this.audio.currentTime || 0)} / ${mmss(dur || 0)}`;
    const el = this.root.querySelector('.ed-time');
    if (el && el.textContent !== txt) el.textContent = txt;
  }

  // ---------------------------------------------------------------- revisión guiada

  /** Líneas como rangos de índices de notas [i0, i1). */
  lines() {
    const out = [];
    this.notes.forEach((n, i) => {
      if (i === 0 || n.br) out.push([i, i + 1]);
      else out[out.length - 1][1] = i + 1;
    });
    return out;
  }

  /** ¿Qué tan bien calza la línea con lo que canta el cantante? null si aún no hay melodía. */
  quality(k) {
    const L = this.lines()[k];
    if (!L || !this.melody) return null;
    const { midi, step } = this.melody;
    let frames = 0, voiced = 0, ok = 0;
    for (let i = L[0]; i < L[1]; i++) {
      const n = this.notes[i];
      if (n.type === 'freestyle') continue;
      const a = Math.floor(this.noteTime(n.start) / step), b = Math.ceil(this.noteTime(n.start + n.length) / step);
      for (let f = a; f < b && f < midi.length; f++) {
        frames++;
        const m = midi[f];
        if (!(m > 0)) continue;
        voiced++;
        if (n.type === 'rap' || n.type === 'rapgolden') { ok++; continue; }
        const d = ((((m - 60 - n.pitch) % 12) + 18) % 12) - 6;
        if (Math.abs(d) <= 1.5) ok++;
      }
    }
    if (!frames) return { voice: 0, pitch: 0, bad: false };
    const voice = voiced / frames, pitch = voiced ? ok / voiced : 0;
    return { voice, pitch, bad: voice < 0.45 || pitch < 0.55 };
  }

  focusLine(k) {
    const lines = this.lines();
    if (!lines.length) return;
    k = Math.max(0, Math.min(lines.length - 1, k));
    this.cur = k;
    const [i0, i1] = lines[k];
    const a = this.noteTime(this.notes[i0].start), last = this.notes[i1 - 1];
    const b = this.noteTime(last.start + last.length);
    const w = this.canvas.clientWidth - LEFT || 800;
    this.pxPerSec = Math.max(60, Math.min(600, w / (b - a + 1.6)));
    this.viewStart = a - 0.8;
    this.sel = new Set(Array.from({ length: i1 - i0 }, (_, j) => i0 + j));
    if (this.audio.paused) this.audio.currentTime = Math.max(0, a - 0.4);
    this.#renderReview();
    this.#renderSide();
    this.#renderLines();
    this.needsDraw = true;
  }

  /** La línea actual pasa a ser la de esa nota (o la de ese momento), sin mover la vista. */
  #curFromNote(i) {
    const k = this.lines().findIndex(([a, b]) => i >= a && i < b);
    if (k >= 0 && k !== this.cur) { this.cur = k; this.#renderReview(); this.#renderLines(); }
  }
  #curFromTime(t) {
    const lines = this.lines();
    let k = 0;
    lines.forEach(([a], j) => { if (this.noteTime(this.notes[a].start) - 0.3 <= t) k = j; });
    if (lines.length && k !== this.cur) { this.cur = k; this.#renderReview(); this.#renderLines(); }
  }

  #renderReview() {
    const lines = this.lines();
    const L = lines[this.cur];
    if (!L) return;
    const box = this.root.querySelector('.ed-review');
    box.querySelector('.rv-count').textContent = `Línea ${this.cur + 1} de ${lines.length}`;
    const q = this.quality(this.cur);
    const flag = box.querySelector('.rv-flag');
    const done = this.reviewed.has(this.notes[L[0]]);
    flag.className = 'rv-flag ' + (q?.bad ? 'warn' : done ? 'ok' : '');
    flag.textContent = q == null ? (this.melody ? '' : '(analizando la voz…)')
      : q.bad ? (q.voice < 0.45 ? '⚠ Revisar: casi no hay voz donde quedaron estas notas (¿corrida en el tiempo?)' : '⚠ Revisar: varias notas no coinciden con lo que se canta')
      : done ? '✓ Revisada' : '✓ Se ve bien';
    let html = '';
    for (let i = L[0]; i < L[1]; i++) {
      const t = this.notes[i].text.replace(/~/g, '');
      html += `<span data-i="${i}" class="${this.sel.has(i) && this.sel.size === 1 ? 'sel' : ''}">${escAttr(t)}</span>`;
    }
    box.querySelector('.rv-line').innerHTML = html || '…';
    this.#renderDuo();
  }

  // ---------------------------------------------------------------- dueto (quién canta cada línea)

  #renderDuo() {
    const box = this.root.querySelector('.rv-duo');
    if (this.tracks.length < 2) {
      box.innerHTML = `<button class="btn ghost sm" data-duo="convert" title="Separar la canción en dos voces">👥 Convertir en dueto</button>`;
      return;
    }
    const L = this.lines()[this.cur];
    if (!L) return (box.innerHTML = '');
    const other = this.tracks[1 - this.ti];
    const first = this.notes[L[0]];
    const inOther = other.notes.some((n) => n.start === first.start && n.text === first.text);
    const now = inOther ? 'both' : 'me';
    const [a, b] = this.tracks.map((t) => t.name);
    const mode = this.duetMode || 'separate';
    box.innerHTML = `<select class="rv-duetmode" title="Cómo se canta por defecto">
        <option value="separate"${mode === 'separate' ? ' selected' : ''}>👥 Cada uno su parte</option>
        <option value="together"${mode === 'together' ? ' selected' : ''}>🎤 Juntos, un puntaje</option></select>
      <span class="muted small">${this.#partialSel(L) ? (this.sel.size === 1 ? 'La nota elegida la canta:' : `Las ${this.sel.size} notas elegidas las canta:`) : 'Canta:'}</span>
      <button class="btn ghost sm ${now === 'me' && this.ti === 0 ? 'on' : ''}" data-duo="0">${escAttr(a)}</button>
      <button class="btn ghost sm ${now === 'me' && this.ti === 1 ? 'on' : ''}" data-duo="1">${escAttr(b)}</button>
      <button class="btn ghost sm ${now === 'both' ? 'on' : ''}" data-duo="both">Ambos</button>`;
  }

  /** ¿Hay elegidas solo ALGUNAS notas (no la línea completa)? Entonces se asignan solo esas. */
  #partialSel(L) {
    if (!this.sel.size || !L) return false;
    if (this.sel.size !== L[1] - L[0]) return true;
    for (let i = L[0]; i < L[1]; i++) if (!this.sel.has(i)) return true;
    return false;
  }

  /** Separar en dos voces: todo queda en la primera; después se reparte línea por línea. */
  #toDuet() {
    this.begin();
    const parts = String(this.song.artist || '').split(/\s*(?:&|,|\by\b|\bx\b|\bfeat\.?|\bft\.?|\bcon\b)\s*/i).map((x) => x.trim()).filter(Boolean);
    const [a, b] = parts.length >= 2 ? parts : ['Voz 1', 'Voz 2'];
    this.tracks = [{ name: a, notes: this.tracks[0].notes }, { name: b, notes: [] }];
    this.ti = 0;
    this.#refreshTrackSelect();
    this.changed();
  }

  #refreshTrackSelect() {
    const sel = this.root.querySelector('.ed-track');
    sel.innerHTML = this.tracks.map((t, i) => `<option value="${i}">${escAttr(t.name)}</option>`).join('');
    sel.value = String(this.ti);
    sel.parentElement.style.display = this.tracks.length > 1 ? '' : 'none';
  }

  /** Asignar la línea actual a una voz (0/1) o a ambas, y pasar a la siguiente. */
  #assignLine(target, forceSel = false) {
    const L = this.lines()[this.cur];
    if (!L) return;
    const onlySel = (forceSel && this.sel.size > 0) || this.#partialSel(L);
    this.begin();
    const mine = this.tracks[this.ti], other = this.tracks[1 - this.ti];
    const lineNotes = onlySel ? [...this.sel].sort((a, b) => a - b).map((i) => this.notes[i]) : this.notes.slice(L[0], L[1]);
    const same = (x, y) => x.start === y.start && x.text === y.text;
    const copy = (n, i) => ({ ...n, sung: undefined, br: onlySel ? !!n.br : i === 0 });
    const putIn = (track) => {
      for (const [i, n] of lineNotes.entries()) if (!track.notes.some((m) => same(m, n))) track.notes.push(copy(n, i));
    };
    const takeOut = (track) => {
      // si se va la primera nota de una línea, la siguiente que queda pasa a abrir la línea
      const keep = [];
      let carry = false;
      for (const m of track.notes) {
        if (lineNotes.some((n) => same(m, n))) { carry = carry || !!m.br; continue; }
        if (carry) { m.br = true; carry = false; }
        keep.push(m);
      }
      track.notes = keep;
    };
    const otherIdx = 1 - this.ti;
    if (target === 'both') putIn(other);
    else if (+target === this.ti) takeOut(other);
    else if (+target === otherIdx) { putIn(other); takeOut(mine); }
    for (const t of this.tracks) {
      t.notes.sort((x, y) => x.start - y.start);
      // una nota que llega sola después de un silencio largo abre línea nueva
      t.notes.forEach((n, i) => {
        if (i && !n.br && this.noteTime(n.start) - this.noteTime(t.notes[i - 1].start + t.notes[i - 1].length) > 2) n.br = true;
      });
      if (t.notes[0]) t.notes[0].br = false;
    }
    this.sel.clear();
    if (onlySel) { this.changed(); this.#renderDuo(); return; }
    const stay = +target === otherIdx; // la línea se fue a la otra voz: el índice ya apunta a la siguiente
    this.changed();
    this.focusLine(stay ? this.cur : this.cur + 1);
    this.playSelectedLine();
  }

  /** Mover / subir toda la línea actual. */
  #lineAdjust(dBeat, dPitch) {
    const L = this.lines()[this.cur];
    if (!L) return;
    this.sel = new Set(Array.from({ length: L[1] - L[0] }, (_, j) => L[0] + j));
    this.moveSel(dBeat, dPitch);
    this.playSelectedLine();
  }

  // ---------------------------------------------------------------- panel lateral

  #renderSide() {
    if (this.tracks.length > 1) this.#renderDuo();
    const box = this.root.querySelector('.ed-note');
    const s = this.selected();
    if (!s.length) {
      box.innerHTML = '<p class="muted small">Haz clic en una nota para editarla. Arrastra para moverla, o desde su borde derecho para alargarla.</p>';
      return;
    }
    // dueto: quién canta lo elegido (se puede cambiar aquí mismo)
    let who = '';
    if (this.tracks.length > 1) {
      const ok = new Set(this.tracks[1 - this.ti].notes.map(nkey));
      const states = new Set(s.map((n) => (ok.has(nkey(n)) ? 'both' : String(this.ti))));
      const now = states.size === 1 ? [...states][0] : '';
      const btn = (v, label, col) => `<button data-who="${v}" class="${now === v ? 'on' : ''}" style="--wc:${col}"><i style="background:${col}"></i>${escAttr(label)}</button>`;
      who = `<label>Lo canta</label><div class="seg ed-who">${btn('0', this.tracks[0].name, VOICE[0])}${btn('1', this.tracks[1].name, VOICE[1])}${btn('both', 'Ambos', BOTH)}</div>`;
    }
    if (s.length > 1) {
      box.innerHTML = `<p><b>${s.length} notas elegidas</b></p><p class="muted small">Muévelas con las flechas o arrastrando.</p>
        ${who}<label>Tipo</label><select data-f="type"><option value="">—</option>${TYPES.map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}</select>`;
      return;
    }
    const n = s[0];
    box.innerHTML = `${who}
      <label>Sílaba</label><input data-f="text" value="${escAttr(n.text)}" spellcheck="false">
      <p class="muted small" style="margin:2px 0 8px">Un espacio al inicio = palabra nueva. "~" = sigue la sílaba anterior.</p>
      <label>Tipo</label><select data-f="type">${TYPES.map(([v, t]) => `<option value="${v}"${v === n.type ? ' selected' : ''}>${t}</option>`).join('')}</select>
      <div class="ed-nums">
        <div><label>Nota</label><div class="row"><input data-f="pitch" type="number" value="${n.pitch}"><span class="muted small">${midiToName(n.pitch + 60)}</span></div></div>
        <div><label>Inicio</label><input data-f="start" type="number" value="${n.start}"></div>
        <div><label>Largo</label><input data-f="length" type="number" min="1" value="${n.length}"></div>
      </div>
      <label class="check"><input type="checkbox" data-f="br"${n.br ? ' checked' : ''}${n === this.notes[0] ? ' disabled' : ''}> Empieza una línea nueva aquí</label>`;
  }

  #renderLines() {
    const box = this.root.querySelector('.ed-lines');
    const lines = [];
    this.notes.forEach((n, i) => {
      if (i === 0 || n.br) lines.push({ i, text: '' });
      lines.at(-1).text += n.text.replace(/~/g, '');
    });
    const firsts = this.lines();
    box.innerHTML = lines.map((l, k) => {
      const q = this.quality(k);
      const cls = [q?.bad ? 'warn' : this.reviewed.has(this.notes[l.i]) ? 'done' : '', k === this.cur ? 'cur' : ''].join(' ');
      return `<button data-i="${l.i}" data-k="${k}" class="${cls}">${escAttr(l.text.trim()) || '…'}</button>`;
    }).join('');
    void firsts;
    box.querySelector('.cur')?.scrollIntoView({ block: 'nearest' });
  }

  #status() {
    const s = this.root.querySelector('.ed-stat');
    s.textContent = `BPM ${Math.round(this.h.BPM * 100) / 100} · Inicio de la letra ${Math.round(this.h.GAP)} ms · ${this.notes.length} notas${this.dirty ? ' · sin guardar' : ''}`;
    this.root.querySelector('.ed-save').classList.toggle('pulse', this.dirty);
  }

  // ---------------------------------------------------------------- interacción

  /** Palabras de la transcripción elegida en "Lo que se oye" (o null). */
  #transWords() {
    const w = this.transSel && this.trans?.[this.transSel];
    return Array.isArray(w) && w.length ? w : null;
  }

  #transAt(x, y) {
    const H = this.canvas.clientHeight;
    const trW = this.#transWords();
    if (!trW || y < H - LYR - TRB || y > H - LYR) return null;
    let best = null, bd = 1e9;
    for (const w of trW) {
      const xa = this.x(w.a), xb = this.x(w.b);
      const d = x < xa ? xa - x : x > xb ? x - xb : 0;
      if (d < bd) { bd = d; best = w; }
    }
    return bd < 30 ? best : null;
  }

  #hit(x, y) {
    for (let i = this.notes.length - 1; i >= 0; i--) {
      const n = this.notes[i];
      const xa = this.x(this.noteTime(n.start)), xb = this.x(this.noteTime(n.start + n.length));
      const yy = this.yOf(n.pitch);
      if (x >= xa - 2 && x <= xb + 2 && y >= yy && y <= yy + this.rowH) return { i, edge: xb - x < 7 && xb - xa > 12 };
    }
    // en la franja de letra: la sílaba más cercana
    if (y > this.canvas.clientHeight - LYR) {
      let best = -1, bd = 40;
      this.notes.forEach((n, i) => {
        const d = Math.abs(this.x(this.noteTime(n.start)) - x);
        if (d < bd) { bd = d; best = i; }
      });
      if (best >= 0) return { i: best, edge: false };
    }
    return null;
  }

  #bindUI() {
    const c = this.canvas;
    const pos = (e) => {
      const r = c.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    };
    c.addEventListener('mousedown', (e) => {
      const [x, y] = pos(e);
      // lo que se oye: clic en una palabra = escucharla tal como la ubicó la transcripción
      const tw = this.#transAt(x, y);
      if (tw) {
        this.transHit = tw;
        this.playRange(tw.a, tw.b);
        this.needsDraw = true;
        return;
      }
      if (y > this.canvas.clientHeight - LYR - TRB && y < this.canvas.clientHeight - LYR && this.#transWords()) return;
      // franja de tiempo arriba: llevar la reproducción ahí
      if (y < 18) {
        this.audio.currentTime = Math.max(0, this.tAt(x));
        this.lastToneT = this.audio.currentTime;
        this.mode = { kind: 'scrub' };
        this.needsDraw = true;
        return;
      }
      let h = this.#hit(x, y);
      if (!h && this.tracks.length > 1) {
        const oi = 1 - this.ti;
        const on = this.tracks[oi].notes;
        const k = on.findIndex((n) => {
          const xa = this.x(this.noteTime(n.start)), xb = this.x(this.noteTime(n.start + n.length)), yy = this.yOf(n.pitch);
          return x >= xa - 2 && x <= xb + 2 && y >= yy && y <= yy + this.rowH;
        });
        if (k >= 0) {
          this.ti = oi;
          this.#refreshTrackSelect();
          this.sel = new Set([k]);
          this.#renderSide();
          this.#renderDuo();
          h = { i: k, edge: false };
        }
      }
      if (h) {
        if (e.shiftKey || e.ctrlKey) {
          this.sel.has(h.i) ? this.sel.delete(h.i) : this.sel.add(h.i);
        } else if (!this.sel.has(h.i)) this.sel = new Set([h.i]);
        this.#curFromNote(h.i);
        this.mode = {
          kind: h.edge ? 'resize' : 'move', x0: x, y0: y, started: false, hit: h.i, mod: e.shiftKey || e.ctrlKey,
          orig: this.selected().map((n) => ({ n, start: n.start, pitch: n.pitch, length: n.length })),
        };
        this.#renderSide();
      } else if (e.shiftKey) {
        this.mode = { kind: 'box', x0: x, y0: y, x1: x, y1: y, moved: false, add: e.ctrlKey };
      } else {
        this.mode = { kind: 'pan', x0: x, y0: y, vs0: this.viewStart, moved: false };
        c.style.cursor = 'grabbing';
      }
      this.needsDraw = true;
    });
    window.addEventListener('mousemove', (e) => {
      if (!this.mode || !this.active) {
        if (this.active && e.target === c) {
          const [x, y] = pos(e);
          const h = this.#hit(x, y);
          c.style.cursor = h ? (h.edge ? 'ew-resize' : 'move') : y < 18 ? 'col-resize' : e.shiftKey ? 'crosshair' : 'grab';
        }
        return;
      }
      const [x, y] = pos(e);
      const m = this.mode;
      if (m.kind === 'scrub') {
        this.audio.currentTime = Math.max(0, this.tAt(x));
        this.lastToneT = this.audio.currentTime;
        this.needsDraw = true;
        return;
      }
      if (m.kind === 'pan') {
        m.moved = m.moved || Math.abs(x - m.x0) > 4;
        if (m.moved) this.viewStart = m.vs0 - (x - m.x0) / this.pxPerSec;
        this.needsDraw = true;
        return;
      }
      if (m.kind === 'box') {
        m.x1 = x; m.y1 = y;
        m.moved = m.moved || Math.abs(x - m.x0) + Math.abs(y - m.y0) > 5;
      } else {
        const dBeat = Math.round((x - m.x0) / (this.pxPerSec * this.beatSec));
        const dPitch = Math.round((m.y0 - y) / this.rowH);
        if (!m.started && (dBeat || dPitch)) { this.begin(); m.started = true; }
        if (!m.started) return;
        for (const o of m.orig) {
          if (m.kind === 'move') { o.n.start = Math.max(0, o.start + dBeat); o.n.pitch = o.pitch + dPitch; }
          else o.n.length = Math.max(1, o.length + dBeat);
        }
        this.dirty = true;
      }
      this.needsDraw = true;
    });
    window.addEventListener('mouseup', () => {
      const m = this.mode;
      if (!m) return;
      this.mode = null;
      if (m.kind === 'scrub') return;
      if (m.kind === 'pan') {
        this.canvas.style.cursor = 'grab';
        if (!m.moved) {
          // clic en un espacio vacío: llevar la reproducción ahí
          this.sel.clear();
          this.audio.currentTime = Math.max(0, this.tAt(m.x0));
          this.lastToneT = this.audio.currentTime;
          this.#curFromTime(this.audio.currentTime);
          this.#renderSide();
        }
        this.needsDraw = true;
        return;
      }
      if (m.kind === 'box') {
        if (m.moved) {
          const [xa, xb] = [Math.min(m.x0, m.x1), Math.max(m.x0, m.x1)];
          const [ya, yb] = [Math.min(m.y0, m.y1), Math.max(m.y0, m.y1)];
          if (!m.add) this.sel.clear();
          this.notes.forEach((n, i) => {
            const x0 = this.x(this.noteTime(n.start)), x1 = this.x(this.noteTime(n.start + n.length));
            const yy = this.yOf(n.pitch) + this.rowH / 2;
            if (x1 >= xa && x0 <= xb && ((yy >= ya && yy <= yb) || ya > this.canvas.clientHeight - LYR)) this.sel.add(i);
          });
        } else {
          // clic en un espacio vacío: llevar la reproducción ahí
          this.sel.clear();
          this.audio.currentTime = Math.max(0, this.tAt(m.x0));
          this.lastToneT = this.audio.currentTime;
        }
        this.#renderSide();
      } else if (m.started) {
        this.#sortKeepSel();
        this.changed();
        return;
      } else if (!m.mod && this.sel.size > 1) {
        // clic simple (sin arrastrar) sobre una nota: elegir solo esa
        this.sel = new Set([m.hit]);
        this.#renderSide();
      }
      this.needsDraw = true;
    });
    c.addEventListener('dblclick', (e) => {
      const [x, y] = pos(e);
      const h = this.#hit(x, y);
      if (h) {
        this.sel = new Set([h.i]);
        this.#renderSide();
        const inp = this.root.querySelector('.ed-note [data-f=text]');
        inp?.focus();
        inp?.select();
      }
    });
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      const [x] = pos(e);
      if (e.ctrlKey) {
        const t = this.tAt(x);
        this.pxPerSec = Math.min(900, Math.max(15, this.pxPerSec * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
        this.viewStart = t - (x - LEFT) / this.pxPerSec;
      } else {
        this.viewStart = Math.max(-1, this.viewStart + ((e.deltaY + e.deltaX) / this.pxPerSec) * 1.2);
      }
      this.needsDraw = true;
    }, { passive: false });
    const one2 = (sel, fn) => this.root.querySelector(sel).addEventListener('click', fn);
    one2('.ed-syl', () => this.playSyllable());
    one2('.ed-from-start', () => this.playFrom(0));
    one2('.ed-from-line', () => { const L = this.lines()[this.cur]; if (L) this.playFrom(this.noteTime(this.notes[L[0]].start) - 0.4); });
    one2('.ed-from-note', () => { const [n] = this.selected(); if (n) this.playFrom(this.noteTime(n.start) - 0.2); });
    this.root.querySelector('.ed-slow').addEventListener('change', (e) => {
      this.audio.preservesPitch = true;
      this.audio.playbackRate = e.target.checked ? 0.5 : 1;
    });
    const overSeek = (e) => {
      const r = this.over.getBoundingClientRect();
      const t = Math.max(0, Math.min(this.dur, ((e.clientX - r.left) / r.width) * this.dur));
      this.viewStart = Math.max(0, t - (this.canvas.clientWidth - LEFT) / this.pxPerSec / 2);
      this.audio.currentTime = t;
      this.lastToneT = t;
      this.needsDraw = true;
    };
    this.over.addEventListener('mousedown', (e) => { this.overDrag = true; overSeek(e); });
    window.addEventListener('mousemove', (e) => this.overDrag && overSeek(e));
    // al soltar en la barra: la canción parte desde ahí
    window.addEventListener('mouseup', () => {
      if (!this.overDrag) return;
      this.overDrag = false;
      this.playFrom(this.audio.currentTime);
    });
    window.addEventListener('resize', () => this.active && this.#resize());
    // si cambia el tamaño del lienzo (p. ej. aparece la fila del dúo), redimensionar para que
    // lo dibujado y los clics calcen
    new ResizeObserver(() => this.active && this.#resize()).observe(this.canvas);

    // Panel lateral
    const side = this.root.querySelector('.ed-note');
    side.addEventListener('click', (e) => {
      const b = e.target.closest('[data-who]');
      if (b) this.#assignLine(b.dataset.who, true);
    });
    side.addEventListener('change', (e) => {
      const f = e.target.dataset.f;
      const s = this.selected();
      if (!f || !s.length) return;
      this.begin();
      for (const n of s) {
        if (f === 'text') n.text = e.target.value;
        else if (f === 'type') { if (e.target.value) n.type = e.target.value; }
        else if (f === 'br') n.br = e.target.checked;
        else n[f] = Math.max(f === 'length' ? 1 : f === 'start' ? 0 : -48, parseInt(e.target.value, 10) || 0);
      }
      this.#sortKeepSel();
      this.changed();
    });
    side.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        e.target.dispatchEvent(new Event('change', { bubbles: true }));
        if (e.target.dataset.f === 'text') {
          // pasar a la siguiente sílaba
          const [n] = this.selected();
          const i = this.notes.indexOf(n) + (e.shiftKey ? -1 : 1);
          if (this.notes[i]) {
            this.sel = new Set([i]);
            this.#renderSide();
            const inp = side.querySelector('[data-f=text]');
            inp.focus();
            inp.select();
            this.#reveal(i);
          }
        }
      }
      e.stopPropagation();
    });
    this.root.querySelector('.ed-al-prev')?.addEventListener('click', () => this.irAlerta(-1));
    this.root.querySelector('.ed-al-next')?.addEventListener('click', () => this.irAlerta(1));
    this.root.querySelector('.ed-ocultas')?.addEventListener('click', (e) => {
      const m = e.target.closest('[data-mostrar]');
      if (m) return this.mostrarOculta(+m.dataset.mostrar);
      const ir = e.target.closest('[data-ir]');
      if (ir) {
        const t = this.#ocultaT(this.ocultas[+ir.dataset.ir]);
        if (t == null) return;
        this.viewStart = Math.max(0, t - 1.5);
        this.audio.currentTime = Math.max(0, t - 1.5);
        this.audio.play();
        this.needsDraw = true;
      }
    });
    this.root.querySelector('.ed-lines').addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      this.focusLine(+b.dataset.k);
    });
    // Barra de herramientas
    const on = (sel, fn) => this.root.querySelector(sel).addEventListener('click', fn);
    on('.ed-play', () => this.togglePlay());
    on('.ed-line', () => this.playSelectedLine());
    on('.ed-undo', () => this.doUndo());
    on('.ed-redo', () => this.doRedo());
    on('.ed-save', () => this.save());
    on('.ed-add', () => this.addNoteAtPlayhead());
    on('.ed-test', async () => {
      if (this.dirty && !(await this.save())) return;
      this.onPlayInGame?.(this.song.id);
    });
    on('.ed-zoomin', () => { this.pxPerSec = Math.min(900, this.pxPerSec * 1.4); this.needsDraw = true; });
    on('.ed-zoomout', () => { this.pxPerSec = Math.max(15, this.pxPerSec / 1.4); this.needsDraw = true; });
    this.root.querySelector('.ed-shift').addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (b) this.shiftAll(+b.dataset.ms);
    });
    this.root.querySelector('.ed-source').addEventListener('change', (e) => this.#setSource(e.target.value));
    this.root.querySelector('.ed-trans').addEventListener('change', (e) => { this.transSel = e.target.value; this.transHit = null; this.needsDraw = true; });
    this.root.querySelector('.ed-tones').addEventListener('change', (e) => (this.tones = e.target.checked));
    this.root.querySelector('.ed-track').addEventListener('change', (e) => {
      this.ti = +e.target.value;
      this.sel.clear();
      this.focusLine(0);
    });
    this.root.addEventListener('click', (e) => {
      if (e.target.closest('.ed-sep')) this.#separate();
    });
    const one = (sel, fn) => this.root.querySelector(sel).addEventListener('click', fn);
    one('.rv-prev', () => { this.focusLine(this.cur - 1); this.playSelectedLine(); });
    one('.rv-play', () => this.playSelectedLine());
    one('.rv-ok', () => this.nextLine());
    const nudge = () => Math.max(1, Math.round(0.05 / this.beatSec)); // ~0,05 s
    one('.rv-early', () => this.#lineAdjust(-nudge(), 0));
    one('.rv-late', () => this.#lineAdjust(nudge(), 0));
    one('.rv-up', () => this.#lineAdjust(0, 1));
    one('.rv-down', () => this.#lineAdjust(0, -1));
    this.root.querySelector('.rv-duo').addEventListener('change', (e) => {
      if (!e.target.classList.contains('rv-duetmode')) return;
      this.begin();
      this.duetMode = e.target.value;
      this.changed();
    });
    this.root.querySelector('.rv-duo').addEventListener('click', (e) => {
      const b = e.target.closest('[data-duo]');
      if (!b) return;
      if (b.dataset.duo === 'convert') this.#toDuet();
      else this.#assignLine(b.dataset.duo);
    });
    this.root.querySelector('.rv-line').addEventListener('click', (e) => {
      const sp = e.target.closest('span[data-i]');
      if (!sp) return;
      this.sel = new Set([+sp.dataset.i]);
      this.#renderSide();
      this.#renderReview();
      this.needsDraw = true;
      const inp = this.root.querySelector('.ed-note [data-f=text]');
      inp?.focus();
      inp?.select();
    });
  }

  #reveal(i) {
    const n = this.notes[i];
    if (!n) return;
    const t = this.noteTime(n.start);
    const w = (this.canvas.clientWidth - LEFT) / this.pxPerSec;
    if (t < this.viewStart || t > this.viewStart + w * 0.9) this.viewStart = t - w * 0.2;
    this.needsDraw = true;
  }

  /** Marcar la línea como revisada y pasar a la siguiente (y escucharla). */
  nextLine() {
    const L = this.lines()[this.cur];
    if (L) this.reviewed.add(this.notes[L[0]]);
    if (this.cur >= this.lines().length - 1) {
      this.onStatus('¡Revisaste todas las líneas! Guarda los cambios con 💾 Guardar.');
      this.#renderLines();
      this.#renderReview();
      return;
    }
    this.focusLine(this.cur + 1);
    this.playSelectedLine();
  }

  playSelectedLine() {
    const s = this.selected();
    let i = s.length ? this.notes.indexOf(s[0]) : this.notes.findIndex((n) => this.noteTime(n.start) >= this.audio.currentTime);
    if (i < 0) return;
    while (i > 0 && !this.notes[i].br) i--;
    let j = i + 1;
    while (j < this.notes.length && !this.notes[j].br) j++;
    const last = this.notes[j - 1];
    this.playRange(this.noteTime(this.notes[i].start) - 0.4, this.noteTime(last.start + last.length) + 0.4);
  }

  /** Atajos de teclado (los llama la app cuando el editor está abierto). */
  key(e) {
    const k = e.key;
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && k.toLowerCase() === 'z') return this.doUndo(), true;
    if (ctrl && (k.toLowerCase() === 'y' || (e.shiftKey && k.toLowerCase() === 'z'))) return this.doRedo(), true;
    if (ctrl && k.toLowerCase() === 's') return this.save(), true;
    if (ctrl && k.toLowerCase() === 'a') { this.sel = new Set(this.notes.map((_, i) => i)); this.#renderSide(); this.needsDraw = true; return true; }
    if (k === ' ') return this.togglePlay(), true;
    if (k === 'Home') return this.playFrom(0), true;
    if (k === 'ArrowLeft' || k === 'ArrowRight') {
      const d = k === 'ArrowLeft' ? -1 : 1;
      if (e.shiftKey) this.moveSel(0, 0, d);
      else this.moveSel(d, 0);
      return true;
    }
    if (k === 'ArrowUp' || k === 'ArrowDown') return this.moveSel(0, (k === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 12 : 1)), true;
    if (k === 'Delete' || k === 'Backspace') return this.deleteSel(), true;
    if (k === 'Tab') {
      const [n] = this.selected();
      const i = Math.max(0, Math.min(this.notes.length - 1, (n ? this.notes.indexOf(n) : -1) + (e.shiftKey ? -1 : 1)));
      this.sel = new Set([i]);
      this.#reveal(i);
      this.#renderSide();
      return true;
    }
    if (k === 'Enter' && this.sel.size !== 1) return this.nextLine(), true;
    if (k === 'Enter') {
      const inp = this.root.querySelector('.ed-note [data-f=text]');
      if (inp) { inp.focus(); inp.select(); }
      return true;
    }
    const map = { s: () => this.splitSel(), m: () => this.mergeSel(), g: () => this.setType('golden'), r: () => this.setType('rap'), f: () => this.setType('freestyle'), b: () => this.toggleBreak(), l: () => this.playSelectedLine(), p: () => this.playSyllable(), n: () => this.addNoteAtPlayhead(), t: () => { const c = this.root.querySelector('.ed-tones'); c.checked = !c.checked; this.tones = c.checked; } };
    const fn = map[k.toLowerCase()];
    if (fn && !ctrl) return fn(), true;
    return false;
  }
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

function escAttr(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
