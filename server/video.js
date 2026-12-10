// Videos: decide si el juego puede mostrarlos tal cual o si hay que convertirlos.
// Los formatos antiguos (AVI, DivX, FLV...) se convierten una sola vez a MP4 y
// se guardan en Datos/videos, sin tocar el archivo original.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';

const PLAYABLE_CONTAINERS = /\.(mp4|m4v|webm)$/i;
const PLAYABLE_CODECS = new Set(['h264', 'vp8', 'vp9', 'av1']);

export class VideoService {
  constructor({ dataDir, appDir }) {
    this.cacheDir = path.join(dataDir, 'videos');
    fs.mkdirSync(this.cacheDir, { recursive: true });
    this.ffmpeg = findTool('ffmpeg', appDir);
    this.ffprobe = findTool('ffprobe', appDir);
    this.jobs = new Map(); // id -> { progress, error }
    this.probes = new Map();
  }

  cached(id) {
    return path.join(this.cacheDir, id + '.mp4');
  }

  /** Estado del video de una canción: listo / convirtiendo / sin video. */
  async status(id, srcPath) {
    if (!srcPath) return { status: 'none' };
    const cachedPath = this.cached(id);
    if (fs.existsSync(cachedPath) && !this.jobs.has(id)) return { status: 'ready', source: 'converted' };

    const job = this.jobs.get(id);
    if (job) return job.error ? { status: 'error', error: job.error } : { status: 'converting', progress: job.progress };

    if (await this.#playable(srcPath)) return { status: 'ready', source: 'original' };
    if (!this.ffmpeg) return { status: 'unsupported', error: 'No se encontró ffmpeg para convertir este video.' };
    this.#convert(id, srcPath);
    return { status: 'converting', progress: 0 };
  }

  async #playable(file) {
    if (!PLAYABLE_CONTAINERS.test(file)) return false;
    if (this.probes.has(file)) return this.probes.get(file);
    let ok = true; // sin ffprobe, confiamos en la extensión
    if (this.ffprobe) {
      const codec = await new Promise((resolve) =>
        execFile(
          this.ffprobe,
          ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', file],
          { windowsHide: true },
          (err, out) => resolve(err ? null : String(out).trim()),
        ),
      );
      ok = codec ? PLAYABLE_CODECS.has(codec) : true;
    }
    this.probes.set(file, ok);
    return ok;
  }

  #convert(id, src) {
    const out = this.cached(id);
    const tmp = out + '.part.mp4';
    const job = { progress: 0, error: null };
    this.jobs.set(id, job);
    let duration = 0;
    const args = [
      '-y', '-hide_banner', '-i', src,
      '-map', '0:v:0', '-an',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
      // tamaño par (requisito de H.264) y máximo 1280 de ancho
      '-vf', "scale='min(1280,iw)':-2",
      '-movflags', '+faststart', tmp,
    ];
    const p = spawn(this.ffmpeg, args, { windowsHide: true });
    p.stderr.on('data', (d) => {
      const s = d.toString();
      const dm = s.match(/Duration: (\d+):(\d+):([\d.]+)/);
      if (dm) duration = +dm[1] * 3600 + +dm[2] * 60 + +dm[3];
      const tm = [...s.matchAll(/time=(\d+):(\d+):([\d.]+)/g)].pop();
      if (tm && duration) job.progress = Math.min(0.99, (+tm[1] * 3600 + +tm[2] * 60 + +tm[3]) / duration);
    });
    p.on('close', (code) => {
      if (code === 0) {
        fs.renameSync(tmp, out);
        this.jobs.delete(id);
      } else {
        fs.rmSync(tmp, { force: true });
        job.error = 'No se pudo convertir el video (ffmpeg terminó con código ' + code + ').';
      }
    });
    p.on('error', (e) => {
      job.error = 'No se pudo iniciar ffmpeg: ' + e.message;
    });
  }
}

/** Busca ffmpeg junto al programa (versión portable) y si no, en el sistema. */
function findTool(name, appDir) {
  const exe = process.platform === 'win32' ? name + '.exe' : name;
  for (const dir of [path.join(appDir, 'ffmpeg'), path.join(appDir, 'ffmpeg', 'bin'), appDir]) {
    const p = path.join(dir, exe);
    if (fs.existsSync(p)) return p;
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, exe);
    if (fs.existsSync(p)) return p;
  }
  return null;
}
