import { normalizeNodeUpgradeRegistry } from '@myagentroam/protocol';
import { nodeLog } from '../operational.js';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type {
  LegacyNodeUpgradeResult,
  NodeUpgradeResult,
  NodeCapabilities,
  NodeUpgradeStatus
} from '@myagentroam/protocol';

const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const ATTEMPT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
type LegacyStartup = NonNullable<NonNullable<NodeCapabilities['metadata']>['legacyUpgradeStartup']>;

/** Owns upgrade admission, status and the handoff to the existing Supervisor. */
export class NodeUpgradeCoordinator {
  private status: NodeUpgradeStatus = { state: 'IDLE', updatedAt: Date.now() };
  private timer: NodeJS.Timeout | undefined;
  private npmRegistry: string | undefined;
  private attemptId: string | undefined;
  private recovery: NodeUpgradeResult | undefined;
  private installer: NodeJS.Timeout | 'unknown' | undefined;
  private completedLegacyUpgrade: LegacyNodeUpgradeResult | undefined;
  private legacyStartup: LegacyStartup = { processId: randomUUID() };

  constructor(
    private readonly requestPath: () => string,
    private readonly activeRunCount: () => number,
    private readonly onStatus: (status: NodeUpgradeStatus) => void,
    private readonly onReady: () => void,
    private readonly now: () => number = Date.now,
    private readonly prepareHandoff?: (
      attemptId: string,
      targetVersion: string,
      npmRegistry?: string
    ) => Promise<void>,
    /** Other native work owners, independent of the active Run count above. */
    private readonly otherWorkIdle?: () => boolean,
    private readonly authorizeLegacyHandoff?: (attemptId: string) => Promise<void>
  ) {}

  snapshot(): NodeUpgradeStatus {
    return this.status;
  }

  installationResult(): NodeUpgradeResult | undefined {
    return this.recovery;
  }

  legacyResult(): LegacyNodeUpgradeResult | undefined {
    return this.completedLegacyUpgrade;
  }

  /** Only a known idle installer permits new installation or historical cleanup. */
  installerIdle(): boolean {
    return this.installer === undefined;
  }

  legacyStartupEvidence(): LegacyStartup | undefined {
    // A restarted source is not proof that an isolated installer has exited.
    return this.installerIdle() ? this.legacyStartup : undefined;
  }

  async loadResult(resultPath = nodeUpgradeResultPath(this.requestPath())): Promise<void> {
    if (this.installer !== 'unknown') clearTimeout(this.installer);
    this.installer = 'unknown';
    const lastAttemptId = await legacyStartupAttempt(this.requestPath());
    this.legacyStartup = {
      processId: this.legacyStartup.processId,
      ...(lastAttemptId === undefined ? {} : { lastAttemptId })
    };
    this.completedLegacyUpgrade = undefined;
    this.recovery = undefined;
    try {
      const result = await this.readInstallation(resultPath, lastAttemptId === undefined);
      // IPC negotiation gates reporting, not local installer ownership.
      const attemptId = typeof result.attemptId === 'string' ? result.attemptId : undefined;
      if (
        attemptId ||
        (result.pid !== undefined && (result.state === 'INSTALLING' || result.state === 'FAILED'))
      ) {
        // Even a push without live progress owns the installer until it exits.
        const legacy =
          result.attemptId === undefined ? await this.matchLegacyResult(result) : undefined;
        this.installer = undefined;
        this.restoreInstallation(attemptId, result, legacy);
        return;
      }
      this.completedLegacyUpgrade = await this.matchLegacyResult(result);
      this.installer = undefined;
      if (result['state'] === 'FAILED' && typeof result['errorCode'] === 'string') {
        this.update({
          state: 'FAILED',
          errorCode: result['errorCode'],
          updatedAt: typeof result['updatedAt'] === 'number' ? result['updatedAt'] : this.now()
        });
        return;
      }
    } catch {
      // No observer is not proof of exit. Keep serving work, but do not overwrite
      // unreadable installation evidence or infer a legacy restart from it.
      this.installer = 'unknown';
      nodeLog('node.upgrade.installation-unknown', { code: 'NODE_UPGRADE_RESULT_INVALID' });
    }
    this.onStatus(this.status);
  }

