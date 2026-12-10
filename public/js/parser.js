// Lector del formato de canciones UltraStar (.txt).
// Se usa tanto en el servidor (Node) como en el juego (navegador).

/** Convierte los bytes del archivo a texto, adivinando la codificación. */
export function decodeSongBytes(bytes) {
  let u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  // BOM UTF-8
  if (u8.length >= 3 && u8[0] === 0xef && u8[1] === 0xbb && u8[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(u8.subarray(3));
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(u8);
  } catch {
    // Canciones antiguas: Windows-1252 (latín). Si el archivo dice #ENCODING:UTF8
    // pero no es UTF-8 válido, igual caemos aquí, que es lo más seguro.
    return new TextDecoder('windows-1252').decode(u8);
  }
}

const NUM = (v) => {
  if (v == null) return undefined;
  const n = parseFloat(String(v).trim().replace(',', '.'));
  return Number.isFinite(n) ? n : undefined;
};

// Encabezados cuyo valor es un número.
const NUMERIC = new Set([
  'BPM', 'GAP', 'VIDEOGAP', 'START', 'END', 'PREVIEWSTART',
  'MEDLEYSTARTBEAT', 'MEDLEYENDBEAT', 'YEAR',
]);

/**
 * Lee solo los encabezados (#TITLE, #ARTIST...). Rápido, para listar la biblioteca.
 */
export function parseHeaders(text) {
  const h = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line[0] !== '#') break; // los encabezados terminan donde empiezan las notas
    const i = line.indexOf(':');
    if (i < 0) continue;
    const key = line.slice(1, i).trim().toUpperCase();
    const val = line.slice(i + 1).trim();
    h[key] = NUMERIC.has(key) ? NUM(val) : val;
  }
  // Alias de versiones nuevas del formato
  if (!h.MP3 && h.AUDIO) h.MP3 = h.AUDIO;
  return h;
}

const NOTE_RE = /^([:*FRG])\s*(-?\d+)\s+(-?\d+)\s+(-?\d+)(?: (.*))?$/;
const TYPES = { ':': 'normal', '*': 'golden', F: 'freestyle', R: 'rap', G: 'rapgolden' };

/**
 * Lee la canción completa: encabezados + pistas de notas.
 * Devuelve { headers, tracks: [ { name, lines: [ { notes, start, end, breakBeat } ] } ] }
 */
export function parseSong(text) {
  const headers = parseHeaders(text);
  const relative = String(headers.RELATIVE || '').toLowerCase() === 'yes';

  const tracks = [newTrack(headers.P1 || headers.DUETSINGERP1 || 'Voz 1')];
  let targets = [0]; // pistas que reciben las notas actuales (P3 = ambas)
  let line = [];
  let relOffset = 0;
  const lineOf = new Map(); // pista -> línea en construcción

  const ensureTrack = (i) => {
    while (tracks.length <= i) {
      const n = tracks.length + 1;
      tracks.push(newTrack(headers['P' + n] || headers['DUETSINGERP' + n] || 'Voz ' + n));
    }
  };
  const cur = (t) => {
    if (!lineOf.has(t)) lineOf.set(t, []);
    return lineOf.get(t);
  };
  const closeLine = (t, breakBeat) => {
    const notes = lineOf.get(t);
    if (notes && notes.length) {
      tracks[t].lines.push(makeLine(notes, breakBeat));
    }
    lineOf.set(t, []);
  };

  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const c = raw[0];
    if (c === '#') continue;
    if (c === 'E') break;

    // Cambio de cantante en duetos: "P1", "P 2", "P3" (= ambos)
    const p = raw.match(/^P\s*(\d+)/);
    if (p) {
      const n = parseInt(p[1], 10);
      if (n === 3) {
        ensureTrack(1);
        targets = [0, 1];
      } else {
        ensureTrack(n - 1);
        targets = [n - 1];
      }
      continue;
    }

    if (c === '-') {
      const parts = raw.slice(1).trim().split(/\s+/).map((x) => parseInt(x, 10));
      const b1 = (parts[0] || 0) + relOffset;
      for (const t of targets) closeLine(t, b1);
      if (relative) relOffset += Number.isFinite(parts[1]) ? parts[1] : parts[0] || 0;
      continue;
    }

    const m = raw.match(NOTE_RE);
    if (m) {
      const note = {
        type: TYPES[m[1]],
        start: parseInt(m[2], 10) + relOffset,
        length: Math.max(0, parseInt(m[3], 10)),
        pitch: parseInt(m[4], 10),
        text: m[5] ?? '',
      };
      for (const t of targets) cur(t).push({ ...note });
    }
  }
  for (const t of lineOf.keys()) closeLine(t, null);

  // Quitar pistas vacías (por si un archivo declara P2 sin notas)
  const finalTracks = tracks.filter((t) => t.lines.length);
  return { headers, tracks: finalTracks.length ? finalTracks : tracks };
}

