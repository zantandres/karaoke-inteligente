// Pantallas del juego: biblioteca, preparación, partida, resultados y ajustes.
import { parseSong } from './parser.js';
import { MicManager, midiToName } from './pitch.js';
import { Game, PLAYER_COLORS } from './game.js';
import { VoiceFX, VOICE_PRESETS } from './voicefx.js';
import { DJSound } from './djfx.js';
import { Editor } from './editor.js';
import { icon, applyIcons } from './icons.js';

const $ = (s) => document.querySelector(s);
const api = async (url, opts) => {
  const r = await fetch(url, opts);
  if (!r.ok) throw new Error(await r.text());
  return r.json();
};
const fileUrl = (id, name) => `/file/${id}/${encodeURIComponent(name)}`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const DIFFS = [['easy', 'Fácil'], ['medium', 'Normal'], ['hard', 'Difícil']];
const CHANNELS = [['mix', 'Ambos canales'], ['left', 'Canal izquierdo'], ['right', 'Canal derecho']];

const state = {
  songs: [],
  shown: [],
  sel: 0,
  config: null,
  current: null, // canción elegida (con texto y partes)
  playerCount: 1,
  game: null,
  videoPoll: null,
  recent: JSON.parse(localStorage.getItem('recent') || '[]'),
};
const mics = new MicManager();

// ------------------------------------------------------------ utilidades de pantalla

function show(id) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === id));
}
const isOpen = (id) => !$('#' + id).classList.contains('hidden');
const open = (id) => $('#' + id).classList.remove('hidden');
const close = (id) => $('#' + id).classList.add('hidden');

// ------------------------------------------------------------ biblioteca

async function loadLibrary(rescan = false) {
  const data = rescan ? await api('/api/rescan', { method: 'POST' }) : await api('/api/songs');
  state.songs = data.songs;
  infoLibrary(data.songsDir);
  filter();
}

function infoLibrary(dir = state.songsDir) {
  state.songsDir = dir;
  const n = state.songs.filter((s) => !!s.dev === !!state.dev).length;
  $('#lib-info').textContent = state.dev
    ? `En desarrollo · ${n} canciones (carpeta "En desarrollo")`
    : `${n} canciones · ${dir || 'sin carpeta'}`;
  document.querySelector('#library .brand').textContent = state.dev ? 'En desarrollo' : 'Karaoke';
}

function norm(s) {
  return String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

function filter() {
  const q = norm($('#search').value.trim());
  // catálogo principal o "En desarrollo" (canciones en Canciones/En desarrollo)
  const base = state.songs.filter((s) => !!s.dev === !!state.dev);
  state.shown = q
    ? base.filter((s) => norm(`${s.artist} ${s.title} ${s.genre} ${s.year || ''}`).includes(q))
    : base;
  state.sel = Math.min(state.sel, Math.max(0, state.shown.length - 1));
  renderGrid();
}

// Vistas del menú: 'grid' (cuadrícula), 'carousel' (carrusel), 'list' (lista)
state.view = localStorage.getItem('view') || 'grid';

const coverStyle = (s) => (s.cover ? `style="background-image:url('${fileUrl(s.id, s.cover).replace(/'/g, "\\'")}')"` : '');
const badgesHtml = (s) =>
  [s.duet ? '<span class="badge duet">DUETO</span>' : '', s.video ? '' : '<span class="badge">SIN VIDEO</span>'].join('');

function renderGrid() {
  const grid = $('#grid');
  grid.className = 'grid view-' + state.view;
  document.querySelectorAll('#view-switch button').forEach((b) => b.classList.toggle('on', b.dataset.view === state.view));
  if (!state.shown.length) {
    grid.innerHTML = state.dev && !$('#search').value.trim()
      ? `<div class="empty">No hay canciones en desarrollo.</div>`
      : state.songs.length
      ? `<div class="empty">No hay canciones que coincidan con la búsqueda.</div>`
      : `<div class="empty">No encontré canciones.<br>Revisa la carpeta de canciones en <b>⚙ Ajustes</b>.</div>`;
    return;
  }
  if (state.view === 'carousel') {
    grid.innerHTML = `<div class="cf-stage"></div><div class="cf-info"></div><div class="cf-count"></div>`;
    layoutCarousel();
    return;
  }
  if (state.view === 'list') {
    grid.innerHTML = state.shown
      .map((s, i) => `<button class="card row-item${i === state.sel ? ' sel' : ''}" data-i="${i}">
        <div class="thumb" ${coverStyle(s)}>${s.cover ? '' : '♪'}</div>
        <div class="t">${esc(s.title)}</div>
        <div class="a">${esc(s.artist)}</div>
        <div class="y">${s.year || ''}</div>
        <div class="g">${esc(s.genre)}</div>
        <div class="b">${badgesHtml(s)}</div>
      </button>`)
      .join('');
    return;
  }
  grid.innerHTML = state.shown
    .map((s, i) => `<button class="card${i === state.sel ? ' sel' : ''}" data-i="${i}">
        <div class="cover" ${coverStyle(s)}>${s.cover ? '' : '♪'}<div class="badges">${badgesHtml(s)}</div></div>
        <div class="meta"><div class="t">${esc(s.title)}</div><div class="a">${esc(s.artist)}${s.year ? ' · ' + s.year : ''}</div></div>
      </button>`)
    .join('');
}

// Carrusel: solo se dibujan las carátulas cercanas a la elegida (sirve igual con miles de canciones)
const CF_RANGE = 7;
/** Recuadro con los mejores puntajes de una canción. */
function topBox(top, n) {
  if (!top?.length) return '';
  return `<div class="h">🏆 Mejores puntajes</div><ol>${top.slice(0, n).map((e) => `<li>${e.image ? `<img class="av-sm" src="${esc(e.image)}" alt="">` : ''}${esc(e.name)} — ${e.score.toLocaleString('es')}</li>`).join('')}</ol>`;
}
const recordsCache = new Map();

function layoutCarousel() {
  const stage = document.querySelector('.cf-stage');
  if (!stage) return;
  const keep = new Set();
  for (let off = -CF_RANGE; off <= CF_RANGE; off++) {
    const i = state.sel + off;
    if (i < 0 || i >= state.shown.length) continue;
    keep.add(String(i));
    let el = stage.querySelector(`.card[data-i="${i}"]`);
    if (!el) {
      const s = state.shown[i];
      el = document.createElement('button');
      el.className = 'card cf-item';
      el.dataset.i = i;
      el.innerHTML = `<div class="cover" ${coverStyle(s)}>${s.cover ? '' : '♪'}</div>`;
      // aparece desde el borde, sin "saltar"
      el.style.transform = cfTransform(off > 0 ? CF_RANGE + 1 : -CF_RANGE - 1);
      el.style.opacity = 0;
      stage.appendChild(el);
      el.getBoundingClientRect();
    }
    el.style.transform = cfTransform(off);
    el.style.opacity = Math.abs(off) >= CF_RANGE ? 0 : 1;
    el.style.zIndex = 100 - Math.abs(off);
    el.classList.toggle('sel', off === 0);
  }
  for (const el of [...stage.children]) if (!keep.has(el.dataset.i)) el.remove();

  const s = state.shown[state.sel];
  document.querySelector('.cf-info').innerHTML = `
    <div class="t">${esc(s.title)}</div>
    <div class="a">${esc(s.artist)}</div>
    <div class="m">${[s.year, s.genre, s.language].filter(Boolean).map(esc).join(' · ')} ${badgesHtml(s)}</div>
    <div class="top-box" id="cf-top">${recordsCache.has(s.id) ? topBox(recordsCache.get(s.id), 3) : ''}</div>`;
  if (!recordsCache.has(s.id)) api(`/api/records/${s.id}`).then((r) => {
    recordsCache.set(s.id, r.top || []);
    if (state.shown[state.sel]?.id === s.id && $('#cf-top')) $('#cf-top').innerHTML = topBox(r.top, 3);
  }).catch(() => {});
  document.querySelector('.cf-count').textContent = `${state.sel + 1} / ${state.shown.length}`;
}
function cfTransform(off) {
  const side = Math.sign(off);
  const a = Math.abs(off);
  const x = off === 0 ? 0 : side * (190 + (a - 1) * 120);
  const rot = off === 0 ? 0 : -side * 55;
  const z = off === 0 ? 120 : -a * 40;
  return `translate(-50%, -50%) translateX(${x}px) translateZ(${z}px) rotateY(${rot}deg)`;
}

function select(i, scroll = true) {
  if (!state.shown.length) return;
  state.sel = Math.max(0, Math.min(state.shown.length - 1, i));
  if (state.view === 'carousel') layoutCarousel();
  else {
    document.querySelectorAll('.card').forEach((c) => c.classList.toggle('sel', +c.dataset.i === state.sel));
    const el = document.querySelector(`.card[data-i="${state.sel}"]`);
    if (scroll && el) el.scrollIntoView({ block: 'nearest' });
  }
  schedulePreview(state.shown[state.sel]);
}

function gridColumns() {
  if (state.view !== 'grid') return 1;
  const cards = [...document.querySelectorAll('.card')];
  if (cards.length < 2) return 1;
  const top = cards[0].offsetTop;
  const i = cards.findIndex((c) => c.offsetTop !== top);
  return i < 0 ? cards.length : i;
}

$('#grid').addEventListener('click', (e) => {
  const c = e.target.closest('.card');
  if (!c) return;
  // En el carrusel, un clic en una carátula lateral la trae al centro
  if (state.view === 'carousel' && +c.dataset.i !== state.sel) return select(+c.dataset.i);
  select(+c.dataset.i, false);
  openSetup(state.shown[state.sel]);
});
$('#grid').addEventListener('mouseover', (e) => {
  if (state.view === 'carousel') return;
  const c = e.target.closest('.card');
  if (c && +c.dataset.i !== state.sel) select(+c.dataset.i, false);
});
// Rueda del mouse en el carrusel: avanza de a una
let wheelLock = 0;
$('#grid').addEventListener('wheel', (e) => {
  if (state.view !== 'carousel') return;
  e.preventDefault();
  const now = performance.now();
  if (now - wheelLock < 90) return;
  wheelLock = now;
  select(state.sel + (e.deltaY + e.deltaX > 0 ? 1 : -1));
}, { passive: false });
$('#view-switch').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  state.view = b.dataset.view;
  localStorage.setItem('view', state.view);
  renderGrid();
  select(state.sel);
});
$('#search').addEventListener('input', filter);

// Aleatoria "de verdad": no repite las últimas canciones cantadas o sorteadas
$('#btn-random').addEventListener('click', () => {
  const pool = state.shown.length ? state.shown : state.songs;
  if (!pool.length) return;
  const avoid = new Set(state.recent.slice(-Math.floor(pool.length * 0.7)));
  const fresh = pool.filter((s) => !avoid.has(s.id));
  const pick = (fresh.length ? fresh : pool)[Math.floor(Math.random() * (fresh.length || pool.length))];
  remember(pick.id);
  select(state.shown.indexOf(pick));
  openSetup(pick);
});
function remember(id) {
  state.recent = [...state.recent.filter((x) => x !== id), id].slice(-500);
  localStorage.setItem('recent', JSON.stringify(state.recent));
}

$('#btn-fullscreen').addEventListener('click', () => window.desktop?.toggleFullscreen());
function syncMute() {
  const m = !!state.config.menuMute;
  $('#btn-mute').innerHTML = icon(m ? 'mute' : 'sound');
  $('#btn-mute').title = m ? 'Activar la música del menú' : 'Silenciar la música del menú';
  if (m) stopPreview();
}
$('#btn-mute').addEventListener('click', async () => {
  await saveConfig({ menuMute: !state.config.menuMute });
  syncMute();
  if (!state.config.menuMute && state.shown[state.sel]) startPreview(state.shown[state.sel]);
});

// ------------------------------------------------------------ vista previa al recorrer

const preview = new Audio();
let previewTimer = null;
function schedulePreview(song) {
  clearTimeout(previewTimer);
  if (!song) return;
  if (preview.dataset.id === song.id) return;
  previewTimer = setTimeout(() => startPreview(song), 650);
}
function startPreview(song) {
  if (!$('#library').classList.contains('active') || state.config?.menuMute) return;
  preview.dataset.id = song.id;
  preview.src = fileUrl(song.id, song.audio);
  preview.volume = 0;
  preview.onloadedmetadata = () => {
    const start = song.previewStart ?? preview.duration * 0.33;
    preview.currentTime = Math.min(start, Math.max(0, preview.duration - 20));
    preview.play().catch(() => {});
    fade(preview, 0.6, 600);
  };
}
function stopPreview() {
  clearTimeout(previewTimer);
  preview.pause();
  preview.removeAttribute('src');
  delete preview.dataset.id;
}
function fade(a, to, ms) {
  const from = a.volume, t0 = performance.now();
  const step = () => {
    const k = Math.min(1, (performance.now() - t0) / ms);
    a.volume = from + (to - from) * k;
    if (k < 1) requestAnimationFrame(step);
  };
  step();
}

// ------------------------------------------------------------ preparar canción

async function openSetup(song, queueItem = null) {
  state.queueItem = queueItem;
  $('#setup-from-queue').textContent = queueItem ? `De la cola · pedido por ${queueItem.requestedBy || queueItem.singers.join(' y ')}` : '';
  $('#setup-enqueue').classList.toggle('hidden', !!queueItem);
  const full = await api(`/api/song/${song.id}`);
  const parsed = parseSong(full.text);
  state.current = { ...full, parsed };
  $('#setup-title').textContent = full.title;
  $('#setup-artist').textContent = [full.artist, full.year, full.genre].filter(Boolean).join(' · ');
  $('#setup-cover').src = full.cover ? fileUrl(full.id, full.cover) : '';
  $('#setup-record').innerHTML = '';
  api(`/api/records/${full.id}`).then((r) => {
    if (state.current?.id === full.id) $('#setup-record').innerHTML = topBox(r.top, 5);
  }).catch(() => {});
  const isDuet = parsed.tracks.length > 1;
  state.duetMode = isDuet ? (/^jun|^tog/i.test(parsed.headers.DUETMODE || '') ? 'together' : 'separate') : null;
  $('#setup-duet-field').classList.toggle('hidden', !isDuet);
  state.playerCount = isDuet ? (state.duetMode === 'together' ? 1 : 2) : Math.min(state.playerCount, 2);
  if (queueItem && !isDuet) state.playerCount = Math.max(1, Math.min(2, queueItem.singers.length));
  open('setup');
  await renderSetupPlayers();
  state.modeOverride = queueItem?.audioMode ?? null;
  renderSound($('#setup-sound'), 'song-compact');
  watchStems(full.id);
  watchVideo(full.id, (st) => ($('#setup-video').textContent = videoText(st)));
  navFocus($('#setup-go')); // ya elegido: OK y a cantar
}

