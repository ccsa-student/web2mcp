import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('web2mcpDesktop', {
  onOpenRequests(listener: () => void) {
    ipcRenderer.on('open-requests', () => listener());
  },
});
