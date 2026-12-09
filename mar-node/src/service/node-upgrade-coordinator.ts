import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type {
  LegacyNodeUpgradeResult,
  NodeCapabilities,
  NodeUpgradeStatus
} from '@myagentroam/protocol';

const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const ATTEMPT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const LEGACY_RESTARTED = 'NODE_UPGRADE_LEGACY_RESTARTED';
type LegacyStartup = NonNullable<NonNullable<NodeCapabilities['metadata']>['legacyUpgradeStartup']>;

/** Owns upgrade admission, status and the handoff to the existing Supervisor. */
export class NodeUpgradeCoordinator {
  private status: NodeUpgradeStatus = { state: 'IDLE', updatedAt: Date.now() };
  private timer: NodeJS.Timeout | undefined;
  private attemptId: string | undefined;
  private completedLegacyUpgrade: LegacyNodeUpgradeResult | undefined;
  private legacyStartup: LegacyStartup = { processId: randomUUID() };

  constructor(
    private readonly requestPath: () => string,
    private readonly activeRunCount: () => number,
    private readonly onStatus: (status: NodeUpgradeStatus) => void,
    private readonly onReady: () => void,
    private readonly now: () => number = Date.now,
    private readonly prepareHandoff?: (attemptId: string, targetVersion: string) => Promise<void>,
    /** Other native work owners, independent of the active Run count above. */
    private readonly otherWorkIdle?: () => boolean,
    private readonly authorizeLegacyHandoff?: (attemptId: string) => Promise<void>,
    private readonly legacySupervisor?: { readonly pid: number; readonly version: string }
  ) {}

  snapshot(): NodeUpgradeStatus {
    return this.status;
  }

  legacyResult(): LegacyNodeUpgradeResult | undefined {
    return this.completedLegacyUpgrade;
  }

  legacyStartupEvidence(): LegacyStartup {
    return this.legacyStartup;
  }

  async loadResult(resultPath = nodeUpgradeResultPath(this.requestPath())): Promise<void> {
    const path = this.requestPath();
    let result: Record<string, unknown> | undefined;
    try {
      result = await readOptionalUpgradeFile(resultPath);
      if (result === undefined || result.errorCode === LEGACY_RESTARTED)
        result = await this.recoverLegacyRestart(path, resultPath, result);
    } catch {
      // An unreadable result is not evidence that an upgrade was interrupted.
    }
    const lastAttemptId = await legacyStartupAttempt(path);
    this.legacyStartup = {
      processId: this.legacyStartup.processId,
      ...(lastAttemptId === undefined ? {} : { lastAttemptId })
    };
    this.completedLegacyUpgrade = result && (await this.matchLegacyResult(result));
    if (result?.state === 'FAILED' && typeof result.errorCode === 'string')
      this.update({
        state: 'FAILED',
        errorCode: result.errorCode,
        updatedAt: typeof result.updatedAt === 'number' ? result.updatedAt : this.now()
      });
    else this.onStatus(this.status);
  }

  /** The same legacy Supervisor can only relaunch the source child after abandoning installation. */
  private async recoverLegacyRestart(
    path: string,
    resultPath: string,
    result: Record<string, unknown> | undefined
  ): Promise<Record<string, unknown> | undefined> {
    const supervisor = this.legacySupervisor;
    if (supervisor === undefined) return result;
    const marker = await readOptionalUpgradeFile(legacyAttemptPath(path));
    if (
      marker?.supervisorPid !== supervisor.pid ||
      marker.sourceVersion !== supervisor.version ||
      typeof marker.attemptId !== 'string' ||
      !ATTEMPT_ID.test(marker.attemptId) ||
      marker.processId === this.legacyStartup.processId
    )
      return result;
    const intent = await readOptionalUpgradeFile(path);
    if (
      intent !== undefined &&
      (intent.schemaVersion !== 1 ||
        intent.attemptId !== undefined ||
        intent.targetVersion !== marker.targetVersion ||
        intent.createdAt !== marker.createdAt)
    )
      return result;
    if (result === undefined) {
      result = { state: 'FAILED', errorCode: LEGACY_RESTARTED, updatedAt: this.now() };
      await writeUpgradeFile(resultPath, result);
    }
    if (intent !== undefined) await rm(path, { force: true });
    return result;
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
    const input = record(data);
    const targetVersion = input.targetVersion;
    if (typeof targetVersion !== 'string' || !STABLE_VERSION.test(targetVersion))
      throw new Error('NODE_UPGRADE_VERSION_INVALID');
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
      operation === 'conversation.hosted.message'
    );
  }

  pending(): boolean {
    return this.status.state === 'WAITING_FOR_RUNS' || this.status.state === 'READY_TO_RESTART';
  }

  stop(): void {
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
      if (legacy) {
        // Isolate the old installer's single result slot before binding it to this attempt.
        // Its wall-clock timestamp cannot establish freshness across a restart.
        await rm(nodeUpgradeResultPath(path), { force: true });
        await writeUpgradeFile(markerPath, {
          attemptId,
          targetVersion,
          createdAt,
          processId: this.legacyStartup.processId,
          supervisorPid: this.legacySupervisor?.pid,
          sourceVersion: this.legacySupervisor?.version
        });
      } else {
        await rm(markerPath, { force: true });
      }
      this.completedLegacyUpgrade = undefined;
      await writeUpgradeFile(path, {
        schemaVersion: 1,
        targetVersion,
        createdAt,
        ...(attemptId === undefined || legacy ? {} : { attemptId })
      });
      failureCode = 'NODE_UPGRADE_HANDOFF_UNAVAILABLE';
      if (!legacy && attemptId !== undefined) await this.prepareHandoff!(attemptId, targetVersion);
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

async function readOptionalUpgradeFile(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    return record(JSON.parse(await readFile(path, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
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
  legacyStartup?: LegacyStartup
): NonNullable<NodeCapabilities['metadata']> {
  const next = { ...(metadata ?? {}) };
  if (process.env['MAR_NODE_SUPERVISED'] === '1') next.supervisedUpgrade = true;
  else delete next.supervisedUpgrade;
  if (supervisedHandoffAvailable) next.upgradeProgress = { apiVersion: 1 };
  else delete next.upgradeProgress;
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
