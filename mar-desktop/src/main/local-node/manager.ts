import { failureDetail } from './diagnostics.ts';
import type { NodeLabels } from '../../node-labels.ts';
import { compatible, validVersion, NoCompatibleVersion, requirePrivateRuntime } from './runtime.ts';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import type { Instance, Selection, Settings, Stage, Action } from '../../local-node.ts';
export type Operation = 'start' | 'stop' | 'remove' | 'status' | 'logs' | 'data';
export class RegistrationReadOnly extends Error {
  constructor() {
    super('REGISTRATION_READ_ONLY');
  }
}
export class InstallationAccountChanged extends Error {
  constructor() {
    super('ACCOUNT_CHANGED');
  }
}
interface RegistrationContext {
  userId: number;
  username: string;
  serverVersion: string;
  managementWritable: boolean;
}
export interface Platform {
  root: string;
  changed(): void;
  completed?(server: string, success: boolean): void;
  context(server: string): Promise<RegistrationContext>;
  token(row: Instance): Promise<string>;
  online(
    row: Readonly<Instance>,
    registeredId: () => Promise<string | undefined>
  ): Promise<boolean>;
  remove(row: Instance): Promise<void>;
  published(serverVersion: string, signal: AbortSignal): Promise<string>;
  prepare(
    row: Instance,
    signal: AbortSignal,
    report: (stage: Stage, bytes?: number, total?: number, speed?: number) => void,
    repair: boolean,
    writing: () => void
  ): Promise<void>;
  settings(row: Instance, patch: Settings): Promise<{ restarted: boolean }>;
  task(
    row: Instance,
    op: Operation,
    token?: string,
    erase?: boolean
  ): Promise<{
    running: boolean;
    nodeId?: string;
    server?: string | null;
    auto?: boolean;
    admin?: boolean;
    roots?: string[];
    pending?: boolean;
    missing?: boolean;
  }>;
}
// Registration can finish after a timeout. It can fill an empty identity, never replace one.
function bindRegistration(
  row: Instance,
  { nodeId, server }: { nodeId?: string; server?: string | null }
) {
  // PowerShell emits null before the initial configuration exists.
  if (server === null && !nodeId) return;
  if (server !== undefined && server !== row.server) throw Error('IDENTITY_CHANGED');
  if (!nodeId) return;
  if (row.nodeId && row.nodeId !== nodeId) throw Error('IDENTITY_CHANGED');
  row.nodeId = nodeId;
}
const validId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
function normalized(roots: string[]) {
  const paths = new Map<string, string>();
  for (const root of roots) {
    const path = win32.normalize(root);
    const canonical = path.length > 3 ? path.replace(/\\$/, '') : path;
    if (!paths.has(canonical.toLowerCase())) paths.set(canonical.toLowerCase(), canonical);
  }
  return [...paths.values()];
}
function check(x: Selection) {
  if (
    (x.ownerOrganizationId !== undefined &&
      (!Number.isSafeInteger(x.ownerOrganizationId) || x.ownerOrganizationId <= 0)) ||
    !x.name.trim() ||
    x.name.length > 128 ||
    typeof x.admin !== 'boolean' ||
    typeof x.auto !== 'boolean' ||
    !x.roots.length ||
    !x.roots.every((r) => win32.isAbsolute(r) && /^[a-z]:\\/i.test(r))
  )
    throw Error('INVALID_SELECTION');
}
/** The manifest records install intent. The scheduler and server own live state. */
export function createManager(host: Platform) {
  const rows = new Map<string, Instance>(),
    jobs = new Map<string, AbortController>(),
    busy = new Set<string>();
  let tail = Promise.resolve();
  const folder = (id: string) => join(host.root, id);
  async function save(r: Instance) {
    const dir = folder(r.id);
    await mkdir(dir, { recursive: true });
    const temp = join(dir, 'instance.tmp');
    await writeFile(
      temp,
      JSON.stringify({
        ...r,
        manageable: undefined,
        running: false,
        bytes: undefined,
        total: undefined,
        speed: undefined
      })
    );
    await rename(temp, join(dir, 'instance.json'));
  }
  // A delayed background sample must not supersede a newer local command.
  const samples = new WeakMap<Instance, symbol>();
  async function inspect(r: Instance) {
    const fact = await host.task(r, 'status');
    applyStatus(r, fact);
    return fact;
  }
  function applyStatus(r: Instance, fact: Awaited<ReturnType<Platform['task']>>) {
    bindRegistration(r, fact);
    r.running = fact.running;
    r.manageable = !!r.nodeId && !fact.missing;
    if (fact.roots) r.roots = fact.roots;
    if (typeof fact.admin === 'boolean') r.admin = fact.admin;
    if (fact.auto !== undefined) r.auto = fact.auto;
  }
  async function refresh() {
    await Promise.all(
      [...rows.values()].map(async (r) => {
        if (jobs.has(r.id) || busy.has(r.id)) return;
        const sample = Symbol();
        samples.set(r, sample);
        try {
          const f = await host.task(r, 'status');
          if (samples.get(r) !== sample) return;
          applyStatus(r, f);
          if (r.stage === 'failed' && r.nodeId && f.missing) r.issue = 'missing';
          if (r.stage === 'failed' && r.issue === 'missing' && !f.missing)
            r.issue = 'repairUnavailable';
          if (r.stage === 'ready' && !['incompatible', 'repairUnavailable'].includes(r.issue ?? ''))
            r.issue = f.missing ? 'missing' : undefined;
        } catch {
          if (samples.get(r) !== sample) return;
          r.issue = 'unknown';
          r.running = false;
        }
      })
    );
    host.changed();
  }
  async function restore() {
    await mkdir(host.root, { recursive: true });
    for (const d of await readdir(host.root, { withFileTypes: true })) {
      if (!d.isDirectory() || !validId.test(d.name)) continue;
      try {
        const r: Instance = JSON.parse(
          await readFile(join(folder(d.name), 'instance.json'), 'utf8')
        );
        check(r);
        if (r.layout !== 'fixed') continue;
        if (r.id !== d.name || !validVersion(r.version) || !Array.isArray(r.history)) continue;
        for (const name of await readdir(folder(r.id)))
          if (name.endsWith('.registration')) await rm(join(folder(r.id), name), { force: true });
        r.canCancel = false;
        // Recover older manifests before reducing interrupted stages to paused.
        const lastStage = r.stage === 'failed' ? r.issue : r.stage;
        if (lastStage === 'register' || lastStage === 'launchPermission' || lastStage === 'connect')
          r.connectionPending = true;
        if (!['ready', 'failed'].includes(r.stage)) r.stage = 'paused';
        rows.set(r.id, r);
      } catch {
        continue;
      }
    }
    await refresh();
  }
  async function forget(r: Instance) {
    await rm(folder(r.id), { recursive: true, force: true });
    rows.delete(r.id);
  }
  async function discard(r: Instance, erase = false, remote = false) {
    // A local UAC cancellation must never revoke a still-installed node on the server.
    await host.task(r, 'remove', undefined, erase);
    await forget(r);
    if (remote) await host.remove(r);
  }
  function schedule(r: Instance, repair = false, initial?: RegistrationContext) {
    const startingStage = r.stage;
    let repairTouched = false,
      existingVerified = false,
      writing = false;
    r.canCancel = !repair && r.stage === 'queued';
    const controller = new AbortController();
    jobs.set(r.id, controller);
    const { signal } = controller;
    let step: keyof NodeLabels = 'queued';
    let detail = '',
      targetVersion = '';
    function report(stage: Stage, bytes?: number, total?: number, speed?: number) {
      const newFailure = stage === 'failed' && !r.history.at(-1)?.endsWith(' failed ' + detail);
      if (stage !== r.stage || !r.history.length || newFailure) {
        const context = stage === 'failed' ? detail : stage === 'package' ? targetVersion : '';
        r.history = [
          ...r.history.slice(-39),
          [new Date().toISOString(), stage, context].filter(Boolean).join(' ')
        ];
      }
      step = stage;
      Object.assign(r, { stage, bytes, total, speed });
      host.changed();
    }
    r.issue = undefined;
    report('queued');
    async function readContext() {
      const context = await host.context(r.server);
      if (context.userId !== r.userId) throw new InstallationAccountChanged();
      return context;
    }
    async function checkpoint() {
      step = 'saveState';
      await save(r);
      step = r.stage;
    }
    async function confirmConnection() {
      report('connect');
      await checkpoint();
      if (!(await host.online(r, async () => (await inspect(r)).nodeId)))
        throw Error('UNCONFIRMED');
      await inspect(r);
      if (!r.nodeId || !r.running) throw Error('NOT_RUNNING');
      r.connectionConfirmedAt = new Date().toISOString();
      r.connectionPending = false;
      report('ready');
    }
    // Registration can finish before refresh, during package lookup or while stopping.
    const shouldResume = () => !repair && r.connectionPending && r.nodeId;
    async function resumeConnection(ceiling: string, fact: Awaited<ReturnType<typeof inspect>>) {
      if (fact.missing) {
        r.issue = 'missing';
        throw Error('MISSING_INSTALL');
      }
      if (!compatible(r.version, ceiling)) throw new NoCompatibleVersion();
      if (!fact.running) {
        step = 'taskCheck';
        const result = await host.task(r, 'start');
        r.running = result.running;
        bindRegistration(r, result);
        fact = await inspect(r);
      }
      if (!fact.running) throw Error('START_UNCONFIRMED');
      await confirmConnection();
    }
    async function run() {
      if (jobs.get(r.id) !== controller) return;
      try {
        signal.throwIfAborted();
        report('check');
        if (!r.connectionPending || repair) await checkpoint();
        step = 'sessionCheck';
        const context = initial ?? (await readContext());
        const ceiling = context.serverVersion;
        if (validVersion(ceiling)) r.history[r.history.length - 1] += ' server=' + ceiling;
        // A previous launch may have persisted its identity during the server request.
        step = 'taskCheck';
        let fact = await inspect(r);
        if (shouldResume()) return await resumeConnection(ceiling, fact);
        if (!r.nodeId && !context.managementWritable) throw new RegistrationReadOnly();
        signal.throwIfAborted();
        existingVerified = !!r.nodeId && !fact.missing;
        // The manifest describes the bootstrap, not the current server ceiling.
        step = 'registry';
        const target =
          repair || fact.pending || !fact.running
            ? await host.published(ceiling, signal)
            : undefined;
        signal.throwIfAborted();
        if (target && (repair || fact.pending || r.nodeId || r.connectionPending)) {
          // Registry lookup can outlive the session or a pending registration.
          step = 'sessionCheck';
          const current = await readContext();
          step = 'taskCheck';
          fact = await inspect(r);
          if (shouldResume()) return await resumeConnection(current.serverVersion, fact);
          if (!r.nodeId && !current.managementWritable) throw new RegistrationReadOnly();
          if (!compatible(target, current.serverVersion)) throw new NoCompatibleVersion();
        }
        if (!repair && fact.running && !fact.pending) requirePrivateRuntime(r.version);
        // A one-time registration can expire while Desktop is closed. On explicit
        // recovery, stop the pending attempt and reread the atomic config before issuing another.
        if ((repair || fact.pending) && fact.running) {
          repairTouched ||= repair;
          step = 'taskCheck';
          await host.task(r, 'stop');
          fact = await inspect(r);
          if (fact.running) throw Error('STOP_UNCONFIRMED');
          if (shouldResume()) {
            step = 'sessionCheck';
            return await resumeConnection((await readContext()).serverVersion, fact);
          }
        }
        signal.throwIfAborted();
        if (target && !fact.running) {
          repairTouched ||= repair;
          if (repair) r.connectionPending = false;
          targetVersion = '@myagentroam/node@' + target;
          step = 'runtime';
          await host.prepare({ ...r, version: target }, signal, report, repair, () => {
            writing = true;
          });
          r.version = target;
          signal.throwIfAborted();
        }
        r.canCancel = false;
        // The Node can persist its identity even if the launch response never arrives.
        r.connectionPending = true;
        report('register');
        await checkpoint();
        if (!fact.running) {
          // Request one short-lived grant at launch, not before a long download.
          // Only an explicit retry without a persisted identity needs another one.
          let token: string | undefined;
          if (r.nodeId) {
            step = 'sessionCheck';
            const current = await readContext();
            if (!compatible(r.version, current.serverVersion)) throw new NoCompatibleVersion();
          } else {
            token = await host.token(r);
          }
          if (r.admin) report('launchPermission');
          const result = await host.task(r, 'start', token);
          r.running = result.running;
          bindRegistration(r, result);
        }
        await confirmConnection();
      } catch (error) {
        if (error instanceof InstallationAccountChanged) r.issue = 'account';
        if (error instanceof NoCompatibleVersion) r.issue = 'incompatible';
        detail =
          error instanceof RegistrationReadOnly ? 'readOnly' : failureDetail(step, error, r.issue);
        if (signal.aborted && r.canCancel) {
          try {
            // Before the installer starts there is only a manifest, not an instance to remove.
            if (!writing) await forget(r);
            else await discard(r, true);
            return;
          } catch {
            r.issue = 'unknown';
          }
        }
        r.canCancel = false;
        if (
          repair &&
          !repairTouched &&
          r.nodeId &&
          (startingStage === 'ready' || existingVerified)
        ) {
          r.issue ??= 'repairUnavailable';
          report('failed');
          return;
        }
        if (repairTouched || ['connect', 'register', 'launchPermission'].includes(r.stage))
          await inspect(r).catch(() => {
            r.issue = 'unknown';
          });
        r.issue ??= r.stage;
        report('failed');
      } finally {
        if (rows.has(r.id))
          await save(r).catch((error) => {
            detail = failureDetail('saveState', error, undefined);
            r.issue = 'unknown';
            report('failed');
          });
        jobs.delete(r.id);
        host.changed();
        if (rows.has(r.id) && (r.stage === 'ready' || r.stage === 'failed'))
          host.completed?.(r.server, r.stage === 'ready');
      }
    }
    tail = tail.then(run, run);
  }
  async function install(x: Selection, expectedUserId?: number) {
    check(x);
    const context = await host.context(x.server);
    const { username, userId, serverVersion: version, managementWritable } = context;
    if (managementWritable === false) throw new RegistrationReadOnly();
    if (expectedUserId !== undefined && userId !== expectedUserId)
      throw new InstallationAccountChanged();
    if (!validVersion(version)) throw Error('INVALID_VERSION');
    const r: Instance = {
      layout: 'fixed',
      ownerOrganizationId: x.ownerOrganizationId,
      name: x.name.trim(),
      server: x.server,
      roots: normalized(x.roots),
      admin: x.admin,
      auto: x.auto,
      username,
      userId,
      version,
      id: randomUUID(),
      running: false,
      stage: 'queued',
      history: []
    };
    await save(r);
    rows.set(r.id, r);
    // Reuse admission for immediate work only. A job behind another install must
    // refresh its own account and ceiling when it actually starts.
    schedule(r, false, jobs.size ? undefined : context);
    return r.id;
  }
  // Settings are local operations. Never merge an IPC object into identity, installation or ownership fields.
  async function configure(id: string, settings: Settings) {
    const r = rows.get(id);
    if (!r || busy.has(id) || jobs.has(id) || !r.nodeId) throw Error('UNAVAILABLE');
    const patch: Settings = {};
    if (settings.admin !== undefined) patch.admin = settings.admin;
    if (settings.auto !== undefined) patch.auto = settings.auto;
    if (settings.roots !== undefined) patch.roots = settings.roots;
    check({ ...r, ...patch });
    if (patch.roots) patch.roots = normalized(patch.roots);
    if (!patch.roots && patch.auto === undefined && patch.admin === undefined)
      throw Error('EMPTY_SETTINGS');
    samples.delete(r);
    busy.add(id);
    try {
      const result = await host.settings(r, patch);
      const fact = await inspect(r);
      if (
        fact.missing ||
        !fact.nodeId ||
        (result.restarted && !fact.running) ||
        (patch.admin !== undefined && fact.admin !== patch.admin) ||
        (patch.auto !== undefined && fact.auto !== patch.auto) ||
        (patch.roots && JSON.stringify(fact.roots) !== JSON.stringify(patch.roots))
      )
        throw Error('SETTINGS_UNCONFIRMED');
      await save(r);
    } catch (error) {
      await inspect(r).catch(() => {
        r.issue = 'unknown';
      });
      throw error;
    } finally {
      busy.delete(id);
      host.changed();
    }
  }
  async function action(id: string, action: Action, erase = false, remote = false) {
    const r = rows.get(id);
    if (!r || busy.has(id)) throw Error('UNAVAILABLE');
    if (
      action === 'cancel' &&
      r.canCancel &&
      jobs.has(id) &&
      ['queued', 'check', 'runtime', 'verify', 'package'].includes(r.stage) &&
      !r.nodeId
    ) {
      if (r.stage === 'queued') {
        // No scheduler task or program directory exists before the queue starts.
        jobs.delete(id);
        busy.add(id);
        try {
          await forget(r);
        } catch (error) {
          r.canCancel = false;
          r.stage = 'failed';
          r.issue = 'unknown';
          throw error;
        } finally {
          busy.delete(id);
          host.changed();
        }
        return;
      }
      jobs.get(id)!.abort();
      return;
    }
    if (jobs.has(id)) throw Error('BUSY');
    samples.delete(r);
    busy.add(id);
    try {
      switch (action) {
        case 'remove':
          if (remote && (!r.nodeId || !(await inspect(r)).nodeId)) throw Error('NOT_REGISTERED');
          await discard(r, erase, remote);
          break;
        case 'retry':
        case 'repair':
          schedule(r, action === 'repair');
          return;
        case 'logs':
        case 'data':
          await host.task(r, action);
          return;
        case 'restart':
          await host.task(r, 'stop');
          await host.task(r, 'start');
          break;
        case 'stop':
        case 'start':
          await host.task(r, action);
          break;
        default:
          throw Error('INVALID_ACTION');
      }
      if (rows.has(id)) {
        await inspect(r);
        if ((action === 'start' || action === 'restart') && !r.running)
          throw Error('START_UNCONFIRMED');
        await save(r);
      }
    } catch (error) {
      if (rows.has(id))
        await inspect(r).catch(() => {
          r.issue = 'unknown';
        });
      throw error;
    } finally {
      busy.delete(id);
      host.changed();
    }
  }
  return {
    restore,
    refresh,
    configure,
    install,
    action,
    list: () => [...rows.values()],
    idle: () => tail,
    busy: () => jobs.size > 0 || busy.size > 0
  };
}
