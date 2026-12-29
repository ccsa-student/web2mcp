import { contextBridge } from 'electron';

contextBridge.exposeInMainWorld('web2mcpDesktop', {
  isDesktop: true,
  platform: process.platform,
});
