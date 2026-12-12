// Biblioteca: recorre la carpeta de canciones y arma la lista.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { decodeSongBytes, parseHeaders } from '../public/js/parser.js';

const MAX_DEPTH = 6;

export class Library {
  constructor() {
    this.songs = new Map(); // id -> canción
    this.dir = null;
  }

  async scan(dir) {
    this.dir = dir;
    this.songs.clear();
    if (!dir || !fs.existsSync(dir)) return;
    await this.#walk(dir, 0);
  }

  async #walk(dir, depth) {
    if (depth > MAX_DEPTH) return;
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const txts = entries.filter((e) => e.isFile() && /\.txt$/i.test(e.name));
    for (const t of txts) {
      const song = await this.#readSong(dir, t.name, entries);
      if (song) this.songs.set(song.id, song);
    }
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.')) await this.#walk(path.join(dir, e.name), depth + 1);
    }
  }

  async #readSong(dir, txtName, entries) {
    const file = path.join(dir, txtName);
    let text;
    try {
      text = decodeSongBytes(await fs.promises.readFile(file));
    } catch {
      return null;
    }
    const h = parseHeaders(text);
    if (!h.TITLE || !h.BPM) return null; // no es una canción

    const names = entries.filter((e) => e.isFile()).map((e) => e.name);
    const find = (wanted, exts) => {
      if (wanted && names.includes(wanted)) return wanted;
      if (wanted) {
        // Distinto uso de mayúsculas/minúsculas
        const ci = names.find((n) => n.toLowerCase() === wanted.toLowerCase());
        if (ci) return ci;
      }
      // Si el archivo indicado no existe, buscar uno con la extensión adecuada
      return names.find((n) => exts.test(n)) || null;
    };

    const rel = path.relative(this.dir, file);
    const id = crypto.createHash('sha1').update(rel.toLowerCase()).digest('hex').slice(0, 12);
    const audio = find(h.MP3, /\.(mp3|ogg|m4a|opus|wav|flac|aac)$/i);
    if (!audio) return null;

    return {
      id,
      dir,
      txt: txtName,
      rel,
      title: h.TITLE,
      artist: h.ARTIST || '',
      year: h.YEAR || null,
      genre: h.GENRE || '',
      language: h.LANGUAGE || '',
      creator: h.CREATOR || '',
      // canciones dentro de "Canciones/En desarrollo": aparte del catálogo principal
      dev: rel.split(path.sep)[0].toLowerCase() === 'en desarrollo',
      duet: /^P\s*[12]/m.test(text),
      audio,
      video: h.VIDEO ? find(h.VIDEO, /\.(mp4|m4v|webm|avi|mkv|flv|mpg|mpeg|divx|mov|wmv)$/i) : null,
      cover: find(h.COVER, /\.(jpe?g|png|jfif|webp|bmp|gif)$/i),
      background: h.BACKGROUND ? find(h.BACKGROUND, /\.(jpe?g|png|jfif|webp|bmp)$/i) : null,
      instrumental: h.INSTRUMENTAL ? find(h.INSTRUMENTAL, /^$/) : null,
      vocals: h.VOCALS ? find(h.VOCALS, /^$/) : null,
      previewStart: h.PREVIEWSTART ?? null,
    };
  }

  /** Vuelve a leer una sola canción (después de editarla). */
  async refresh(id) {
    const s = this.songs.get(id);
    if (!s) return null;
    const entries = await fs.promises.readdir(s.dir, { withFileTypes: true });
    const song = await this.#readSong(s.dir, s.txt, entries);
    if (song) this.songs.set(id, song);
    return song;
  }

  list() {
    return [...this.songs.values()]
      .map(({ dir, ...pub }) => pub)
      .sort((a, b) => a.artist.localeCompare(b.artist, 'es') || a.title.localeCompare(b.title, 'es'));
  }

  get(id) {
    return this.songs.get(id) || null;
  }

  /** Ruta segura a un archivo dentro de la carpeta de la canción. */
  filePath(id, name) {
    const s = this.get(id);
    if (!s || !name) return null;
    const p = path.resolve(s.dir, name);
    if (path.dirname(p) !== path.resolve(s.dir)) return null; // nada fuera de la carpeta
    return fs.existsSync(p) ? p : null;
  }
}
