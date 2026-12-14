// Servidor interno: entrega la interfaz del juego, la lista de canciones y sus archivos.
// Hoy solo escucha en este PC; más adelante servirá también la página de pedidos.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Library } from './library.js';
import { VideoService } from './video.js';
import { StemService } from './stems.js';
import { Queue } from './queue.js';
import { DJ, introLine, outroLine, genreBucket, transitionLine, songDifficulty, segunHora, getPronunciations, setPronunciations } from './dj.js';
import { parseSong } from '../public/js/parser.js';
import { Creator, searchLyrics, duration as mediaDuration } from './creator.js';
import { Profiles } from './profiles.js';
import os from 'node:os';
import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { decodeSongBytes } from '../public/js/parser.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
};

export async function startServer({ appDir, dataDir }) {
  const configFile = path.join(dataDir, 'config.json');
  fs.mkdirSync(dataDir, { recursive: true });

  const defaults = {
    songsDir: path.join(appDir, 'Canciones'),
    difficulty: 'medium',
    micDelayMs: 0,
    players: [{ deviceId: 'default', channel: 'mix' }, { deviceId: 'default', channel: 'mix' }],
  };
  let config = { ...defaults };
  try {
    config = { ...defaults, ...JSON.parse(fs.readFileSync(configFile, 'utf8')) };
  } catch {}
  const saveConfig = () => fs.writeFileSync(configFile, JSON.stringify(config, null, 2));

  const library = new Library();
  await library.scan(config.songsDir);
  const videos = new VideoService({ dataDir, appDir });
  const stems = new StemService({ dataDir, appDir, ffmpeg: videos.ffmpeg });
  const dj = new DJ({ appDir, dataDir });
  const profiles = new Profiles({ dataDir, ffmpeg: videos.ffmpeg });
  // Récords por canción (los 10 mejores), en Datos/records.json
  const recordsFile = path.join(dataDir, 'records.json');
  let records = {};
  try { records = JSON.parse(fs.readFileSync(recordsFile, 'utf8')); } catch {}
  const withImages = (list) => list.map((e) => ({ ...e, image: e.profileId ? profiles.view(profiles.get(e.profileId))?.image || null : null }));
  const creator = new Creator({
    appDir,
    dataDir,
    ffmpeg: videos.ffmpeg,
    ffprobe: videos.ffprobe,
    onDone: async (job) => {
      await library.scan(config.songsDir);
      const song = [...library.songs.values()].find((x) => path.resolve(x.dir) === path.resolve(job.folder));
      job.songId = song?.id || null;
      broadcast('library', { changed: true });
    },
  });
  // Calentar al DJ (cargar la voz) para que la primera presentación no demore
  if (dj.available()) setTimeout(() => dj.say('Probando, probando.', config.djVoice).catch(() => {}), 1500);

  // Avisos en vivo (cola cambió, etc.) para el juego y los celulares conectados
  const listeners = new Set();
  const duenoFallos = new Map(); // ip -> intentos fallidos de clave
  const broadcast = (type, data) => {
    const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const r of listeners) r.write(msg);
  };
  const queue = new Queue({ dataDir, onChange: (items) => broadcast('queue', queueView(items)) });
  const queueView = (items = queue.list()) =>
    items.map((it) => {
      if (it.pending) {
        const job = creator.status(it.jobId);
        return { ...it, title: it.pendingTitle, artist: '', cover: null, progress: job ? job.progress : 0, step: job?.step || '' };
      }
      const s = library.get(it.songId);
      return { ...it, title: s?.title || '¿?', artist: s?.artist || '', cover: s?.cover ? fileUrl(s.id, s.cover) : null };
    });
  // Revisar los pedidos que se están creando: cuando terminan, pasan a la cola de verdad
  setInterval(() => {
    let changed = false;
    for (const it of queue.list().filter((x) => x.pending)) {
      const job = creator.status(it.jobId);
      if (!job) { queue.remove(it.id); continue; }
      if (!job.done) { changed = true; continue; }
      if (job.songId) queue.resolve(it.id, job.songId);
      else {
        queue.remove(it.id);
        broadcast('aviso', { text: `No se pudo preparar "${it.pendingTitle}" (${job.needsLyrics ? 'no encontré la letra' : 'error'}). Prueben con otra versión.` });
      }
    }
    if (changed) broadcast('queue', queueView()); // para mostrar el avance
  }, 2000);

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
      const local = isLocal(req);

      // ---------- Lo que pueden usar los celulares (página de pedidos)
      if (url.pathname === '/pedir' || url.pathname === '/pedir/') {
        return sendFile(req, res, path.join(PUBLIC, 'pedir.html'), { noCache: true });
      }
      if (parts[0] === 'api' && parts[1] === 'public' && parts[2] === 'tema') return json(res, { theme: config.theme || 'neon' });
      if (parts[0] === 'api' && parts[1] === 'public' && parts[2] === 'songs') {
        return json(res, library.list().filter((s) => !s.dev).map((s) => ({ id: s.id, title: s.title, artist: s.artist, year: s.year, genre: s.genre, duet: s.duet, cover: s.cover ? fileUrl(s.id, s.cover) : null })));
      }
      if (parts[0] === 'api' && parts[1] === 'queue' && !parts[2]) {
        if (req.method === 'POST') {
          const body = JSON.parse((await readBody(req)) || '{}');
          if (!library.get(body.songId)) return notFound(res);
          if (!local && config.pedidosOff && !(config.duenoTokens || []).includes(req.headers['x-dueno'])) return json(res, { error: 'Ahora no se están recibiendo pedidos' });
          const item = queue.add(body);
          if (body.profileIds) { item.profileIds = body.profileIds.slice(0, 2); queue.save(); }
          // Si quiere cantar sin la voz original, separarla desde ya para que esté lista en su turno
          const s = library.get(item.songId);
          if (item.audioMode !== 'original' && !s.instrumental) stems.request(s.id, library.filePath(s.id, s.audio));
          return json(res, { ok: true, item, position: queue.list().indexOf(item) + 1 });
        }
        return json(res, queueView());
      }
      // Perfiles (también desde el celular)
      if (parts[0] === 'perfil-img' && parts[1]) {
        const p = profiles.imagePath(parts[1]);
        return p ? sendFile(req, res, p) : notFound(res);
      }
      if (parts[0] === 'api' && parts[1] === 'public' && parts[2] === 'perfiles') {
        try {
          if (req.method === 'GET') return json(res, profiles.list());
          const body = JSON.parse((await readBody(req)) || '{}');
          if (!parts[3]) { const p = await profiles.create(body); broadcast('perfiles', profiles.list()); return json(res, p); }
          if (parts[4] === 'foto') { const p = await profiles.setPhoto(parts[3], body.photo); broadcast('perfiles', profiles.list()); return json(res, p); }
        } catch (e) {
          return json(res, { error: e.message });
        }
        return notFound(res);
      }
      // Celular: buscar en YouTube y pedir una canción que no está (se crea sola y entra a la cola)
      if (parts[0] === 'api' && parts[1] === 'public' && parts[2] === 'youtube' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
        try {
          return json(res, { results: (await creator.searchYoutube(String(body.q || '').slice(0, 120))).slice(0, 6) });
        } catch (e) {
          return json(res, { results: [], error: 'No se pudo buscar' });
        }
      }
      if (parts[0] === 'api' && parts[1] === 'public' && parts[2] === 'crear' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}');
          if (!local && config.pedidosOff && !(config.duenoTokens || []).includes(req.headers['x-dueno'])) return json(res, { error: 'Ahora no se están recibiendo pedidos' });
        if (!/^https:\/\/(www\.)?(youtube\.com|youtu\.be)\//.test(String(body.url || ''))) return json(res, { error: 'Link inválido' });
        if (queue.list().filter((x) => x.pending).length >= 5) return json(res, { error: 'Hay muchas canciones preparándose, espera un poco' });
        try {
          const job = creator.start({ youtube: body.url, auto: true, mode: 'auto', songsDir: config.songsDir, lyrics: String(body.lyrics || '').slice(0, 20000) });
          const item = queue.addPending({ title: body.title, singers: body.singers, requestedBy: body.requestedBy, audioMode: body.audioMode, jobId: job.id });
          if (body.profileIds) { item.profileIds = body.profileIds.slice(0, 2); queue.save(); }
          return json(res, { ok: true, item, position: queue.list().indexOf(item) + 1 });
        } catch (e) {
          return json(res, { error: e.message });
        }
      }
      // ---------- Dueño: con la clave, el celular controla el karaoke
      if (parts[0] === 'api' && parts[1] === 'dueno') {
        if (req.method !== 'POST') return notFound(res);
        const body = JSON.parse((await readBody(req)) || '{}');
        const ip = req.socket.remoteAddress || '';
        if (parts[2] === 'login') {
          const f = duenoFallos.get(ip) || { n: 0, hasta: 0 };
          if (f.hasta > Date.now()) return json(res, { error: `Demasiados intentos, espera ${Math.ceil((f.hasta - Date.now()) / 60000)} min` });
          if (!config.duenoPin) return json(res, { error: 'Primero pon una clave de dueño en la Configuración del karaoke' });
          if (String(body.pin || '') !== String(config.duenoPin)) {
            f.n++; if (f.n >= 5) { f.n = 0; f.hasta = Date.now() + 5 * 60000; }
            duenoFallos.set(ip, f);
            return json(res, { error: 'Clave incorrecta' });
          }
          duenoFallos.delete(ip);
          const token = crypto.randomBytes(16).toString('hex');
          config.duenoTokens = [...(config.duenoTokens || []), token].slice(-10);
          saveConfig();
          return json(res, { ok: true, token });
        }
        const tok = req.headers['x-dueno'];
        if (!tok || !(config.duenoTokens || []).includes(tok)) return json(res, { error: 'clave', relogin: true });
        if (parts[2] === 'estado') return json(res, { ok: true, pedidosOff: !!config.pedidosOff, musicVol: config.musicVol ?? 0.9, queue: queueView() });
        if (parts[2] === 'tecla') {
          const key = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', 'Escape'].includes(body.key) ? body.key : null;
          if (key) broadcast('control', { key });
          return json(res, { ok: true });
        }
        if (parts[2] === 'accion') {
          const a = ['pausa', 'seguir', 'saltar', 'menu', 'volumen'].includes(body.a) ? body.a : null;
          if (a === 'volumen') { config.musicVol = Math.max(0, Math.min(1, +body.v || 0)); saveConfig(); }
          if (a) broadcast('control', { a, v: config.musicVol });
          return json(res, { ok: true });
        }
        if (parts[2] === 'pedidos') { config.pedidosOff = !body.on; saveConfig(); return json(res, { ok: true, pedidosOff: config.pedidosOff }); }
        if (parts[2] === 'cola') {
          if (body.borrar) queue.remove(body.borrar);
          if (body.mover) queue.move(body.mover, +body.d || 0);
          return json(res, queueView());
        }
        return notFound(res);
      }
      if (parts[0] === 'api' && parts[1] === 'events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        res.write(`event: queue\ndata: ${JSON.stringify(queueView())}\n\n`);
        listeners.add(res);
        const ping = setInterval(() => res.write(': ping\n\n'), 25000);
        req.on('close', () => { clearInterval(ping); listeners.delete(res); });
        return;
      }
      if (!local) {
        // Desde otros aparatos solo se permiten portadas y los archivos de la página de pedidos
        const s = parts[0] === 'file' && library.get(parts[1]);
        const isCover = s && parts[2] === s.cover;
        const isPage = ['css/pedir.css', 'js/pedir.js', 'css/fonts.css', 'css/themes.css'].includes(parts.join('/')) || /^fonts\/[\w-]+\.woff2$/.test(parts.join('/'));
        if (!isCover && !isPage) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end('Solo disponible en el PC del karaoke');
        }
      }

      if (parts[0] === 'api') {
        // ---------- Cola (desde el juego)
        if (parts[1] === 'queue' && parts[2]) {
          if (req.method === 'DELETE') { queue.remove(parts[2]); return json(res, queueView()); }
          if (parts[3] === 'move') { queue.move(parts[2], +url.searchParams.get('d') || 0); return json(res, queueView()); }
          if (parts[3] === 'take') { return json(res, queue.take(parts[2])); }
        }
        // ---------- Dirección para conectarse desde el celular + QR
        if (parts[1] === 'lan') {
          const ip = lanAddress();
          const link = ip ? `http://${ip}:${port}/pedir` : null;
          const qr = link ? await QRCode.toString(link, { type: 'svg', margin: 1, color: { dark: '#000', light: '#fff' } }) : null;
          return json(res, { url: link, qr });
        }
        // ---------- Perfiles (solo PC)
        if (parts[1] === 'perfiles' && parts[2]) {
          if (req.method === 'DELETE') profiles.remove(parts[2]);
          else if (parts[3] === 'nombre') profiles.rename(parts[2], JSON.parse((await readBody(req)) || '{}').name);
          broadcast('perfiles', profiles.list());
          return json(res, profiles.list());
        }
        // ---------- Récords
        if (parts[1] === 'records') {
          const list = (id) => records[id] || [];
          if (req.method === 'POST') {
            const body = JSON.parse((await readBody(req)) || '{}');
            if (!library.get(body.songId)) return notFound(res);
            const prevBest = list(body.songId)[0]?.score || 0;
            const date = new Date().toISOString().slice(0, 10);
            const entries = (body.results || []).filter((r) => r.score > 0).map((r) => ({ name: String(r.name).slice(0, 30), profileId: r.profileId || profiles.byName(r.name)?.id || null, score: Math.round(r.score), difficulty: r.difficulty || '', date }));
            records[body.songId] = [...list(body.songId), ...entries].sort((a, b) => b.score - a.score).slice(0, 10);
            fs.writeFileSync(recordsFile, JSON.stringify(records, null, 1));
            const newRecord = entries.filter((e) => e.score > prevBest && e.score === records[body.songId][0].score).map((e) => e.name);
            return json(res, { top: withImages(records[body.songId]), newRecord, prevBest });
          }
          return json(res, { top: withImages(list(parts[2])) });
        }
        // ---------- Crear canciones
        if (parts[1] === 'crear') {
          if (parts[2] === 'estado') return json(res, { available: creator.available(), songsDir: config.songsDir });
          if (parts[2] === 'letra') {
            const body = JSON.parse((await readBody(req)) || '{}');
            try {
              const dur = body.source && fs.existsSync(body.source) ? await mediaDuration(videos.ffprobe, body.source) : null;
              return json(res, { duration: dur, results: await searchLyrics(body.artist, body.title, dur) });
            } catch (e) {
              return json(res, { results: [], error: 'No se pudo buscar la letra (¿hay internet?)' });
            }
          }
          if (parts[2] === 'rehacer' && req.method === 'POST') {
            const body = JSON.parse((await readBody(req)) || '{}');
            const s = library.get(body.songId);
            if (!s) return notFound(res);
            const text = decodeSongBytes(await fs.promises.readFile(path.join(s.dir, s.txt)));
            const job = creator.rebuild(s, text, stems.dir);
            return json(res, job);
          }
          if (parts[2] === 'youtube') {
            const body = JSON.parse((await readBody(req)) || '{}');
            try {
              return json(res, { results: await creator.searchYoutube(String(body.q || '')) });
            } catch (e) {
              return json(res, { results: [], error: 'No se pudo buscar en YouTube: ' + e.message });
            }
          }
          if (parts[2] && req.method === 'GET') {
            const job = creator.status(parts[2]);
            return job ? json(res, job) : notFound(res);
          }
          if (!parts[2] && req.method === 'POST') {
            const body = JSON.parse((await readBody(req)) || '{}');
            try {
              return json(res, creator.start({ ...body, songsDir: config.songsDir }));
            } catch (e) {
              return json(res, { error: e.message });
            }
          }
        }
        // ---------- DJ
        if (parts[1] === 'dj') {
          if (parts[2] === 'status') return json(res, { available: dj.available(), voices: dj.voices() });
          // pronunciaciones: cómo debe decir ciertas palabras (Paramore -> Páramor)
          if (parts[2] === 'pronunciacion') {
            if (req.method === 'GET') return json(res, getPronunciations());
            return json(res, setPronunciations(JSON.parse((await readBody(req)) || '[]')));
          }
          const body = JSON.parse((await readBody(req)) || '{}');
          let text = body.text;
          if (parts[2] === 'intro') {
            const s = library.get(body.songId);
            if (!s) return notFound(res);
            text = introLine({ songId: s.id, singers: body.singers || [], title: s.title, artist: s.artist, genre: s.genre, year: s.year, requestedBy: body.requestedBy, history: dj.history });
          } else if (parts[2] === 'transicion') {
            // una sola intervención entre canciones (la cola automática)
            const s = library.get(body.songId);
            if (s && body.results?.length) {
              const best = [...body.results].sort((a, b) => b.score - a.score)[0];
              dj.history.push({ songId: s.id, title: s.title, singers: body.results.map((r) => r.name), best: best.score, bestName: best.name, bucket: genreBucket(s.genre, s.title, s.artist) });
            }
            let next = null;
            if (body.next) {
              const ns = library.get(body.next.songId);
              if (ns) {
                let difficulty = null;
                try { difficulty = songDifficulty(parseSong(decodeSongBytes(await fs.promises.readFile(path.join(ns.dir, ns.txt))))); } catch {}
                next = { song: ns, singers: body.next.singers || [], requestedBy: body.next.requestedBy, difficulty };
              }
            }
            const sung = new Set(dj.history.map((h) => h.songId));
            const pool = library.list().filter((x) => !x.dev && !sung.has(x.id) && !/\(autom|\(creada|\(2\)/i.test(x.title));
            const suggestions = pool.sort(() => Math.random() - 0.5).slice(0, 2);
            const t = transitionLine({ results: body.results, next, afterNext: body.afterNext, queueLeft: body.queueLeft || 0, history: dj.history, newRecord: body.newRecord, suggestions });
            text = t.text;
            res.showQr = t.showQr;
          } else if (parts[2] === 'outro') {
            text = outroLine(body.results);
            // memoria de la sesión (para enlazar, notar repeticiones y cambios de estilo)
            const s = library.get(body.songId);
            if (s && body.results?.length) {
              const best = [...body.results].sort((a, b) => b.score - a.score)[0];
              dj.history.push({ songId: s.id, title: s.title, singers: body.results.map((r) => r.name), best: best.score, bestName: best.name, bucket: genreBucket(s.genre, s.title, s.artist) });
              if (dj.history.length > 50) dj.history.shift();
            }
          }
          if (!text) return json(res, { text: '' });
          text = segunHora(text);
          try {
            const file = await dj.say(text, body.voice || config.djVoice);
            return json(res, { text, url: '/dj/' + file, showQr: !!res.showQr });
          } catch (e) {
            return json(res, { text, error: e.message });
          }
        }
        // GET /api/songs
        if (parts[1] === 'songs' && req.method === 'GET') {
          return json(res, { songsDir: library.dir, songs: library.list() });
        }
        // POST /api/rescan
        if (parts[1] === 'rescan' && req.method === 'POST') {
          await library.scan(config.songsDir);
          return json(res, { songsDir: library.dir, songs: library.list() });
        }
        // GET /api/song/:id  -> texto de la canción ya decodificado
        if (parts[1] === 'song' && parts[2] && !parts[3]) {
          const s = library.get(parts[2]);
          if (!s) return notFound(res);
          const text = decodeSongBytes(await fs.promises.readFile(path.join(s.dir, s.txt)));
          const { dir, ...pub } = s;
          return json(res, { ...pub, text });
        }
        // POST /api/song/:id/save -> guardar cambios del editor (con respaldo del original)
        if (parts[1] === 'song' && parts[3] === 'save' && req.method === 'POST') {
          const s = library.get(parts[2]);
          if (!s) return notFound(res);
          const body = JSON.parse((await readBody(req)) || '{}');
          if (typeof body.text !== 'string' || !/^\s*#/.test(body.text) || !/\nE\s*$/.test(body.text)) return json(res, { error: 'Contenido inválido' });
          const file = path.join(s.dir, s.txt);
          const backup = file.replace(/\.txt$/i, '') + ' (respaldo original).txt.bak';
          if (!fs.existsSync(backup)) await fs.promises.copyFile(file, backup);
          await fs.promises.writeFile(file + '.tmp', '\uFEFF' + body.text, 'utf8');
          await fs.promises.rename(file + '.tmp', file);
          await library.refresh(s.id);
          return json(res, { ok: true, backup: path.basename(backup) });
        }
        // GET /api/song/:id/alertas -> líneas que el generador marcó para revisar
        if (parts[1] === 'song' && parts[3] === 'alertas') {
          const s = library.get(parts[2]);
          if (!s) return notFound(res);
          try { return json(res, JSON.parse(await fs.promises.readFile(path.join(s.dir, s.txt.replace(/\.txt$/i, '') + '.alertas.json'), 'utf8'))); } catch { return json(res, []); }
        }
        // GET /api/song/:id/transcripciones -> lo que se oye según cada método de transcripción ({nombre: [{w,a,b,p}]})
        if (parts[1] === 'song' && parts[3] === 'transcripciones') {
          const s = library.get(parts[2]);
          if (!s) return notFound(res);
          try { return json(res, JSON.parse(await fs.promises.readFile(path.join(s.dir, s.txt.replace(/\.txt$/i, '') + '.transcripciones.json'), 'utf8'))); } catch { return json(res, {}); }
        }
        // GET/POST /api/song/:id/ocultas -> lo que las reglas del generador sacaron de la letra (invisible)
        if (parts[1] === 'song' && parts[3] === 'ocultas') {
          const s = library.get(parts[2]);
          if (!s) return notFound(res);
          const file = path.join(s.dir, s.txt.replace(/\.txt$/i, '') + '.ocultas.json');
          if (req.method === 'POST') {
            const body = JSON.parse((await readBody(req)) || '{}');
            if (!Array.isArray(body.ocultas)) return json(res, { error: 'Contenido inválido' });
            if (body.ocultas.length) await fs.promises.writeFile(file, JSON.stringify(body.ocultas, null, 1), 'utf8');
            else await fs.promises.rm(file, { force: true });
            return json(res, { ok: true });
          }
          try { return json(res, JSON.parse(await fs.promises.readFile(file, 'utf8'))); } catch { return json(res, []); }
        }
        // GET /api/song/:id/video -> estado del video (convierte si hace falta)
        if (parts[1] === 'song' && parts[3] === 'video') {
          const s = library.get(parts[2]);
          if (!s) return notFound(res);
          const src = s.video ? library.filePath(s.id, s.video) : null;
          const st = await videos.status(s.id, src);
          if (st.status === 'ready') {
            st.url = st.source === 'converted' ? `/converted/${s.id}.mp4` : fileUrl(s.id, s.video);
          }
          return json(res, st);
        }
        // GET/POST /api/song/:id/stems -> pista sin voz (consultar / pedir que se genere)
        if (parts[1] === 'song' && parts[3] === 'stems') {
          const s = library.get(parts[2]);
          if (!s) return notFound(res);
          // La canción ya trae sus propias pistas (#INSTRUMENTAL / #VOCALS)
          if (s.instrumental) {
            return json(res, { status: 'ready', instrumental: fileUrl(s.id, s.instrumental), vocals: s.vocals ? fileUrl(s.id, s.vocals) : null });
          }
          const st = req.method === 'POST' ? stems.request(s.id, library.filePath(s.id, s.audio)) : stems.status(s.id);
          if (st.status === 'ready') {
            st.instrumental = `/stems/${s.id}/instrumental.mp3`;
            st.vocals = `/stems/${s.id}/voz.mp3`;
          }
          return json(res, st);
        }
        // GET/POST /api/config
        if (parts[1] === 'config') {
          if (req.method === 'POST') {
            const body = JSON.parse((await readBody(req)) || '{}');
            const dirChanged = body.songsDir && body.songsDir !== config.songsDir;
            config = { ...config, ...body };
            saveConfig();
            if (dirChanged) await library.scan(config.songsDir);
          }
          return json(res, config);
        }
        return notFound(res);
      }

      // /file/:id/:nombre -> archivos de la canción (audio, video, portada)
      if (parts[0] === 'file' && parts.length === 3) {
        const p = library.filePath(parts[1], parts[2]);
        return p ? sendFile(req, res, p) : notFound(res);
      }
      // /stems/:id/(instrumental|voz).mp3 -> pistas separadas
      if (parts[0] === 'stems' && parts.length === 3 && /^[0-9a-f]+$/.test(parts[1]) && /^(instrumental|voz)\.mp3$/.test(parts[2])) {
        const p = path.join(stems.dir, parts[1], parts[2]);
        return fs.existsSync(p) ? sendFile(req, res, p) : notFound(res);
      }
      // /dj/<archivo>.wav -> frases del DJ
      if (parts[0] === 'dj' && parts.length === 2 && /^[0-9a-f]+\.wav$/.test(parts[1])) {
        const p = path.join(dj.cacheDir, parts[1]);
        return fs.existsSync(p) ? sendFile(req, res, p) : notFound(res);
      }
      // /converted/:id.mp4 -> videos convertidos
      if (parts[0] === 'converted' && parts.length === 2 && /^[0-9a-f]+\.mp4$/.test(parts[1])) {
        const p = path.join(videos.cacheDir, parts[1]);
        return fs.existsSync(p) ? sendFile(req, res, p) : notFound(res);
      }

      // Interfaz del juego
      let rel = parts.length ? parts.join('/') : 'index.html';
      const p = path.resolve(PUBLIC, rel);
      if (!p.startsWith(PUBLIC) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) return notFound(res);
      return sendFile(req, res, p, { noCache: true });
    } catch (e) {
      console.error(e);
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Error: ' + e.message);
    }
  });

  // Puerto fijo (para que el QR no cambie) y abierto a la red de la casa para los celulares.
  let port = config.port || 5150;
  await new Promise((resolve) => {
    server.once('error', () => server.listen(0, '0.0.0.0', resolve)); // ocupado: cualquiera libre
    server.listen(port, '0.0.0.0', resolve);
  });
  port = server.address().port;
  return { port, url: `http://127.0.0.1:${port}/`, getConfig: () => config, close: () => { dj.stop(); server.close(); } };
}

