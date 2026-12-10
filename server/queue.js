// Cola de canciones: la comparten el juego y los celulares. Se guarda en Datos/cola.json.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class Queue {
  constructor({ dataDir, onChange }) {
    this.file = path.join(dataDir, 'cola.json');
    this.onChange = onChange || (() => {});
    this.items = [];
    try {
      this.items = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {}
  }

  #save() {
    fs.writeFileSync(this.file, JSON.stringify(this.items, null, 2));
    this.onChange(this.items);
  }

  list() {
    return this.items;
  }

  add({ songId, singers = [], requestedBy = '', note = '', audioMode = 'instrumental' }) {
    const clean = (s) => String(s || '').trim().slice(0, 24);
    const item = {
      id: crypto.randomBytes(4).toString('hex'),
      songId,
      singers: singers.map(clean).filter(Boolean).slice(0, 4),
      requestedBy: clean(requestedBy),
      note: String(note || '').trim().slice(0, 80),
      // Pista: 'instrumental' (sin voz), 'guide' (voz original bajita) u 'original'
      audioMode: ['instrumental', 'guide', 'help', 'original'].includes(audioMode) ? audioMode : 'instrumental',
      addedAt: Date.now(),
    };
    if (!item.singers.length && item.requestedBy) item.singers = [item.requestedBy];
    this.items.push(item);
    this.#save();
    return item;
  }

  /** Pedido de una canción que todavía se está creando (desde YouTube). */
  addPending({ title, singers = [], requestedBy = '', audioMode = 'instrumental', jobId }) {
    const clean = (s) => String(s || '').trim().slice(0, 24);
    const item = {
      id: crypto.randomBytes(4).toString('hex'),
      songId: null,
      pending: true,
      jobId,
      pendingTitle: String(title || 'Canción nueva').slice(0, 90),
      singers: singers.map(clean).filter(Boolean).slice(0, 4),
      requestedBy: clean(requestedBy),
      audioMode: ['instrumental', 'guide', 'help', 'original'].includes(audioMode) ? audioMode : 'instrumental',
      addedAt: Date.now(),
    };
    if (!item.singers.length && item.requestedBy) item.singers = [item.requestedBy];
    this.items.push(item);
    this.save();
    return item;
  }

  /** La canción quedó lista: el pedido pasa a ser normal. */
  resolve(id, songId) {
    const it = this.items.find((x) => x.id === id);
    if (!it) return;
    Object.assign(it, { songId, pending: false, jobId: null });
    this.save();
  }

  save() {
    this.#save();
  }

  remove(id) {
    const n = this.items.length;
    this.items = this.items.filter((x) => x.id !== id);
    if (this.items.length !== n) this.#save();
  }

  move(id, delta) {
    const i = this.items.findIndex((x) => x.id === id);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= this.items.length) return;
    [this.items[i], this.items[j]] = [this.items[j], this.items[i]];
    this.#save();
  }

  /** Saca la primera de la cola (cuando empieza a sonar). */
  take(id) {
    const item = this.items.find((x) => x.id === id);
    if (item) this.remove(id);
    return item || null;
  }
}
