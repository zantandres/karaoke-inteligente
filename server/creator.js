// Crear canciones: a partir de un video/audio y la letra, arma la carpeta completa de la canción.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VIDEO_EXT = /\.(mp4|m4v|webm|mkv|avi|mov|flv|wmv|mpg|mpeg)$/i;

export class Creator {
  constructor({ appDir, dataDir, ffmpeg, ffprobe, onDone }) {
    this.downloads = path.join(dataDir, 'descargas');
    fs.mkdirSync(this.downloads, { recursive: true });
    const py = path.join(appDir, 'Herramientas', 'py', 'Scripts', 'python.exe');
    this.python = fs.existsSync(py) ? py : null;
    this.ffmpeg = ffmpeg;
    this.ffprobe = ffprobe;
    this.onDone = onDone;
    this.jobs = new Map();
    this.chain = Promise.resolve(); // se crean de a una (la tarjeta gráfica no da para varias a la vez)
  }

  available() {
    return !!(this.python && this.ffmpeg);
  }

  status(id) {
    return this.jobs.get(id) || null;
  }

  /**
   * Empieza a crear una canción. Devuelve el trabajo para seguir su avance.
   * auto: identifica la canción, busca letra y carátula solo. youtube: link para descargar primero.
   */
  start(o) {
    if (!this.available()) throw new Error('Faltan herramientas para crear canciones');
    if (!o.youtube && (!o.source || !fs.existsSync(o.source))) throw new Error('No encontré el archivo elegido');
    if (!o.auto && cleanLyrics(o.lyrics).length < 2) throw new Error('Falta la letra (al menos un par de líneas)');
    const id = crypto.randomBytes(4).toString('hex');
    const job = { id, step: 'Preparando', progress: 0, done: false, error: null, folder: null, info: {} };
    this.jobs.set(id, job);
    job.step = 'En espera';
    this.chain = this.chain.then(() =>
      this.#pipeline(job, o).catch((e) => {
        job.error = e.message;
        job.done = true;
      }),
    );
    return job;
  }

  async #pipeline(job, o) {
    const set = (step, progress) => Object.assign(job, { step, progress });
    let source = o.source;
    let hint = { title: o.title || '', artist: o.artist || '' };
    // 1. Descargar de YouTube
    if (o.youtube) {
      set('Descargando de YouTube', 0.01);
      const dl = await this.download(o.youtube, (pct) => set('Descargando de YouTube', 0.01 + 0.09 * pct));
      source = dl.file;
      hint = { title: dl.track || dl.title, artist: dl.artist || '', raw: dl.title, channel: dl.channel, thumb: dl.thumb, year: dl.year };
      if (!o.title) Object.assign(job.info, guessTitle(dl.title, dl.channel));
    }
    job.info.source = source;
    const dur = await duration(this.ffprobe, source);
    let artist = o.artist, title = o.title, year = o.year || '', genre = o.genre || '', cover = o.cover || null;
    // ¿La letra dice quién canta cada parte? Entonces se arma a dúo (solo en ese caso)
    const duet = parseDuetLyrics(o.lyrics);
    let lines = duet ? duet.lines.map((x) => x.text) : cleanLyrics(cleanGenius(o.lyrics));
    let raw = duet ? '' : cleanGenius(o.lyrics); // la letra tal cual (con paréntesis) para el generador 2
    let lrc = o.lrc || null;
    let candidates = null;
    const userLyrics = cleanLyrics(o.lyrics || '').length >= 2;
    if (o.auto) {
      // 2. Identificar la canción (nombre oficial, año, género, carátula)
      set('Identificando la canción', 0.1);
      const q = hint.artist ? `${hint.artist} ${hint.title}` : (hint.raw || `${o.artist || ''} ${o.title || ''}`);
      const found = await identify(q, dur).catch(() => null);
      const guess = guessTitle(hint.raw || `${o.artist} - ${o.title}`, hint.channel);
      artist = found?.artist || o.artist || hint.artist || guess.artist || 'Desconocido';
      title = found?.title || o.title || guess.title || 'Sin título';
      // sin coincidencia en el catálogo: datos del propio video (año de publicación, miniatura como carátula)
      year = found?.year || year || hint.year || '';
      genre = found ? found.genre || genre : genre;
      cover = found?.cover || cover || hint.thumb || null;
      Object.assign(job.info, { artist, title, year, genre, cover });
      // 3. Letra de la misma versión (misma duración)
      if (lines.length >= 2 && !lrc) {
        // la letra la dio la persona (p. ej. de Genius, para duetos): la de internet solo sirve de guía de tiempos
        const res = await searchLyrics(artist, title, dur).catch(() => []);
        lrc = (res.find((x) => x.match && x.synced) || {}).synced || null;
      }
      if (lines.length < 2) {
        set('Buscando la letra', 0.11);
        const res = await searchLyrics(artist, title, dur).catch(() => []);
        const best = res.find((x) => x.match) || null;
        job.info.candidates = res;
        job.info.duration = dur;
        if (o.prepareOnly) {
          // Solo preparar: descargar + identificar + proponer letra, y que la persona revise
          job.prepared = true;
          job.info.lyrics = best?.lyrics || res[0]?.lyrics || '';
          job.info.synced = best?.synced || res[0]?.synced || null;
          job.done = true;
          set('Listo para revisar', 0.12);
          return;
        }
        if (!best) {
          // Sin letra segura: se detiene y la pide (el archivo ya quedó descargado)
          job.needsLyrics = true;
          job.info.candidates = res;
          job.done = true;
          set('Falta la letra', 0.12);
          return;
        }
        lines = cleanLyrics(best.lyrics);
        raw = best.lyrics;
        job.info.lyrics = best.lyrics;
        lrc = best.synced;
        candidates = res.filter((x) => x.match);
      }
    }
    await this.#run(job, { source, artist, title, lines, raw, lrc, duet, candidates, userLyrics, mode: o.mode || 'auto', songsDir: o.songsDir, cover, year, genre });
    // la descarga ya se copió a la carpeta de la canción
    if (source.startsWith(this.downloads)) fs.rmSync(source, { force: true });
  }

  /**
   * Rehacer una canción generada con todo lo aprendido: carátula/año/género si faltan, letra verificada con lo que
   * se canta, guía de tiempos, reglas nuevas; mantiene el dueto. Respalda la versión anterior.
   * song: { dir, txt, audio, video, cover, vocals, artist, title, id }, text: contenido actual, stemsDir: Datos/pistas
   */
  rebuild(song, text, stemsDir) {
    const id = crypto.randomBytes(4).toString('hex');
    const job = { id, step: 'En espera', progress: 0, done: false, error: null, folder: song.dir, info: { title: song.title } };
    this.jobs.set(id, job);
    this.chain = this.chain.then(() => this.#rebuild(job, song, text, stemsDir).catch((e) => { job.error = e.message; job.done = true; }));
    return job;
  }

  async #rebuild(job, song, text, stemsDir) {
    const set = (step, progress) => Object.assign(job, { step, progress });
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rehacer-'));
    try {
      const audio = path.join(song.dir, song.audio);
      const dur = await duration(this.ffprobe, audio);
      const heads = new Map();
      for (const l of text.split(/\r?\n/)) {
        const m = l.match(/^#([^:]+):(.*)$/);
        if (m) heads.set(m[1].toUpperCase(), m[2].trim());
      }
      // 1. Datos de la canción (solo se completa lo que falta; la carátula se cambia si hay oficial)
      set('Identificando la canción', 0.05);
      const found = await identify(`${song.artist} ${song.title}`, dur).catch(() => null);
      const year = heads.get('YEAR') || found?.year || '';
      const genre = heads.get('GENRE') || found?.genre || '';
      let cover = heads.get('COVER') || '';
      if (found?.cover) {
        try {
          const r = await fetch(found.cover);
          if (r.ok) {
            cover = `${path.basename(song.txt, '.txt')}.jpg`;
            fs.writeFileSync(path.join(song.dir, cover), Buffer.from(await r.arrayBuffer()));
            job.info.cover = 'oficial';
          }
        } catch {}
      }
      // 2. La voz separada (de la carpeta o de Datos/pistas; si no hay, se separa)
      let voz = song.vocals ? path.join(song.dir, song.vocals) : path.join(stemsDir, song.id, 'voz.mp3');
      if (!fs.existsSync(voz)) {
        set('Separando la voz de la música', 0.1);
        const wav = path.join(work, 'cancion.wav');
        await run(this.ffmpeg, ['-y', '-v', 'error', '-i', audio, '-vn', '-ac', '2', '-c:a', 'pcm_s16le', wav]);
        await run(this.python, ['-m', 'demucs', '--two-stems', 'vocals', '-n', 'htdemucs', '-o', work, wav]);
        voz = path.join(work, 'htdemucs', 'cancion', 'vocals.wav');
      }
      // 3. Qué se canta
      set('Escuchando qué se canta', 0.3);
      const asrFile = path.join(work, 'transcripcion.json');
      await run(this.python, [path.join(HERE, 'generador', 'transcribir.py'), voz, asrFile]).catch(() => {});
      let asrText = '';
      try { asrText = JSON.parse(fs.readFileSync(asrFile, 'utf8')).map((x) => x.text).join(' '); } catch {}
      // 4. Letra: la actual (con su dueto, si tiene) o la de internet que más calce con lo que se canta
      const current = currentLines(text);
      set('Buscando la letra', 0.4);
      const online = (await searchLyrics(song.artist, song.title, dur).catch(() => [])).filter((x) => x.match);
      const cands = [{ lyrics: current.lines.join('\n'), synced: null, album: '(la actual)', current: true }, ...online];
      const best = asrText ? pickLyricsByTranscript(cands, asrText) : cands[0];
      const useCurrent = !best || best.current || current.duet; // un dueto se mantiene con su letra marcada
      const lines = useCurrent ? current.lines : cleanLyrics(best.lyrics);
      const lrc = (useCurrent ? online.find((x) => x.synced)?.synced : best.synced) || null;
      job.info.lyrics = useCurrent ? 'se mantuvo la actual' : `de internet (${best.album || ''}, coincide ${Math.round(best.score * 100)} %)`;
      // 5. Generar
      set('Ubicando la letra y las notas', 0.5);
      const letra = path.join(work, 'letra.txt');
      fs.writeFileSync(letra, lines.join('\n'), 'utf8');
      const extra = [];
      if (lrc) { fs.writeFileSync(path.join(work, 'letra.lrc'), lrc, 'utf8'); extra.push('--lrc', path.join(work, 'letra.lrc')); }
      if (fs.existsSync(asrFile)) extra.push('--asr', asrFile);
      if (current.duet) {
        fs.writeFileSync(path.join(work, 'voces.json'), JSON.stringify({ names: current.names, voices: current.voices }), 'utf8');
        extra.push('--voces', path.join(work, 'voces.json'), '--refinar-duo');
      }
      const out = path.join(work, 'nuevo.txt');
      let report = '';
      await run(this.python, [path.join(HERE, 'generador', 'generar.py'),
        '--audio', audio, '--voz', voz, '--letra', letra, '--salida', out,
        '--titulo', heads.get('TITLE') || song.title, '--artista', heads.get('ARTIST') || song.artist,
        '--mp3', song.audio, '--video', heads.get('VIDEO') || '', '--portada', cover,
        '--instrumental', heads.get('INSTRUMENTAL') || '', '--vocals', heads.get('VOCALS') || '',
        '--anio', String(year), '--genero', genre, ...extra], (s) => { report += s; }, (l) => { if (l.startsWith('{')) report += l; });
      // conservar encabezados que el generador no maneja (desfase de video, vista previa, etc.)
      let nuevo = fs.readFileSync(out, 'utf8').replace(/^\uFEFF/, '');
      const keep = ['VIDEOGAP', 'PREVIEWSTART', 'START', 'END', 'EDITION', 'LANGUAGE', 'BACKGROUND'];
      const add = keep.filter((k) => heads.has(k) && !new RegExp(`^#${k}:`, 'm').test(nuevo)).map((k) => `#${k}:${heads.get(k)}`);
      if (add.length) nuevo = nuevo.replace(/^(#BPM:)/m, add.join('\n') + '\n$1');
      const file = path.join(song.dir, song.txt);
      const backup = file.replace(/\.txt$/i, '') + ' (antes de rehacer).txt.bak';
      if (!fs.existsSync(backup)) fs.copyFileSync(file, backup); // siempre guarda la versión ORIGINAL
      fs.writeFileSync(file, '\uFEFF' + nuevo, 'utf8');
      const m = report.match(/"eliminadas": (\[[^\]]*\])/);
      job.info.eliminadas = m ? JSON.parse(m[1]) : [];
      const r = report.match(/"duo_refinado": (\d+)/);
      if (r) job.info.duoRefinado = +r[1];
      set('Listo', 1);
      job.done = true;
      job.songId = song.id;
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  /** Buscar en YouTube: devuelve los primeros resultados (o el video del link pegado). */
  async searchYoutube(q) {
    const isUrl = /^https?:\/\//i.test(q.trim());
    const args = isUrl ? ['-J', '--skip-download', '--no-playlist', q.trim()] : ['-J', '--flat-playlist', `ytsearch8:${q}`];
    const out = await capture(this.python, ['-m', 'yt_dlp', ...ytArgs(), ...args]);
    const d = JSON.parse(out.slice(out.indexOf('{')));
    const list = isUrl ? [d] : d.entries || [];
    return list.map((e) => ({
      id: e.id,
      url: e.webpage_url || e.url || `https://www.youtube.com/watch?v=${e.id}`,
      title: e.title,
      channel: e.channel || e.uploader || '',
      duration: e.duration || null,
      thumb: `https://i.ytimg.com/vi/${e.id}/mqdefault.jpg`,
    }));
  }

  /** Descargar un video (MP4 compatible, hasta 720p) a Datos/descargas. */
  async download(url, onProgress) {
    const ff = this.ffmpeg ? path.dirname(this.ffmpeg) : null;
    const args = ['-m', 'yt_dlp', ...ytArgs(), '-f', 'bv*[vcodec^=avc1][height<=720]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b', '--merge-output-format', 'mp4',
      '--newline', '--no-playlist', '-o', path.join(this.downloads, '%(id)s.%(ext)s'), '--print-json', '--no-simulate'];
    if (ff) args.push('--ffmpeg-location', ff);
    args.push(url);
    let info = null;
    let part = 0, lastPct = 0;
    await run(this.python, args, null, (line) => {
      if (line.startsWith('{')) {
        try { info = JSON.parse(line); } catch {}
        return;
      }
      const m = line.match(/^\[download\]\s+([\d.]+)%/);
      if (m) {
        const pct = +m[1] / 100;
        if (pct < lastPct - 0.5) part++; // empezó el segundo archivo (audio)
        lastPct = pct;
        onProgress?.(Math.min(1, part === 0 ? pct * 0.85 : 0.85 + pct * 0.15));
      }
    });
    if (!info) throw new Error('No se pudo descargar el video');
    const file = path.join(this.downloads, `${info.id}.mp4`);
    if (!fs.existsSync(file)) throw new Error('La descarga no dejó el archivo esperado');
    return {
      file, title: info.title, channel: info.channel || info.uploader, track: info.track, artist: info.artist || info.creator, duration: info.duration,
      thumb: info.id ? `https://i.ytimg.com/vi/${info.id}/maxresdefault.jpg` : null,
      year: info.upload_date ? String(info.upload_date).slice(0, 4) : '',
    };
  }

  async #run(job, o) {
    const set = (step, progress) => Object.assign(job, { step, progress });
    // 1. Carpeta de la canción
    const base = safeName(`${o.artist} - ${o.title}`);
    let folder = path.join(o.songsDir, base);
    for (let n = 2; fs.existsSync(folder); n++) folder = path.join(o.songsDir, `${base} (${n})`);
    fs.mkdirSync(folder, { recursive: true });
    job.folder = folder;
    const isVideo = VIDEO_EXT.test(o.source);
    const names = {
      mp3: `${base}.mp3`,
      video: isVideo ? `${base}${path.extname(o.source).toLowerCase()}` : '',
      cover: `${base}.jpg`,
      inst: `${base} [INSTR].mp3`,
      voc: `${base} [VOC].mp3`,
      txt: `${base}.txt`,
    };
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'crear-'));
    try {
      // 2. Audio (y copia del video)
      set('Sacando el audio', 0.03);
      const wav = path.join(work, 'cancion.wav');
      await run(this.ffmpeg, ['-y', '-v', 'error', '-i', o.source, '-vn', '-ac', '2', '-ar', '44100', '-c:a', 'pcm_s16le', wav]);
      await run(this.ffmpeg, ['-y', '-v', 'error', '-i', wav, '-c:a', 'libmp3lame', '-b:a', '256k', path.join(folder, names.mp3)]);
      if (isVideo) {
        set('Copiando el video', 0.08);
        await fs.promises.copyFile(o.source, path.join(folder, names.video));
        // Portada: un cuadro del video (si no hay carátula oficial)
        const dur = await duration(this.ffprobe, o.source);
        if (!o.cover) await run(this.ffmpeg, ['-y', '-v', 'error', '-ss', String(Math.max(1, dur * 0.3)), '-i', o.source, '-frames:v', '1', '-vf', "scale='min(800,iw)':-2", path.join(folder, names.cover)]).catch(() => {});
      } else if (!o.cover) {
        // Audio con carátula incrustada (si trae)
        await run(this.ffmpeg, ['-y', '-v', 'error', '-i', o.source, '-an', '-frames:v', '1', path.join(folder, names.cover)]).catch(() => {});
      }

      if (o.cover) {
        set('Bajando la carátula', 0.1);
        try {
          const r = await fetch(o.cover);
          if (r.ok) {
            const dest = path.join(folder, names.cover);
            fs.writeFileSync(dest, Buffer.from(await r.arrayBuffer()));
            // miniatura de YouTube (16:9): recortar el centro en cuadrado
            if (/ytimg\.com/.test(o.cover)) {
              const tmp = dest + '.tmp.jpg';
              await run(this.ffmpeg, ['-y', '-v', 'error', '-i', dest, '-vf', 'crop=ih:ih,scale=600:600', tmp]).catch(() => {});
              if (fs.existsSync(tmp)) fs.renameSync(tmp, dest);
            }
          }
        } catch {}
      }
      // 3. Separar voz y música
      set('Separando la voz de la música', 0.12);
      await run(this.python, ['-m', 'demucs', '--two-stems', 'vocals', '-n', 'htdemucs', '-o', work, wav], (s) => {
        const m = [...s.matchAll(/(\d+)%\|/g)].pop();
        if (m) set('Separando la voz de la música', 0.12 + 0.4 * (+m[1] / 100));
      });
      const stems = path.join(work, 'htdemucs', 'cancion');
      // Transcribir lo que se canta: para elegir la letra de ESTA versión y descartar lo que no se dice
      set('Escuchando qué se canta', 0.53);
      const asrFile = path.join(work, 'transcripcion.json');
      await run(this.python, [path.join(HERE, 'generador', 'transcribir.py'), path.join(stems, 'vocals.wav'), asrFile]).catch(() => {});
      let asrText = '';
      try { asrText = JSON.parse(fs.readFileSync(asrFile, 'utf8')).map((x) => x.text).join(' '); } catch {}
      if (asrText && o.candidates?.length > 1 && !o.userLyrics) {
        const best = pickLyricsByTranscript(o.candidates, asrText);
        if (best) {
          o.lines = cleanLyrics(best.lyrics);
          o.raw = best.lyrics;
          o.lrc = best.synced || o.lrc;
          job.info.lyricsChoice = { album: best.album, duration: best.duration, score: Math.round(best.score * 100) };
        }
      }
      await run(this.ffmpeg, ['-y', '-v', 'error', '-i', path.join(stems, 'no_vocals.wav'), '-c:a', 'libmp3lame', '-b:a', '256k', path.join(folder, names.inst)]);
      await run(this.ffmpeg, ['-y', '-v', 'error', '-i', path.join(stems, 'vocals.wav'), '-c:a', 'libmp3lame', '-b:a', '256k', path.join(folder, names.voc)]);

      // 4. Letra, tiempos y notas
      const letra = path.join(work, 'letra.txt');
      // (la letra pudo cambiar al compararla con lo que se canta)
      fs.writeFileSync(letra, o.lines.join('\n'), 'utf8');
      const duo = [];
      if (o.duet) {
        // quién canta cada línea: 0, 1 o 2 (ambos)
        const vf = path.join(work, 'voces.json');
        fs.writeFileSync(vf, JSON.stringify({ names: o.duet.names, voices: o.duet.lines.map((x) => x.voice) }), 'utf8');
        duo.push('--voces', vf);
      }
      const guia = [];
      if (o.lrc) {
        // Letra con tiempos como guía: ubica bien partes repetidas, coros y frases sueltas
        const lrcFile = path.join(work, 'letra.lrc');
        fs.writeFileSync(lrcFile, o.lrc, 'utf8');
        guia.push('--lrc', lrcFile);
      }
      // Generador 2 (voz principal sola + ubicación global + notas por melodía) para canciones de una voz.
      // Los dúos todavía usan el generador anterior; si el 2 falla por cualquier motivo, también.
      let hecho = false;
      if (!o.duet) {
        try {
          set('Separando la voz principal (sin coros ni ecos)', 0.55);
          const trabajo2 = path.join(work, 'gen2');
          fs.mkdirSync(trabajo2, { recursive: true });
          // lo que va entre paréntesis (ecos, coros encima) se quita de la letra, pero se guarda invisible
          const quitado = path.join(work, 'quitado.json');
          fs.writeFileSync(quitado, JSON.stringify(parentesisQuitados(o.raw || '')), 'utf8');
          const t0 = Date.now();
          const tick = setInterval(() => set('Ubicando la letra y las notas (generador 2)', Math.min(0.95, 0.6 + (Date.now() - t0) / 400000)), 3000);
          try {
            await run(this.python, [path.join(HERE, 'generador', 'v2.py'),
              '--audio', path.join(folder, names.mp3), '--letra', letra, '--quitado', quitado, '--salida', path.join(folder, names.txt), '--trabajo', trabajo2,
              '--titulo', o.title, '--artista', o.artist, '--mp3', names.mp3, '--video', names.video,
              '--portada', fs.existsSync(path.join(folder, names.cover)) ? names.cover : '',
              '--instrumental', names.inst, '--vocals', names.voc, '--anio', String(o.year || ''), '--genero', o.genre || '']);
          } finally {
            clearInterval(tick);
          }
          // la pista de voz de la canción = la voz principal sola (el editor y la "voz guía" siguen al cantante)
          const vp = path.join(trabajo2, 'voz-principal.mp3');
          if (fs.existsSync(vp)) fs.copyFileSync(vp, path.join(folder, names.voc));
          // y la de los coros: el editor la dibuja como la línea verde (el usuario la quiere SIEMPRE para editar)
          const co = path.join(trabajo2, 'coros.mp3');
          if (fs.existsSync(co)) fs.copyFileSync(co, path.join(folder, names.voc.replace('[VOC]', '[COROS]')));
          hecho = fs.existsSync(path.join(folder, names.txt));
          job.info.generador = 2;
        } catch (e) {
          console.warn('[creador] el generador 2 falló, se usa el anterior:', e.message);
          job.info.generador = 1;
        }
      }
      const etapas = { 'Ubicando la letra': [0.55, 0.25], 'Detectando notas': [0.8, 0.1], 'Armando notas': [0.9, 0.05] };
      if (!hecho) set('Ubicando la letra en la canción', 0.55);
      if (!hecho) await run(
        this.python,
        [path.join(HERE, 'generador', 'generar.py'),
          '--audio', path.join(folder, names.mp3), '--voz', path.join(stems, 'vocals.wav'), '--letra', letra,
          '--salida', path.join(folder, names.txt), '--titulo', o.title, '--artista', o.artist,
          '--mp3', names.mp3, '--video', names.video, '--portada', fs.existsSync(path.join(folder, names.cover)) ? names.cover : '',
          '--instrumental', names.inst, '--vocals', names.voc, '--modo', o.mode, '--anio', String(o.year || ''), '--genero', o.genre || '', ...guia, ...duo, ...(fs.existsSync(path.join(work, 'transcripcion.json')) ? ['--asr', path.join(work, 'transcripcion.json')] : [])],
        null,
        (line) => {
          try {
            const m = JSON.parse(line);
            if (m.etapa && etapas[m.etapa]) {
              const [a, w] = etapas[m.etapa];
              set(m.etapa === 'Ubicando la letra' ? 'Ubicando la letra en la canción' : m.etapa, a + w * m.progreso);
            }
          } catch {}
        },
      );
      set('Listo', 1);
      job.done = true;
      await this.onDone?.(job);
    } catch (e) {
      // Si falló, no dejar una carpeta a medias
      fs.rmSync(folder, { recursive: true, force: true });
      throw e;
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }
}

/** Identifica la canción en el catálogo de iTunes (gratis): nombre oficial, año, género y carátula. */
export async function identify(query, mediaDuration) {
  // separar artista / título / invitados del nombre del video ("ROSALÍA - La Perla (Official Video) ft. Yahritza")
  const sinRuido = String(query).replace(/[\(\[][^\)\]]*[\)\]]/g, ' ').replace(/\b(official|oficial|video|lyrics?|letra|audio|hd|4k|videoclip|clip)\b/gi, ' ');
  const g = guessTitle(sinRuido);
  const quitarInvitados = (t) => String(t).replace(/\s+(ft\.?|feat\.?|featuring|con|x)\s+.*$/i, '').trim();
  const qTitle = words(quitarInvitados(g.title || sinRuido));
  const qAll = words(sinRuido);
  const term = `${g.artist || ''} ${quitarInvitados(g.title || sinRuido)}`.replace(/\s+/g, ' ').trim();
  if (!term) return null;
  const r = await fetch('https://itunes.apple.com/search?' + new URLSearchParams({ term, media: 'music', entity: 'song', limit: 20 }));
  if (!r.ok) return null;
  const { results } = await r.json();
  let best = null;
  for (const x of results || []) {
    // el TÍTULO de la canción del catálogo tiene que estar en el nombre del video (no basta con el artista)
    const cTitle = words(x.trackName.replace(/[\(\[].*$/, ''));
    if (!cTitle.size) continue;
    const titleSim = [...cTitle].filter((w) => qAll.has(w)).length / cTitle.size;
    const titleBack = qTitle.size ? [...qTitle].filter((w) => cTitle.has(w)).length / qTitle.size : 1;
    const artistHit = [...words(x.artistName)].some((w) => qAll.has(w));
    if (titleSim < 0.7 || (g.artist && titleBack < 0.5) || !artistHit) continue;
    const d = mediaDuration && x.trackTimeMillis ? Math.abs(x.trackTimeMillis / 1000 - mediaDuration) : 30;
    const rara = /(remix|live|en vivo|ao vivo|karaoke|instrumental|ac[uú]stico|acoustic|demo|bonus)/i.test(`${x.trackName} ${x.collectionName || ''}`) && !/(remix|live|vivo|karaoke|ac[uú]stic|demo)/i.test(query);
    const score = titleSim * 2 + titleBack - Math.min(d, 60) / 20 - (rara ? 2 : 0);
    if (!best || score > best.score) best = { score, x };
  }
  if (!best) return null;
  const x = best.x;
  // El año de la primera edición (las reediciones y recopilatorios traen años más nuevos)
  const key = (y) => [...words(y.artistName)].join(' ') + '|' + [...words(y.trackName.replace(/[\(\[].*$/, ''))].join(' ');
  const years = (results || []).filter((y) => key(y) === key(x) && y.releaseDate).map((y) => +y.releaseDate.slice(0, 4));
  const firstYear = years.length ? Math.min(...years) : null;
  return {
    artist: x.artistName,
    title: x.trackName.replace(/\s*[\(\[](feat|ft)\.?[^\)\]]*[\)\]]/i, '').replace(/\s*[\(\[](en vivo|live|ao vivo|demo|bonus track|remaster[^\)\]]*|versi[oó]n [^\)\]]*)[^\)\]]*[\)\]]/gi, '').trim(),
    year: firstYear ? String(firstYear) : x.releaseDate ? x.releaseDate.slice(0, 4) : '',
    genre: x.primaryGenreName || '',
    cover: x.artworkUrl100 ? x.artworkUrl100.replace(/\/\d+x\d+bb\./, '/600x600bb.') : null,
  };
}