function videoText(st) {
  switch (st.status) {
    case 'none': return 'Sin video: se mostrará la portada.';
    case 'ready': return st.source === 'converted' ? 'Video listo (convertido).' : 'Video listo.';
    case 'converting': return `Convirtiendo el video antiguo a un formato compatible… ${Math.round((st.progress || 0) * 100)} % (puedes cantar igual; aparecerá cuando termine)`;
    default: return st.error || 'El video no se puede mostrar.';
  }
}

/** Revisa el estado del video y avisa cada vez que cambia, hasta que esté listo. */
function watchVideo(id, cb) {
  clearInterval(state.videoPoll);
  const check = async () => {
    try {
      const st = await api(`/api/song/${id}/video`);
      cb(st);
      if (st.status !== 'converting') clearInterval(state.videoPoll);
    } catch {}
  };
  check();
  state.videoPoll = setInterval(check, 1000);
}

let deviceCache = null;
async function renderSetupPlayers() {
  const box = $('#setup-players');
  const cfg = state.config;
  const tracks = state.current.parsed.tracks;
  document.querySelectorAll('#setup-duet button').forEach((b) => b.classList.toggle('on', b.dataset.v === state.duetMode));
  $('#setup-count').parentElement.classList.toggle('hidden', !!state.duetMode);
  document.querySelectorAll('#setup-count button').forEach((b) => b.classList.toggle('on', +b.dataset.n === state.playerCount));
  deviceCache = deviceCache || (await mics.listDevices());
  const devOpts = (sel) =>
    [`<option value="default">Micrófono predeterminado de Windows</option>`]
      .concat(deviceCache.filter((d) => d.deviceId !== 'default' && d.deviceId !== 'communications')
        .map((d) => `<option value="${esc(d.deviceId)}"${d.deviceId === sel ? ' selected' : ''}>${esc(d.label || 'Micrófono')}</option>`))
      .join('');
  const opts = (list, sel) => list.map(([v, t]) => `<option value="${v}"${v === sel ? ' selected' : ''}>${t}</option>`).join('');

  box.innerHTML = Array.from({ length: state.playerCount }, (_, i) => {
    const p = cfg.players[i] || {};
    const together = state.duetMode === 'together';
    const track = tracks.length > 1 ? Math.min(i, tracks.length - 1) : 0;
    const defName = together && state.queueItem?.singers.length > 1 ? state.queueItem.singers.join(' y ') : state.queueItem?.singers[i];
    return `<div class="player" style="--c:${PLAYER_COLORS[i]}" data-i="${i}">
      <div class="full"><label>¿Quién canta?</label><div class="pf-pick" data-k="profile">${state.profiles.map((pr) => `<button data-pid="${pr.id}" style="--c:${pr.color}" class="${(state.queueItem?.profileIds?.[i] || (!state.queueItem && p.profileId)) === pr.id ? 'on' : ''}">${pr.image ? `<img src="${esc(pr.image)}" alt="">` : `<span class="ph">${esc(pr.name[0])}</span>`}${esc(pr.name)}</button>`).join('')}</div></div>
      <div><label>Nombre</label><input data-k="name" value="${esc((state.queueItem?.profileIds?.[i] && profileById(state.queueItem.profileIds[i])?.name) || defName || (p.profileId && profileById(p.profileId)?.name) || p.name || 'Jugador ' + (i + 1))}" maxlength="30"></div>
      <div><label>Dificultad</label><select data-k="difficulty">${opts(DIFFS, p.difficulty || cfg.difficulty || 'medium')}</select></div>
      <div><label>Micrófono</label><select data-k="deviceId">${devOpts(p.deviceId)}</select></div>
      <div><label>Canal</label><select data-k="channel">${opts(CHANNELS, p.channel || (state.playerCount === 2 && p.deviceId === cfg.players[1 - i]?.deviceId ? (i ? 'right' : 'left') : 'mix'))}</select></div>
      ${tracks.length > 1 && together ? `<input type="hidden" data-k="track" value="all"><div class="full muted small">🎤 Cantan juntos toda la canción en este micrófono, con un solo puntaje.</div>` : ''}
      ${tracks.length > 1 && state.duetMode === 'one' ? `<div class="full muted small">🎙️ Cantas solo tu parte. Con "Sin voz" se quita solo tu voz: la otra parte la sigue cantando la voz original.</div>` : ''}
      ${tracks.length > 1 && !together ? `<div class="full"><label>Parte que canta</label><select data-k="track">${tracks.map((t, k) => `<option value="${k}"${k === track ? ' selected' : ''}>${esc(t.name)}</option>`).join('')}</select></div>` : ''}
    </div>`;
  }).join('');
  carouselSelects(box);
}

/** Convierte las listas desplegables en selectores de carrusel: ◀ valor ▶ (flechas del teclado o clic en los lados). */
function carouselSelects(root) {
  root.querySelectorAll('select:not([data-cyc])').forEach((sel) => {
    sel.dataset.cyc = '1';
    const w = document.createElement('div');
    w.className = 'cyc';
    sel.replaceWith(w);
    const mk = (d, t) => { const b = document.createElement('button'); b.type = 'button'; b.tabIndex = -1; b.className = 'cyc-a'; b.textContent = t;
      b.onclick = () => { sel.selectedIndex = Math.max(0, Math.min(sel.options.length - 1, sel.selectedIndex + d)); sel.dispatchEvent(new Event('change', { bubbles: true })); sel.focus(); };
      return b; };
    w.append(mk(-1, '◀'), sel, mk(1, '▶'));
  });
}

function readSetupPlayers() {
  return [...document.querySelectorAll('#setup-players .player')].map((el) => {
    const v = (k) => el.querySelector(`[data-k="${k}"]`)?.value;
    const pick = el.querySelector('.pf-pick .on');
    return {
      profileId: pick?.dataset.pid || null,
      name: v('name').trim() || 'Jugador ' + (+el.dataset.i + 1),
      difficulty: v('difficulty'),
      deviceId: v('deviceId'),
      channel: v('channel'),
      track: v('track') === 'all' ? 'all' : +(v('track') ?? 0),
    };
  });
}

// elegir perfil: se llena el nombre; escribir otro nombre lo deja como invitado
$('#setup-players').addEventListener('click', (e) => {
  const b = e.target.closest('.pf-pick button');
  if (!b) return;
  const row = b.closest('.player');
  const was = b.classList.contains('on');
  row.querySelectorAll('.pf-pick button').forEach((x) => x.classList.remove('on'));
  if (!was) {
    b.classList.add('on');
    row.querySelector('[data-k=name]').value = profileById(b.dataset.pid)?.name || '';
  }
});
$('#setup-players').addEventListener('input', (e) => {
  if (e.target.dataset.k !== 'name') return;
  const row = e.target.closest('.player');
  const on = row.querySelector('.pf-pick .on');
  if (on && profileById(on.dataset.pid)?.name !== e.target.value.trim()) on.classList.remove('on');
});
$('#setup-duet').addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  saveSetupToConfig();
  state.duetMode = b.dataset.v;
  state.playerCount = state.duetMode === 'separate' ? 2 : 1;
  // cantar una sola parte: por defecto, la otra la canta la voz original
  if (state.duetMode === 'one') state.modeOverride = 'instrumental';
  await renderSetupPlayers();
  syncSoundUI();
});
$('#setup-count').addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  saveSetupToConfig();
  state.playerCount = +b.dataset.n;
  await renderSetupPlayers();
});
$('#setup-cancel').addEventListener('click', () => {
  saveSetupToConfig();
  clearInterval(state.videoPoll);
  close('setup');
});
$('#setup-go').addEventListener('click', () => startGame({ intro: true }));
$('#setup-enqueue').addEventListener('click', async () => {
  const singers = readSetupPlayers().map((p) => p.name);
  saveSetupToConfig();
  await api('/api/queue', { method: 'POST', body: JSON.stringify({ songId: state.current.id, singers, requestedBy: singers[0] }) });
  clearInterval(state.videoPoll);
  close('setup');
});

function saveSetupToConfig() {
  const ps = readSetupPlayers();
  // Los nombres de invitados (de la cola) no reemplazan los nombres guardados
  ps.forEach((p, i) => (state.config.players[i] = { ...state.config.players[i], ...p, track: undefined, ...(state.queueItem ? { name: state.config.players[i]?.name } : {}) }));
  saveConfig({ players: state.config.players });
}

async function saveConfig(part) {
  state.config = await api('/api/config', { method: 'POST', body: JSON.stringify(part) });
}


// ------------------------------------------------------------ sonido: pista sin voz y retorno

const SOUND_DEFAULTS = { audioMode: 'original', musicVol: 0.9, guideVol: 0.3, monitorVol: 0, voicePreset: 'natural' };
const snd = (k) => state.config[k] ?? SOUND_DEFAULTS[k];
state.stems = { status: 'none' };
state.fx = [];

function renderSound(box, scope = 'song') {
  box.dataset.scope = scope;
  const presets = Object.entries(VOICE_PRESETS).map(([k, p]) => `<option value="${k}">${p.label}</option>`).join('');
  box.innerHTML = `<div class="sound">
    <div class="srow"><label>Pista</label>
      <div class="seg" data-k="audioMode">
        <button data-v="original">Original</button><button data-v="instrumental">Sin voz</button><button data-v="guide">Voz guía</button><button data-v="help" title="La voz original entra suave solo en partes difíciles o si te pierdes">🎧 Ayuda</button>
      </div><span></span>
      <div class="stem-line"><span class="stem-status"></span><button class="btn ghost sm stem-make">✂ Quitar voz a esta canción</button></div>
    </div>
    <div class="srow"><label>Volumen música</label><input type="range" data-k="musicVol" min="0" max="100"><span class="v"></span></div>
    <div class="srow guide-only"><label>Volumen voz guía</label><input type="range" data-k="guideVol" min="0" max="100"><span class="v"></span></div>
    <div class="srow"><label>Tu voz por parlantes</label><input type="range" data-k="monitorVol" min="0" max="100"><select data-k="voicePreset">${presets}</select></div>
    <p class="muted small" style="margin:0">Para escucharte, mejor con audífonos: con parlantes cerca del micrófono puede acoplarse (pitido). Si pasa, baja "Tu voz".</p>
  </div>`;
  // En la preparación de una canción solo se elige la pista; los volúmenes están en Ajustes
  if (scope === 'song-compact') box.querySelectorAll('.srow:not(:first-child), p').forEach((el) => el.remove());
  if (scope === 'global') {
    box.querySelector('.stem-line').remove();
    box.querySelector('.srow > label').textContent = 'Pista por defecto';
  }
  box.querySelectorAll('input[type=range]').forEach((r) => (r.value = Math.round(snd(r.dataset.k) * 100)));
  const sel = box.querySelector('select[data-k=voicePreset]');
  if (sel) sel.value = snd('voicePreset');
  syncSoundUI();
  if (box.dataset.bound) return; // los eventos se conectan una sola vez
  box.dataset.bound = '1';
  box.addEventListener('input', (e) => {
    const k = e.target.dataset.k;
    if (!k) return;
    state.config[k] = e.target.tagName === 'SELECT' ? e.target.value : e.target.value / 100;
    applySound();
    syncSoundUI();
    saveSoundSoon();
  });
  box.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.classList.contains('stem-make')) return makeStems();
    if (b.dataset.v) {
      if (box.dataset.scope === 'global') {
        state.config.audioMode = b.dataset.v;
        saveSoundSoon();
      } else state.modeOverride = b.dataset.v; // solo para esta canción
      syncSoundUI();
      if (state.game) switchAudio();
    }
  });
}

let soundTimer = null;
function saveSoundSoon() {
  clearTimeout(soundTimer);
  soundTimer = setTimeout(() => {
    const part = {};
    for (const k of Object.keys(SOUND_DEFAULTS)) part[k] = snd(k);
    saveConfig(part);
  }, 400);
}

/** Pone al día todos los controles de sonido visibles (preparación y pausa). */
function syncSoundUI() {
  const ready = state.stems.status === 'ready';
  const mode = effectiveMode();
  document.querySelectorAll('.sound').forEach((box) => {
    const global = box.parentElement.dataset.scope === 'global';
    box.querySelectorAll('[data-k=audioMode] button').forEach((b) => {
      b.classList.toggle('on', b.dataset.v === (global ? snd('audioMode') : mode));
      b.disabled = !global && b.dataset.v !== 'original' && !ready;
    });
    box.querySelectorAll('input[type=range]').forEach((r) => {
      r.value = Math.round(snd(r.dataset.k) * 100);
      const v = r.parentElement.querySelector('.v');
      if (v) v.textContent = r.value + ' %';
    });
    const sel = box.querySelector('select[data-k=voicePreset]');
    if (sel) sel.value = snd('voicePreset');
    const go = box.querySelector('.guide-only');
    if (go) go.style.display = global || mode === 'guide' || mode === 'help' ? '' : 'none';
    if (!box.querySelector('.stem-status')) return;
    const st = state.stems;
    const txt = {
      ready: 'Pista sin voz lista.',
      none: 'Esta canción aún no tiene pista sin voz.',
      processing: `${st.stage || 'Procesando'}… ${Math.round((st.progress || 0) * 100)} %`,
      unavailable: 'El separador de voz no está instalado.',
      error: 'Error: ' + (st.error || ''),
    }[st.status] || '';
    box.querySelector('.stem-status').textContent = txt;
    box.querySelector('.stem-make').style.display = st.status === 'none' || st.status === 'error' ? '' : 'none';
  });
}

/** Pista pedida para esta canción (si no se eligió, la de Ajustes). */
const wantedMode = () => state.modeOverride ?? snd('audioMode');
const isDuetSong = () => (state.current?.parsed?.tracks?.length || 0) > 1;
function effectiveMode() {
  let m = wantedMode();
  if (m === 'partner') m = 'instrumental';
  return m !== 'original' && state.stems.status === 'ready' ? m : 'original';
}
// Dúo con "Sin voz": se quita solo la voz de quien canta; la otra parte la sigue cantando la voz
// original (el juego sube la pista de voces solo en las líneas del cantante que nadie eligió).
const partnerOn = () => effectiveMode() === 'instrumental' && isDuetSong();

