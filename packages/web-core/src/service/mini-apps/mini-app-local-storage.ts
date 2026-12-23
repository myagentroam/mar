/** Scope comes from the admitted host, never the embedded document. */
export type MiniAppLocalScope = { userId: string; appId: string } & (
  | { source: 'published' }
  | { source: 'preview'; snapshotId: string }
  | { source: 'share'; shareId: string }
);
type StorageArea = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
interface MiniAppStorageOptions {
  drafts: () => StorageArea;
  preferences: () => StorageArea;
  maxDraftKeys: number;
  maxValueBytes: number;
}
const bytes = new TextEncoder();
function encode(value: unknown): string {
  try {
    return JSON.stringify(value, function (key, item) {
      const original = this[key];
      if (
        original !== item ||
        (typeof item === 'number' && !Number.isFinite(item)) ||
        ['function', 'undefined', 'symbol'].includes(typeof item) ||
        (item !== null &&
          typeof item === 'object' &&
          !Array.isArray(item) &&
          ![Object.prototype, null].includes(Object.getPrototypeOf(item)))
      )
        throw Error();
      return item;
    });
  } catch {
    throw Error('INVALID_LOCAL_VALUE');
  }
}

/** One owner per host page. Synchronous storage preserves port order; only failed draft
 * operations outlive a handle, so the replacement frame can recover without keeping it alive. */
export function createMiniAppLocalStorage(options: MiniAppStorageOptions) {
  const drafts = new Map<string, { users: number; pending?: string | null }>();
  function persist(storage: StorageArea, id: string, value: string | null) {
    if (value === null) storage.removeItem(id);
    else storage.setItem(id, value);
  }
  function open(scope: MiniAppLocalScope) {
    const reservations = new Set<string>();
    let closed = false;
    const prefix = [
      scope.userId,
      scope.appId,
      scope.source,
      scope.source === 'share' ? scope.shareId : null
    ];
    function resolve(key: string) {
      if (closed) throw Error('RUNTIME_CLOSED');
      if (typeof key !== 'string' || !key || key.length > 512) throw Error('INVALID_LOCAL_KEY');
      const draft = key.startsWith('draft/');
      const id =
        'mar.mini-app:' +
        JSON.stringify([
          ...prefix,
          draft && scope.source === 'preview' ? scope.snapshotId : null,
          key
        ]);
      if (!draft) return { id, storage: options.preferences };
      let slot = drafts.get(id);
      if (!slot) {
        if (drafts.size >= options.maxDraftKeys) throw Error('LOCAL_CAPACITY_EXCEEDED');
        slot = { users: 0 };
        drafts.set(id, slot);
      }
      if (!reservations.has(id)) {
        reservations.add(id);
        slot.users++;
      }
      return { id, storage: options.drafts, slot };
    }
    function write(key: string, value: string | null) {
      if (value !== null && bytes.encode(value).length > options.maxValueBytes)
        throw Error('LOCAL_CAPACITY_EXCEEDED');
      const { id, storage, slot } = resolve(key);
      if (slot) slot.pending = value;
      try {
        persist(storage(), id, value);
      } catch {
        throw Error('LOCAL_WRITE_FAILED');
      }
      if (slot) delete slot.pending;
    }
    return {
      get(key: string) {
        const { id, storage, slot } = resolve(key);
        let raw = slot?.pending;
        if (raw !== undefined) {
          // A failed delete shadows the old disk value just like a failed replacement.
          try {
            persist(storage(), id, raw);
            delete slot!.pending;
          } catch {
            /* Keep the in-page copy. */
          }
        } else {
          try {
            raw = storage().getItem(id);
          } catch {
            throw Error('LOCAL_READ_FAILED');
          }
        }
        if (raw === null) return null;
        try {
          return { value: JSON.parse(raw) as unknown };
        } catch {
          throw Error('LOCAL_READ_FAILED');
        }
      },
      set(key: string, value: unknown) {
        write(key, encode(value));
      },
      delete(key: string) {
        write(key, null);
      },
      close() {
        closed = true;
        for (const id of reservations) {
          const slot = drafts.get(id)!;
          if (--slot.users === 0 && slot.pending === undefined) drafts.delete(id);
        }
        reservations.clear();
      }
    };
  }
  return { open };
}