function words(s) {
  return new Set(
    String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-z0-9ñ]+/).filter((w) => w.length > 1),
  );
}

/** "Artista - Título (Video Oficial)" -> { artist, title } */
export function guessTitle(raw, channel = '') {
  let n = String(raw || '').replace(/[\(\[][^\)\]]*[\)\]]/g, '').replace(/\s*\|.*$/, '').replace(/\s+/g, ' ').trim();
  // "... ft. Yahritza Y Su Esencia": los invitados van al artista, no al título
  let guests = '';
  const f = n.match(/\s+(?:ft\.?|feat\.?|featuring)\s+(.+)$/i);
  if (f) { guests = f[1].trim(); n = n.slice(0, f.index).trim(); }
  const m = n.split(/\s+[-–—]\s+/);
  let artist, title;
  if (m.length >= 2) { artist = m[0].trim(); title = m.slice(1).join(' - ').trim(); }
  else { artist = String(channel || '').replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').trim(); title = n; }
  if (guests && artist) artist = `${artist} & ${guests}`;
  return { artist, title };
}

function ytArgs() {
  // YouTube necesita un motor de JavaScript para algunos formatos: usamos node si está
  return ['--js-runtimes', 'node', '--no-warnings'];
}

function capture(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = execFile(cmd, args, { windowsHide: true, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } }, (e, out, err) =>
      e ? reject(new Error(String(err || e.message).trim().split('\n').pop())) : resolve(String(out)),
    );
    try { os.setPriority(p.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
  });
}

