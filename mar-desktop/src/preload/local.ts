import { contextBridge, ipcRenderer } from 'electron';
// Trusted local pages have separate capabilities, never available in remote documents.
if (process.isMainFrame && location.protocol === 'file:' && location.hash === '#actions') {
  contextBridge.exposeInMainWorld('hostActions', {
    listen: (render: (value: unknown) => void) => {
      ipcRenderer.on('actions:state', (_, state) => render(state));
    },
    hint: (text?: string, center?: number) => ipcRenderer.send('actions:hint', text, center),
    onDismissHint: (close: () => void) => ipcRenderer.on('actions:dismiss-hint', () => close()),
    open: (kind: string, keyboard: boolean) => ipcRenderer.send('actions:open', kind, keyboard)
  });
} else if (process.isMainFrame && location.protocol === 'file:' && location.hash === '#hint') {
  contextBridge.exposeInMainWorld('onCaptionHint', (show: (...args: unknown[]) => void) => {
    ipcRenderer.on('actions:paint', (_, ...args) => show(...args));
  });
} else if (process.isMainFrame && location.protocol === 'file:') {
  // Capture attachment even when IPC arrives before the initial snapshot resolves.
  const embedded = location.search === '?embedded';
  const attached =
    embedded && location.hash !== '#downloads'
      ? new Promise<void>((resolve) => ipcRenderer.once('local:show', () => resolve()))
      : undefined;
  contextBridge.exposeInMainWorld('localDesktop', {
    ...(attached ? { whenAttached: () => attached } : {}),
    dismiss: () => ipcRenderer.send('local:dismiss'),
    init: () => ipcRenderer.invoke('local:init'),
    onPalette: (render: (colors: unknown) => void) => {
      ipcRenderer.on('local:palette', (_, colors) => render(colors));
    },
    ...(location.hash === '#permission'
      ? { allowPermission: () => ipcRenderer.send('local:allow-permission') }
      : {}),
    ...(location.hash === '#nodes'
      ? {
          onNodeConfirm: (ask: (request: unknown) => Promise<boolean>) => {
            ipcRenderer.on('local:node-confirm', async (_, id, request) => {
              let approved = false;
              try {
                approved = await ask(request);
              } finally {
                ipcRenderer.send('local:node-answer', id, approved);
              }
            });
          },
          manage: (c: unknown) => ipcRenderer.invoke('local:manage', c),
          listenNodes: (fn: (s: unknown) => void) => {
            ipcRenderer.on('local:nodes', (_, s) => fn(s));
          }
        }
      : location.hash === '#downloads'
        ? {
            useDownloadsFolder: (value: boolean) =>
              ipcRenderer.send('local:use-downloads-folder', value),
            hideDownloads: () => ipcRenderer.send('local:hide'),
            onVisibility: (change: (visible: boolean, limit?: number) => void) => {
              ipcRenderer.once('local:show', (_, limit: number) => change(true, limit));
              ipcRenderer.once('local:hide', () => change(false));
            },
            height: (height: number) => ipcRenderer.send('local:height', height),
            icon: (id: number) => ipcRenderer.invoke('local:icon', id),
            action: (id: number, action: string) =>
              ipcRenderer.invoke('local:download', id, action),
            listen: (render: (state: unknown) => void) =>
              ipcRenderer.on('local:update', (_, state) => render(state))
          }
        : {
            historyHeight: (height: number) => ipcRenderer.send('local:history-height', height),
            ...(!embedded ? { showNodes: () => ipcRenderer.send('local:show-nodes') } : {}),
            forget: (value: string) => ipcRenderer.invoke('local:forget', value),
            connect: (value: string) => ipcRenderer.invoke('local:connect', value)
          })
  });
}
