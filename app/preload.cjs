const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cdas', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  saveAccount: (payload) => ipcRenderer.invoke('account:save', payload),
  deleteAccount: (payload) => ipcRenderer.invoke('account:delete', payload),
  setPrefs: (payload) => ipcRenderer.invoke('prefs:set', payload),
  siteAdd: (payload) => ipcRenderer.invoke('site:add', payload),
  siteRemove: (payload) => ipcRenderer.invoke('site:remove', payload),
  prefsSet: (payload) => ipcRenderer.invoke('prefs:set', payload),
  start: (payload) => ipcRenderer.invoke('flow:start', typeof payload === 'string' ? { platform: payload } : payload),
  stop: (payload) => ipcRenderer.invoke('flow:stop', typeof payload === 'string' ? { platform: payload } : payload),
  previewFocus: (runKey) => ipcRenderer.send('preview:focus', String(runKey || '')),
  verifyAbout: (payload) => ipcRenderer.invoke('about:verify', payload),
  windowToggle: (run) => ipcRenderer.invoke('window:toggle', { run }),
  input: (payload) => ipcRenderer.send('app:input', payload),

  onPhase: (fn) => ipcRenderer.on('app:phase', (_e, data) => fn(data)),
  onStatus: (fn) => ipcRenderer.on('app:status', (_e, data) => fn(data)),
  onFrame: (fn) => ipcRenderer.on('app:frame', (_e, data) => fn(data)),
  onPreview: (fn) => ipcRenderer.on('app:preview', (_e, data) => fn(data)),
  onOcr: (fn) => ipcRenderer.on('app:ocr', (_e, data) => fn(data)),
  onWindow: (fn) => ipcRenderer.on('app:window', (_e, data) => fn(data)),
  onRefresh: (fn) => ipcRenderer.on('app:refresh', () => fn()),
  ocrRestart: () => ipcRenderer.invoke('ocr:restart'),

  recordsAccounts: () => ipcRenderer.invoke('records:accounts'),
  recordsLoad: (payload) => ipcRenderer.invoke('records:load', payload),
  recordsRefreshAll: (payload) => ipcRenderer.invoke('records:refresh-all', payload),
  onRecordsUpdate: (fn) => ipcRenderer.on('records:update', (_e, data) => fn(data)),
  onRecordsState: (fn) => ipcRenderer.on('records:state', (_e, data) => fn(data)),
  onRecordsError: (fn) => ipcRenderer.on('records:error', (_e, data) => fn(data)),

  petState: () => ipcRenderer.invoke('pet:state'),
  petToggle: () => ipcRenderer.invoke('pet:toggle'),
  onPetStatus: (fn) => ipcRenderer.on('pet:status', (_e, data) => fn(data)),
  onPetDragging: (fn) => ipcRenderer.on('pet:dragging', (_e, data) => fn(data)),
  onPetStyle: (fn) => ipcRenderer.on('pet:style', (_e, data) => fn(data)),
});
