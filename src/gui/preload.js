const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('blasto', {
  themePreference: (() => { try { return ipcRenderer.sendSync('theme') } catch { return 'system' } })(),
  call: (name, ...args) => ipcRenderer.invoke('call', name, ...args),
  onEvent: handler => ipcRenderer.on('event', (event, name, value) => handler(name, value)),
})
