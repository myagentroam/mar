import { readFileSync, writeFileSync, renameSync } from 'node:fs';
export type Binding = { key: string; separate: boolean };
export type Bindings = Record<string, Binding>;
export const validId = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);
export function validBinding(b: Binding) {
  return (
    !!b &&
    typeof b.separate === 'boolean' &&
    typeof b.key === 'string' &&
    /^(Ctrl\+Alt\+(Shift\+)?|Ctrl\+Shift\+|Alt\+Shift\+)[A-Z]$/.test(b.key) &&
    !/^Ctrl\+Shift\+[ABCDIJLMNPRSTUW]$/.test(b.key)
  );
}
// Separate bindings are written only after a native grant. Never deserialize registration state.
export function appKeyStore(path: string) {
  let data: Record<string, Bindings> = {};
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed;
  } catch {
    /* No usable local preferences. */
  }
  return {
    read(scope: string): Bindings {
      return Object.fromEntries(
        Object.entries(data[scope] ?? {}).filter(([id, b]) => validId(id) && validBinding(b))
      );
    },
    write(scope: string, bindings: Bindings) {
      const next = { ...data, [scope]: bindings };
      try {
        writeFileSync(path + '.tmp', JSON.stringify(next), { mode: 0o600 });
        renameSync(path + '.tmp', path);
        data = next;
        return true;
      } catch {
        return false;
      }
    }
  };
}

/** Own only this feature's registrations. A staged or stale callback cannot dispatch. */
export function appKeys(
  system: {
    register(key: string, fire: () => void): Promise<boolean> | boolean;
    unregister(key: string): void | Promise<void>;
  },
  run: (id: string, key: string) => void
) {
  const active = new Map<string, { key: string }>();
  const pending = new Map<string, { key: string }>();
  function release(map: typeof active, id: string) {
    const entry = map.get(id);
    if (!entry) return;
    map.delete(id);
    return system.unregister(entry.key);
  }
  async function commit(id: string, key: string | undefined, save: () => boolean) {
    // A user clear takes precedence over a background restore. Invalidate it only after persistence.
    if (pending.has(id)) {
      if (key) return 'busy';
      if (!save()) return 'failed';
      await Promise.all([release(pending, id), release(active, id)]);
      return 'ok';
    }
    if (active.get(id)?.key === key) return save() ? 'ok' : 'failed';
    const next = key ? { key } : undefined;
    if (next) {
      if ([...active.values(), ...pending.values()].some((entry) => entry.key === next.key))
        return 'busy';
      pending.set(id, next);
      try {
        const ok = await system.register(next.key, () => {
          if (active.get(id) === next) run(id, next.key);
        });
        if (pending.get(id) !== next) return 'failed';
        if (!ok) return 'busy';
      } catch {
        return 'failed';
      } finally {
        if (pending.get(id) === next) pending.delete(id);
      }
    }
    if (!save()) {
      if (next) await system.unregister(next.key);
      return 'failed';
    }
    const released = release(active, id);
    if (next) active.set(id, next);
    await released;
    return 'ok';
  }
  return {
    commit,
    ids: () => Array.from(active.keys()),
    reset() {
      for (const map of [active, pending]) for (const id of map.keys()) release(map, id);
    },
    async sync(target: Map<string, string>, staging?: string) {
      const changes = [];
      for (const [id, item] of active)
        if (target.get(id) !== item.key) changes.push(release(active, id));
      for (const id of pending.keys())
        if (id !== staging && !target.has(id)) changes.push(release(pending, id));
      for (const [id, key] of target)
        if (!active.has(id) && !pending.has(id)) changes.push(commit(id, key, () => true));
      await Promise.all(changes);
    }
  };
}
