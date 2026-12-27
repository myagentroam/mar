import { contextBridge, ipcRenderer } from 'electron';
// Trusted local pages have separate capabilities, never available in remote documents.
if (process.isMainFrame && location.protocol === 'file:')
  contextBridge.exposeInMainWorld('localDesktop', {
    init: () => ipcRenderer.invoke('local:init'),
    ...(location.hash === '#downloads'
      ? {
          icon: (id: number) => ipcRenderer.invoke('local:icon', id),
          action: (id: number, action: string) => ipcRenderer.invoke('local:download', id, action),
          listen: (render: (state: unknown) => void) =>
            ipcRenderer.on('local:update', (_, state) => render(state))
        }
      : { connect: (value: string) => ipcRenderer.invoke('local:connect', value) })
  });
