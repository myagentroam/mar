import { readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { Entry } from '../download-entry.ts';

const lifetime = 7 * 24 * 60 * 60 * 1000;
const limit = 100;
interface Finished {
  entry: Entry;
  path?: string;
  ended: number;
}

/** One main-process owner cleans inactive partitions too. Only entry projections reach the panel. */
export function downloadHistory(file: string, changed: () => void) {
  const partitions = new Map<string, Finished[]>();
  let sequence = 0;
  const nextId = () => ++sequence;
  const list = (key: string) => partitions.get(key) ?? [];
  let timer: NodeJS.Timeout | undefined;
  let dirty = false;

  function save() {
    try {
      writeFileSync(file + '.tmp', JSON.stringify(Object.fromEntries(partitions)), { mode: 0o600 });
      renameSync(file + '.tmp', file);
      dirty = false;
    } catch {
      console.warn('Could not persist download history');
      try {
        rmSync(file + '.tmp', { force: true });
      } catch {
        /* Retry on the next save. */
      }
    }
  }

  function maintain() {
    clearTimeout(timer);
    const now = Date.now();
    let next = Infinity;
    for (const [key, records] of partitions) {
      const kept = records.filter(({ ended }) => ended + lifetime > now).slice(-limit);
      if (kept.length !== records.length) dirty = true;
      if (kept.length) partitions.set(key, kept);
      else partitions.delete(key);
      for (const { ended } of kept) next = Math.min(next, ended + lifetime);
    }
    const updated = dirty;
    if (dirty) save();
    if (dirty) next = Math.min(next, now + 60_000);
    if (Number.isFinite(next)) timer = setTimeout(maintain, Math.min(lifetime, next - now)).unref();
    if (updated) changed();
  }

  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    for (const [key, records] of Object.entries(data)) {
      if (!Array.isArray(records)) continue;
      const restored: Finished[] = [];
      for (const record of records) {
        const { ended, path, entry } = record ?? {};
        const { name, state, received, total } = entry ?? {};
        if (
          !Number.isFinite(ended) ||
          typeof name !== 'string' ||
          !['completed', 'cancelled', 'interrupted'].includes(state) ||
          !Number.isFinite(received) ||
          !Number.isFinite(total)
        )
          continue;
        restored.push({
          ended,
          entry: { id: nextId(), name, state, received, total },
          path:
            state === 'completed' && typeof path === 'string' && isAbsolute(path) ? path : undefined
        });
      }
      if (restored.length) partitions.set(key, restored);
    }
  } catch {
    /* First launch or unreadable history. */
  }
  maintain();
  return {
    nextId,
    list,
    resume: maintain,
    finish(key: string, entry: Entry, path?: string) {
      partitions.set(key, [...list(key), { entry, path, ended: Date.now() }]);
      dirty = true;
      maintain();
    },
    remove(key: string, id?: number) {
      const records = list(key);
      const kept = id === undefined ? [] : records.filter((record) => record.entry.id !== id);
      if (kept.length === records.length) return false;
      partitions.set(key, kept);
      dirty = true;
      maintain();
      return true;
    },
    dispose() {
      clearTimeout(timer);
      if (dirty) save();
    }
  };
}
