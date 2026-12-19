'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('nitrate', {
  api: (path, options = {}) =>
    ipcRenderer.invoke('api:request', {
      path,
      method: options.method || 'GET',
      body: options.body ?? null,
      base: options.base || null
    }),
  base: () => ipcRenderer.invoke('api:base'),
  setBase: (value) => ipcRenderer.invoke('api:setBase', value),
  official: (path, options = {}) =>
    ipcRenderer.invoke('official:request', {
      path,
      method: options.method || 'GET',
      body: options.body ?? null,
      token: options.token || ''
    }),
  json: (url, timeoutMs) => ipcRenderer.invoke('json:get', { url, timeoutMs }),
  portrait: (request) => ipcRenderer.invoke('cast:portrait', request),
  probeStreams: (urls) => ipcRenderer.invoke('stream:probe', urls),
  store: {
    get: () => ipcRenderer.invoke('store:get'),
    set: (state) => ipcRenderer.invoke('store:set', state),
    setSync: (state) => ipcRenderer.sendSync('store:set-sync', state),
    patch: (patch) => ipcRenderer.invoke('store:patch', patch)
  },
  openExternal: (url) => ipcRenderer.invoke('open:external', url),
  screenshot: (filePath) => ipcRenderer.invoke('dev:screenshot', filePath),
  info: () => ipcRenderer.invoke('app:info'),
  win: {
    minimize: () => ipcRenderer.send('window:control', 'minimize'),
    toggleMaximize: () => ipcRenderer.send('window:control', 'maximize'),
    fullscreen: (on) => ipcRenderer.send('window:control', on ? 'fullscreen-on' : 'fullscreen-off'),
    close: () => ipcRenderer.send('window:control', 'close'),
    onState: (cb) => {
      const handler = (_event, state) => cb(state);
      ipcRenderer.on('window:state', handler);
      return () => ipcRenderer.removeListener('window:state', handler);
    }
  },
  pip: {
    enter: (options = {}) => ipcRenderer.invoke('pip:enter', {
      width: options.width ?? null,
      height: options.height ?? null
    }),
    exit: () => ipcRenderer.invoke('pip:exit'),
    top: (on) => ipcRenderer.invoke('pip:top', !!on),
    opacity: (value) => ipcRenderer.invoke('pip:opacity', value),
    state: () => ipcRenderer.invoke('pip:state'),
    onChange: (cb) => {
      const handler = (_event, state) => cb(state);
      ipcRenderer.on('pip:changed', handler);
      return () => ipcRenderer.removeListener('pip:changed', handler);
    }
  },
  discord: {
    setActivity: (presence) => ipcRenderer.invoke('discord:setActivity', presence),
    clear: () => ipcRenderer.invoke('discord:clear')
  },
  zona: {
    login: (input = {}) => ipcRenderer.invoke('zona:login', input),
    loadUser: (input = {}) => ipcRenderer.invoke('zona:loadUser', input),
    home: (input = {}) => ipcRenderer.invoke('zona:home', input),
    catalog: (input = {}) => ipcRenderer.invoke('zona:catalog', input),
    search: (input = {}) => ipcRenderer.invoke('zona:search', input),
    title: (input = {}) => ipcRenderer.invoke('zona:title', input),
    playlist: (input = {}) => ipcRenderer.invoke('zona:playlist', input),
    collection: (input = {}) => ipcRenderer.invoke('zona:collection', input),
    videoSources: (input = {}) => ipcRenderer.invoke('zona:videoSources', input),
    streams: (input = {}) => ipcRenderer.invoke('zona:streams', input),
    resolveStream: (input = {}) => ipcRenderer.invoke('zona:resolveStream', input)
  }
});
