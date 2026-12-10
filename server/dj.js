// El DJ: arma frases para presentar canciones y las convierte en voz (Piper, sin internet).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import * as F from './dj_frases.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export class DJ {
  constructor({ appDir, dataDir }) {
    this.voicesDir = path.join(appDir, 'Herramientas', 'voces');
    this.cacheDir = path.join(dataDir, 'dj');
    fs.mkdirSync(this.cacheDir, { recursive: true });
    const py = path.join(appDir, 'Herramientas', 'py', 'Scripts', 'python.exe');
    this.python = fs.existsSync(py) ? py : null;
    this.proc = null;
    this.pending = new Map();
    this.seq = 0;
    this.history = []; // canciones cantadas en esta sesión
    loadMemory(path.join(this.cacheDir, 'frases-recientes.json'));
    // abrir el programa de voz ya (tarda ~0,5 s y bloquea el servidor mientras se abre):
    // si se abre recién al empezar una canción, la música y el video se traban un instante
    if (this.available()) setTimeout(() => this.#worker(), 1500);
    // las voces pesan >100 MB (no caben en GitHub): si faltan, se descargan solas la primera vez
    else this.descargarVoces().then((ok) => ok && this.available() && setTimeout(() => this.#worker(), 500));
    pronFile = path.join(this.cacheDir, 'pronunciacion.json');
    if (!fs.existsSync(pronFile)) fs.writeFileSync(pronFile, JSON.stringify(PRON_BASE, null, 2));
  }

  /** Descarga las voces de la DJ (Piper, licencia libre) si no están. Devuelve true si quedaron listas. */
  async descargarVoces() {
    const BASE = 'https://huggingface.co/rhasspy/piper-voices/resolve/main/es/';
    const VOCES = ['es_AR/daniela/high/es_AR-daniela-high', 'es_MX/ald/medium/es_MX-ald-medium'];
    if (this.descargando) return this.descargando;
    this.descargando = (async () => {
      fs.mkdirSync(this.voicesDir, { recursive: true });
      let ok = true;
      for (const v of VOCES) {
        for (const ext of ['.onnx.json', '.onnx']) {
          const dest = path.join(this.voicesDir, path.basename(v) + ext);
          if (fs.existsSync(dest)) continue;
          try {
            console.log('[DJ] descargando voz', path.basename(dest));
            const r = await fetch(BASE + v + ext);
            if (!r.ok) throw new Error('HTTP ' + r.status);
            const tmp = dest + '.part';
            fs.writeFileSync(tmp, Buffer.from(await r.arrayBuffer()));
            fs.renameSync(tmp, dest);
          } catch (e) {
            console.warn('[DJ] no se pudo descargar la voz', path.basename(dest), e.message);
            ok = false;
          }
        }
      }
      return ok;
    })();
    return this.descargando;
  }

  voices() {
    if (!fs.existsSync(this.voicesDir)) return [];
    return fs.readdirSync(this.voicesDir).filter((f) => f.endsWith('.onnx')).map((f) => f.replace(/\.onnx$/, ''));
  }

  available() {
    return !!this.python && this.voices().length > 0;
  }

  #worker() {
    if (this.proc) return this.proc;
    const p = spawn(this.python, [path.join(HERE, 'dj_worker.py')], {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });
    let buf = '';
    p.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          const r = JSON.parse(line);
          const cb = this.pending.get(r.id);
          if (cb) {
            this.pending.delete(r.id);
            cb(r);
          }
        } catch {}
      }
    });
    p.on('close', () => {
      this.proc = null;
      for (const cb of this.pending.values()) cb({ ok: false, error: 'El locutor se cerró' });
      this.pending.clear();
    });
    p.on('error', () => {});
    this.proc = p;
    return p;
  }

  /** Convierte un texto en voz. Devuelve el nombre del archivo (queda guardado para reutilizarlo). */
  async say(text, voice) {
    if (!this.available()) throw new Error('El DJ no tiene voces instaladas');
    text = pronounce(text);
    const voices = this.voices();
    const v = voices.includes(voice) ? voice : voices[0];
    const name = crypto.createHash('sha1').update('v2|' + v + '|' + text).digest('hex').slice(0, 16) + '.wav';
    const out = path.join(this.cacheDir, name);
    if (fs.existsSync(out)) return name;
    const id = ++this.seq;
    const tmp = out + '.part';
    const res = await new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.#worker().stdin.write(JSON.stringify({ id, text, voice: path.join(this.voicesDir, v + '.onnx'), out: tmp, speed: 0.88, expr: 0.8, rhythm: 0.95 }) + '\n');
    });
    if (!res.ok) throw new Error(res.error || 'No se pudo generar la voz');
    fs.renameSync(tmp, out);
    return name;
  }

  stop() {
    this.proc?.kill();
  }
}

