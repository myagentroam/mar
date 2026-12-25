import { createHmac, randomBytes } from 'node:crypto';

/** MiniAppAdmission selects these immutable facts. Neither a renewal nor a resource
 * request may switch snapshots, accounts or the original source of authority. */
export type MiniAppRuntimeTarget = {
  readonly appId: string;
  readonly userId: number;
  readonly snapshotId: string;
  readonly entry: string;
  readonly chat: boolean;
} & (
  | { readonly source: 'published'; readonly sessionHash: string }
  | { readonly source: 'preview'; readonly sessionHash?: string | undefined }
  | { readonly source: 'share'; readonly shareId: string; readonly shareExpiresAt: number }
);
interface MiniAppRuntimeLease {
  readonly widget: boolean;
  readonly runtimeId: string;
  readonly resourceId: string;
  readonly credential: string;
  readonly bridgeId: string;
  readonly target: MiniAppRuntimeTarget;
  expiresAt: number;
}
const token = () => randomBytes(32).toString('base64url');

/** Owns only live, process-local references. The admission service rechecks the
 * original principal and the snapshot repository alone holds file bytes. */
export function createMiniAppRuntimeLeases(options: {
  now: () => number;
  onDrop?: (id: string) => void;
  authorize: (target: MiniAppRuntimeTarget) => Promise<boolean>;
  read: (target: MiniAppRuntimeTarget, path: string) => Promise<Buffer | undefined>;
}) {
  const byRuntime = new Map<string, MiniAppRuntimeLease>();
  // The resource HMAC indexes live admissions, never a cached permission.
  const byResource = new Map<string, Set<MiniAppRuntimeLease>>();
  // Opaque frames may never revalidate. Retain at most 8 MiB of immutable
  // source bytes, never an injected document, credential or access decision.
  const widgetFiles = new Map<string, Buffer>();
  async function readWidget(target: MiniAppRuntimeTarget, path: string, key: string) {
    const hit = widgetFiles.get(key);
    if (hit) {
      widgetFiles.delete(key);
      widgetFiles.set(key, hit);
      return hit;
    }
    const bytes = await options.read(target, path);
    if (bytes && bytes.length <= 64 * 1024 && !widgetFiles.has(key)) {
      if (widgetFiles.size >= 128) widgetFiles.delete(widgetFiles.keys().next().value!);
      // A driver may return a slice of a much larger database packet.
      widgetFiles.set(key, Buffer.from(bytes));
    }
    return bytes;
  }
  const secret = randomBytes(32);
  function opaque(parts: unknown[]) {
    return createHmac('sha256', secret).update(JSON.stringify(parts)).digest('base64url');
  }
  function expiry(target: MiniAppRuntimeTarget) {
    const end = options.now() + 600000;
    return target.source === 'share' ? Math.min(end, target.shareExpiresAt) : end;
  }
  function drop(run: MiniAppRuntimeLease) {
    if (!byRuntime.delete(run.runtimeId)) return;
    const active = byResource.get(run.resourceId)!;
    active.delete(run);
    if (!active.size) byResource.delete(run.resourceId);
    options.onDrop?.(run.runtimeId);
  }
  function live(run: MiniAppRuntimeLease) {
    if (byRuntime.get(run.runtimeId) !== run) return false;
    if (run.expiresAt > options.now()) return true;
    drop(run);
    return false;
  }
  function sweep() {
    for (const run of byRuntime.values()) live(run);
  }
  function open(target: MiniAppRuntimeTarget, surface?: 'widget' | 'standalone') {
    sweep();
    const expiresAt = expiry(target);
    if (expiresAt <= options.now()) throw Error('APP_RUNTIME_EXPIRED');
    const widget = surface === 'widget' && target.source === 'published';
    const resourceId = widget
      ? opaque([target.sessionHash, target.userId, target.appId, target.snapshotId, target.entry])
      : token();
    // The marker identifies the admitted document, not an API credential. The
    // host binds each port to its own iframe WindowProxy, even for identical URLs.
    const bridgeId = widget ? opaque(['bridge', resourceId]) : token();
    const run = {
      widget,
      runtimeId: token(),
      resourceId,
      credential: token(),
      bridgeId,
      target,
      expiresAt
    };
    const active = byResource.get(resourceId) ?? new Set<MiniAppRuntimeLease>();
    active.add(run);
    byResource.set(resourceId, active);
    byRuntime.set(run.runtimeId, run);
    const { runtimeId, credential } = run;
    return { runtimeId, resourceId, credential, bridgeId, expiresAt };
  }
  async function checked(run?: MiniAppRuntimeLease) {
    if (!run || !live(run)) return null;
    if (!(await options.authorize(run.target))) {
      drop(run);
      return null;
    }
    return live(run) ? run : null;
  }
  function owned(id: string, credential: string) {
    const run = byRuntime.get(id);
    return run?.credential === credential ? run : undefined;
  }
  return {
    open,
    sweep,
    activeUsers(appId?: string) {
      const users = new Set<number>();
      for (const { target } of byRuntime.values())
        if (!appId || target.appId === appId) users.add(target.userId);
      return users;
    },
    async recheck(appId: string) {
      for (const run of [...byRuntime.values()]) if (run.target.appId === appId) await checked(run);
    },
    pins(snapshotId: string) {
      for (const run of byRuntime.values())
        if (run.target.snapshotId === snapshotId && live(run)) return true;
      return false;
    },
    revoke(matches: (target: MiniAppRuntimeTarget) => boolean) {
      for (const run of byRuntime.values()) if (matches(run.target)) drop(run);
    },
    close(id: string, credential: string) {
      const run = owned(id, credential);
      if (run) drop(run);
    },
    async resolve(id: string, credential: string) {
      return (await checked(owned(id, credential)))?.target ?? null;
    },
    async renew(id: string, credential: string) {
      const run = await checked(owned(id, credential));
      if (!run || !live(run)) return null;
      run.expiresAt = expiry(run.target);
      return run.expiresAt;
    },
    async resource(id: string, path: string, validator?: string) {
      // Only the original live siblings can authorize this read. A new admission
      // must neither revive a pending request nor inherit an earlier denial.
      const candidates = [...(byResource.get(id) ?? [])].filter(live);
      const run = candidates[0];
      if (!run) return null;
      if (!(await options.authorize(run.target))) {
        for (const candidate of candidates) drop(candidate);
        return null;
      }
      if (!candidates.some(live)) return null;
      const entry = path === run.target.entry;
      const key = run.widget ? opaque([id, path]) : undefined;
      const etag = key && !entry ? '"' + key + '"' : undefined;
      // A wildcard still requires a lookup so a missing file remains a 404.
      if (etag && validator?.split(',').some((value) => value.trim().replace(/^W\//u, '') === etag))
        return { notModified: true as const, etag };
      const bytes = key
        ? await readWidget(run.target, path, key)
        : await options.read(run.target, path);
      if (!candidates.some(live)) return null;
      if (!bytes) return undefined;
      if (etag && validator?.trim() === '*') return { notModified: true as const, etag };
      return {
        bytes,
        entry,
        ...(entry ? { bridgeId: run.bridgeId } : {}),
        ...(etag ? { etag } : {})
      };
    }
  };
}
