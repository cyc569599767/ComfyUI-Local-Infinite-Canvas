'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// The embedded service pages intentionally receive only the theme bridge. Do not
// expose the desktop management API to remote/local service content.
contextBridge.exposeInMainWorld('infiniteCanvasDesktop', {
  getTheme: () => ipcRenderer.invoke('app:get-theme'),
  setTheme: (theme) => ipcRenderer.invoke('app:set-theme', theme),
  onThemeChange: (callback) => {
    const listener = (_event, theme) => callback(theme);
    ipcRenderer.on('app:theme', listener);
    return () => ipcRenderer.removeListener('app:theme', listener);
  },
});