function watchStems(id, post = false) {
  clearInterval(state.stemPoll);
  const check = async (method) => {
    try {
      const st = await api(`/api/song/${id}/stems`, method ? { method } : undefined);
      if (state.current?.id !== id) return;
      const wasReady = state.stems.status === 'ready';
      state.stems = st;
      syncSoundUI();
      if (st.status !== 'processing') clearInterval(state.stemPoll);
      if (!wasReady && st.status === 'ready' && state.game && wantedMode() !== 'original') switchAudio();
    } catch {}
  };
  state.stems = { status: 'none' };
  check(post ? 'POST' : null);
  state.stemPoll = setInterval(() => check(), 1000);
}
function makeStems() {
  if (state.current) watchStems(state.current.id, true);
}

function audioSources() {
  const song = state.current;
  const mode = effectiveMode();
  if (mode === 'original') return { main: fileUrl(song.id, song.audio), guide: null };
  return { main: state.stems.instrumental, guide: mode === 'guide' || mode === 'help' || partnerOn() ? state.stems.vocals : null };
}

/** Aplica volúmenes y efectos al momento. */
function applySound() {
  $('#audio').volume = Math.min(1, snd('musicVol'));
  // en modo Ayuda / Otra voz el volumen de la voz lo maneja el juego (sube solo cuando corresponde)
  if (effectiveMode() !== 'help' && !partnerOn()) $('#audio-voice').volume = Math.min(1, snd('guideVol'));
  if (state.game) state.game.partnerMax = Math.min(1, snd('musicVol'));
  for (const fx of state.fx) {
    fx.setPreset(snd('voicePreset'));
    fx.setVolume(snd('monitorVol'));
  }
}

/** Cambiar de pista en plena canción (desde la pausa), sin perder el lugar. */
async function switchAudio() {
  const g = state.game;
  if (!g) return;
  const audio = $('#audio');
  const voice = $('#audio-voice');
  const { main, guide } = audioSources();
  const t = audio.currentTime;
  const wasPlaying = !g.paused;
  if (wasPlaying) g.pause();
  const load = (el, url) => new Promise((r) => {
    if (!url) { el.pause(); el.removeAttribute('src'); el.load(); return r(); }
    if (el.getAttribute('src') === url) { el.currentTime = t; return r(); }
    el.src = url;
    el.addEventListener('loadedmetadata', () => { el.currentTime = t; r(); }, { once: true });
  });
  await Promise.all([load(audio, main), load(voice, guide)]);
  g.extraAudio = guide ? [voice] : [];
  g.helpVoice = effectiveMode() === 'help' ? voice : null;
  if (!g.helpVoice) g.help = { level: 0 };
  g.partnerVoice = partnerOn() ? voice : null;
  g.partnerMax = Math.min(1, snd('musicVol'));
  g.partner = { level: 0, spans: g.partnerVoice ? g.partnerSpans() : [] };
  if (!g.partnerVoice && voice.getAttribute('src')) voice.volume = Math.min(1, snd('guideVol'));
  applySound();
  if (wasPlaying) g.resume();
}

// ------------------------------------------------------------ partida

async function startGame({ intro = false, players = null } = {}) {
  if (!players) {
    players = readSetupPlayers();
    saveSetupToConfig();
  }
  close('setup');
  cancelAutoNext();
  stopPreview();
  stopMicTest();
  const song = state.current;
  remember(song.id);
  // Si venía de la cola, sale de la cola ahora que se canta
  if (state.queueItem) {
    await api(`/api/queue/${state.queueItem.id}/take`, { method: 'POST' }).catch(() => {});
    state.lastQueueItem = state.queueItem;
    state.queueItem = null;
  } else if (intro) state.lastQueueItem = null;
  const djMode = intro ? await djIntro(song, players.map((p) => p.name), state.lastQueueItem?.requestedBy) : null;

  const audio = $('#audio');
  const voice = $('#audio-voice');
  const video = $('#video');
  const src = audioSources();
  audio.src = src.main;
  if (src.guide) voice.src = src.guide;
  else { voice.removeAttribute('src'); voice.load(); }
  video.removeAttribute('src');
  video.load();
  $('#bg-cover').src = song.background ? fileUrl(song.id, song.background) : song.cover ? fileUrl(song.id, song.cover) : '';
  $('#video-note').textContent = '';
  show('play');

  watchVideo(song.id, (st) => {
    if (st.status === 'ready' && !video.getAttribute('src')) {
      video.src = st.url;
      $('#video-note').textContent = '';
    } else if (st.status === 'converting') {
      $('#video-note').textContent = `Preparando video… ${Math.round((st.progress || 0) * 100)} %`;
    } else if (st.status !== 'ready') {
      $('#video-note').textContent = '';
    }
  });

  // Micrófonos
  const inputs = [];
  for (const p of players) {
    try {
      inputs.push(await mics.input({ deviceId: p.deviceId, channel: p.channel }));
    } catch (e) {
      console.warn('Micrófono no disponible', e);
      inputs.push(null);
    }
  }

  // Retorno: la voz de cada jugador por los parlantes, con efectos
  state.fx = inputs.filter(Boolean).map((inp) => {
    const fx = new VoiceFX(inp.ctx);
    inp.node.connect(fx.input);
    return fx;
  });
  applySound();
  renderSound($('#pause-sound'));

  const loaded = (el) => new Promise((r) => (el.readyState >= 1 ? r() : el.addEventListener('loadedmetadata', r, { once: true })));
  await loaded(audio);
  if (src.guide) await loaded(voice);
  state.game = new Game({
    canvas: $('#canvas'),
    audio,
    extraAudio: src.guide ? [voice] : [],
    helpVoice: effectiveMode() === 'help' ? voice : null,
    helpMax: Math.max(0.15, Math.min(1, snd('guideVol') * 1.3)),
    partnerVoice: partnerOn() ? voice : null,
    partnerMax: Math.min(1, snd('musicVol')),
    video,
    song: song.parsed,
    players: players.map((p, i) => ({ ...p, input: inputs[i] })),
    micDelayMs: state.config.micDelayMs || 0,
  });
  state.game.onEnd = showResults;
  // ayuda más fina: medir dónde el cantante original canta más fuerte
  if (effectiveMode() === 'help' && src.guide) state.game.analyzeLoudness(src.guide);
  state.lastPlayers = players;
  await state.game.start();
  if (djMode === 'over') djTalkOverIntro();
}

function endGame() {
  clearInterval(state.videoPoll);
  state.game?.stop();
  state.game = null;
  state.fx.forEach((fx) => fx.disconnect());
  if (state.djOverIntro !== undefined) { djAudio.pause(); $('#dj-banner').classList.add('hidden'); }
  state.fx = [];
  $('#audio-voice').pause();
  mics.closeAll();
  close('pause');
  const v = $('#video');
  v.pause();
  v.removeAttribute('src');
  v.load();
}

$('#pause').addEventListener('click', (e) => {
  const act = e.target.closest('button')?.dataset.act;
  if (!act) return;
  const g = state.game;
  if (act === 'resume') { close('pause'); g?.resume(); }
  if (act === 'restart') { endGame(); startGame({ players: state.lastPlayers }); }
  if (act === 'finish') { close('pause'); g?.finish(); }
  if (act === 'exit') { endGame(); if (state.party && !state.party.done) { show('party'); } else show('library'); }
});

// ------------------------------------------------------------ resultados

const RANKS = [
  [9000, '⭐ Estrella del karaoke'],
  [8000, '🎤 Profesional'],
  [6500, '🎶 Muy buen cantante'],
  [5000, '🙂 Buen intento'],
  [3000, '🎵 Aficionado'],
  [1000, '🐣 Principiante'],
  [0, '🙉 ¿Estaba conectado el micrófono?'],
];

function showResults(results) {
  const song = state.current;
  const a = $('#audio');
  if (a.src) state.prevBed = { url: a.getAttribute('src'), start: Math.max(0, (a.duration || 120) * 0.45) };
  endGame();
  if (state.party?.current && !state.party.done) return partyAfterSong(results); // Modo Fiesta
  $('#res-title').textContent = `${song.artist} — ${song.title}`;
  $('#res-cards').innerHTML = results
    .map((r, i) => `<div class="res-card" style="--c:${r.color}">
      ${state.lastPlayers?.[i]?.profileId ? avatarHtml(profileById(state.lastPlayers[i].profileId)) : ''}
      <div class="name">${esc(r.name)}</div>
      <div class="score">${r.score.toLocaleString('es')}</div>
      <div class="rank">${RANKS.find(([min]) => r.score >= min)[1]}</div>
      <div class="stat">Notas acertadas: ${r.notesPct} %</div>
      <div class="stat">Líneas perfectas: ${r.perfectLines} de ${r.lines}</div>
      ${r.goldenTotal ? `<div class="stat">Notas doradas: ${r.goldenHit} de ${r.goldenTotal}</div>` : ''}
    </div>`)
    .join('');
  show('results');
  const rec = showRecords(song, results);
  updateQueueUI();
  $('#res-dj').classList.add('hidden');
  $('#res-qr').classList.add('hidden');
  if (djOn() && autoOn() && state.lastQueueItem !== undefined && (nextReady() || state.lastQueueItem)) djTransition(song, results, rec);
  else {
    djOutro(results);
    maybeAutoNext();
  }
  $('#res-back').focus();
}
/**
 * Entre canciones de la cola: el DJ dice todo de una vez (reacción, enlace, avisos y la siguiente)
 * sobre el final de la canción que terminó, y luego la siguiente parte directo.
 */
async function djTransition(song, results, recPromise) {
  const token = (state.transToken = Symbol());
  const next = nextReady();
  await new Promise((r) => setTimeout(r, 700));
  const rec = await recPromise;
  const best = Math.max(...results.map((r) => r.score));
  if (best >= 6000) djfx.applause(best >= 8500 ? 5 : 3.5, best >= 8500 ? 1.3 : 1);
  const r = await djSpeak('/api/dj/transicion', {
    results, songId: song.id, newRecord: !!rec?.newRecord?.length && rec.prevBest > 0,
    next: next ? { songId: next.songId, singers: next.singers, requestedBy: next.requestedBy } : null,
    afterNext: nextReady(1) ? { singers: nextReady(1).singers } : null,
    queueLeft: Math.max(0, state.queue.filter((x) => !x.pending).length - 1),
  });
  if (state.transToken !== token || !$('#results').classList.contains('active')) return;
  if (r.showQr) showResultsQr();
  if (next) $('#res-next').textContent = `▶ Siguiente: ${next.title} (${next.singers.join(' y ')}) — o espera al DJ`;
  if (r.text) {
    $('#res-dj .t').textContent = r.text;
    $('#res-dj').classList.remove('hidden');
  }
  // música de fondo: el final de la canción que terminó
  if (state.prevBed && state.config.interlude !== 'silence') {
    if (state.config.interlude === 'ambient') djfx.startAmbience();
    else djfx.startBed(state.prevBed.url, state.prevBed.start, 0.3);
  }
  if (r.url) {
    await new Promise((res) => setTimeout(res, best >= 6000 ? 900 : 300));
    djfx.duck(true);
    djAudio.src = r.url;
    await new Promise((res) => { djAudio.onended = res; djAudio.play().catch(res); });
    djfx.duck(false);
  }
  if (state.transToken !== token || !$('#results').classList.contains('active')) return;
  const it = nextReady();
  if (!it || !autoOn()) return; // cola vacía: se queda en resultados con el QR
  const pause = +state.config.handoverSec || 0;
  for (let k = pause; k > 0; k--) {
    if (state.transToken !== token || !$('#results').classList.contains('active')) return;
    $('#res-next').textContent = `🎤 ¡${it.singers.join(' y ')}, al micrófono! Empezamos en ${k}…`;
    await new Promise((res) => setTimeout(res, 1000));
  }
  if (state.transToken !== token || !$('#results').classList.contains('active')) return;
  djfx.stopBed(0.8);
  djfx.stopAmbience();
  startQueueItem(it, { introduced: true });
}

async function showResultsQr() {
  const lan = await api('/api/lan').catch(() => ({}));
  if (!lan.qr) return;
  $('#res-qr .qr').innerHTML = lan.qr;
  $('#res-qr .u').textContent = lan.url;
  $('#res-qr').classList.remove('hidden');
}

/** Guardar puntajes y mostrar los mejores de la canción. */
async function showRecords(song, results) {
  $('#res-records').innerHTML = '';
  const diffs = state.lastPlayers || [];
  recordsCache.delete(song.id);
  const r = await api('/api/records', { method: 'POST', body: JSON.stringify({ songId: song.id, results: results.map((x, i) => ({ ...x, difficulty: diffs[i]?.difficulty, profileId: diffs[i]?.profileId || null })) }) }).catch(() => null);
  if (!r) return null;
  state.lastRecord = r.newRecord.length ? { names: r.newRecord, prevBest: r.prevBest } : null;
  // marca de nuevo récord en la tarjeta del jugador
  document.querySelectorAll('#res-cards .res-card').forEach((card, i) => {
    if (r.newRecord.includes(results[i]?.name) && r.prevBest > 0) card.insertAdjacentHTML('beforeend', '<div class="new-record">🏆 ¡Nuevo récord!</div>');
  });
  const names = new Set(results.map((x) => x.name));
  const diffName = { easy: 'fácil', medium: 'normal', hard: 'difícil' };
  $('#res-records').innerHTML = `<h3>🏆 Mejores puntajes de esta canción</h3><ol>${r.top.slice(0, 5).map((e) =>
    `<li class="${names.has(e.name) && results.some((x) => x.name === e.name && Math.round(x.score) === e.score) ? 'me' : ''}">${esc(e.name)} — ${e.score.toLocaleString('es')}${e.difficulty ? ` <span class="small">(${diffName[e.difficulty] || e.difficulty})</span>` : ''}</li>`).join('')}</ol>`;
  return r;
}

$('#res-back').addEventListener('click', () => { state.transToken = null; cancelAutoNext(); stopDJ(); show('library'); });
$('#res-again').addEventListener('click', () => { state.transToken = null; cancelAutoNext(); stopDJ(); startGame({ players: state.lastPlayers }); });
$('#res-next').addEventListener('click', () => {
  state.transToken = null;
  const it = nextReady();
  if (it) startQueueItem(it);
});

// ------------------------------------------------------------ avance automático de la cola

const AUTO_SECONDS = 15;
let autoTimer = null;
const autoOn = () => state.config.autoQueue !== false;

/** En la pantalla de resultados: cuenta regresiva y pasa sola a la siguiente de la cola. */
function maybeAutoNext() {
  if (state.transToken) return; // el DJ está haciendo la transición
  if (!autoOn() || autoTimer || !nextReady() || !$('#results').classList.contains('active')) return;
  let left = AUTO_SECONDS;
  const tick = () => {
    const next = nextReady();
    if (!next || !$('#results').classList.contains('active')) return cancelAutoNext();
    $('#res-next').textContent = `▶ Siguiente en ${left}: ${next.title} (${next.singers.join(' y ')})`;
    if (left-- <= 0) {
      cancelAutoNext();
      startQueueItem(next);
    }
  };
  tick();
  autoTimer = setInterval(tick, 1000);
}
function cancelAutoNext() {
  clearInterval(autoTimer);
  autoTimer = null;
}