/** Busca la letra en LRCLIB (gratis, sin cuenta). */
export async function searchLyrics(artist, title, mediaDuration = null) {
  const q = new URLSearchParams({ track_name: title || '', artist_name: artist || '' });
  const r = await fetch('https://lrclib.net/api/search?' + q, { headers: { 'user-agent': 'Karaoke-casero/0.1' } });
  if (!r.ok) throw new Error('No se pudo buscar la letra');
  const list = await r.json();
  // Primero las versiones que duran lo mismo que el video (otra versión = otra letra/repeticiones)
  const diff = (x) => (mediaDuration && x.duration ? Math.abs(x.duration - mediaDuration) : 999);
  return list
    .filter((x) => x.plainLyrics || x.syncedLyrics)
    .sort((a, b) => diff(a) - diff(b) || !!b.syncedLyrics - !!a.syncedLyrics)
    .slice(0, 8)
    .map((x) => ({
      artist: x.artistName, title: x.trackName, album: x.albumName, duration: x.duration,
      // hasta 6 s de diferencia: suele ser la misma grabación con otra intro/final, y el generador
      // corrige solo ese desfase (si es otra versión, la letra se elige igual por lo que se escucha)
      match: diff(x) <= 6,
      // si viene con tiempos, la letra sale de ahí mismo (así cada línea calza 1 a 1 con su tiempo)
      lyrics: x.syncedLyrics ? lrcToText(x.syncedLyrics) : x.plainLyrics,
      synced: x.syncedLyrics || null,
    }));
}