  /** A crash after handoff can leave only the request, alongside a previous attempt's result. */
  private async readInstallation(
    path: string,
    mayHaveRequest: boolean
  ): Promise<Record<string, unknown>> {
    const result = await readFile(path, 'utf8')
      .then(parseInstallationRecord)
      .catch((error): Record<string, unknown> => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        // A versioned Supervisor derives this ID from the committed active entry,
        // not from a pending request. A newer staged request below takes precedence.
        const active = process.env['MAR_NODE_UPGRADE_ATTEMPT_ID'];
        if (
          this.prepareHandoff &&
          process.env['MAR_NODE_SUPERVISED'] === '1' &&
          process.env['MAR_NODE_SUPERVISOR_VERSION'] &&
          active &&
          ATTEMPT_ID.test(active)
        )
          return { state: 'SUCCEEDED', attemptId: active };
        return {};
      });
    // A legacy install has no attempt in its journal. Only the exact isolated
    // candidate can prove the switch if the process stopped before the final write.
    if (
      result.state === 'INSTALLING' &&
      result.attemptId === undefined &&
      typeof result.entrypoint === 'string' &&
      result.entrypoint === process.argv[1]
    )
      return { state: 'SUCCEEDED', targetVersion: result.targetVersion };
    if (!this.prepareHandoff || !mayHaveRequest) return result;
    const request = await readFile(this.requestPath(), 'utf8')
      .then((text) => record(JSON.parse(text)))
      .catch(() => undefined);
    if (
      request?.schemaVersion === 1 &&
      typeof request.attemptId === 'string' &&
      ATTEMPT_ID.test(request.attemptId) &&
      request.attemptId !== result.attemptId &&
      result.pid === undefined
    ) {
      return {
        state: 'FAILED',
        attemptId: request.attemptId,
        errorCode: 'NODE_UPGRADE_INSTALL_INTERRUPTED'
      };
    }
    return result;
  }

  /** A restarted Node can serve work while an isolated installer drains. Only upgrades wait. */
  private restoreInstallation(
    attemptId: string | undefined,
    result: Record<string, unknown>,
    legacy?: LegacyNodeUpgradeResult
  ): void {
    if (
      attemptId &&
      (result.state === 'SUCCEEDED' ||
        (result.state === 'INSTALLING' && process.env['MAR_NODE_UPGRADE_ATTEMPT_ID'] === attemptId))
    ) {
      this.recovery = { attemptId, state: 'SUCCEEDED' };
      this.onStatus(this.status);
      return;
    }
    if (result.state !== 'FAILED' && result.state !== 'INSTALLING') {
      this.onStatus(this.status);
      return;
    }
    const errorCode = upgradeErrorCode(result.errorCode, 'NODE_UPGRADE_INSTALL_INTERRUPTED');
    const pid = result.pid;
    const publish = () => {
      if (typeof pid === 'number' && installerAlive(pid)) {
        this.installer = setTimeout(publish, 2000);
        this.installer.unref();
        return;
      }
      this.installer = undefined;
      if (attemptId) this.recovery = { state: 'FAILED', attemptId, errorCode };
      else this.completedLegacyUpgrade = legacy;
      this.onStatus(this.status);
    };
    this.status = {
      state: 'FAILED',
      errorCode,
      updatedAt:
        typeof result.updatedAt === 'number' &&
        Number.isSafeInteger(result.updatedAt) &&
        result.updatedAt >= 0
          ? result.updatedAt
          : this.now()
    };
    publish();
    if (this.installer) this.onStatus(this.status);
  }

  private async matchLegacyResult(
    result: Record<string, unknown>
  ): Promise<LegacyNodeUpgradeResult | undefined> {
    try {
      const marker = record(
        JSON.parse(await readFile(legacyAttemptPath(this.requestPath()), 'utf8'))
      );
      if (typeof marker.attemptId !== 'string' || !ATTEMPT_ID.test(marker.attemptId))
        return undefined;
      if (result.state === 'SUCCEEDED' && result.targetVersion === marker.targetVersion)
        return { attemptId: marker.attemptId, state: 'SUCCEEDED' };
      if (
        result.state === 'INSTALLING' &&
        result.targetVersion === marker.targetVersion &&
        result.pid !== undefined
      )
        return {
          attemptId: marker.attemptId,
          state: 'FAILED',
          errorCode: 'NODE_UPGRADE_INSTALL_INTERRUPTED'
        };
      if (result.state === 'FAILED')
        return {
          attemptId: marker.attemptId,
          state: 'FAILED',
          errorCode: upgradeErrorCode(result.errorCode, 'NODE_UPGRADE_INSTALL_FAILED')
        };
    } catch {
      // An unrelated legacy result cannot settle a tracked automatic attempt.
    }
    return undefined;
  }

  request(data: unknown): {
    status: 'ACCEPTED' | 'ALREADY_PENDING';
    targetVersion: string;
    activeRunCount: number;
  } {
    if (process.env['MAR_QUICK_START_OWNER'] === '1') throw new Error('NODE_UPGRADE_UNAVAILABLE');
    if (!this.installerIdle()) throw new Error('NODE_UPGRADE_BUSY');
    const input = record(data);
    const targetVersion = input.targetVersion;
    if (typeof targetVersion !== 'string' || !STABLE_VERSION.test(targetVersion))
      throw new Error('NODE_UPGRADE_VERSION_INVALID');
    const npmRegistry = normalizeNodeUpgradeRegistry(input.npmRegistry);
    if (
      input.npmRegistry !== undefined &&
      (!npmRegistry || process.env['MAR_NODE_UPGRADE_REGISTRY_SUPPORTED'] !== '1')
    )
      throw new Error('NODE_UPGRADE_REQUEST_INVALID');
    const idleOnly = input.idleOnly === true;
    const attemptId = input.attemptId;
    if (
      attemptId !== undefined &&
      (typeof attemptId !== 'string' ||
        !ATTEMPT_ID.test(attemptId) ||
        (this.prepareHandoff === undefined &&
          (!idleOnly || this.authorizeLegacyHandoff === undefined)))
    )
      throw new Error('NODE_UPGRADE_REQUEST_INVALID');
    // Idle admission belongs to the Node even when installation uses the old exit-code path.
    if (idleOnly && (attemptId === undefined || this.otherWorkIdle === undefined))
      throw new Error('NODE_UPGRADE_REQUEST_INVALID');
    if (this.status.state !== 'IDLE' && this.status.state !== 'FAILED') {
      // A pending untracked manual upgrade is work, not a failed automatic attempt.
      if (idleOnly && this.attemptId === undefined) throw new Error('NODE_UPGRADE_BUSY');
      if (this.status.targetVersion !== targetVersion || this.attemptId !== attemptId)
        throw new Error('NODE_UPGRADE_ALREADY_PENDING');
      return { status: 'ALREADY_PENDING', targetVersion, activeRunCount: this.activeRunCount() };
    }
    // Busy rejects synchronously before any state change: no maintenance lock, no drain.
    // Acceptance flips the admission gate in this same tick, closing the TOCTOU window.
    const activeRunCount = this.activeRunCount();
    if (idleOnly && (activeRunCount > 0 || !this.otherWorkIdle!()))
      throw new Error('NODE_UPGRADE_BUSY');
    this.recovery = undefined;
    this.npmRegistry = npmRegistry;
    this.attemptId = attemptId as string | undefined;
    this.update({
      state: 'WAITING_FOR_RUNS',
      targetVersion,
      activeRunCount,
      updatedAt: this.now()
    });
    this.timer = setInterval(() => void this.checkReadySafely(), 250);
    void this.checkReadySafely();
    return { status: 'ACCEPTED', targetVersion, activeRunCount };
  }

  cancel(): { cancelled: true } {
    if (this.status.state !== 'WAITING_FOR_RUNS') throw new Error('NODE_UPGRADE_NOT_CANCELLABLE');
    this.clearTimer();
    const attemptId = this.attemptId;
    this.attemptId = undefined;
    this.update({
      state: 'IDLE',
      ...(attemptId === undefined ? {} : { attemptId }),
      updatedAt: this.now()
    });
    return { cancelled: true };
  }

  blocks(operation: string): boolean {
    return this.pending() && this.guardsWork(operation);
  }

  /** Work entries an accepted upgrade blocks; membership does not depend on pending state. */
  guardsWork(operation: string): boolean {
    return (
      operation === 'session.start' ||
      operation === 'session.message' ||
      operation === 'session.command.execute' ||
      operation === 'runner.command.execute' ||
      operation === 'workspace.queue.message.execute' ||
      operation === 'terminal.open' ||
      operation === 'terminal.command.open' ||
      operation === 'terminal.copy.open' ||
      operation === 'computer.use.open' ||
      operation === 'conversation.runtime.message'
    );
  }

  pending(): boolean {
    return this.status.state === 'WAITING_FOR_RUNS' || this.status.state === 'READY_TO_RESTART';
  }

  stop(): void {
    if (this.installer !== 'unknown') clearTimeout(this.installer);
    this.installer = undefined;
    this.clearTimer();
  }

  private async checkReady(): Promise<void> {
    if (this.status.state !== 'WAITING_FOR_RUNS') return;
    const activeRunCount = this.activeRunCount();
    if (activeRunCount > 0) {
      if (this.status.activeRunCount !== activeRunCount)
        this.update({ ...this.status, activeRunCount, updatedAt: this.now() });
      return;
    }
    this.clearTimer();
    const targetVersion = this.status.targetVersion!;
    this.update({
      state: 'READY_TO_RESTART',
      targetVersion,
      activeRunCount: 0,
      updatedAt: this.now()
    });
    const path = this.requestPath();
    const markerPath = legacyAttemptPath(path);
    const attemptId = this.attemptId;
    const legacy = attemptId !== undefined && this.prepareHandoff === undefined;
    let writing = false;
    let failureCode = 'NODE_UPGRADE_HANDOFF_UNAVAILABLE';
    try {
      if (legacy) {
        // Fence an orphaned Server reservation before writing any install intent.
        await this.authorizeLegacyHandoff!(attemptId);
      }
      const createdAt = this.now();
      writing = true;
      failureCode = 'NODE_UPGRADE_REQUEST_WRITE_FAILED';
      // An old PID or result must not mask a crash before the new installer starts.
      if (attemptId) await rm(nodeUpgradeResultPath(path), { force: true });
      if (legacy) {
        await writeUpgradeFile(markerPath, { attemptId, targetVersion });
      } else {
        await rm(markerPath, { force: true });
      }
      this.completedLegacyUpgrade = undefined;
      await writeUpgradeFile(path, {
        schemaVersion: 1,
        ...(this.npmRegistry ? { npmRegistry: this.npmRegistry } : {}),
        targetVersion,
        createdAt,
        ...(attemptId === undefined || legacy ? {} : { attemptId })
      });
      failureCode = 'NODE_UPGRADE_HANDOFF_UNAVAILABLE';
      if (!legacy && attemptId !== undefined)
        await this.prepareHandoff!(attemptId, targetVersion, this.npmRegistry);
      this.onReady();
    } catch (error) {
      if (error instanceof Error && error.message === 'NODE_UPGRADE_HANDOFF_UNCERTAIN') {
        this.update({
          state: 'READY_TO_RESTART',
          targetVersion,
          activeRunCount: 0,
          errorCode: 'NODE_UPGRADE_HANDOFF_UNCERTAIN',
          updatedAt: this.now()
        });
        return;
      }
      if (writing) {
        await rm(path, { force: true });
        if (legacy) await rm(markerPath, { force: true });
      }
      this.update({
        state: 'FAILED',
        targetVersion,
        errorCode: upgradeErrorCode(
          error instanceof Error ? error.message : undefined,
          failureCode
        ),
        updatedAt: this.now()
      });
    }
  }

  private async checkReadySafely(): Promise<void> {
    try {
      await this.checkReady();
    } catch {
      this.clearTimer();
      this.update({
        state: 'FAILED',
        targetVersion: this.status.targetVersion,
        errorCode: 'NODE_UPGRADE_REQUEST_WRITE_FAILED',
        updatedAt: this.now()
      });
    }
  }

  private update(status: NodeUpgradeStatus): void {
    this.status =
      status.state !== 'IDLE' && this.attemptId !== undefined
        ? { ...status, attemptId: this.attemptId }
        : status;
    this.onStatus(this.status);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }
}

