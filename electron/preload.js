const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mailSocket', {
  selectProjectFolder: () => ipcRenderer.invoke('select-project-folder')
});