function isLocal(req) {
  const a = req.socket.remoteAddress || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

/** IP de este PC en la red de la casa (Wi-Fi o cable). */
function lanAddress() {
  const all = Object.entries(os.networkInterfaces()).flatMap(([name, list]) => (list || []).map((x) => ({ ...x, name })));
  const v4 = all.filter((x) => x.family === 'IPv4' && !x.internal && !/^169\.254\./.test(x.address));
  const score = (x) => (/^192\.168\./.test(x.address) ? 3 : /^10\./.test(x.address) ? 2 : /^172\./.test(x.address) ? 1 : 0) - (/vEthernet|VirtualBox|VMware|WSL|Hyper-V/i.test(x.name) ? 5 : 0);
  v4.sort((a, b) => score(b) - score(a));
  return v4[0]?.address || null;
}

export function fileUrl(id, name) {
  return `/file/${id}/${encodeURIComponent(name)}`;
}

function json(res, data) {
  res.writeHead(200, { 'content-type': MIME['.json'], 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

function notFound(res) {
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('No encontrado');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => resolve(b));
    req.on('error', reject);
  });
}

/** Envía un archivo, con soporte para pedir pedazos (necesario para adelantar video/audio). */
function sendFile(req, res, file, { noCache = false } = {}) {
  const stat = fs.statSync(file);
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const headers = {
    'content-type': type,
    'accept-ranges': 'bytes',
    'cache-control': noCache ? 'no-store' : 'max-age=3600',
  };
  const range = req.headers.range && req.headers.range.match(/bytes=(\d*)-(\d*)/);
  if (range) {
    let start = range[1] ? parseInt(range[1], 10) : 0;
    let end = range[2] ? parseInt(range[2], 10) : stat.size - 1;
    if (!range[1] && range[2]) {
      start = stat.size - parseInt(range[2], 10);
      end = stat.size - 1;
    }
    if (start >= stat.size || start > end) {
      res.writeHead(416, { 'content-range': `bytes */${stat.size}` });
      return res.end();
    }
    end = Math.min(end, stat.size - 1);
    res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${stat.size}`, 'content-length': end - start + 1 });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file, { start, end }).pipe(res);
  } else {
    res.writeHead(200, { ...headers, 'content-length': stat.size });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  }
}