export function nodeUpgradeRequestPath(databasePath: string): string {
  return resolve(dirname(databasePath), 'upgrade-request.json');
}

function nodeUpgradeResultPath(requestPath: string): string {
  return resolve(dirname(requestPath), 'upgrade-result.json');
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('NODE_UPGRADE_REQUEST_INVALID');
  return value as Record<string, unknown>;
}

function legacyAttemptPath(requestPath: string): string {
  return resolve(dirname(requestPath), 'upgrade-legacy-attempt.json');
}

/** Capture startup facts; never treat unreadable files or a staged install as absence. */
async function legacyStartupAttempt(path: string): Promise<string | null | undefined> {
  try {
    await lstat(path);
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
  }
  try {
    const marker = record(JSON.parse(await readFile(legacyAttemptPath(path), 'utf8')));
    return typeof marker.attemptId === 'string' && ATTEMPT_ID.test(marker.attemptId)
      ? marker.attemptId
      : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return undefined;
  }
}

async function writeUpgradeFile(path: string, value: object): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** Validate persisted state at the read boundary, before inferring exit or a committed switch. */
function parseInstallationRecord(text: string): Record<string, unknown> {
  const journal = record(JSON.parse(text));
  const { state, pid, attemptId } = journal;
  if (attemptId !== undefined && (typeof attemptId !== 'string' || !ATTEMPT_ID.test(attemptId)))
    throw new Error('NODE_UPGRADE_RESULT_INVALID');
  if (state !== 'INSTALLING' && state !== 'FAILED' && state !== 'SUCCEEDED')
    throw new Error('NODE_UPGRADE_RESULT_INVALID');
  // A staged request alone has no journal. Only a running installer requires a PID.
  if (state === 'INSTALLING' || pid !== undefined) {
    if (
      state === 'SUCCEEDED' ||
      typeof pid !== 'number' ||
      !Number.isInteger(pid) ||
      pid <= 0 ||
      pid > 0x7fffffff
    )
      throw new Error('NODE_UPGRADE_RESULT_INVALID');
  }
  return journal;
}

