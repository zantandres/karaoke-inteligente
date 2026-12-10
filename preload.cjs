// Puente mínimo entre la interfaz del juego y el programa de escritorio.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  pickFile: () => ipcRenderer.invoke('pick-file'),
  pickFolder: (current) => ipcRenderer.invoke('pick-folder', current),
  toggleFullscreen: () => ipcRenderer.invoke('toggle-fullscreen'),
  quit: () => ipcRenderer.invoke('quit'),
});
