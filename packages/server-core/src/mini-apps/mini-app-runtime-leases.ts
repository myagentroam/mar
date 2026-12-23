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
  readonly assetId: string | undefined;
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
  const byRuntime = new Map<string, MiniAppRuntimeLease>(),
    byResource = new Map<string, MiniAppRuntimeLease>();
  // Sandboxed modules have no session cookie. A scoped, unguessable asset URL can
  // revalidate immutable bytes only while a matching widget is actually running.
  const assets = new Map<string, Set<MiniAppRuntimeLease>>();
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
    byResource.delete(run.resourceId);
    if (run.assetId) {
      const active = assets.get(run.assetId);
      active?.delete(run);
      if (!active?.size) assets.delete(run.assetId);
    }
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
    const assetId =
      surface === 'widget' && target.source === 'published'
        ? opaque([target.sessionHash, target.userId, target.appId, target.snapshotId, target.entry])
        : undefined;
    const run = {
      assetId,
      runtimeId: token(),
      resourceId: token(),
      credential: token(),
      bridgeId: token(),
      target,
      expiresAt
    };
    if (assetId) {
      const active = assets.get(assetId) ?? new Set<MiniAppRuntimeLease>();
      active.add(run);
      assets.set(assetId, active);
    }
    byRuntime.set(run.runtimeId, run);
    byResource.set(run.resourceId, run);
    const { runtimeId, resourceId, credential, bridgeId } = run;
    return { runtimeId, resourceId, credential, bridgeId, expiresAt, assetId };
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
    async resource(id: string, path: string, lease?: string, validator?: string) {
      const group = assets.get(id);
      if (group && group.values().next().value?.target.entry !== path) {
        // Every member has the same principal and immutable snapshot. Authorize once;
        // a later admission must neither revive this request nor inherit its denial.
        const candidates = [...group].filter(live);
        const target = candidates[0]?.target;
        if (!target) return null;
        if (!(await options.authorize(target))) {
          for (const candidate of candidates) drop(candidate);
          return null;
        }
        if (!candidates.some(live)) return null;
        const key = opaque([id, path]);
        const etag = '"' + key + '"';
        // Only a previously issued tag proves this path exists in the immutable snapshot.
        // A wildcard still requires the file lookup so a missing file remains a 404.
        if (validator?.split(',').some((value) => value.trim().replace(/^W\//u, '') === etag))
          return { notModified: true as const, etag };
        const bytes = await readWidget(target, path, key);
        if (!candidates.some(live)) return null;
        if (!bytes) return undefined;
        if (validator?.trim() === '*') return { notModified: true as const, etag };
        return { bytes, entry: false, etag };
      }
      const run = byResource.get(group && lease ? lease : id);
      if (!run || (group ? run.assetId !== id : run.assetId !== undefined)) return null;
      if (!(await checked(run))) return null;
      const bytes = run.assetId
        ? await readWidget(run.target, path, opaque([run.assetId, path]))
        : await options.read(run.target, path);
      if (!live(run)) return null;
      if (!bytes) return undefined;
      const entry = path === run.target.entry;
      return { bytes, entry, ...(entry ? { bridgeId: run.bridgeId } : {}) };
    }
  };
}