/** Cantar un pedido de la cola directo, con la configuración de Ajustes (sin ventana de preparación). */
async function startQueueItem(it, { introduced = false } = {}) {
  cancelAutoNext();
  stopDJ();
  state.transToken = null;
  $('#res-qr').classList.add('hidden');
  close('queue');
  close('setup');
  stopPreview();
  let song = state.songs.find((s) => s.id === it.songId);
  if (!song) {
    // puede ser recién creada y la lista local aún no la tiene: pedir la lista otra vez antes de descartarla
    await loadLibrary().catch(() => {});
    song = state.songs.find((s) => s.id === it.songId);
  }
  if (!song) {
    await api(`/api/queue/${it.id}`, { method: 'DELETE' });
    return;
  }
  const full = await api(`/api/song/${song.id}`);
  const parsed = parseSong(full.text);
  state.current = { ...full, parsed };
  state.queueItem = it;
  state.modeOverride = it.audioMode;
  await prepareStems(full, it.audioMode);
  const names = it.singers.length ? it.singers : ['Invitado'];
  const duet = parsed.tracks.length > 1;
  const together = duet && /^jun|^tog/i.test(parsed.headers.DUETMODE || '');
  const n = together ? 1 : duet ? 2 : Math.min(2, names.length);
  const players = Array.from({ length: n }, (_, i) => {
    const c = state.config.players[i] || {};
    return {
      profileId: together ? null : it.profileIds?.[i] || null,
      name: together ? names.join(' y ') : names[i] || names[0],
      difficulty: c.difficulty || state.config.difficulty || 'medium',
      deviceId: c.deviceId || 'default',
      channel: c.channel || 'mix',
      track: together ? 'all' : duet ? i : 0,
    };
  });
  await startGame({ intro: !introduced, players });
}

/** Si pidió cantar sin la voz original y la pista aún se está separando, esperar mostrando el avance. */
async function prepareStems(song, mode) {
  state.stems = { status: 'none' };
  if (mode === 'original') return;
  let st = await api(`/api/song/${song.id}/stems`).catch(() => ({ status: 'error' }));
  if (st.status === 'none') st = await api(`/api/song/${song.id}/stems`, { method: 'POST' });
  if (st.status === 'processing') {
    showDJCard(song, [], 'Preparando la pista sin voz…');
    const t0 = Date.now();
    while (st.status === 'processing' && Date.now() - t0 < 120000) {
      $('#dj-line').textContent = `Preparando la pista sin voz… ${Math.round((st.progress || 0) * 100)} %`;
      await new Promise((r) => setTimeout(r, 1000));
      st = await api(`/api/song/${song.id}/stems`).catch(() => ({ status: 'error' }));
    }
  }
  state.stems = st;
}

// ------------------------------------------------------------ ajustes

$('#btn-settings').addEventListener('click', openSettings);
async function openSettings() {
  stopPreview();
  $('#set-dir').value = state.config.songsDir || '';
  $('#set-delay').value = state.config.micDelayMs || 0;
  $('#set-delay-v').textContent = state.config.micDelayMs || 0;
  open('settings');
  renderSound($('#set-sound'), 'global');
  $('#set-auto').checked = autoOn();
  const st = await api('/api/dj/status');
  $('#set-pin').value = state.config.duenoPin || '';
  $('#set-dj').checked = state.config.djEnabled !== false;
  $('#set-dj-voice').innerHTML = st.voices.map((v) => `<option value="${v}">${djVoiceName(v)}</option>`).join('') || '<option>Sin voces instaladas</option>';
  $('#set-dj-voice').value = state.config.djVoice || st.voices[0] || '';
  $('#set-interlude').value = state.config.interlude || 'dynamic';
  $('#set-handover').value = String(state.config.handoverSec || 0);
  await startMicTest();
}
$('#set-delay').addEventListener('input', (e) => ($('#set-delay-v').textContent = e.target.value));
$('#set-delay').addEventListener('change', (e) => saveConfig({ micDelayMs: +e.target.value }));
$('#set-pick').addEventListener('click', async () => {
  if (!window.desktop) return;
  const dir = await window.desktop.pickFolder(state.config.songsDir);
  if (!dir) return;
  await saveConfig({ songsDir: dir });
  $('#set-dir').value = dir;
  await loadLibrary();
});
$('#set-rescan').addEventListener('click', () => loadLibrary(true));
$('#set-close').addEventListener('click', () => {
  stopMicTest();
  close('settings');
});

let micTest = null;
async function startMicTest() {
  stopMicTest();
  const box = $('#set-mics');
  const cfg = state.config.players.slice(0, 2);
  deviceCache = deviceCache || (await mics.listDevices());
  const opts = (list, sel) => list.map(([v, t]) => `<option value="${esc(v)}"${v === sel ? ' selected' : ''}>${esc(t)}</option>`).join('');
  const devs = [['default', 'Micrófono predeterminado de Windows']].concat(
    deviceCache.filter((d) => d.deviceId !== 'default' && d.deviceId !== 'communications').map((d) => [d.deviceId, d.label || 'Micrófono']));
  box.innerHTML = cfg.map((p, i) => `<div class="player" style="--c:${PLAYER_COLORS[i]}" data-i="${i}">
      <div><label>Jugador ${i + 1}: micrófono</label><select data-k="deviceId">${opts(devs, p.deviceId || 'default')}</select></div>
      <div><label>Canal</label><select data-k="channel">${opts(CHANNELS, p.channel || 'mix')}</select></div>
      <div><label>Dificultad</label><select data-k="difficulty">${opts(DIFFS, p.difficulty || state.config.difficulty || 'medium')}</select></div>
      <div><label>Prueba: canta una nota larga</label><div class="meter"><i id="mt-l${i}"></i></div><div class="mic-note" id="mt-n${i}"></div></div>
    </div>`).join('')
    + `<p class="muted small">Esto usa la cola automática: el primer nombre del pedido canta en el micrófono del jugador 1 y el segundo en el del jugador 2.</p>`;
  if (!box.dataset.bound) {
    box.dataset.bound = '1';
    box.addEventListener('change', async (e) => {
      const k = e.target.dataset.k;
      const i = +e.target.closest('.player')?.dataset.i;
      if (!k || Number.isNaN(i)) return;
      state.config.players[i] = { ...state.config.players[i], [k]: e.target.value };
      await saveConfig({ players: state.config.players });
      if (k !== 'difficulty') startMicTest();
    });
  }
  const inputs = [];
  for (const p of cfg) {
    try { inputs.push(await mics.input(p)); } catch { inputs.push(null); }
  }
  const loop = () => {
    inputs.forEach((inp, i) => {
      if (!inp) { $('#mt-n' + i).textContent = 'Micrófono no disponible'; return; }
      const r = inp.read();
      $('#mt-l' + i).style.width = Math.min(100, r.level * 1200) + '%';
      $('#mt-n' + i).textContent = r.midi != null ? `Nota: ${midiToName(r.midi)}  (${Math.round(r.freq)} Hz)` : r.level > inp.threshold ? '…' : 'Silencio';
    });
    micTest = requestAnimationFrame(loop);
  };
  loop();
}
function stopMicTest() {
  if (micTest) cancelAnimationFrame(micTest);
  micTest = null;
  if (!state.game) mics.closeAll();
}

// ------------------------------------------------------------ teclado

// Moverse con flechas por cualquier pantalla o ventana (teclado del PC y control remoto del celular):
// las flechas saltan al botón más cercano en esa dirección, Enter lo aprieta.
const NAV_SEL = 'button, input:not([type=hidden]), select, textarea, a[href], [tabindex]:not([tabindex="-1"]), .pf-card';
function navRoot() {
  const ovs = [...document.querySelectorAll('.overlay:not(.hidden)')];
  return ovs[ovs.length - 1] || document.querySelector('.screen.active');
}
function navItems(root) {
  return [...root.querySelectorAll(NAV_SEL)].filter((el) => {
    if (el.disabled || el.closest('.hidden') || el.classList.contains('cyc-a')) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
  });
}
function navFocus(el) {
  document.body.classList.add('kb-nav');
  if (!/^(BUTTON|INPUT|SELECT|TEXTAREA|A)$/.test(el.tagName) && !el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1'); // tarjetas hechas con div
  el.focus({ preventScroll: true });
  // mostrar la fila completa (con su texto de ayuda), no solo el botón
  const row = el.closest('.field, .player > div, .srow') || el;
  row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  // si es la última opción de un cuadro con desplazamiento, bajar hasta el fondo para que se vea entera
  let sc = row.parentElement;
  while (sc && !(sc.scrollHeight > sc.clientHeight + 2 && /auto|scroll/.test(getComputedStyle(sc).overflowY))) sc = sc.parentElement;
  if (sc && sc !== document.body && !navItems(sc).some((x) => row.compareDocumentPosition(x) & Node.DOCUMENT_POSITION_FOLLOWING && !row.contains(x))) sc.scrollTop = sc.scrollHeight;
  if (el.classList.contains('card') && el.dataset.i) select(+el.dataset.i);
}
function navMove(root, key) {
  const items = navItems(root);
  if (!items.length) return;
  const cur = root.contains(document.activeElement) && items.includes(document.activeElement) ? document.activeElement : null;
  if (!cur) return navFocus(items.find((x) => x.matches('.btn.big:not(.ghost), .tile.big')) || items[0]);
  const a = cur.getBoundingClientRect();
  const ax = a.left + a.width / 2, ay = a.top + a.height / 2;
  let best = null, bestScore = Infinity;
  for (const el of items) {
    if (el === cur) continue;
    const b = el.getBoundingClientRect();
    const dx = b.left + b.width / 2 - ax, dy = b.top + b.height / 2 - ay;
    const [main, side] = key === 'ArrowRight' ? [dx, dy] : key === 'ArrowLeft' ? [-dx, dy] : key === 'ArrowDown' ? [dy, dx] : [-dy, dx];
    if (main <= 2) continue;
    // si se superponen en el otro eje (misma fila/columna) se prefiere aunque esté más lejos
    const overlap = key === 'ArrowRight' || key === 'ArrowLeft' ? Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) : Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const score = main + Math.abs(side) * (overlap > 0 ? 0.5 : 3);
    if (score < bestScore) { bestScore = score; best = el; }
  }
  // desde los botones fijos de abajo, ▲ va siempre a la última opción (aunque esté fuera de la vista)
  const foot = cur.closest('.row.end');
  if (foot && key === 'ArrowUp') best = items.filter((x) => !foot.contains(x) && (x.compareDocumentPosition(foot) & Node.DOCUMENT_POSITION_FOLLOWING)).pop() || best;
  if (!best) return;
  // al entrar a un grupo de opciones, caer en la que está elegida
  const g = best.closest('.seg, .pf-pick');
  if (g && !g.contains(cur)) best = g.querySelector('button.on:not(.hidden)') || best;
  navFocus(best);
}
/** true si la tecla quedó atendida. */
function navKey(e, root) {
  const el = document.activeElement;
  const inRoot = el && root.contains(el) && el !== document.body;
  const horiz = e.key === 'ArrowLeft' || e.key === 'ArrowRight';
  if (e.key.startsWith('Arrow')) {
    if (inRoot && el.tagName === 'TEXTAREA') return false;
    // grupo de opciones (botones lado a lado, como Original / Sin voz / Voz guía): ◀ ▶ elige la vecina, como en una consola
    const grp = inRoot && horiz && el.tagName === 'BUTTON' && el.closest('.seg, .pf-pick');
    if (grp && grp.id !== 'view-switch') {
      e.preventDefault();
      const bs = [...grp.querySelectorAll('button')].filter((b) => !b.closest('.hidden') && b.getBoundingClientRect().width > 0);
      const nb = bs[bs.indexOf(el) + (e.key === 'ArrowRight' ? 1 : -1)];
      if (nb) { navFocus(nb); if (!nb.classList.contains('on')) nb.click(); }
      return true;
    }
    if (inRoot && horiz && el.tagName === 'INPUT' && !/^(checkbox|radio|range|button)$/.test(el.type)) return false; // mover el cursor del texto
    if (inRoot && horiz && (el.type === 'range' || el.tagName === 'SELECT')) {
      if (e.isTrusted) return true; // el navegador ya lo cambia solo
      const d = e.key === 'ArrowRight' ? 1 : -1;
      if (el.type === 'range') { d > 0 ? el.stepUp() : el.stepDown(); el.dispatchEvent(new Event('input', { bubbles: true })); }
      else el.selectedIndex = Math.max(0, Math.min(el.options.length - 1, el.selectedIndex + d));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      e.preventDefault();
      return true;
    }
    e.preventDefault();
    navMove(root, e.key);
    return true;
  }
  if (e.key === 'Enter' && inRoot) {
    if (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !/^(checkbox|radio|button)$/.test(el.type))) return false;
    if (el.tagName === 'SELECT') { el.selectedIndex = (el.selectedIndex + 1) % el.options.length; el.dispatchEvent(new Event('change', { bubbles: true })); }
    else el.click();
    e.preventDefault();
    return true;
  }
  return false;
}
document.addEventListener('mousedown', () => document.body.classList.remove('kb-nav'));

