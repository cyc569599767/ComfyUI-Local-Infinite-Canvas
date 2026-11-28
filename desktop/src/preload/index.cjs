'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  getRuntimeInfo: () => ipcRenderer.invoke('app:get-runtime-info'),
  getState: () => ipcRenderer.invoke('app:get-state'),
  getTheme: () => ipcRenderer.invoke('app:get-theme'),
  setTheme: (theme) => ipcRenderer.invoke('app:set-theme', theme),
  onThemeChange: (callback) => {
    const listener = (_event, theme) => callback(theme);
    ipcRenderer.on('app:theme', listener);
    return () => ipcRenderer.removeListener('app:theme', listener);
  },
  getConfig: () => ipcRenderer.invoke('app:get-config'),
  saveConfig: (config) => ipcRenderer.invoke('app:save-config', config),
  chooseComfy: () => ipcRenderer.invoke('app:choose-comfy'),
  openData: () => ipcRenderer.invoke('app:open-data'),
  restart: () => ipcRenderer.invoke('app:restart'),
  connect: () => ipcRenderer.invoke('app:connect'),
  refresh: () => ipcRenderer.invoke('app:refresh'),
  startService: (name) => ipcRenderer.invoke('service:start', name),
  stopService: (name) => ipcRenderer.invoke('service:stop', name),
  showPage: (target) => ipcRenderer.invoke('app:show-page', target),
  reloadPage: () => ipcRenderer.invoke('app:reload-page'),
  openDevTools: () => ipcRenderer.invoke('app:devtools'),
  onState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('app:state', listener);
    return () => ipcRenderer.removeListener('app:state', listener);
  },
});