function newTrack(name) {
  return { name, lines: [] };
}

function makeLine(notes, breakBeat) {
  notes.sort((a, b) => a.start - b.start);
  const start = notes[0].start;
  const last = notes[notes.length - 1];
  return { notes, start, end: last.start + last.length, breakBeat };
}

/** Milisegundos de audio en que ocurre un "beat" de la canción. */
export function beatToMs(headers, beat) {
  return (headers.GAP || 0) + (beat * 60000) / ((headers.BPM || 300) * 4);
}

/** Beat que corresponde a un tiempo de audio en milisegundos. */
export function msToBeat(headers, ms) {
  return ((ms - (headers.GAP || 0)) * (headers.BPM || 300) * 4) / 60000;
}

const TYPE_CHAR = { normal: ':', golden: '*', freestyle: 'F', rap: 'R', rapgolden: 'G' };

/**
 * Vuelve a escribir una canción en formato UltraStar.
 * headerText: el texto original (para conservar sus encabezados y su orden).
 * headers: valores que se cambian (p. ej. { BPM, GAP }).
 * tracks: [{ notes: [{ type, start, length, pitch, text, br }] }]  (br = salto de línea antes de esta nota)
 */
export function serializeSong(headerText, headers, tracks) {
  const out = [];
  const seen = new Set();
  const fmt = (k, v) => {
    if (k === 'BPM' || k === 'VIDEOGAP' || k === 'START') return String(Math.round(v * 1000) / 1000).replace('.', ',');
    if (k === 'GAP' || k === 'END') return String(Math.round(v));
    return String(v);
  };
  for (const raw of headerText.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line[0] !== '#') break;
    const i = line.indexOf(':');
    if (i < 0) continue;
    const key = line.slice(1, i).trim().toUpperCase();
    // Ya no se usan: todo se guarda con tiempos absolutos y en UTF-8
    if (key === 'RELATIVE' || key === 'ENCODING') continue;
    seen.add(key);
    out.push(key in headers ? `#${key}:${fmt(key, headers[key])}` : line);
  }
  for (const [k, v] of Object.entries(headers)) {
    if (!seen.has(k) && v != null && v !== '') out.push(`#${k}:${fmt(k, v)}`);
  }
  const duet = tracks.length > 1;
  tracks.forEach((t, ti) => {
    if (duet) out.push('P' + (ti + 1));
    const notes = [...t.notes].sort((a, b) => a.start - b.start);
    let prevEnd = null;
    for (const n of notes) {
      if (n.br && prevEnd != null) out.push(`- ${prevEnd}`);
      out.push(`${TYPE_CHAR[n.type] || ':'} ${n.start} ${Math.max(1, n.length)} ${n.pitch} ${n.text}`);
      prevEnd = n.start + Math.max(1, n.length);
    }
  });
  out.push('E');
  return out.join('\n') + '\n';
}

/** Convierte las pistas leídas por parseSong a la lista plana que usa el editor. */
export function toEditable(song) {
  return song.tracks.map((t) => ({
    name: t.name,
    notes: t.lines.flatMap((l, li) => l.notes.map((n, ni) => ({ ...n, br: li > 0 && ni === 0 }))),
  }));
}
