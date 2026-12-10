// Perfiles de jugadores: nombre, foto y (más adelante) avatar caricatura. Se guardan en Datos/perfiles.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';

const COLORS = ['#3fb6ff', '#ff5d8f', '#7be07b', '#ffb547', '#b57bff', '#4fe0d0', '#ff7b54', '#f2e863'];

export class Profiles {
  constructor({ dataDir, ffmpeg }) {
    this.dir = path.join(dataDir, 'perfiles');
    fs.mkdirSync(this.dir, { recursive: true });
    this.file = path.join(this.dir, 'perfiles.json');
    this.ffmpeg = ffmpeg;
    this.items = [];
    try { this.items = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch {}
  }

  #save() {
    fs.writeFileSync(this.file, JSON.stringify(this.items, null, 1));
  }

  /** Lo que se muestra (con la ruta de la imagen). */
  view(p) {
    if (!p) return null;
    const img = p.avatar || p.photo;
    return { id: p.id, name: p.name, color: p.color, photo: p.photo ? `/perfil-img/${p.photo}?v=${p.v || 0}` : null, avatar: p.avatar ? `/perfil-img/${p.avatar}?v=${p.v || 0}` : null, image: img ? `/perfil-img/${img}?v=${p.v || 0}` : null };
  }

  list() {
    return this.items.map((p) => this.view(p));
  }

  get(id) {
    return this.items.find((p) => p.id === id) || null;
  }

  byName(name) {
    const n = String(name || '').trim().toLowerCase();
    return this.items.find((p) => p.name.toLowerCase() === n) || null;
  }

  async create({ name, photo }) {
    const clean = String(name || '').trim().slice(0, 24);
    if (!clean) throw new Error('Falta el nombre');
    if (this.byName(clean)) throw new Error('Ya existe un perfil con ese nombre');
    const p = { id: crypto.randomBytes(4).toString('hex'), name: clean, color: COLORS[this.items.length % COLORS.length], photo: null, avatar: null, created: Date.now(), v: 0 };
    this.items.push(p);
    if (photo) await this.setPhoto(p.id, photo);
    this.#save();
    return this.view(p);
  }

  /** Foto desde un "data URL" (cámara del celular o del PC): se recorta cuadrada a 512 px. */
  async setPhoto(id, dataUrl) {
    const p = this.get(id);
    if (!p) throw new Error('No existe ese perfil');
    const m = String(dataUrl).match(/^data:image\/(\w+);base64,(.+)$/);
    if (!m) throw new Error('Imagen inválida');
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 15 * 1024 * 1024) throw new Error('Imagen demasiado grande');
    const tmp = path.join(this.dir, `${p.id}-orig.${m[1] === 'png' ? 'png' : 'jpg'}`);
    fs.writeFileSync(tmp, buf);
    const out = `${p.id}.jpg`;
    await new Promise((resolve, reject) =>
      execFile(this.ffmpeg, ['-y', '-v', 'error', '-i', tmp, '-vf', 'scale=512:512:force_original_aspect_ratio=increase,crop=512:512', '-q:v', '3', path.join(this.dir, out)], { windowsHide: true }, (e) => (e ? reject(new Error('No se pudo procesar la foto')) : resolve())),
    );
    fs.rmSync(tmp, { force: true });
    p.photo = out;
    p.avatar = null; // la caricatura anterior ya no corresponde
    p.v = (p.v || 0) + 1;
    this.#save();
    return this.view(p);
  }

  setAvatar(id, file) {
    const p = this.get(id);
    if (!p) return null;
    p.avatar = file;
    p.v = (p.v || 0) + 1;
    this.#save();
    return this.view(p);
  }

  rename(id, name) {
    const p = this.get(id);
    const clean = String(name || '').trim().slice(0, 24);
    if (!p || !clean) return null;
    p.name = clean;
    this.#save();
    return this.view(p);
  }

  remove(id) {
    const p = this.get(id);
    if (!p) return;
    for (const f of [p.photo, p.avatar]) if (f) fs.rmSync(path.join(this.dir, f), { force: true });
    this.items = this.items.filter((x) => x.id !== id);
    this.#save();
  }

  imagePath(file) {
    if (!/^[0-9a-f]+(-avatar(-\d+)?)?\.(jpg|png)$/.test(file)) return null;
    const p = path.join(this.dir, file);
    return fs.existsSync(p) ? p : null;
  }
}
