import { app, shell, type Session, type DownloadItem, type WebContents } from 'electron';
import { existsSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { downloadHistory } from './download-history.ts';
import { stageDownload } from './download-path.ts';
import type { Entry, DownloadStatus } from '../download-entry.ts';

function saveToDownloads(item: DownloadItem, filename: string) {
  let target;
  try {
    target = stageDownload(app.getPath('downloads'), filename);
    if (target) item.setSavePath(target.path);
    return target;
  } catch {
    // If the OS cannot resolve or accept the destination, keep the native Save As dialog.
    target?.release();
  }
}

/** Attach once per active partition. Paths and live items never cross the renderer boundary. */
export function downloads(
  session: Session,
  changed: () => void,
  notify: (status: DownloadStatus) => void,
  prefs: { readonly useDownloadsFolder: boolean },
  history: ReturnType<typeof downloadHistory>,
  key: string
) {
  const tasks = new Map<number, { entry: Entry; source: number; item: DownloadItem }>();
  const pending = new Map<DownloadItem, number>();
  const finished = (id: number) => history.list(key).find((record) => record.entry.id === id);
  let active = 0,
    failed = false;
  const status = () => ({ active: active > 0, failed });
  function start(_: Electron.Event, item: DownloadItem, source: WebContents) {
    const id = history.nextId();
    const entry: Entry = {
      id,
      name: basename(item.getFilename()),
      received: 0,
      total: item.getTotalBytes(),
      state: 'progressing'
    };
    const origin = source?.id ?? -1;
    // will-download precedes the save dialog. Buffered bytes are not user consent.
    pending.set(item, origin);
    function activate() {
      if (!pending.delete(item)) return;
      tasks.set(id, { entry, item, source: origin });
      active++;
      notify({ ...status(), event: 'start' });
    }
    const target = prefs.useDownloadsFolder ? saveToDownloads(item, entry.name) : undefined;
    if (target) {
      activate();
      changed();
    }
    item.on('updated', () => {
      if (pending.has(item) && item.getSavePath()) activate();
      if (!tasks.has(id)) return;
      entry.received = item.getReceivedBytes();
      entry.total = item.getTotalBytes();
      changed();
    });
    item.once('done', (_, state) => {
      let path: string | undefined;
      if (state === 'completed') {
        path = target ? target.complete() : item.getSavePath();
        if (!path && target) state = 'interrupted';
      } else target?.release();
      if (pending.has(item)) {
        if (state === 'completed') activate();
        else {
          pending.delete(item);
          if (state === 'cancelled') return;
        }
      } else if (!tasks.has(id)) return;
      if (tasks.has(id)) active--;
      if (state === 'interrupted') failed = true;
      notify(
        state === 'completed' && !active && !failed ? { ...status(), event: 'completed' } : status()
      );
      entry.state = state;
      entry.received = item.getReceivedBytes();
      if (path) entry.name = basename(path);
      tasks.delete(id);
      history.finish(key, entry, path);
    });
  }
  session.on('will-download', start);
  return {
    status,
    acknowledge() {
      if (!failed) return;
      failed = false;
      notify(status());
    },
    entries: () => [...history.list(key), ...tasks.values()].map((t) => t.entry),
    // Pending saves still belong to the initiating window even before the indicator lights up.
    busy: (id?: number) =>
      (id === undefined ? pending.size > 0 : Array.from(pending.values()).includes(id)) ||
      Array.from(tasks.values()).some((t) => id === undefined || t.source === id),
    async icon(id: number) {
      const record = finished(id);
      const task = record ?? tasks.get(id);
      if (!task) return;
      // Ask the OS for the file association before saving, then use the final icon after rename.
      const extension = extname(task.entry.name);
      const path =
        record?.path ??
        join(
          app.getPath('temp'),
          'mar-download' + (/^\.[a-z0-9]+$/i.test(extension) ? extension : '')
        );
      try {
        const image = await app.getFileIcon(path, { size: 'normal' });
        if (!image.isEmpty()) return image.toDataURL();
      } catch {
        // The file or its icon handler may no longer exist. Keep the built-in document glyph.
      }
    },
    action(id: number, action: string) {
      const task = tasks.get(id);
      if (action === 'clearHistory') return history.remove(key);
      if (action === 'removeRecord' && Number.isSafeInteger(id)) return history.remove(key, id);
      if (action === 'cancel' && task?.item) {
        task.item.cancel();
        return true;
      }
      const path = finished(id)?.path;
      if (action === 'reveal' && path && existsSync(path)) {
        shell.showItemInFolder(path);
        return true;
      }
      return false;
    },
    dispose() {
      session.off('will-download', start);
      const waiting = [...pending.keys()];
      const running = [...tasks.values()];
      pending.clear();
      tasks.clear();
      for (const item of waiting) item.cancel();
      for (const task of running) task.item.cancel();
    }
  };
}
