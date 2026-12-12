// Programa de escritorio: abre la ventana del juego y arranca el servidor interno.
import { app, BrowserWindow, session, ipcMain, dialog, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startServer } from './server/server.js';

const here = path.dirname(fileURLToPath(import.meta.url));

// Portable: todo (canciones, datos) vive junto al programa, p. ej. en el disco externo.
const appDir = app.isPackaged
  ? process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(process.execPath)
  : here;
const dataDir = path.join(appDir, 'Datos');
let server = null;

// Que Electron guarde su caché dentro de Datos y no en el PC de turno.
app.setPath('userData', path.join(dataDir, 'electron'));
// Permitir que el audio suene sin tener que hacer clic antes.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

app.whenReady().then(async () => {
  const srv = await startServer({ appDir, dataDir });
  server = srv;

  // Permiso de micrófono sin preguntar: es un programa local.
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(perm === 'media'));
  session.defaultSession.setPermissionCheckHandler((_wc, perm) => perm === 'media');

  ipcMain.handle('pick-folder', async (e, current) => {
    const r = await dialog.showOpenDialog(BrowserWindow.fromWebContents(e.sender), {
      title: 'Elegir carpeta de canciones',
      defaultPath: current || appDir,
      properties: ['openDirectory'],
    });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('pick-file', async (e) => {
    const r = await dialog.showOpenDialog(BrowserWindow.fromWebContents(e.sender), {
      title: 'Elegir el video o audio de la canción',
      properties: ['openFile'],
      filters: [
        { name: 'Video o audio', extensions: ['mp4', 'webm', 'mkv', 'avi', 'mov', 'm4v', 'flv', 'mp3', 'm4a', 'ogg', 'opus', 'wav', 'flac'] },
        { name: 'Todos los archivos', extensions: ['*'] },
      ],
    });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('toggle-fullscreen', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    w.setFullScreen(!w.isFullScreen());
  });
  ipcMain.handle('quit', () => app.quit());

  const win = new BrowserWindow({
    width: 1280,
    height: 760,
    minWidth: 900,
    minHeight: 560,
    backgroundColor: '#0b0b14',
    title: 'Karaoke',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      backgroundThrottling: false,
    },
  });
  win.removeMenu();
  // Enlaces externos, al navegador
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools();
  });
  // Errores de la pantalla (p. ej. si el juego deja de dibujar): se anotan en Datos/errores.log para poder revisarlos
  win.webContents.on('console-message', (e) => {
    if (e.level !== 'error') return;
    const linea = `${new Date().toLocaleString()} ${e.message} (${e.sourceId}:${e.lineNumber})`;
    fs.appendFile(path.join(dataDir, 'errores.log'), linea + '\n', () => {});
  });
  win.loadURL(srv.url);
});

app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => server?.close());
