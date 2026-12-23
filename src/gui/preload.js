const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('blasto', {
  call: (name, ...args) => ipcRenderer.invoke('call', name, ...args),
  onEvent: handler => ipcRenderer.on('event', (event, name, value) => handler(name, value)),
})
