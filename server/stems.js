// Separar la voz de la música con Demucs (usa la tarjeta gráfica si hay).
// Resultado: Datos/pistas/<id>/instrumental.mp3 y voz.mp3. La canción original no se toca.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

export class StemService {
  constructor({ dataDir, appDir, ffmpeg }) {
    this.dir = path.join(dataDir, 'pistas');
    fs.mkdirSync(this.dir, { recursive: true });
    this.python = findPython(appDir);
    this.ffmpeg = ffmpeg;
    this.jobs = new Map(); // id -> { progress, stage, error }
    this.queue = [];
    this.busy = false;
  }

  available() {
    return !!this.python;
  }

  files(id) {
    const d = path.join(this.dir, id);
    return { dir: d, instrumental: path.join(d, 'instrumental.mp3'), vocals: path.join(d, 'voz.mp3') };
  }

  status(id) {
    const f = this.files(id);
    if (fs.existsSync(f.instrumental) && fs.existsSync(f.vocals)) return { status: 'ready' };
    const job = this.jobs.get(id);
    if (job) {
      if (job.error) return { status: 'error', error: job.error };
      const pos = this.queue.indexOf(id);
      return { status: 'processing', progress: job.progress, stage: pos >= 0 ? `En espera (${pos + 1})` : job.stage };
    }
    if (!this.python || !this.ffmpeg) return { status: 'unavailable' };
    return { status: 'none' };
  }

  /** Pide separar una canción (se procesan de a una). */
  request(id, audioPath) {
    const st = this.status(id);
    if (st.status === 'ready' || st.status === 'processing' || st.status === 'unavailable') return this.status(id);
    this.jobs.set(id, { progress: 0, stage: 'En espera', error: null, audioPath });
    this.queue.push(id);
    this.#next();
    return this.status(id);
  }

  async #next() {
    if (this.busy || !this.queue.length) return;
    this.busy = true;
    const id = this.queue.shift();
    const job = this.jobs.get(id);
    try {
      await this.#separate(id, job);
      this.jobs.delete(id);
    } catch (e) {
      job.error = e.message;
    }
    this.busy = false;
    this.#next();
  }

  async #separate(id, job) {
    const f = this.files(id);
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'karaoke-'));
    try {
      // Copia con nombre simple: evita problemas con acentos y símbolos en el nombre
      // y en WAV, decodificado por ffmpeg (así los tiempos calzan exacto con lo que suena en el juego)
      job.stage = 'Preparando audio';
      const input = path.join(work, 'cancion.wav');
      await run(this.ffmpeg, ['-y', '-v', 'error', '-i', job.audioPath, '-vn', '-ac', '2', '-c:a', 'pcm_s16le', input]);
      job.stage = 'Separando voz y música';
      await run(this.python, ['-m', 'demucs', '--two-stems', 'vocals', '-n', 'htdemucs', '-o', work, input], (s) => {
        const m = [...s.matchAll(/(\d+)%\|/g)].pop();
        if (m) job.progress = Math.min(0.95, +m[1] / 100);
      });
      // Demucs entrega WAV; ffmpeg lo pasa a MP3 respetando los tiempos exactos
      job.stage = 'Guardando pistas';
      const out = path.join(work, 'htdemucs', 'cancion');
      fs.mkdirSync(f.dir, { recursive: true });
      for (const [src, dst] of [['no_vocals.wav', f.instrumental], ['vocals.wav', f.vocals]]) {
        const tmp = dst + '.part.mp3';
        await run(this.ffmpeg, ['-y', '-v', 'error', '-i', path.join(out, src), '-c:a', 'libmp3lame', '-b:a', '256k', tmp]);
        fs.renameSync(tmp, dst);
      }
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }
}

function run(cmd, args, onErr) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
    // prioridad baja: crear/separar en segundo plano no debe trabar el juego
    try { os.setPriority(p.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
    let tail = '';
    p.stderr.on('data', (d) => {
      const s = d.toString();
      tail = (tail + s).slice(-2000);
      onErr?.(s);
    });
    p.stdout.on('data', (d) => onErr?.(d.toString()));
    p.on('error', (e) => reject(new Error('No se pudo iniciar el separador: ' + e.message)));
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error('El separador falló (código ' + code + '). ' + tail.trim().split('\n').pop()))));
  });
}

/** Python con Demucs: el que viene junto al programa (Herramientas/py). */
function findPython(appDir) {
  const candidates = [
    path.join(appDir, 'Herramientas', 'py', 'Scripts', 'python.exe'),
    path.join(appDir, 'Herramientas', 'py', 'bin', 'python'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}
