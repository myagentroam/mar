import { contextBridge, ipcRenderer } from 'electron';
// Trusted local pages have separate capabilities, never available in remote documents.
if (process.isMainFrame && location.protocol === 'file:')
  contextBridge.exposeInMainWorld('localDesktop', {
    init: () => ipcRenderer.invoke('local:init'),
    onPalette: (render: (colors: unknown) => void) => {
      ipcRenderer.on('local:palette', (_, colors) => render(colors));
    },
    ...(location.hash === '#nodes'
      ? {
          manage: (c: unknown) => ipcRenderer.invoke('local:manage', c),
          listenNodes: (fn: (s: unknown) => void) => {
            ipcRenderer.on('local:nodes', (_, s) => fn(s));
          }
        }
      : location.hash === '#downloads'
        ? {
            painted: () => ipcRenderer.send('local:painted'),
            icon: (id: number) => ipcRenderer.invoke('local:icon', id),
            action: (id: number, action: string) =>
              ipcRenderer.invoke('local:download', id, action),
            listen: (render: (state: unknown) => void) =>
              ipcRenderer.on('local:update', (_, state) => render(state))
          }
        : {
            historyHeight: (height: number) => ipcRenderer.send('local:history-height', height),
            showNodes: () => ipcRenderer.send('local:show-nodes'),
            forget: (value: string) => ipcRenderer.invoke('local:forget', value),
            connect: (value: string) => ipcRenderer.invoke('local:connect', value)
          })
  });