document.addEventListener('keydown', (e) => {
  if (e.key === 'F11') { e.preventDefault(); window.desktop?.toggleFullscreen(); return; }
  // Flechas/Enter genéricos en ventanas y pantallas de menú (no en la biblioteca ni el editor, que tienen los suyos)
  if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter'].includes(e.key) && !$('#studio').classList.contains('active') && !isOpen('dj')) {
    const root = navRoot();
    const isOverlay = root?.classList.contains('overlay');
    const playing = $('#play').classList.contains('active');
    const ae = document.activeElement;
    // en la biblioteca, la grilla de canciones y el buscador usan su propio movimiento
    const libGrid = root?.id === 'library' && (!root.contains(ae) || ae === $('#search') || ae.classList.contains('card'));
    if (root && (isOverlay || (!playing && !libGrid)) && navKey(e, root)) return;
  }
  // Atrás en pantallas sin ventana abierta: volver al menú principal
  if (e.key === 'Escape' && !document.querySelector('.overlay:not(.hidden)') && document.activeElement !== $('#search')) {
    const scr = document.querySelector('.screen.active');
    const back = scr && scr.id !== 'play' && scr.id !== 'studio' && [...scr.querySelectorAll('[data-go="home"]')].find((b) => b.getBoundingClientRect().width > 0);
    if (back) { e.preventDefault(); back.click(); return; }
  }

  // Menú y Modo Fiesta: sin atajos de biblioteca
  if (['home', 'party', 'party-setup'].some((id) => $('#' + id).classList.contains('active')) && !isOpen('profiles') && !isOpen('pf-edit') && !isOpen('settings') && !isOpen('queue')) return;
  // Partida
  if ($('#play').classList.contains('active')) {
    if (e.key === 'Escape' || e.key === ' ' || e.key === 'p') {
      e.preventDefault();
      if (!state.game) return;
      if (isOpen('pause')) { close('pause'); state.game.resume(); }
      else { state.game.pause(); open('pause'); }
    }
    return;
  }
  if (isOpen('setup')) {
    if (e.key === 'Escape') $('#setup-cancel').click();
    return;
  }
  if (isOpen('dj') && (e.key === 'Enter' || e.key === 'Escape' || e.key === ' ')) {
    e.preventDefault();
    stopDJ();
    return;
  }
  if (isOpen('queue')) {
    if (e.key === 'Escape') close('queue');
    return;
  }
  if (isOpen('pf-edit')) {
    if (e.key === 'Escape') $('#pf-cancel').click();
    return;
  }
  if (isOpen('profiles')) {
    if (e.key === 'Escape') close('profiles');
    return;
  }
  if ($('#studio').classList.contains('active')) {
    const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName);
    if (editor.active && !typing && editor.key(e)) e.preventDefault();
    else if (editor.active && typing && e.key === 'Escape') document.activeElement.blur();
    return;
  }
  if (isOpen('settings')) {
    if (e.key === 'Escape') $('#set-close').click();
    return;
  }
  if ($('#results').classList.contains('active')) {
    if (e.key === 'Escape') show('library');
    return;
  }

  // Biblioteca
  const inSearch = document.activeElement === $('#search');
  const cols = gridColumns();
  const moves = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols, PageDown: cols * 3, PageUp: -cols * 3 };
  // ▲ en el carrusel (o desde la primera fila): subir a la barra de arriba (cola, perfiles, crear, ajustes…)
  if (e.key === 'ArrowUp' && !inSearch && (state.view === 'carousel' || state.sel < cols)) {
    e.preventDefault();
    const bar = navItems($('#library .topbar')).filter((x) => x.tagName === 'BUTTON' && !x.closest('#view-switch'));
    const target = bar.find((x) => x.id === 'btn-queue') || bar[0];
    if (target) navFocus(target);
    return;
  }
  if (e.key in moves && !(inSearch && (e.key === 'ArrowLeft' || e.key === 'ArrowRight'))) {
    e.preventDefault();
    if (inSearch) $('#search').blur();
    select(state.sel + moves[e.key]);
  } else if (e.key === 'Enter' && state.shown[state.sel]) {
    e.preventDefault();
    openSetup(state.shown[state.sel]);
  } else if (e.key === 'Escape' && inSearch) {
    $('#search').value = '';
    filter();
    $('#search').blur();
  } else if (!inSearch && e.key.length === 1 && !e.ctrlKey && !e.altKey) {
    $('#search').focus(); // empezar a escribir = buscar
  }
});


// ------------------------------------------------------------ cola de canciones

state.queue = [];
/** Primera canción de la cola que ya está lista (las pedidas desde YouTube tardan en prepararse). */
const nextReady = (skip = 0) => state.queue.filter((x) => !x.pending)[skip] || null;
function connectEvents() {
  const ev = new EventSource('/api/events');
  ev.addEventListener('queue', (e) => {
    state.queue = JSON.parse(e.data);
    updateQueueUI();
  });
  // una canción nueva quedó lista (p. ej. pedida desde el celular): traer la lista nueva sin reiniciar
  ev.addEventListener('library', () => { loadLibrary().catch(() => {}); });
  ev.addEventListener('perfiles', (e) => {
    state.profiles = JSON.parse(e.data);
    if (isOpen('profiles')) renderProfiles();
  });
  ev.addEventListener('aviso', (e) => {
    const t = JSON.parse(e.data).text;
    $('#lib-info').textContent = '⚠ ' + t;
  });
  // Control remoto del dueño (celular con clave)
  ev.addEventListener('control', (e) => {
    const c = JSON.parse(e.data);
    if (c.key) return document.dispatchEvent(new KeyboardEvent('keydown', { key: c.key, bubbles: true }));
    const g = state.game;
    if (c.a === 'pausa' && g && !isOpen('pause')) { g.pause(); open('pause'); }
    if (c.a === 'seguir' && g && isOpen('pause')) { close('pause'); g.resume(); }
    if (c.a === 'saltar' && g) { close('pause'); g.finish(); }
    if (c.a === 'menu') { if (g) endGame(); for (const id of ['pause', 'setup', 'queue', 'settings', 'profiles']) if (isOpen(id)) close(id); show('home'); }
    if (c.a === 'volumen') { state.config.musicVol = c.v; applySound(); }
  });
  ev.onerror = () => { ev.close(); setTimeout(connectEvents, 3000); };
}

function updateQueueUI() {
  updateHomeQueue();
  $('#queue-count').textContent = state.queue.length || '';
  const next = nextReady();
  const btn = $('#res-next');
  btn.classList.toggle('hidden', !next);
  if (next && !autoTimer) btn.textContent = `▶ Siguiente: ${next.title} (${next.singers.join(' y ')})`;
  maybeAutoNext();
  $('#queue-auto').checked = autoOn();
  $('#queue-start').disabled = !nextReady();
  if (!isOpen('queue')) return;
  $('#queue-list').innerHTML = state.queue.length
    ? state.queue.map((it, i) => it.pending ? `<div class="qitem" data-id="${it.id}">
        <div class="n">${i + 1}</div><div class="ph"></div>
        <div><div class="t">⏳ ${esc(it.title)}</div><div class="s">Preparándose desde YouTube… ${Math.round((it.progress || 0) * 100)} % · 🎤 ${esc(it.singers.join(' y '))}</div></div>
        <div class="acts"><button data-a="del" title="Quitar">✕</button></div></div>` : `<div class="qitem" data-id="${it.id}">
        <div class="n">${i + 1}</div>
        ${it.cover ? `<img src="${esc(it.cover)}" alt="">` : '<div class="ph"></div>'}
        <div><div class="t">${esc(it.title)}</div><div class="s">${esc(it.artist)} · 🎤 ${esc(it.singers.join(' y '))}</div></div>
        <div class="acts">
          <button data-a="up" title="Subir">▲</button><button data-a="down" title="Bajar">▼</button>
          <button data-a="del" title="Quitar">✕</button><button data-a="play" class="play">▶ Cantar</button>
        </div></div>`).join('')
    : `<div class="empty">La cola está vacía.<br>Agrega canciones con "+ A la cola" o pídelas desde el celular.</div>`;
}

async function openQueue() {
  stopPreview();
  open('queue');
  updateQueueUI();
  if (!$('#qr').dataset.done) {
    const lan = await api('/api/lan').catch(() => ({}));
    $('#qr').innerHTML = lan.qr || '<p class="muted">No encontré la red Wi-Fi de este PC.</p>';
    $('#qr-url').textContent = lan.url || '';
    $('#qr').dataset.done = '1';
  }
}
$('#btn-queue').addEventListener('click', openQueue);
$('#queue-close').addEventListener('click', () => close('queue'));
$('#queue-start').addEventListener('click', () => nextReady() && startQueueItem(nextReady()));
$('#queue-auto').addEventListener('change', (e) => saveConfig({ autoQueue: e.target.checked }));
$('#queue-list').addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  const id = b?.closest('.qitem')?.dataset.id;
  if (!id) return;
  const a = b.dataset.a;
  if (a === 'up' || a === 'down') await api(`/api/queue/${id}/move?d=${a === 'up' ? -1 : 1}`, { method: 'POST' });
  if (a === 'del') await api(`/api/queue/${id}`, { method: 'DELETE' });
  if (a === 'play') startQueueItem(state.queue.find((x) => x.id === id));
});
function openQueueItem(it) {
  const song = it && state.songs.find((s) => s.id === it.songId);
  if (song) openSetup(song, it);
}

// ------------------------------------------------------------ DJ

const djAudio = $('#dj-audio');
const djfx = new DJSound(djAudio);
let djSkip = null;
const djVoiceName = (v) => ({ 'es_AR-daniela-high': 'DJ Mariana (Argentina)', 'es_MX-ald-medium': 'Voz alternativa (México, hombre)' })[v] || v;
const djOn = () => state.config.djEnabled !== false;

async function djSpeak(path, body) {
  try {
    const r = await api(path, { method: 'POST', body: JSON.stringify({ ...body, voice: state.config.djVoice }) });
    return r;
  } catch {
    return {};
  }
}

function showDJCard(song, singers, line = '…') {
  $('#dj-cover').src = song.cover ? fileUrl(song.id, song.cover) : '';
  $('#dj-title').textContent = song.title;
  $('#dj-artist').textContent = song.artist;
  $('#dj-singers').textContent = singers.length ? '🎤 ' + singers.join(' y ') : '';
  $('#dj-line').textContent = line;
  open('dj');
}

/** Duración (s) de un audio, sin reproducirlo. */
function audioDuration(url) {
  return new Promise((res) => {
    const a = new Audio();
    a.preload = 'metadata';
    a.onloadedmetadata = () => res(a.duration || Infinity);
    a.onerror = () => res(Infinity);
    a.src = url;
  });
}

/** Segundos de intro antes de la primera nota. */
function introSeconds(song) {
  const h = song.parsed.headers;
  const first = Math.min(...song.parsed.tracks.map((t) => t.lines[0]?.start ?? 0));
  return (h.GAP || 0) / 1000 + (first * 60) / ((h.BPM || 300) * 4) - (h.START || 0);
}

/**
 * El DJ presenta la canción. Devuelve 'over' si va a hablar ENCIMA de la intro de la canción
 * (cuando la intro es larga), o null si ya presentó en su pantalla.
 * Fondo ("interludio"): dinámico | anterior | ambiente | silencio. Pausa extra para cambiar de cantante.
 */
async function djIntro(song, singers, requestedBy) {
  if (!djOn()) return null;
  const mode = state.config.interlude || 'dynamic';
  const pause = +state.config.handoverSec || 0;
  const speech = djSpeak('/api/dj/intro', { songId: song.id, singers, requestedBy });
  showDJCard(song, singers);
  // ¿Alcanza a decirlo todo encima de la intro y terminar ANTES del 3-2-1?
  // Si la frase es más larga que la intro, habla aquí primero y la canción espera.
  const intro = introSeconds(song);
  let overIntro = mode === 'dynamic' && intro >= 9;
  if (overIntro) {
    const r = await Promise.race([speech, new Promise((res) => setTimeout(() => res({}), 12000))]);
    const dur = r.url ? await audioDuration(r.url) : Infinity;
    if (!(dur <= intro - 3 - 0.8)) overIntro = false;
  }

  const done = new Promise((r) => (djSkip = r));
  (async () => {
    // Fondo mientras habla
    const prev = state.prevBed;
    if (mode === 'ambient') await djfx.startAmbience();
    else if (mode !== 'silence') {
      if (prev && (mode === 'previous' || mode === 'dynamic')) await djfx.startBed(prev.url, prev.start);
      else await djfx.startBed(audioSources().main, song.previewStart ?? song.parsed?.headers?.PREVIEWSTART ?? 30);
    }
    if (overIntro) {
      // Habla encima de la intro: aquí solo la pausa para tomar el micrófono (si hay)
      if (pause) await countdown(pause, singers);
      djSkip?.();
      return;
    }
    await djfx.stinger();
    const r = await speech;
    if (!isOpen('dj')) return;
    $('#dj-line').textContent = r.text ? '“' + r.text + '”' : '';
    const afterSpeech = async () => {
      djfx.duck(false);
      if (pause) await countdown(pause, singers);
      setTimeout(() => djSkip?.(), pause ? 0 : 1200);
    };
    if (!r.url) return setTimeout(afterSpeech, 2500);
    djfx.duck(true);
    djAudio.src = r.url;
    djAudio.onended = afterSpeech;
    djAudio.play().catch(() => djSkip?.());
  })();
  const timeout = setTimeout(() => djSkip?.(), 30000 + pause * 1000);
  await done;
  clearTimeout(timeout);
  djSkip = null;
  djAudio.pause();
  djfx.stopBed(0.8);
  djfx.stopAmbience();
  close('dj');
  await new Promise((r) => setTimeout(r, 300));
  if (overIntro) {
    state.djOverIntro = speech; // se dice cuando empiece la canción
    return 'over';
  }
  return null;
}