/** Letra actual de un archivo de canción (y, si es dueto, quién canta cada línea). */
export function currentLines(text) {
  const tracks = [];
  let cur = null;
  const names = [];
  for (const l of text.split(/\r?\n/)) {
    const h = l.match(/^#(?:P|DUETSINGERP)([12]):(.*)$/i);
    if (h) { names[+h[1] - 1] = h[2].trim(); continue; }
    const p = l.match(/^P\s*([123])/);
    if (p) { cur = { lines: [[]] }; tracks[+p[1] - 1] = cur; continue; }
    if (!cur) { cur = { lines: [[]] }; tracks[0] = cur; }
    const m = l.match(/^[:*FRG]\s*-?\d+\s+\d+\s+-?\d+(?: (.*))?$/);
    if (m) cur.lines[cur.lines.length - 1].push({ start: +l.split(/\s+/)[1], text: m[1] || '' });
    else if (l.startsWith('-')) cur.lines.push([]);
  }
  const lineText = (ns) => ns.map((n) => n.text).join('').replace(/~/g, '').replace(/\s+/g, ' ').trim();
  const t = tracks.filter(Boolean).map((tr) => tr.lines.filter((x) => x.length));
  if (t.length < 2) return { lines: (t[0] || []).map(lineText).filter(Boolean), duet: false };
  // dueto: juntar las líneas de ambas voces en orden de tiempo
  const all = new Map();
  t.forEach((ls, k) => ls.forEach((ns) => {
    const key = `${ns[0].start}|${lineText(ns)}`;
    const prev = all.get(key);
    all.set(key, { start: ns[0].start, text: lineText(ns), voice: prev ? 2 : k });
  }));
  const ordered = [...all.values()].sort((a, b) => a.start - b.start);
  return { lines: ordered.map((x) => x.text), voices: ordered.map((x) => x.voice), names: [names[0] || 'Voz 1', names[1] || 'Voz 2'], duet: true };
}

/** Entre varias versiones de la letra, la que más se parece a lo que realmente se canta. */
export function pickLyricsByTranscript(candidates, transcript) {
  const words = (t) => String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-zñ]+/).filter((w) => w.length > 2);
  const heard = words(transcript);
  const hset = new Set(heard);
  let best = null;
  for (const c of candidates) {
    const lw = words(c.lyrics);
    if (!lw.length) continue;
    const lset = new Set(lw);
    const precision = lw.filter((w) => hset.has(w)).length / lw.length; // ¿lo que dice la letra se escucha?
    const recall = heard.filter((w) => lset.has(w)).length / Math.max(1, heard.length); // ¿lo que se escucha está en la letra?
    const score = (2 * precision * recall) / Math.max(1e-9, precision + recall);
    if (!best || score > best.score) best = { ...c, score };
  }
  return best;
}