// Cómo debe decirse en voz alta (la voz leía "DJ" como "de jota")
const PRONUNCIA = [
  [/\bDJ\b/g, 'di iéi'],
  [/\bBzrp\b/gi, 'Bizarrap'],
  [/\b(?:ft|feat)\.?(?=\s)/gi, 'junto a'],
  [/\bvs\.?(?=\s)/gi, 'versus'],
];
// Pronunciaciones agregadas por el usuario (Ajustes → DJ): Datos/dj/pronunciacion.json
// [{ "escrito": "Paramore", "dice": "Páramor" }, ...]. Se relee si el archivo cambia.
let pronFile = null, pronMtime = 0, pronUser = [];
export const PRON_BASE = [
  { escrito: 'Paramore', dice: 'Páramor' },
  { escrito: 'Coldplay', dice: 'Cóld plei' },
  { escrito: 'Queen', dice: 'Cuín' },
  { escrito: 'The Beatles', dice: 'de Bítels' },
  { escrito: 'Bad Bunny', dice: 'Bad Bóni' },
  { escrito: 'Linkin Park', dice: 'Línkin Park' },
  { escrito: 'Guns N\' Roses', dice: 'Gans an Róuses' },
  { escrito: 'Rauw Alejandro', dice: 'Rau Alejandro' },
];
function userPron() {
  if (!pronFile) return [];
  try {
    const m = fs.statSync(pronFile).mtimeMs;
    if (m !== pronMtime) {
      pronMtime = m;
      pronUser = JSON.parse(fs.readFileSync(pronFile, 'utf8')) || [];
    }
  } catch {
    pronUser = [];
  }
  return pronUser;
}
export function getPronunciations() {
  return userPron();
}
export function setPronunciations(list) {
  const clean = (list || []).map((x) => ({ escrito: String(x.escrito || '').trim(), dice: String(x.dice || '').trim() })).filter((x) => x.escrito && x.dice);
  fs.writeFileSync(pronFile, JSON.stringify(clean, null, 2));
  return clean;
}
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function pronounce(text) {
  let t = PRONUNCIA.reduce((acc, [re, to]) => acc.replace(re, to), String(text));
  // las más largas primero ("The Beatles" antes que "Beatles")
  const list = [...userPron()].sort((a, b) => b.escrito.length - a.escrito.length);
  for (const { escrito, dice } of list) t = t.replace(new RegExp(`(^|[^\\p{L}])${escRe(escrito)}(?=$|[^\\p{L}])`, 'giu'), (_, pre) => pre + dice);
  return t;
}

// Las frases están pensadas para la noche: de día se ajustan solas.
export function segunHora(text, h = new Date().getHours()) {
  if (h >= 20 || h < 6) return text;
  const manana = h < 12;
  return String(text)
    .replace(/(Muy )?[Bb]uenas noches/g, (m, muy) => (muy ? 'Muy ' : '') + (manana ? (muy ? 'buenos días' : 'Buenos días') : (muy ? 'buenas tardes' : 'Buenas tardes')))
    .replace(/de la noche/g, 'de la jornada')
    .replace(/a cargo de la jornada/g, 'a cargo del karaoke')
    .replace(/(^|[^\p{L}])([Ee])sta noche/gu, (_, pre, e) => pre + (e === 'E' ? 'Hoy' : 'hoy'))
    .replace(/la noche más/g, manana ? 'la mañana más' : 'la tarde más');
}