/** Cuenta regresiva en la pantalla del DJ para que el siguiente tome el micrófono. */
async function countdown(sec, singers) {
  for (let k = sec; k > 0 && isOpen('dj'); k--) {
    $('#dj-line').textContent = `🎤 ¡${singers.join(' y ')}, al micrófono! Empezamos en ${k}…`;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** El DJ habla encima de la intro de la canción, bajando la música mientras tanto. */
async function djTalkOverIntro() {
  const speech = state.djOverIntro;
  state.djOverIntro = null;
  if (!speech) return;
  const r = await speech;
  if (!r.url || !state.game) return;
  const audio = $('#audio');
  const banner = $('#dj-banner');
  banner.querySelector('.t').textContent = r.text;
  banner.classList.remove('hidden');
  const full = audio.volume;
  const ramp = (to, ms) => new Promise((res) => {
    const from = audio.volume, t0 = performance.now();
    const step = () => {
      const k = Math.min(1, (performance.now() - t0) / ms);
      audio.volume = from + (to - from) * k;
      k < 1 ? requestAnimationFrame(step) : res();
    };
    step();
  });
  await ramp(full * 0.3, 400);
  djAudio.src = r.url;
  await new Promise((res) => {
    djAudio.onended = res;
    djAudio.play().catch(res);
  });
  await ramp(full, 900);
  banner.classList.add('hidden');
}

function djOutro(results) {
  if (!djOn()) return;
  const best = Math.max(...results.map((r) => r.score));
  if (best >= 6000) djfx.applause(best >= 8500 ? 5 : 3.5, best >= 8500 ? 1.3 : 1);
  djSpeak('/api/dj/outro', { results, songId: state.current?.id }).then((r) => {
    if (!r.url || !$('#results').classList.contains('active')) return;
    djAudio.src = r.url;
    setTimeout(() => djAudio.play().catch(() => {}), best >= 6000 ? 700 : 0);
  });
}

function stopDJ() {
  djAudio.pause();
  djfx.stopBed(0.4);
  djfx.stopAmbience();
  $('#dj-banner').classList.add('hidden');
  djSkip?.();
}

$('#set-auto').addEventListener('change', (e) => saveConfig({ autoQueue: e.target.checked }));
$('#set-pin').addEventListener('change', (e) => {
  const pin = e.target.value.replace(/\D/g, '');
  e.target.value = pin;
  saveConfig({ duenoPin: pin, duenoTokens: [] }); // clave nueva: los celulares deben volver a entrar
});
$('#set-pin').addEventListener('keydown', (e) => e.stopPropagation());
$('#set-dj').addEventListener('change', (e) => saveConfig({ djEnabled: e.target.checked }));
$('#set-dj-voice').addEventListener('change', (e) => saveConfig({ djVoice: e.target.value }));
$('#set-interlude').addEventListener('change', (e) => saveConfig({ interlude: e.target.value }));
$('#set-handover').addEventListener('change', (e) => saveConfig({ handoverSec: +e.target.value }));
$('#set-dj-test').addEventListener('click', async () => {
  const r = await djSpeak('/api/dj/say', { text: '¡Hola, hola! Soy DJ Mariana. ¿Quién se anima a cantar?' });
  if (!r.url) return;
  await djfx.stinger();
  djAudio.src = r.url;
  djAudio.onended = null;
  djAudio.play();
});
// ---- pronunciaciones de la DJ (se suman a las que ya conoce)
let prons = [];
async function loadProns() {
  prons = await api('/api/dj/pronunciacion').catch(() => []);
  $('#pron-list').innerHTML = prons.map((p, i) => `<div class="pron-row"><span class="e">${esc(p.escrito)}</span><span class="muted">→</span><span class="d">${esc(p.dice)}</span><button class="btn ghost icon-btn" data-pron-play="${i}" title="Escuchar">▶</button><button class="btn ghost icon-btn" data-pron-del="${i}" title="Quitar">✕</button></div>`).join('') || '<p class="muted small">Todavía no hay ninguna.</p>';
}
async function sayTest(text) {
  const r = await djSpeak('/api/dj/say', { text });
  if (!r.url) return;
  djAudio.src = r.url;
  djAudio.onended = null;
  djAudio.play().catch(() => {});
}
async function saveProns(list) {
  prons = await api('/api/dj/pronunciacion', { method: 'POST', body: JSON.stringify(list) });
  await loadProns();
}
$('#pron-list').addEventListener('click', (e) => {
  const play = e.target.closest('[data-pron-play]');
  const del = e.target.closest('[data-pron-del]');
  if (play) sayTest(`Ahora suena ${prons[+play.dataset.pronPlay].escrito}.`);
  if (del) saveProns(prons.filter((_, i) => i !== +del.dataset.pronDel));
});
$('#pron-test').addEventListener('click', () => {
  const d = $('#pron-dice').value.trim() || $('#pron-esc').value.trim();
  if (d) sayTest(`Ahora suena ${d}.`);
});
$('#pron-add').addEventListener('click', () => {
  const escrito = $('#pron-esc').value.trim(), dice = $('#pron-dice').value.trim();
  if (!escrito || !dice) return;
  saveProns([...prons.filter((p) => p.escrito.toLowerCase() !== escrito.toLowerCase()), { escrito, dice }]);
  $('#pron-esc').value = $('#pron-dice').value = '';
});
document.querySelector('details.pron').addEventListener('toggle', (e) => { if (e.target.open) loadProns(); });

$('#dj').addEventListener('click', () => stopDJ());


// ------------------------------------------------------------ estudio: crear y editar canciones

const cr = { file: null, mode: 'auto', job: null, poll: null, step: 1, songId: null };
const editor = new Editor($('#editor'), {
  api,
  fileUrl,
  onStatus: (t) => toastStudio(t),
  onPlayInGame: (id) => {
    const song = state.songs.find((s) => s.id === id);
    editor.close();
    show('library');
    if (song) openSetup(song);
  },
});
function toastStudio(t) {
  const el = $('#editor .ed-melody-msg');
  const prev = el.textContent;
  el.textContent = t;
  setTimeout(() => { if (el.textContent === t) el.textContent = prev.startsWith('Analizando') ? '' : prev; }, 3500);
}

/** "Artista - Título (Video Oficial).mp4" -> { artist, title } */
function guessFromFilename(file) {
  let n = file.split(/[\\/]/).pop().replace(/\.[^.]+$/, '');
  n = n.replace(/[\(\[][^\)\]]*(official|oficial|video|lyric|letra|audio|hd|4k|visualizer|live|en vivo)[^\)\]]*[\)\]]/gi, '');
  n = n.replace(/\s*\|.*$/, '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  const m = n.split(/\s+[-–—]\s+/);
  return m.length >= 2 ? { artist: m[0].trim(), title: m.slice(1).join(' - ').trim() } : { artist: '', title: n };
}

function studioStep(n) {
  cr.step = n;
  document.querySelectorAll('#studio .st-pane').forEach((p) => p.classList.toggle('on', +p.dataset.pane === n));
  document.querySelectorAll('#st-steps button').forEach((b) => {
    const k = +b.dataset.step;
    b.classList.toggle('on', k === n);
    b.disabled = (k === 4 && !cr.songId) || (cr.job && !cr.songId && k !== 3);
  });
  if (n !== 4) editor.close();
  if (n === 4 && cr.songId) editor.open(cr.songId).then(() => { if ($('#cr-duet').checked) editor.startDuetIfNeeded(); });
}

/** Abrir el estudio para crear una canción nueva. */
function openStudio() {
  stopPreview();
  $('#st-steps').style.display = '';
  $('#st-heading').textContent = '🛠 Crear canción';
  show('studio');
  renderEditList();
  studioStep(cr.job && !cr.songId ? 3 : 1);
}
$('#editor .ed-rebuild').addEventListener('click', async () => {
  const id = editor.song?.id;
  if (!id || !confirm('¿Rehacer esta canción con todas las mejoras? La versión actual queda respaldada.')) return;
  const job = await api('/api/crear/rehacer', { method: 'POST', body: JSON.stringify({ songId: id }) });
  const msg = $('#editor .ed-melody-msg');
  let st;
  do {
    await new Promise((r) => setTimeout(r, 1500));
    st = await api('/api/crear/' + job.id);
    msg.textContent = `♻ ${st.step}… ${Math.round((st.progress || 0) * 100)} %`;
  } while (!st.done);
  await api('/api/rescan', { method: 'POST' });
  await loadLibrary();
  msg.textContent = st.error ? 'No se pudo rehacer: ' + st.error : `♻ Listo. Letra: ${st.info.lyrics}${st.info.eliminadas?.length ? ' · se quitaron ' + st.info.eliminadas.length + ' líneas que no se cantan' : ''}`;
  editor.open(id);
});

/** Abrir el editor con una canción existente. */
function openEditorFor(songId) {
  stopPreview();
  close('setup');
  clearInterval(state.videoPoll);
  $('#st-steps').style.display = 'none';
  $('#st-heading').textContent = '✏ Editor';
  show('studio');
  document.querySelectorAll('#studio .st-pane').forEach((p) => p.classList.toggle('on', p.dataset.pane === '4'));
  editor.open(songId);
}
$('#btn-create').addEventListener('click', openStudio);
$('#setup-edit').addEventListener('click', () => state.current && openEditorFor(state.current.id));
$('#st-back').addEventListener('click', async () => {
  if (editor.active && editor.dirty && !confirm('Hay cambios sin guardar. ¿Salir igual?')) return;
  editor.close();
  show('library');
  await loadLibrary();
});
$('#st-steps').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b && !b.disabled) studioStep(+b.dataset.step);
});
$('#studio').addEventListener('click', (e) => {
  const b = e.target.closest('[data-next]');
  if (!b) return;
  const to = +b.dataset.next;
  const err = (n, t) => ($(`#studio [data-err="${n}"]`).textContent = t);
  if (to === 2 && cr.step === 1) {
    if (!cr.file) return err(1, 'Primero elige el video o audio.');
    if (!$('#cr-title').value.trim()) return err(1, 'Falta el título.');
    err(1, '');
    if (!$('#cr-lyrics').value.trim()) $('#cr-search').click();
  }
  if (to === 3 && cr.step === 2) {
    if ($('#cr-lyrics').value.split(/\n/).filter((l) => l.trim()).length < 2) return err(2, 'Falta la letra.');
    err(2, '');
  }
  studioStep(to);
});

function crCount() {
  const txt = $('#cr-lyrics').value;
  const lines = txt.split(/\n/).filter((l) => l.trim() && !/^\s*[\[(].*[\])]\s*$/.test(l)).length;
  const duo = detectDuetLabels(txt);
  $('#cr-count').innerHTML = lines ? `${lines} líneas${duo ? ` · <b style="color:var(--accent2)">👥 Dueto detectado: ${esc(duo.join(' y '))}</b>` : ''}` : '';
}
/** Misma idea que el servidor: ¿la letra marca a dos cantantes? (para avisar al tiro) */
function detectDuetLabels(txt) {
  const names = [];
  for (const l of txt.split(/\n/)) {
    if (/^\[?\s*(letra de|lyrics|traducción|translation)\b/i.test(l.trim())) continue;
    const m = l.trim().match(/^\[([^\]]+)\]$/) || l.trim().match(/^\(([^)]+)\)$/) || l.trim().match(/^([A-ZÁÉÍÓÚÑ][\wÁÉÍÓÚÑáéíóúñ .&'-]{1,40}):$/);
    if (!m) continue;
    let s = m[1];
    if (s.includes(':')) s = s.split(':').slice(1).join(':');
    else if (/^(verso|verse|coro|chorus|estribillo|pre-?coro|pre-?chorus|puente|bridge|intro|outro|refr[aá]n|hook|interludio|final|instrumental|solo|break|drop)\b/i.test(s.trim())) continue;
    for (const p of s.split(/\s*(?:&|,|\by\b|\bx\b|\bcon\b|\band\b|\+)\s*/i).map((x) => x.trim()).filter(Boolean)) {
      if (/^(ambos|todos|both|juntos|all)$/i.test(p)) continue;
      if (!names.some((n) => n.toLowerCase().includes(p.toLowerCase()) || p.toLowerCase().includes(n.toLowerCase()))) names.push(p);
    }
  }
  return names.length === 2 ? names : null;
}
$('#cr-lyrics').addEventListener('input', crCount);
$('#cr-mode').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  cr.mode = b.dataset.v;
  document.querySelectorAll('#cr-mode button').forEach((x) => x.classList.toggle('on', x === b));
});
$('#cr-pick').addEventListener('click', async () => {
  const f = await window.desktop?.pickFile();
  if (!f) return;
  // archivo nuevo = canción nueva
  Object.assign(cr, { file: f, job: null, songId: null, meta: null });
  $('#cr-file').textContent = f.split(/[\\/]/).pop();
  const g = guessFromFilename(f);
  $('#cr-artist').value = g.artist;
  $('#cr-title').value = g.title;
  $('#cr-lyrics').value = '';
  $('#cr-results').innerHTML = '';
  resetGenerate();
  crCount();
});
$('#cr-search').addEventListener('click', async () => {
  const artist = $('#cr-artist').value.trim(), title = $('#cr-title').value.trim();
  if (!title) return;
  $('#cr-results').innerHTML = '<span class="muted small">Buscando…</span>';
  const r = await api('/api/crear/letra', { method: 'POST', body: JSON.stringify({ artist, title, source: cr.file }) });
  cr.results = r.results || [];
  renderLyricResults(r);
  if (cr.results.length && !$('#cr-lyrics').value.trim()) fillLyrics(0);
});
function renderLyricResults(r) {
  const mmss = (d) => (d ? `${Math.floor(d / 60)}:${String(Math.round(d % 60)).padStart(2, '0')}` : '');
  $('#cr-results').innerHTML = cr.results.length
    ? cr.results.map((x, i) => `<button data-i="${i}"><b>${esc(x.title)}</b> — ${esc(x.artist)}<div class="m">${esc(x.album || '')} ${mmss(x.duration)}${x.synced ? ' · ⏱ con tiempos' : ''}${x.match ? ' · ✓ misma duración que tu video' : r.duration ? ' · ⚠ otra versión (tu video dura ' + mmss(r.duration) + ')' : ''}</div></button>`).join('')
    : `<span class="muted small">${esc(r.error || 'No encontré la letra. Puedes pegarla a mano.')}</span>`;
}
$('#cr-results').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b) fillLyrics(+b.dataset.i);
});
function fillLyrics(i) {
  const x = cr.results[i];
  if (!x) return;
  $('#cr-lyrics').value = x.lyrics;
  cr.meta = { ...(cr.meta || {}), lrc: x.synced || null };
  document.querySelectorAll('#cr-results button').forEach((b) => (b.style.borderColor = +b.dataset.i === i ? 'var(--accent)' : ''));
  crCount();
}
function resetGenerate() {
  $('#cr-bar').style.width = '0';
  $('#cr-step').textContent = '';
  $('#cr-go').classList.remove('hidden');
  $('#cr-go').disabled = false;
  $('#cr-toedit').classList.add('hidden');
  $('#cr-gen-title').textContent = 'Generar la canción';
}
$('#cr-go').addEventListener('click', async () => {
  const err = (t) => ($('#studio [data-err="3"]').textContent = t);
  err('');
  const job = await api('/api/crear', {
    method: 'POST',
    body: JSON.stringify({ source: cr.file, artist: $('#cr-artist').value, title: $('#cr-title').value, lyrics: $('#cr-lyrics').value, mode: cr.mode, ...(cr.meta || {}) }),
  });
  if (job.error) return err(job.error);
  watchJob(job);
});

