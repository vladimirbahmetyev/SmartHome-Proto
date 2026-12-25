const {contextBridge, ipcRenderer} = require('electron');

contextBridge.exposeInMainWorld('lights', {
    state: () => ipcRenderer.invoke('state'),
    update: patch => ipcRenderer.send('update', patch),
    autostart: on => ipcRenderer.send('autostart', on),
    scan: () => ipcRenderer.invoke('scan'),
    saveDevice: (device, force) => ipcRenderer.invoke('device:save', device, force),
    removeDevice: id => ipcRenderer.invoke('device:remove', id),
    moveDevice: (id, x, y) => ipcRenderer.send('device:move', id, x, y),
    placeDevice: (id, sector) => ipcRenderer.send('device:place', id, sector),
    updatePcDevice: (id, change) => ipcRenderer.send('device:pc', id, change),
    setupMemory: () => ipcRenderer.invoke('memory'),
    identify: id => ipcRenderer.send('device:identify', id),
    remote: change => ipcRenderer.invoke('remote', change),
    onState: callback => ipcRenderer.on('state', (_event, state) => callback(state)),
    onPreview: callback => ipcRenderer.on('preview', (_event, preview) => callback(preview)),
});
