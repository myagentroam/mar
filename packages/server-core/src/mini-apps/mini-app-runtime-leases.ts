import { randomBytes } from 'node:crypto';

/** MiniAppAdmission selects these immutable facts. Neither a renewal nor a resource
 * request may switch snapshots, accounts or the original source of authority. */
export type MiniAppRuntimeTarget = {
  readonly appId: string;
  readonly userId: number;
  readonly snapshotId: string;
  readonly entry: string;
  readonly sdk: boolean;
  readonly chat: boolean;
} & (
  | { readonly source: 'published'; readonly sessionHash: string }
  | { readonly source: 'preview'; readonly sessionHash?: string | undefined }
  | { readonly source: 'share'; readonly shareId: string; readonly shareExpiresAt: number }
);
interface MiniAppRuntimeLease {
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
  function expiry(target: MiniAppRuntimeTarget) {
    const end = options.now() + 600000;
    return target.source === 'share' ? Math.min(end, target.shareExpiresAt) : end;
  }
  function drop(run: MiniAppRuntimeLease) {
    byRuntime.delete(run.runtimeId);
    byResource.delete(run.resourceId);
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
  function open(target: MiniAppRuntimeTarget) {
    sweep();
    const expiresAt = expiry(target);
    if (expiresAt <= options.now()) throw Error('APP_RUNTIME_EXPIRED');
    const run = {
      runtimeId: token(),
      resourceId: token(),
      credential: token(),
      bridgeId: token(),
      target,
      expiresAt
    };
    byRuntime.set(run.runtimeId, run);
    byResource.set(run.resourceId, run);
    const { runtimeId, resourceId, credential, bridgeId } = run;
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
    async resource(id: string, path: string) {
      const run = await checked(byResource.get(id));
      if (!run) return null;
      const bytes = await options.read(run.target, path);
      if (!live(run)) return null;
      if (!bytes) return undefined;
      const entry = path === run.target.entry;
      return { bytes, entry, ...(entry && run.target.sdk ? { bridgeId: run.bridgeId } : {}) };
    }
  };
}