// ------------------------------------------------------------ frases

const pick = (a) => a[Math.floor(Math.random() * a.length)];

// Elige una frase del banco sin repetir las usadas hace poco (recuerda ~70 % del banco).
// La memoria se guarda en disco, así no se repite aunque se cierre y abra el juego.
let usadas = {};
let memFile = null, memTimer = null;
function loadMemory(file) {
  memFile = file;
  try { usadas = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { usadas = {}; }
  // otra sesión (más de 6 horas sin usarla): empieza de cero, da igual si repite
  if (!usadas._t || Date.now() - usadas._t > 6 * 3600 * 1000) usadas = {};
}
function saveMemory() {
  if (!memFile) return;
  clearTimeout(memTimer);
  memTimer = setTimeout(() => { try { fs.writeFileSync(memFile, JSON.stringify(usadas)); } catch {} }, 500);
}
function pickNew(arr) {
  if (!arr?.length) return '';
  const key = String(arr[0]).slice(0, 60) + '|' + arr.length;
  const rec = (usadas[key] || []).filter((i) => i < arr.length);
  const libres = arr.map((_, i) => i).filter((i) => !rec.includes(i));
  const i = pick(libres.length ? libres : arr.map((_, k) => k));
  rec.push(i);
  while (rec.length > Math.max(1, Math.floor(arr.length * 0.7))) rec.shift();
  usadas[key] = rec;
  usadas._t = Date.now();
  saveMemory();
  return arr[i];
}
const fill = (t, v) => t.replace(/\{(\w+)\}/g, (_, k) => (v[k] ?? ''));
const say = (arr, v = {}) => fill(pickNew(arr), v);

function tier(score) {
  if (score >= 9000) return 'leyenda';
  if (score >= 7500) return 'excelente';
  if (score >= 6000) return 'bien';
  if (score >= 4000) return 'medio';
  if (score >= 2000) return 'bajo';
  return 'muybajo';
}

/** Reacción al puntaje (una persona, dúo juntos o duelo) + a veces un detalle (doradas, líneas perfectas). */
function scoreLine(results) {
  const sorted = [...results].sort((a, b) => b.score - a.score);
  const best = sorted[0];
  const v = { who: best.name, win: best.name, lose: sorted[1]?.name || '', pts: pts(best.score) };
  let t;
  if (sorted.length > 1) {
    const diff = sorted[0].score - sorted[1].score;
    t = say(diff < 300 ? F.DUELO.parejo : diff > 3000 ? F.DUELO.paliza : F.DUELO.claro, v);
  } else if (/ y /.test(best.name) && best.score >= 4000 && Math.random() < 0.5) t = say(F.DUO_JUNTOS, v);
  else t = say(F.PUNTAJE[tier(best.score)], v);
  // detalle de la canción (a veces, y solo si fue para celebrar)
  if (best.score >= 4000 && Math.random() < 0.45) {
    const opts = [];
    if (best.goldenTotal >= 3 && best.goldenHit === best.goldenTotal) opts.push(say(F.DETALLE.todasDoradas));
    else if (best.goldenHit >= 3) opts.push(say(F.DETALLE.doradas, { n: best.goldenHit }));
    if (best.perfectLines >= 4) opts.push(say(F.DETALLE.perfectas, { n: best.perfectLines }));
    if (best.notesPct >= 70) opts.push(say(F.DETALLE.notas, { n: best.notesPct }));
    if (opts.length) t += ' ' + pick(opts);
  }
  return t;
}

function names(list) {
  if (list.length <= 1) return list[0] || 'alguien muy valiente';
  return list.slice(0, -1).join(', ') + ' y ' + list[list.length - 1];
}

// Estilo de una canción, a partir de su género (para comentar los cambios de ritmo)
// Artistas urbanos conocidos: desempatan cuando el género no dice nada ("Latin" a secas o vacío)
const URBANOS = /bad bunny|arc[aá]ngel|maria becerra|bizarrap|karol g|daddy yankee|j balvin|ozuna|anuel|rauw|myke towers|feid|farruko|nicky jam|wisin|yandel|don omar|tini|nicki nicole|duki|trueno|paulo londra|young miko|quevedo|sech|jhay ?cortez|lunay|eladio|cris mj|pailita|jere klein|marcianeke|polima|standly|julianno|croni-?k/;

export function genreBucket(genre = '', title = '', artist = '') {
  const g = `${genre} ${title}`.toLowerCase();
  // OJO: "Latin" a secas (como lo clasifica iTunes tanto a Alex Ubago como a María Becerra) no dice si
  // es pop o reguetón: ahí decide el artista
  if (/regga|reggae|urban|trap|dembow|perreo|bzrp/.test(g) || URBANOS.test(String(artist).toLowerCase())) return 'urbano';
  if (/rap|hip.?hop/.test(g)) return 'rap';
  if (/balada|bolero|romant|ballad|canción mel|cantautor|singer\/songwriter/.test(g)) return 'balada';
  if (/rock|metal|punk|alternativ|indie/.test(g)) return 'rock';
  if (/cumbia|salsa|merengue|bachata|tropical|cuarteto/.test(g)) return 'tropical';
  if (/pop|latin/.test(g)) return 'pop';
  return 'otro';
}

const ESTILO = { urbano: 'reguetón', rap: 'rap', balada: 'balada', rock: 'rock', tropical: 'tropical', pop: 'pop', otro: '' };
const AL = { urbano: 'al reguetón', rap: 'al rap', balada: 'a la balada', rock: 'al rock', tropical: 'a lo tropical', pop: 'al pop', otro: '' };

const pts = (n) => `${Math.round(n).toLocaleString('es-CL')} puntos`;

/**
 * Presentación de la siguiente canción, considerando lo que ya pasó en la sesión.
 * ctx: { singers, title, artist, genre, requestedBy, history: [{ songId, title, singers, best, bestName, bucket }], songId }
 */
export function introLine(ctx) {
  const { singers = [], title, artist, requestedBy, history = [], songId } = ctx;
  const who = names(singers);
  const duo = singers.length > 1;
  const song = `${title}, de ${artist}`;
  const bucket = genreBucket(ctx.genre, title, artist);
  const prev = history[history.length - 1] || null;
  const partes = [];

  // 1. Enlace con lo anterior (o bienvenida si es la primera)
  if (!prev) {
    partes.push(say(F.SOY));
  } else {
    const pn = prev.bestName || names(prev.singers || []);
    const nivel = prev.best >= 7500 ? 'alto' : prev.best >= 4000 ? 'medio' : 'bajo';
    partes.push(say(F.ENLACE[nivel], { who: pn, pts: pts(prev.best) }));

    // Cambio de estilo
    if (prev.bucket && bucket !== prev.bucket && bucket !== 'otro' && prev.bucket !== 'otro') {
      const cambios = {
        'urbano>balada': ['¡Pasamos del perreo a lo romántico!', 'Bajamos las revoluciones: ¡hora de ponerse sentimental!'],
        'balada>urbano': ['¡Se acabó la calma! ¡Ahora a mover el esqueleto!', '¡Secamos las lágrimas y subimos la temperatura!'],
        'rock>balada': ['Guardamos las guitarras eléctricas... ¡llega el romance!'],
        'balada>rock': ['¡Se acabó lo suave, ahora se viene con fuerza!'],
        'pop>urbano': ['¡Del pop al reguetón, sin escalas!'],
        'urbano>pop': ['¡Del reguetón nos vamos al pop!'],
      };
      const k = `${prev.bucket}>${bucket}`;
      partes.push(cambios[k] ? pick(cambios[k]) : pick([`¡Cambiamos de estilo: ahora toca ${ESTILO[bucket]}!`, `¡Giro total! Nos vamos ${AL[bucket]}.`]));
    } else if (prev.bucket === bucket && bucket === 'urbano') partes.push(pick(['¡Seguimos con el perreo!', '¡Esto no para!']));
    else if (prev.bucket === bucket && bucket === 'balada') partes.push(pick(['Seguimos en modo romántico...', 'Otra para los corazones rotos...']));
  }

  // 2. Repeticiones y cantantes que vuelven
  const antes = history.filter((h) => h.songId === songId);
  const vuelve = singers.filter((n) => history.some((h) => (h.singers || []).includes(n)));
  const mismo = prev && singers.length && singers.every((n) => (prev.singers || []).includes(n));
  if (antes.length) {
    const a = antes[antes.length - 1];
    partes.push(pick([`¡Otra vez ${title}! ${a.bestName || names(a.singers)} la cantó con ${pts(a.best)}... ¿habrá revancha?`, `¡Repetimos ${title}! La marca a superar: ${pts(a.best)}.`, `¡${title} de nuevo! Al parecer quedó gustando...`]));
  } else if (mismo) {
    partes.push(pick([`¡${who} no suelta el micrófono!`, `¡${who} otra vez! Se adueñó del escenario.`, `¡Y ${who} sigue! Esto es un concierto privado.`]));
  } else if (vuelve.length) {
    partes.push(vuelve.length > 1
      ? pick([`¡Vuelven ${names(vuelve)}, que ya los conocemos!`, `¡${names(vuelve)} regresan por más!`])
      : pick([`¡Vuelve ${names(vuelve)}, que ya nos conoce!`, `¡${names(vuelve)} regresa por más!`]));
  }

  // 3. La presentación
  partes.push(say(duo ? F.PRESENTA_DUO : F.PRESENTA_SOLO, { who, song, title, artist }));
  if (requestedBy && !singers.includes(requestedBy)) partes.push(say(F.PEDIDO, { who: requestedBy }));
  const extra = [decadeLine(ctx.year), hourLine()].filter(Boolean);
  if (extra.length) partes.push(pick(extra));
  partes.push(pickNew(CIERRES));
  return partes.filter(Boolean).join(' ');
}

/** Reacción corta después de cantar (el comentario largo viene al presentar la siguiente). */
export function outroLine(results) {
  if (!results?.length) return '';
  const sorted = [...results].sort((a, b) => b.score - a.score);
  const best = sorted[0];
  if (results.length > 1) return scoreLine(results);
  const r = pickNew(F.REACCION[tier(best.score)]);
  return best.score >= 4000 && Math.random() < 0.6 ? `${r} ${pts(best.score)}.` : r;
}


/** ¿Qué tan difícil es una canción? (rango de notas, velocidad, rap) */
export function songDifficulty(parsed) {
  const notes = parsed.tracks.flatMap((t) => t.lines.flatMap((l) => l.notes)).filter((n) => n.type !== 'freestyle');
  if (!notes.length) return { label: 'normal' };
  const sung = notes.filter((n) => n.type !== 'rap' && n.type !== 'rapgolden').map((n) => n.pitch).sort((a, b) => a - b);
  const range = sung.length ? sung[Math.floor(sung.length * 0.97)] - sung[Math.floor(sung.length * 0.03)] : 0;
  const bpmBeat = 60 / ((parsed.headers.BPM || 300) * 4);
  const lines = parsed.tracks[0].lines;
  const nps = lines.reduce((a, l) => a + l.notes.length, 0) / Math.max(1, lines.reduce((a, l) => a + (l.end - l.start) * bpmBeat, 0));
  const rap = notes.filter((n) => n.type === 'rap' || n.type === 'rapgolden').length / notes.length;
  const golden = notes.filter((n) => n.type === 'golden').length;
  return { range, nps, rap, golden, label: range >= 17 || nps >= 5.5 ? 'dificil' : range <= 9 && nps < 3.5 ? 'facil' : 'normal' };
}

/**
 * Una sola intervención entre canciones: reacción + enlace + avisos + presentación de la siguiente.
 * c: { results, prevSong, next: { song, singers, requestedBy, difficulty } | null, afterNext: { singers } | null,
 *      queueLeft, history, newRecord, suggestions: [{ title, artist }] }
 */
export function transitionLine(c) {
  const parts = [];
  const sorted = [...(c.results || [])].sort((a, b) => b.score - a.score);
  const best = sorted[0];
  const who = best?.name || '';
  // 1. reacción (corta, para no repetir lo de la pantalla)
  if (best) {
    if (c.newRecord) parts.push(pick([`¡Atención! ¡${who} rompió el récord de esta canción con ${pts(best.score)}!`, `¡Récord nuevo! ¡${who}, ${pts(best.score)}!`, `¡Tenemos nuevo récord! ${who} lo deja en ${pts(best.score)}.`, `¡Se cayó el récord! ${who}, ${pts(best.score)}.`]));
    else parts.push(scoreLine(sorted));
  }
  const next = c.next;
  if (!next) {
    // cola vacía: pedir canciones y sugerir
    parts.push(pick(['¡Y la cola quedó vacía!', 'Se nos acabaron los pedidos...', '¿Y ahora quién se anima?']));
    parts.push(pick(['Escaneen el código de la pantalla y pidan su canción.', 'Saquen el celular, escaneen el código y pidan la que quieran.']));
    if (c.suggestions?.length) {
      const sug = c.suggestions.slice(0, 2).map((x) => `${x.title}, de ${x.artist}`);
      parts.push(pick([`Les sugiero ${sug.join(' o ')}.`, `¿Qué tal ${sug[0]}?`]));
    }
    return { text: parts.join(' '), showQr: true };
  }
  const s = next.song;
  const singers = next.singers || [];
  const nw = names(singers);
  const prev = (c.history || [])[c.history.length - 1];
  const bucket = genreBucket(s.genre, s.title, s.artist);
  // 2. enlace de estilo (a veces)
  if (prev?.bucket && bucket !== prev.bucket && bucket !== 'otro' && prev.bucket !== 'otro' && Math.random() < 0.75) {
    const k = `${prev.bucket}>${bucket}`;
    const cambios = { 'urbano>balada': ['¡Pasamos del perreo a lo romántico!'], 'balada>urbano': ['¡Se acabó la calma, a mover el esqueleto!'], 'pop>urbano': ['¡Del pop al reguetón, sin escalas!'], 'urbano>pop': ['¡Del reguetón nos vamos al pop!'], 'balada>rock': ['¡Se acabó lo suave!'], 'rock>balada': ['Guardamos las guitarras... ¡llega el romance!'] };
    parts.push(cambios[k] ? pick(cambios[k]) : `¡Cambiamos de estilo: nos vamos ${AL[bucket]}!`);
  }
  // 3. repetición / mismo cantante
  const before = (c.history || []).filter((h) => h.songId === s.id);
  const same = prev && singers.length && singers.every((n) => (prev.singers || []).includes(n));
  if (before.length) parts.push(pick([`¡Otra vez ${s.title}! La marca a superar: ${pts(before[before.length - 1].best)}.`, `¡${s.title} de nuevo! ¿Habrá revancha?`]));
  else if (same) parts.push(pick([`¡Y ${nw} no suelta el micrófono!`, `¡${nw} se queda en el escenario!`]));
  // 4. presentación
  parts.push(say(singers.length > 1 ? F.PRESENTA_DUO : F.PRESENTA_SOLO, { who: nw, song: `${s.title}, de ${s.artist}`, title: s.title, artist: s.artist }));
  const extra = [decadeLine(s.year), hourLine()].filter(Boolean);
  if (extra.length) parts.push(pick(extra));
  // 5. dificultad (a veces)
  const d = next.difficulty;
  if (d && Math.random() < 0.7) {
    if (d.label === 'dificil' && d.nps >= 5.5) parts.push(pick(['Ojo, que esta es rapidísima. ¡A soltar la lengua!', 'Esta va a mil por hora, ¡mucha suerte!']));
    else if (d.label === 'dificil') parts.push(pick(['Ojo que esta tiene notas altísimas...', 'Esta es de las difíciles, ¡a calentar la voz!', 'Uf, esta tiene un rango vocal enorme. ¡Valiente!']));
    else if (d.label === 'facil') parts.push(pick(['Una tranquila para relajar la garganta.', 'Esta es para disfrutarla.']));
  }
  if (next.requestedBy && !singers.includes(next.requestedBy) && Math.random() < 0.6) parts.push(say(F.PEDIDO, { who: next.requestedBy }));
  // 6. que se vaya preparando el siguiente (si es otra persona)
  const after = c.afterNext?.singers || [];
  const otros = after.filter((n) => !singers.includes(n));
  if (otros.length && Math.random() < 0.65) parts.push(pick([`Y que se vaya preparando ${names(otros)}, que viene después.`, `${names(otros)}, ¡ve calentando la voz que vas después!`]));
  // 7. cola (a veces)
  let showQr = false;
  if (c.queueLeft <= 1 && Math.random() < 0.7) {
    parts.push(pick(['¡La cola se está acabando! Escaneen el código y pidan su canción.', 'Quedan pocas en la cola, ¡pidan las suyas con el código de la pantalla!']));
    showQr = true;
  } else if (c.queueLeft >= 4 && Math.random() < 0.35) parts.push(`Tenemos ${c.queueLeft} canciones esperando, ¡esto no para!`);
  parts.push(pickNew(CIERRES));
  return { text: parts.filter(Boolean).join(' '), showQr };
}


// ------------------------------------------------------------ variedad extra (sin internet)

/** Comentario de la época de la canción (a veces). */
export function decadeLine(year) {
  const y = parseInt(year, 10);
  if (!y || Math.random() > 0.45) return '';
  const d = Math.floor(y / 10) * 10;
  const pools = {
    1960: ['¡Nos vamos a los sesenta! Esto es historia pura.', 'Un clásico de cuando nuestros abuelos bailaban.'],
    1970: ['¡Viajamos a los setenta!', 'Saquen los pantalones pata de elefante, ¡volvemos a los setenta!'],
    1980: ['¡Un clásico de los ochenta!', '¡Nos vamos a los ochenta, con hombreras y todo!', 'Ochentera de las buenas.'],
    1990: ['¡Volvemos a los noventa!', 'Esto sonaba en todas las radios de los noventa.', '¡Noventera hasta la médula!'],
    2000: ['¡Nos vamos a los dos mil!', 'Una de esas que sonaban en el MP3 de los dos mil.', '¡Clásico de los dos mil!'],
    2010: ['Una de la década pasada que no envejece.', '¡De los dos mil diez, y todavía pega!'],
    2020: ['¡Recién salidita del horno!', 'Una de las nuevas, ¡a ver quién se la sabe!', '¡Actualidad pura!'],
  };
  return pools[d] ? pickNew(pools[d]) : '';
}

/** Comentario según la hora (a veces). */
export function hourLine() {
  const h = new Date().getHours();
  if (Math.random() > 0.2) return '';
  if (h >= 2 && h < 6) return pickNew(['¡Son más de las dos de la mañana y esto no para!', 'A esta hora ya cantamos con el corazón, no con la garganta.', '¡Los vecinos ya se rindieron!', 'Madrugada y seguimos. Esto es resistencia.', 'A estas horas cualquier canción suena a himno.', 'Ya es mañana, técnicamente. Pero da igual.']);
  if (h >= 23 || h < 2) return pickNew(['¡La noche está joven!', '¡Medianoche y seguimos con todo!', 'Esto recién se pone bueno.', 'Pasada la medianoche, se canta mejor. Dicen.', 'Ya es tarde, pero nadie se quiere ir.', '¡Hora perfecta para una de estas!']);
  if (h >= 18) return pickNew(['¡Que empiece la noche!', 'Calentando motores para la noche.', 'La noche recién comienza.', 'Buena hora para soltar la voz.', 'Atardecer de karaoke, lo mejor que hay.']);
  return pickNew(['¡Karaoke de día, que también se vale!', '¿Quién dijo que el karaoke era solo de noche?', 'Cantar de día también cuenta.', 'Con luz de día y todo, ¡bien por el valor!', 'Ensayo de día, concierto de noche.', 'A plena luz del día. Sin vergüenza.']);
}

/** Remates para cerrar una presentación. */
export const CIERRES = F.CIERRES;