/** Sigue un trabajo de creación: muestra el avance y, al terminar, abre el editor (o pide revisar la letra). */
function watchJob(job) {
  const err = (t) => ($('#studio [data-err="3"]').textContent = t);
  cr.job = job.id;
  cr.songId = null;
  $('#cr-go').disabled = true;
  $('#cr-go').classList.remove('hidden');
  $('#cr-toedit').classList.add('hidden');
  $('#cr-gen-title').textContent = 'Creando la canción…';
  studioStep(3);
  clearInterval(cr.poll);
  cr.poll = setInterval(async () => {
    const j = await api('/api/crear/' + cr.job).catch(() => null);
    if (!j) return;
    $('#cr-bar').style.width = Math.round(j.progress * 100) + '%';
    $('#cr-step').textContent = j.error ? '' : `${j.step}… ${Math.round(j.progress * 100)} %`;
    if (!j.done) return;
    clearInterval(cr.poll);
    cr.poll = null;
    if (j.error) {
      cr.job = null;
      $('#cr-go').disabled = false;
      studioStep(3);
      return err('No se pudo crear: ' + j.error);
    }
    if (j.prepared || j.needsLyrics) {
      // Descargado e identificado: revisar la letra antes de generar
      cr.job = null;
      cr.file = j.info.source;
      cr.meta = { cover: j.info.cover, year: j.info.year, genre: j.info.genre, lrc: j.info.synced || null };
      $('#cr-file').textContent = (j.info.title ? j.info.title + ' (descargado)' : 'Video descargado');
      if (j.info.artist) $('#cr-artist').value = j.info.artist;
      if (j.info.title) $('#cr-title').value = j.info.title;
      $('#cr-lyrics').value = j.info.lyrics || '';
      cr.results = j.info.candidates || [];
      renderLyricResults({ results: cr.results, duration: j.info.duration });
      crCount();
      resetGenerate();
      studioStep(2);
      if (j.needsLyrics) $('#studio [data-err="2"]').textContent = 'No encontré una letra segura de esta versión: elige una de la lista o pégala.';
      return;
    }
    cr.songId = j.songId;
    $('#cr-gen-title').textContent = '¡Lista! 🎉';
    $('#cr-step').textContent = 'La canción ya está en tu biblioteca. Abriendo el editor para que la revises…';
    $('#cr-go').classList.add('hidden');
    $('#cr-toedit').classList.remove('hidden');
    await loadLibrary();
    setTimeout(() => cr.songId && cr.step === 3 && studioStep(4), 1500);
  }, 800);
}

// --- YouTube, automático y editar existentes
async function ytSearch() {
  const q = $('#yt-q').value.trim();
  if (!q) return;
  $('#yt-results').innerHTML = '<span class="muted small">Buscando en YouTube…</span>';
  const r = await api('/api/crear/youtube', { method: 'POST', body: JSON.stringify({ q }) });
  const mmss = (d) => (d ? `${Math.floor(d / 60)}:${String(Math.round(d % 60)).padStart(2, '0')}` : '');
  cr.yt = r.results || [];
  $('#yt-results').innerHTML = cr.yt.length
    ? cr.yt.map((x, i) => `<div class="yt-item"><img src="${esc(x.thumb)}" alt="">
        <div><div class="t">${esc(x.title)}</div><div class="m">${esc(x.channel)} · ${mmss(x.duration)}</div>
        <div class="acts"><button class="btn sm" data-yt="${i}" data-auto="1">✨ Todo automático</button><button class="btn ghost sm" data-yt="${i}">Descargar y revisar</button></div></div></div>`).join('')
    : `<span class="muted small">${esc(r.error || 'Sin resultados.')}</span>`;
}
$('#yt-go').addEventListener('click', ytSearch);
$('#yt-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') ytSearch(); });
$('#yt-results').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-yt]');
  if (!b) return;
  const x = cr.yt[+b.dataset.yt];
  const auto = !!b.dataset.auto;
  Object.assign(cr, { file: null, meta: null });
  ['#cr-artist', '#cr-title', '#cr-lyrics'].forEach((s) => ($(s).value = ''));
  const job = await api('/api/crear', { method: 'POST', body: JSON.stringify({ youtube: x.url, auto: true, prepareOnly: !auto, mode: cr.mode }) });
  if (job.error) return ($('#studio [data-err="1"]').textContent = job.error);
  watchJob(job);
});
$('#cr-auto').addEventListener('click', async () => {
  const err = (t) => ($('#studio [data-err="1"]').textContent = t);
  if (!cr.file) return err('Primero elige el archivo (o busca en YouTube).');
  err('');
  const job = await api('/api/crear', { method: 'POST', body: JSON.stringify({ source: cr.file, auto: true, artist: $('#cr-artist').value, title: $('#cr-title').value, mode: cr.mode }) });
  if (job.error) return err(job.error);
  watchJob(job);
});
function renderEditList() {
  const q = norm($('#ed-q').value.trim());
  const list = state.songs.filter((s) => !q || norm(`${s.artist} ${s.title}`).includes(q)).slice(0, 80);
  $('#ed-list').innerHTML = list.map((s) => `<button data-id="${s.id}">${s.cover ? `<img src="${fileUrl(s.id, s.cover)}" alt="">` : '<span class="ph"></span>'}
    <span><b>${esc(s.title)}</b><div class="a">${esc(s.artist)}</div></span></button>`).join('') || '<span class="muted small">Nada encontrado.</span>';
}
$('#ed-q').addEventListener('input', renderEditList);
$('#ed-list').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b) openEditorFor(b.dataset.id);
});


// ------------------------------------------------------------ perfiles

state.profiles = [];
async function loadProfiles() {
  state.profiles = await api('/api/public/perfiles').catch(() => []);
  if (isOpen('profiles')) renderProfiles();
}
const profileById = (id) => state.profiles.find((p) => p.id === id) || null;
const avatarHtml = (p, cls = 'av') => (p?.image ? `<img class="${cls}" src="${esc(p.image)}" alt="">` : `<span class="${cls}">${esc((p?.name || '?')[0].toUpperCase())}</span>`);

function renderProfiles() {
  $('#pf-grid').innerHTML = state.profiles.map((p) => `<div class="pf-card" style="--c:${p.color}" data-id="${p.id}">
      ${avatarHtml(p)}<div class="nm">${esc(p.name)}</div>
      <div class="acts"><button data-a="edit" title="Cambiar nombre o foto">✏</button><button data-a="del" title="Borrar">🗑</button></div>
    </div>`).join('') + `<div class="pf-card new" data-a="new"><div style="font-size:42px">＋</div><div>Nuevo perfil</div></div>`;
}
$('#btn-profiles').addEventListener('click', async () => { stopPreview(); await loadProfiles(); renderProfiles(); open('profiles'); });
$('#pf-close').addEventListener('click', () => close('profiles'));
$('#pf-grid').addEventListener('click', async (e) => {
  const el = e.target.closest('[data-a]');
  if (!el) return;
  const id = el.closest('.pf-card')?.dataset.id;
  if (el.dataset.a === 'new') return openProfileForm(null);
  if (el.dataset.a === 'edit') return openProfileForm(profileById(id));
  if (el.dataset.a === 'del' && confirm(`¿Borrar el perfil de ${profileById(id)?.name}? Sus récords quedan, pero sin foto.`)) {
    await api(`/api/perfiles/${id}`, { method: 'DELETE' });
    await loadProfiles();
  }
});

// Formulario: nombre + foto (cámara del PC o archivo)
const pf = { editing: null, photo: null, stream: null };
function openProfileForm(p) {
  pf.editing = p;
  pf.photo = null;
  $('#pf-title').textContent = p ? 'Editar perfil' : 'Nuevo perfil';
  $('#pf-name').value = p?.name || '';
  $('#pf-err').textContent = '';
  $('#pf-img').src = p?.photo || '';
  $('#pf-img').classList.toggle('hidden', !p?.photo);
  $('#pf-ph').classList.toggle('hidden', !!p?.photo);
  stopCam();
  open('pf-edit');
  $('#pf-name').focus();
}
function stopCam() {
  pf.stream?.getTracks().forEach((t) => t.stop());
  pf.stream = null;
  $('#pf-cam').classList.add('hidden');
  $('#pf-shot').classList.add('hidden');
  $('#pf-camera').classList.remove('hidden');
}
$('#pf-camera').addEventListener('click', async () => {
  try {
    pf.stream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 640, facingMode: 'user' } });
    $('#pf-cam').srcObject = pf.stream;
    $('#pf-cam').classList.remove('hidden');
    $('#pf-shot').classList.remove('hidden');
    $('#pf-camera').classList.add('hidden');
  } catch {
    $('#pf-err').textContent = 'No encontré una cámara. Usa un archivo.';
  }
});
$('#pf-shot').addEventListener('click', () => {
  const v = $('#pf-cam');
  const c = document.createElement('canvas');
  const s = Math.min(v.videoWidth, v.videoHeight);
  c.width = c.height = 512;
  const g = c.getContext('2d');
  g.translate(512, 0); g.scale(-1, 1); // como espejo, igual que se ve
  g.drawImage(v, (v.videoWidth - s) / 2, (v.videoHeight - s) / 2, s, s, 0, 0, 512, 512);
  pf.photo = c.toDataURL('image/jpeg', 0.9);
  $('#pf-img').src = pf.photo;
  $('#pf-img').classList.remove('hidden');
  $('#pf-ph').classList.add('hidden');
  stopCam();
});
$('#pf-file').addEventListener('change', (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const r = new FileReader();
  r.onload = () => {
    pf.photo = r.result;
    $('#pf-img').src = pf.photo;
    $('#pf-img').classList.remove('hidden');
    $('#pf-ph').classList.add('hidden');
  };
  r.readAsDataURL(f);
  e.target.value = '';
});
$('#pf-cancel').addEventListener('click', () => { stopCam(); close('pf-edit'); });
$('#pf-save').addEventListener('click', async () => {
  const name = $('#pf-name').value.trim();
  if (!name) return ($('#pf-err').textContent = 'Falta el nombre.');
  $('#pf-save').disabled = true;
  try {
    let r;
    if (pf.editing) {
      if (name !== pf.editing.name) await api(`/api/perfiles/${pf.editing.id}/nombre`, { method: 'POST', body: JSON.stringify({ name }) });
      if (pf.photo) r = await api(`/api/public/perfiles/${pf.editing.id}/foto`, { method: 'POST', body: JSON.stringify({ photo: pf.photo }) });
    } else r = await api('/api/public/perfiles', { method: 'POST', body: JSON.stringify({ name, photo: pf.photo }) });
    if (r?.error) throw new Error(r.error);
    stopCam();
    close('pf-edit');
    await loadProfiles();
  } catch (e) {
    $('#pf-err').textContent = e.message;
  }
  $('#pf-save').disabled = false;
});


// ------------------------------------------------------------ menú principal

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-go]');
  if (!b) return;
  const go = b.dataset.go;
  if (go === 'home') { stopPreview(); show('home'); updateHomeQueue(); }
  else if (go === 'library' || go === 'dev') {
    const dev = go === 'dev';
    if (!!state.dev !== dev) { state.dev = dev; state.sel = 0; infoLibrary(); filter(); }
    show('library'); select(state.sel);
  }
  else if (go === 'party') openPartySetup();
  else if (go === 'queue') openQueue();
  else if (go === 'studio') openStudio();
  else if (go === 'profiles') $('#btn-profiles').click();
  else if (go === 'settings') openSettings();
});
function updateHomeQueue() {
  const n = state.queue.filter((x) => !x.pending).length;
  $('#home-queue').textContent = n ? `${n} canción${n > 1 ? 'es' : ''} esperando` : 'Pide desde tu celular';
}

// ------------------------------------------------------------ Modo Fiesta

const PUNISH_DEFAULT = ['Tomarse un trago 🍻', 'Cantar el próximo coro de pie arriba de una silla', 'Bailar 20 segundos sin música', 'Imitar a un cantante famoso (que elija el grupo)', 'Hacer 10 sentadillas', 'Contar un secreto vergonzoso'];
const pick = (a) => a[Math.floor(Math.random() * a.length)];

function openPartySetup() {
  stopPreview();
  state.ptGuests = state.ptGuests || [];
  renderPartyPlayers();
  $('#pt-punish-list').value = (state.config.punishments || PUNISH_DEFAULT).join('\n');
  show('party-setup');
}
function renderPartyPlayers() {
  const chosen = new Set(state.ptChosen || []);
  const people = [...state.profiles.map((p) => ({ id: p.id, name: p.name, image: p.image, color: p.color })), ...state.ptGuests.map((g) => ({ id: 'g:' + g, name: g, color: '#8a8aa8' }))];
  $('#pt-players').innerHTML = people.map((p) => `<button data-pid="${esc(p.id)}" style="--c:${p.color}" class="${chosen.has(p.id) ? 'on' : ''}">${p.image ? `<img src="${esc(p.image)}" alt="">` : `<span class="ph">${esc(p.name[0])}</span>`}${esc(p.name)}</button>`).join('') || '<span class="muted small">Crea perfiles en 👤 Perfiles, o agrega invitados abajo.</span>';
}
$('#pt-players').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  const set = new Set(state.ptChosen || []);
  set.has(b.dataset.pid) ? set.delete(b.dataset.pid) : set.add(b.dataset.pid);
  state.ptChosen = [...set];
  renderPartyPlayers();
});
$('#pt-guest-add').addEventListener('click', () => {
  const n = $('#pt-guest').value.trim();
  if (!n) return;
  state.ptGuests = [...new Set([...(state.ptGuests || []), n])];
  state.ptChosen = [...new Set([...(state.ptChosen || []), 'g:' + n])];
  $('#pt-guest').value = '';
  renderPartyPlayers();
});
$('#pt-guest').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#pt-guest-add').click(); e.stopPropagation(); });
for (const id of ['#pt-rounds', '#pt-mode']) $(id).addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  $(id).querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
});

$('#pt-start').addEventListener('click', () => {
  const chosen = state.ptChosen || [];
  if (chosen.length < 2) return ($('#pt-err').textContent = 'Elige al menos 2 participantes.');
  $('#pt-err').textContent = '';
  const punish = $('#pt-punish-list').value.split('\n').map((x) => x.trim()).filter(Boolean);
  saveConfig({ punishments: punish });
  const players = chosen.map((id, i) => {
    const p = id.startsWith('g:') ? null : profileById(id);
    return { id, profileId: p?.id || null, name: p ? p.name : id.slice(2), image: p?.image || null, color: p?.color || PLAYER_COLORS[i % PLAYER_COLORS.length], total: 0, turns: 0 };
  });
  // orden al azar para los turnos
  players.sort(() => Math.random() - 0.5);
  state.party = {
    players, rounds: +$('#pt-rounds .on').dataset.v, mode: $('#pt-mode .on').dataset.v,
    challenges: $('#pt-challenges').checked, punish: $('#pt-punish').checked ? punish : [],
    round: 1, turn: 0, sung: new Set(), current: null,
  };
  partyNextTurn();
});

/** Quiénes cantan ahora (por turnos: uno; duelos: dos) y si se terminó la ronda. */
function partySingers(P) {
  const n = P.players.length;
  if (P.mode === 'duel') {
    const per = Math.ceil(n / 2);
    if (P.turn >= per) return null;
    const a = P.players[(P.turn * 2) % n], b = P.players[(P.turn * 2 + 1) % n];
    return a === b ? [a] : [a, b];
  }
  return P.turn < n ? [P.players[P.turn]] : null;
}