function installerAlive(pid: number): boolean {
  // Neither this Node nor its supervising parent can be its sibling installer.
  if (pid === process.pid || (process.env['MAR_NODE_SUPERVISED'] === '1' && pid === process.ppid))
    return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function upgradeErrorCode(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.length <= 80 && /^NODE_UPGRADE_[A-Z0-9_]+$/u.test(value)
    ? value
    : fallback;
}

export function upgradeMetadata(
  metadata: NodeCapabilities['metadata'],
  status: ReturnType<NodeUpgradeCoordinator['snapshot']>,
  supervisedHandoffAvailable: boolean,
  idleOnlyAvailable = supervisedHandoffAvailable,
  legacyResult?: LegacyNodeUpgradeResult,
  legacyStartup?: LegacyStartup,
  recovery?: NodeUpgradeResult
): NonNullable<NodeCapabilities['metadata']> {
  const next = { ...(metadata ?? {}) };
  if (process.env['MAR_NODE_SUPERVISED'] === '1') next.supervisedUpgrade = true;
  else delete next.supervisedUpgrade;
  const supervisorVersion = process.env['MAR_NODE_SUPERVISOR_VERSION'];
  if (supervisedHandoffAvailable && supervisorVersion) next.supervisorVersion = supervisorVersion;
  else delete next.supervisorVersion;
  if (supervisedHandoffAvailable && recovery) next.upgradeRecovery = recovery;
  else delete next.upgradeRecovery;
  if (supervisedHandoffAvailable) next.upgradeProgress = { apiVersion: 1 };
  else delete next.upgradeProgress;
  if (next.supervisedUpgrade && process.env['MAR_NODE_UPGRADE_REGISTRY_SUPPORTED'] === '1')
    next.upgradeRegistry = true;
  else delete next.upgradeRegistry;
  if (idleOnlyAvailable) next.idleOnlyUpgrade = true;
  else delete next.idleOnlyUpgrade;
  if (legacyResult !== undefined) next.legacyUpgradeResult = legacyResult;
  else delete next.legacyUpgradeResult;
  if (legacyStartup !== undefined) next.legacyUpgradeStartup = legacyStartup;
  else delete next.legacyUpgradeStartup;
  const attemptId = process.env['MAR_NODE_UPGRADE_ATTEMPT_ID'];
  if (supervisedHandoffAvailable && attemptId && /^[0-9a-f-]{36}$/iu.test(attemptId))
    next.upgradeAttemptId = attemptId;
  else delete next.upgradeAttemptId;
  if (status.state === 'IDLE' && status.attemptId === undefined) delete next.upgrade;
  else next.upgrade = status;
  return next;
}
