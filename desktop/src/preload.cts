import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('unlatchDesktop', {
  onOpenRequests(listener: () => void) {
    ipcRenderer.on('open-requests', () => listener());
  },
});
