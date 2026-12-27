import { app, shell, type Session, type DownloadItem, type WebContents } from 'electron';
import { existsSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { Entry, DownloadStatus } from '../download-entry.ts';
/** Attach once per active partition. Paths and live items never cross the renderer boundary. */
export function downloads(
  session: Session,
  changed: () => void,
  notify: (status: DownloadStatus) => void
) {
  const tasks = new Map<
    number,
    { entry: Entry; source: number; item?: DownloadItem; path?: string }
  >();
  let next = 1;
  let active = 0,
    failed = false;
  const status = () => ({ active: active > 0, failed });
  function start(_: Electron.Event, item: DownloadItem, source: WebContents) {
    const id = next++;
    const entry: Entry = {
      id,
      name: basename(item.getFilename()),
      received: 0,
      total: item.getTotalBytes(),
      state: 'progressing'
    };
    const origin = source?.id ?? -1;
    tasks.set(id, { entry, item, source: origin });
    active++;
    notify({ ...status(), event: 'start' });
    item.on('updated', () => {
      entry.received = item.getReceivedBytes();
      entry.total = item.getTotalBytes();
      changed();
    });
    item.once('done', (_, state) => {
      if (!tasks.has(id)) return;
      active--;
      if (state === 'interrupted') failed = true;
      notify(
        state === 'completed' && !active && !failed ? { ...status(), event: 'completed' } : status()
      );
      entry.state = state;
      entry.received = item.getReceivedBytes();
      const path = state === 'completed' ? item.getSavePath() : undefined;
      if (path) entry.name = basename(path);
      tasks.set(id, { entry, source: origin, path });
      changed();
    });
    changed();
  }
  session.on('will-download', start);
  return {
    status,
    acknowledge() {
      if (!failed) return;
      failed = false;
      notify(status());
    },
    entries: () => Array.from(tasks.values(), (t) => t.entry),
    busy: (id?: number) =>
      Array.from(tasks.values()).some((t) => t.item && (id === undefined || t.source === id)),
    async icon(id: number) {
      const task = tasks.get(id);
      if (!task) return;
      // Ask the OS for the file association before saving, then use the final icon after rename.
      const extension = extname(task.entry.name);
      const path =
        task.path ??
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
      if (action === 'removeRecord' && task && !task.item) {
        tasks.delete(id);
        changed();
        return true;
      }
      if (action === 'cancel' && task?.item) {
        task.item.cancel();
        return true;
      }
      if (action === 'reveal' && task?.path && existsSync(task.path)) {
        shell.showItemInFolder(task.path);
        return true;
      }
      return false;
    },
    dispose() {
      session.off('will-download', start);
      for (const task of tasks.values()) task.item?.cancel();
      tasks.clear();
    }
  };
}