/** Letra con tiempos -> solo el texto, una línea por frase. */
export function lrcToText(lrc) {
  return String(lrc)
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*\[\d+:\d+(?:\.\d+)?\]\s*/, '').trim())
    .filter(Boolean)
    .join('\n');
}

const SECCION = /^(verso|verse|coro|chorus|estribillo|pre-?coro|pre-?chorus|puente|bridge|intro|outro|refr[aá]n|hook|interludio|post-?coro|final|instrumental|solo|break|drop)\b/i;

/** Quita la "basura" que trae la letra copiada de Genius (título, sugerencias, Embed, entradas...). */
export function cleanGenius(text) {
  const out = [];
  let skipping = false;
  for (const l of String(text || '').split(/\r?\n/)) {
    const t = l.trim();
    if (/^\[?\s*(letra de|lyrics|traducción|translation)\b/i.test(t) || /^\d*\s*contributors?/i.test(t)) continue;
    if (/^(you might also like|también te (podría|puede) gustar|te podría gustar)/i.test(t)) { skipping = true; continue; }
    if (skipping) {
      // las sugerencias terminan donde vuelve una marca [ ... ] o una línea vacía
      if (/^\[.*\]$/.test(t) || !t) skipping = false;
      else continue;
    }
    if (/^see .* live$|^get tickets as low as|^\d*embed$/i.test(t)) continue;
    out.push(l.replace(/\d*Embed$/i, ''));
  }
  return out.join('\n');
}
const AMBOS = /^(ambos|todos|both|juntos|all|los dos|las dos)$/i;

/**
 * Si la letra viene marcada con quién canta cada parte ("[Verso 1: Luciano Pereyra]", "[Coro: Ambos]", "Soledad:"),
 * devuelve { names: [A, B], lines: [{ text, voice: 0 | 1 | 2 }] }. Solo si hay exactamente dos cantantes; si no, null.
 */
export function parseDuetLyrics(text) {
  const raw = cleanGenius(text).split(/\r?\n/);
  const names = [];
  const lines = [];
  let voice = null;
  let labels = 0;
  const who = (label) => {
    // "[Verso 1: Luciano Pereyra]" -> "Luciano Pereyra"; "[Soledad]" -> "Soledad"
    let s = label.replace(/^[\[(]\s*|\s*[\])]\s*:?$/g, '').replace(/:$/, '').trim();
    if (s.includes(':')) s = s.split(':').slice(1).join(':').trim();
    else if (SECCION.test(s)) return null; // "[Coro]" sin nombre: no cambia quién canta
    if (!s) return null;
    if (AMBOS.test(s)) return 'both';
    const parts = s.split(/\s*(?:&|,|\by\b|\bx\b|\bcon\b|\band\b|\+)\s*/i).map((x) => x.trim()).filter(Boolean);
    const ids = parts.map((p) => {
      const k = names.findIndex((n) => n.toLowerCase() === p.toLowerCase() || n.toLowerCase().includes(p.toLowerCase()) || p.toLowerCase().includes(n.toLowerCase()));
      if (k >= 0) return k;
      names.push(p);
      return names.length - 1;
    });
    return ids.length > 1 ? 'both' : ids[0];
  };
  for (const l of raw) {
    const t = l.trim();
    if (!t) continue;
    const m = t.match(/^\[([^\]]+)\]$/) || t.match(/^\(([^)]+)\)$/) || t.match(/^([A-ZÁÉÍÓÚÑ][\wÁÉÍÓÚÑáéíóúñ .&'-]{1,40}):$/);
    if (m) {
      const w = who(m[0]);
      labels++;
      if (w !== null) voice = w;
      continue;
    }
    const clean = cleanLyrics(t)[0];
    if (clean) lines.push({ text: clean, voice });
  }
  if (labels < 2 || names.length !== 2) return null;
  const used = new Set(lines.map((x) => x.voice));
  if (!used.has(0) || !used.has(1)) return null; // tiene que cantar cada uno su parte
  return { names, lines: lines.map((x) => ({ text: x.text, voice: x.voice === 'both' || x.voice == null ? 2 : x.voice })) };
}

/** Lo que cleanLyrics quita entre paréntesis (ecos, coros), con la línea limpia después de la que iba. */
export function parentesisQuitados(text) {
  const out = [];
  let k = 0;
  for (const l of String(text || '').split(/\r?\n/)) {
    const quedan = cleanLyrics(l).length;
    for (const m of l.matchAll(/\(([^)]*)\)/g)) {
      if (m[1].trim() && !/^\s*(x\s*\d+|\d+\s*x|bis)\s*$/i.test(m[1])) out.push({ texto: m[1].trim(), despues_de_linea: quedan ? k : k - 1 });
    }
    k += quedan;
  }
  return out;
}

/** Limpia la letra: quita líneas vacías y marcas tipo [Coro] o (x2).
 *  conParentesis: lo que va entre paréntesis (coros, ecos) pasa a su propia línea en vez de borrarse; el generador 2
 *  decide con sus reglas si se canta (coros solos), si choca con la voz principal (se saca) o si no se oye. */
export function cleanLyrics(text, conParentesis = false) {
  let t = String(text || '');
  if (conParentesis) t = t.replace(/\(([^)]*)\)/g, (m, x) => (/^\s*(x\s*\d+|\d+\s*x|bis)\s*$/i.test(x) ? m : `\n${x}\n`));
  return t
    .split(/\r?\n/)
    // Fuera: marcas [Coro], (x2) y lo que va entre paréntesis (voces de fondo que cantan otros, encima)
    .map((l) => l.replace(/\[[^\]]*\]/g, '').replace(/\([^)]*\)/g, '').replace(/\s+([,.!?])/g, '$1').replace(/\s{2,}/g, ' ').trim())
    .filter((l) => l && !/^(coro|estribillo|verso|chorus|verse|intro|outro|puente|bridge)\s*:?\s*\d*$/i.test(l));
}

function safeName(s) {
  return s.replace(/[<>:"/\\|?*]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120) || 'Cancion';
}

export function duration(ffprobe, file) {
  return new Promise((resolve) => {
    if (!ffprobe) return resolve(60);
    execFile(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { windowsHide: true }, (e, out) => resolve(e ? 60 : parseFloat(out) || 60));
  });
}

function run(cmd, args, onErr, onLine) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
    // prioridad baja: crear/separar en segundo plano no debe trabar el juego
    try { os.setPriority(p.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
    let tail = '';
    let buf = '';
    p.stderr.on('data', (d) => {
      const s = d.toString();
      tail = (tail + s).slice(-3000);
      onErr?.(s);
    });
    p.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        onLine?.(buf.slice(0, i).trim());
        buf = buf.slice(i + 1);
      }
    });
    p.on('error', (e) => reject(new Error('No se pudo iniciar ' + path.basename(cmd) + ': ' + e.message)));
    p.on('close', (code) => {
      if (code === 0) return resolve();
      const last = tail.trim().split('\n').filter(Boolean).pop() || '';
      reject(new Error(`Falló ${path.basename(cmd)} (código ${code}). ${last}`));
    });
  });
}