const CHALLENGES = {
  solo: [
    { id: 'x2', text: '⚡ ¡Esta canción vale DOBLE!', mult: 2 },
    { id: 'x2', text: '⚡ ¡Puntos dobles!', mult: 2 },
    { id: 'meta', text: '🎯 Meta: 5.000 puntos o… ¡castigo!', goal: 5000 },
    { id: 'meta', text: '🎯 Meta: 6.000 puntos o… ¡castigo!', goal: 6000 },
    { id: 'x3', text: '🔥 ¡TRIPLE! Todo o nada', mult: 3 },
  ],
  duel: [
    { id: 'muerte', text: '⚔ ¡Duelo a muerte! El que pierda: castigo', loserPunished: true },
    { id: 'x2', text: '⚡ ¡Duelo de puntos dobles!', mult: 2 },
    { id: 'robo', text: '💰 ¡El ganador le roba 1.000 puntos al perdedor!', steal: 1000 },
  ],
};

async function partyNextTurn() {
  const P = state.party;
  let singers = partySingers(P);
  if (!singers) {
    P.round++;
    P.turn = 0;
    if (P.round > P.rounds) return partyFinal();
    singers = partySingers(P);
  }
  // canción: lo que pidió esa persona en la cola; si no, una al azar que no se haya cantado
  const names = singers.map((s) => s.name.toLowerCase());
  let it = state.queue.find((q) => !q.pending && (q.profileIds?.some((id) => singers.some((s) => s.profileId === id)) || q.singers.some((n) => names.includes(n.toLowerCase()))));
  let song = it && state.songs.find((s) => s.id === it.songId);
  if (!song) {
    it = null;
    const pool = state.songs.filter((s) => !s.dev && !P.sung.has(s.id) && !/\(autom|\(creada/i.test(s.title) && (singers.length > 1 || !s.duet));
    song = pick(pool.length ? pool : state.songs);
  }
  const ch = P.challenges && Math.random() < 0.35 ? pick(CHALLENGES[singers.length > 1 ? 'duel' : 'solo']) : null;
  P.current = { singers, songId: song.id, queueId: it?.id || null, challenge: ch && (ch.goal || ch.loserPunished) && !P.punish.length ? null : ch };
  renderPartyTurn();
  show('party');
  // el DJ presenta el turno
  const intro = partyIntroText();
  partySay(intro);
  $('#pt-go').textContent = '▶ ¡A cantar!';
  $('#pt-go').onclick = () => partyStartSong();
}

function renderPartyTurn(resultHtml = '') {
  const P = state.party;
  const c = P.current;
  const song = state.songs.find((s) => s.id === c.songId);
  $('#pt-round').textContent = `Ronda ${Math.min(P.round, P.rounds)} de ${P.rounds}`;
  const av = (p) => `<div>${p.image ? `<img class="av" src="${esc(p.image)}" alt="" style="--c:${p.color}">` : `<span class="av" style="--c:${p.color}">${esc(p.name[0])}</span>`}<div class="nm">${esc(p.name)}</div></div>`;
  $('#pt-turn').innerHTML = resultHtml || `
    <div class="who">${c.singers.map(av).join('<span class="vs">VS</span>')}</div>
    <div class="song">${song?.cover ? `<img src="${fileUrl(song.id, song.cover)}" alt="">` : ''}<div><div class="t">${esc(song?.title || '')}</div><div class="a">${esc(song?.artist || '')}</div></div></div>
    ${c.challenge ? `<div class="challenge">${esc(c.challenge.text)}</div>` : ''}`;
  renderBoard();
}

function renderBoard(gains = {}) {
  const P = state.party;
  const sorted = [...P.players].sort((a, b) => b.total - a.total);
  const max = Math.max(1, ...sorted.map((p) => p.total));
  $('#pt-board').innerHTML = sorted.map((p, i) => `<div class="brow" style="--c:${p.color}">
      <span class="pos">${i + 1}</span>
      ${p.image ? `<img class="av" src="${esc(p.image)}" alt="">` : `<span class="av">${esc(p.name[0])}</span>`}
      <div class="bar"><i style="width:${(100 * p.total) / max}%"></i><span>${esc(p.name)} · ${Math.round(p.total).toLocaleString('es')}${gains[p.id] ? `<b class="gain">+${Math.round(gains[p.id]).toLocaleString('es')}</b>` : ''}</span></div>
    </div>`).join('');
}

function partyIntroText() {
  const P = state.party;
  const c = P.current;
  const song = state.songs.find((s) => s.id === c.songId);
  const who = c.singers.map((s) => s.name).join(' y ');
  const leader = [...P.players].sort((a, b) => b.total - a.total)[0];
  const parts = [];
  if (P.round === 1 && P.turn === 0) parts.push(pick(['¡Arranca la fiesta! ¡Que gane el mejor!', '¡Bienvenidos al Modo Fiesta! Aquí no hay amigos, hay rivales.', '¡Comienza la competencia! Afinen esas gargantas.']));
  else if (P.turn === 0) parts.push(pick([`¡Ronda ${P.round}!`, `¡Empieza la ronda ${P.round}!`, `¡Vamos con la ronda ${P.round} de ${P.rounds}!`]) + (leader.total ? ` Va liderando ${leader.name} con ${Math.round(leader.total).toLocaleString('es-CL')} puntos.` : ''));
  if (c.singers.length > 1) parts.push(pick([`¡Duelo! ${who}, frente a frente`, `¡Se enfrentan ${who}!`, `¡Cara a cara: ${who}!`]) + `, con ${song.title}.`);
  else parts.push(pick([`Le toca a ${who}, con ${song.title}.`, `¡Al escenario, ${who}! Viene ${song.title}.`, `${who}, ¡es tu momento! ${song.title}, de ${song.artist}.`]));
  if (c.challenge) parts.push(pick(['¡Y ojo con el desafío!', '¡Hay desafío sorpresa!', '¡Atención al desafío!']) + ' ' + c.challenge.text.replace(/^[^\wÁÉÍÓÚ¡]+/u, ''));
  if (c.singers.some((s) => s.id === leader.id) && leader.total && P.round > 1) parts.push(pick(['El líder sale a defender su puesto.', '¿Podrá mantenerse arriba?']));
  return parts.join(' ');
}

async function partySay(text) {
  if (!text) return;
  $('#pt-dj .t').textContent = text;
  $('#pt-dj').classList.remove('hidden');
  if (!djOn()) return;
  const r = await djSpeak('/api/dj/say', { text });
  if (r.url && $('#party').classList.contains('active')) {
    djAudio.src = r.url;
    djAudio.play().catch(() => {});
  }
}

async function partyStartSong() {
  const P = state.party;
  const c = P.current;
  djAudio.pause();
  if (c.queueId) await api(`/api/queue/${c.queueId}/take`, { method: 'POST' }).catch(() => {});
  const song = state.songs.find((s) => s.id === c.songId);
  const full = await api(`/api/song/${song.id}`);
  const parsed = parseSong(full.text);
  state.current = { ...full, parsed };
  state.queueItem = null;
  state.lastQueueItem = undefined;
  state.modeOverride = null;
  await prepareStems(full, snd('audioMode'));
  const duet = parsed.tracks.length > 1;
  const players = c.singers.map((s, i) => {
    const cfg = state.config.players[i] || {};
    return { name: s.name, profileId: s.profileId, difficulty: cfg.difficulty || 'medium', deviceId: cfg.deviceId || 'default', channel: cfg.channel || 'mix', track: duet ? Math.min(i, parsed.tracks.length - 1) : 0 };
  });
  P.sung.add(song.id);
  await startGame({ intro: false, players });
}

/** Después de cantar en la fiesta: sumar puntos, desafío, castigo y tabla. */
async function partyAfterSong(results) {
  const P = state.party;
  const c = P.current;
  const song = state.current;
  api('/api/records', { method: 'POST', body: JSON.stringify({ songId: song.id, results: results.map((r, i) => ({ ...r, profileId: c.singers[i]?.profileId || null })) }) }).catch(() => {});
  const ch = c.challenge || {};
  const gains = {};
  results.forEach((r, i) => {
    const p = c.singers[i];
    if (!p) return;
    gains[p.id] = r.score * (ch.mult || 1);
  });
  let punished = null, stealMsg = '';
  if (results.length > 1) {
    const [w, l] = results[0].score >= results[1].score ? [0, 1] : [1, 0];
    if (ch.steal) {
      const amount = Math.min(ch.steal, c.singers[l].total + gains[c.singers[l].id]);
      gains[c.singers[w].id] += amount;
      gains[c.singers[l].id] -= amount;
      stealMsg = `${c.singers[w].name} le roba ${amount.toLocaleString('es')} puntos a ${c.singers[l].name}`;
    }
    if (ch.loserPunished) punished = c.singers[l];
  } else if (ch.goal && results[0].score < ch.goal) punished = c.singers[0];
  for (const [id, g] of Object.entries(gains)) {
    const p = P.players.find((x) => x.id === id);
    p.total = Math.max(0, p.total + g);
    p.turns++;
  }
  const punishText = punished && P.punish.length ? pick(P.punish) : null;
  P.turn++;
  // pantalla de resultado del turno
  const res = results.map((r, i) => `<div><div class="nm">${esc(c.singers[i]?.name || r.name)}</div><div style="font-size:42px;font-weight:900">${Math.round(r.score).toLocaleString('es')}</div>${ch.mult ? `<div class="muted">× ${ch.mult} = ${Math.round(r.score * ch.mult).toLocaleString('es')}</div>` : ''}</div>`).join('<span class="vs">VS</span>');
  show('party');
  renderPartyTurn(`<div class="who">${res}</div>${stealMsg ? `<div class="challenge">💰 ${esc(stealMsg)}</div>` : ''}${punishText ? `<div class="punish">🍻 Castigo para ${esc(punished.name)}: ${esc(punishText)}</div>` : ''}`);
  renderBoard(gains);
  // el DJ comenta
  const best = results.length > 1 ? (results[0].score >= results[1].score ? c.singers[0] : c.singers[1]) : c.singers[0];
  const sc = Math.max(...results.map((r) => r.score));
  const leader = [...P.players].sort((a, b) => b.total - a.total)[0];
  const parts = [];
  if (results.length > 1) parts.push(pick([`¡${best.name} gana el duelo!`, `¡Victoria para ${best.name}!`]));
  else parts.push(sc >= 8000 ? pick([`¡Tremendo, ${best.name}!`, `¡Eso fue espectacular!`]) : sc >= 5000 ? pick([`¡Bien, ${best.name}!`, 'Buena presentación.']) : pick(['Bueno... ¡hay que seguir practicando!', 'Le faltó un poquito.']));
  if (stealMsg) parts.push(`¡Y ${stealMsg}!`);
  if (punishText) parts.push(pick([`¡Y ${punished.name} paga castigo!`, `¡Castigo para ${punished.name}!`]) + ` ${punishText.replace(/[🍻]/gu, '')}.`);
  const second = [...P.players].sort((a, b) => b.total - a.total)[1];
  if (leader.total > 0 && (!second || leader.total > second.total)) parts.push(pick([`Va liderando ${leader.name}.`, `${leader.name} sigue arriba.`, `En la punta: ${leader.name}.`, `${leader.name} manda en la tabla.`, `Todos persiguen a ${leader.name}.`]));
  else if (leader.total > 0) parts.push(pick(['¡Hay empate en la punta!', '¡Está todo parejo arriba!']));
  partySay(parts.join(' '));
  const last = !partySingers(P) && P.round >= P.rounds;
  $('#pt-go').textContent = last ? '🏆 Ver al ganador' : '▶ Siguiente turno';
  $('#pt-go').onclick = () => partyNextTurn();
}

function partyFinal() {
  const P = state.party;
  const sorted = [...P.players].sort((a, b) => b.total - a.total);
  const top = [sorted[1], sorted[0], sorted[2]].filter(Boolean);
  const cls = (p) => (p === sorted[0] ? 'p1' : p === sorted[1] ? 'p2' : 'p3');
  $('#pt-round').textContent = '🏆 ¡Final!';
  $('#pt-turn').innerHTML = `<div class="podium">${top.map((p) => `<div class="p ${cls(p)}">${p.image ? `<img class="av" src="${esc(p.image)}" alt="" style="--c:${p.color}">` : `<span class="av" style="--c:${p.color}">${esc(p.name[0])}</span>`}<div class="nm">${esc(p.name)}</div><div class="muted">${Math.round(p.total).toLocaleString('es')}</div><div class="step">${cls(p).slice(1)}</div></div>`).join('')}</div>`;
  renderBoard();
  show('party');
  djfx.applause(6, 1.4);
  partySay(pick([`¡Y el ganador de la fiesta es... ${sorted[0].name}! ¡Con ${Math.round(sorted[0].total).toLocaleString('es-CL')} puntos!`, `¡Tenemos campeón! ¡${sorted[0].name} se lleva la corona!`]) + (sorted[1] ? ` Segundo lugar para ${sorted[1].name}.` : '') + ' ¡Gracias a todos por cantar!');
  P.done = true;
  $('#pt-go').textContent = '⌂ Volver al menú';
  $('#pt-go').onclick = () => { state.party = null; show('home'); };
}
$('#pt-quit').addEventListener('click', () => {
  if (!state.party || state.party.done || confirm('¿Terminar la fiesta ahora? Se muestra el ganador con los puntos actuales.')) {
    if (state.party && !state.party.done) partyFinal();
    else { state.party = null; show('home'); }
  }
});

// ------------------------------------------------------------ inicio

// ------------------------------------------------------------ temas visuales

const THEMES = { neon: 'cantar hasta que cierren', stage: 'esta noche, tú eres la estrella', vinyl: 'canta, baila, repite', retro: 'canta la letra, sigue el color' };
function applyTheme(t) {
  if (!THEMES[t]) t = 'neon';
  document.documentElement.dataset.theme = t;
  localStorage.setItem('tema', t);
  $('#home-sub').textContent = THEMES[t];
  document.querySelectorAll('#set-theme button').forEach((b) => b.classList.toggle('on', b.dataset.v === t));
  document.querySelectorAll('[data-theme-v]').forEach((b) => b.classList.toggle('on', b.dataset.themeV === t));
  if (state.shown?.length && $('#library').classList.contains('active')) renderGrid();
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-theme-v]');
  if (!b) return;
  applyTheme(b.dataset.themeV);
  saveConfig({ theme: b.dataset.themeV });
});
$('#set-theme').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  applyTheme(b.dataset.v);
  saveConfig({ theme: b.dataset.v });
});

(async () => {
  applyIcons();
  state.config = await api('/api/config');
  applyTheme(state.config.theme || localStorage.getItem('tema') || 'neon');
  connectEvents();
  syncMute();
  loadProfiles();
  await loadLibrary();
  if (state.shown.length) state.sel = 0;
  updateHomeQueue();
})();
