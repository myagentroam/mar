import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  NODE_IDLE_UPGRADE_REQUESTER,
  publicErrorMessage,
  type LegacyNodeUpgradeResult,
  type NodeCapabilities
} from '@myagentroam/protocol';

import { compareStableVersions } from './node-version.js';

const LEGACY_HANDOFF_INTERRUPTED = 'NODE_UPGRADE_LEGACY_HANDOFF_INTERRUPTED';
const LEGACY_RESTARTED = 'NODE_UPGRADE_LEGACY_RESTARTED';
type LegacyStartup = NonNullable<NonNullable<NodeCapabilities['metadata']>['legacyUpgradeStartup']>;

export type NodeUpgradeStep = 'CLOSING_NODE' | 'INSTALLING' | 'WAITING_FOR_ONLINE';
export type NodeUpgradeFailure = {
  readonly code: string;
  readonly message: string;
  readonly details?: string;
  readonly requestId?: string;
  readonly step: NodeUpgradeStep;
  readonly kind: 'INSTALL' | 'START';
};

export interface NodeUpgradeSnapshot {
  readonly attemptId: string;
  readonly targetVersion: string;
  readonly state: 'WAITING_FOR_RUNS' | 'UPGRADING' | 'SUCCEEDED' | 'FAILED';
  readonly step?: NodeUpgradeStep;
  readonly installed: boolean;
  readonly targetOnline: boolean;
  readonly requestAccepted?: boolean;
  readonly activeRunCount?: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastReportReceivedAt?: number;
  readonly failure?: NodeUpgradeFailure;
  readonly operationEnded?: boolean;
  /** Absent on attempts persisted before idle auto-upgrade; those are manual. */
  readonly origin?: NodeUpgradeOrigin;
  readonly sourceVersion?: string;
  /** Records an automatic send with unknown delivery or acceptance. */
  readonly dispatchedAt?: number;
}

/** Internal storage only; never include the credential digest in public projections. */
export interface StoredNodeUpgrade extends NodeUpgradeSnapshot {
  readonly legacy?: true;
  readonly legacyAuthorized?: true;
  readonly legacyProcessId?: string;
  /** Local Node time of this handoff, never compared with the Server clock. */
  readonly handoffNodeTime?: number;
  readonly reportCredentialHash?: string;
  readonly reportCredentialExpiresAt?: number;
  readonly requesterUserId: number;
  readonly requesterSessionHash: string;
}

export type NodeUpgradeOrigin = 'MANUAL' | 'AUTO';

function isNodeIdleUpgradeRequester(requester: {
  readonly userId: number;
  readonly sessionHash: string;
}): boolean {
  return (
    requester.userId === NODE_IDLE_UPGRADE_REQUESTER.userId &&
    requester.sessionHash === NODE_IDLE_UPGRADE_REQUESTER.sessionHash
  );
}

/** Persisted public upgrade history; credentials and requester sessions are never projected. */
export interface NodeUpgradeAttemptRecord {
  readonly attemptId: string;
  readonly nodeId: string;
  readonly origin: NodeUpgradeOrigin;
  readonly sourceVersion: string;
  readonly targetVersion: string;
  readonly state: 'WAITING_FOR_RUNS' | 'UPGRADING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly completedAt?: number;
  readonly failure?: NodeUpgradeFailure;
}

export interface NodeUpgradeHistoryPage {
  readonly offset: number;
  readonly limit: number;
  readonly targetVersion?: string;
}

export interface NodeUpgradeReport {
  readonly attemptId: string;
  readonly step: NodeUpgradeStep;
  readonly result?: 'INSTALLED' | 'FAILED';
  readonly failure?: NodeUpgradeFailure;
  readonly operationEnded?: boolean;
}

export interface NodeUpgradeProgressStore {
  updateNodeUpgrade<T>(
    nodeId: string,
    update: (
      current: StoredNodeUpgrade | null,
      /** Latest persisted attempt for autoPauseTarget, read under the nodes-row lock. */
      latestTargetAttempt?: NodeUpgradeAttemptRecord
    ) => {
      readonly next: StoredNodeUpgrade | null;
      readonly result: T;
      /** Upserted in the same transaction as the snapshot write. */
      readonly history?: NodeUpgradeAttemptRecord;
    },
    options?: { readonly autoPauseTarget?: string }
  ): Promise<T>;
  listNodeUpgradeAttempts(
    nodeId: string,
    page: NodeUpgradeHistoryPage
  ): Promise<{ readonly attempts: readonly NodeUpgradeAttemptRecord[]; readonly total: number }>;
}

/** The sole owner of upgrade facts and the narrow, per-attempt report credential. */
export class NodeUpgradeProgress {
  private readonly lastReport = new Map<string, { attemptId: string; receivedAt: number }>();

  constructor(
    private readonly store: NodeUpgradeProgressStore,
    private readonly now = Date.now,
    private readonly authorizeManual: (
      nodeId: string,
      userId: number,
      sessionHash: string
    ) => Promise<boolean> = async () => false,
    private readonly onChange: (
      nodeId: string,
      snapshot: NodeUpgradeSnapshot | null
    ) => void = () => undefined
  ) {}

  async begin(
    nodeId: string,
    targetVersion: string,
    requester: { readonly userId: number; readonly sessionHash: string },
    options?: {
      readonly origin?: NodeUpgradeOrigin;
      readonly sourceVersion?: string;
      readonly legacy?: true;
      readonly legacyProcessId?: string | undefined;
    }
  ): Promise<{ attemptId: string; existing: boolean }> {
    const origin = options?.origin ?? 'MANUAL';
    const result = await this.store.updateNodeUpgrade<{ attemptId: string; existing: boolean }>(
      nodeId,
      (current, latestTargetAttempt) => {
        if (
          current !== null &&
          (current.state === 'WAITING_FOR_RUNS' || current.state === 'UPGRADING')
        ) {
          if (current.targetVersion !== targetVersion)
            throw new Error('NODE_UPGRADE_ALREADY_IN_PROGRESS');
          // An unaccepted automatic attempt may already be in flight; the mutex reports
          // the existing operation instead of re-authorizing or re-dispatching it.
          return { next: current, result: { attemptId: current.attemptId, existing: true } };
        }
        if (current?.state === 'FAILED') {
          if (current.operationEnded !== true) throw new Error('NODE_UPGRADE_ALREADY_IN_PROGRESS');
          // Same-target pause converges with the reservation in this node transaction.
          if (
            origin === 'AUTO' &&
            current.targetVersion === targetVersion &&
            current.failure?.code !== LEGACY_HANDOFF_INTERRUPTED
          )
            throw new Error('NODE_UPGRADE_AUTO_PAUSED');
        }
        if (
          latestTargetAttempt?.state === 'CANCELLED' ||
          (latestTargetAttempt?.state === 'FAILED' &&
            latestTargetAttempt.failure?.code !== LEGACY_HANDOFF_INTERRUPTED)
        )
          throw new Error('NODE_UPGRADE_AUTO_PAUSED');
        const timestamp = this.now();
        const next: StoredNodeUpgrade = {
          attemptId: randomUUID(),
          targetVersion,
          state: 'WAITING_FOR_RUNS',
          installed: false,
          targetOnline: false,
          requesterUserId: requester.userId,
          requesterSessionHash: requester.sessionHash,
          origin,
          ...(origin === 'AUTO' && options?.legacy === true
            ? {
                legacy: true,
                // Bind before sending: Node can acknowledge and exit before requesting authorization.
                ...(options.legacyProcessId === undefined
                  ? {}
                  : { legacyProcessId: options.legacyProcessId })
              }
            : {}),
          ...(options?.sourceVersion === undefined ? {} : { sourceVersion: options.sourceVersion }),
          createdAt: timestamp,
          updatedAt: timestamp
        };
        // Reserve the attempt for deduplication, but do not write history until
        // the Node acknowledges it or we have a definite terminal outcome.
        return { next, result: { attemptId: next.attemptId, existing: false } };
      },
      origin === 'AUTO' ? { autoPauseTarget: targetVersion } : undefined
    );
    if (!result.existing) {
      this.lastReport.delete(nodeId);
      // An automatic reservation is internal until dispatched or accepted: no waiting flash.
      if (origin === 'MANUAL') this.onChange(nodeId, await this.snapshot(nodeId));
    }
    return result;
  }

  async issueReportCredential(
    nodeId: string,
    attemptId: string,
    status?: NonNullable<NodeCapabilities['metadata']>['upgrade']
  ): Promise<string> {
    const requester = await this.store.updateNodeUpgrade(nodeId, (current) => ({
      next: current,
      result:
        current?.attemptId === attemptId && current.state === 'WAITING_FOR_RUNS' && !current.legacy
          ? { userId: current.requesterUserId, sessionHash: current.requesterSessionHash }
          : undefined
    }));
    if (requester === undefined) throw new Error('NODE_UPGRADE_ATTEMPT_INVALID');
    // The scheduler owns auto policy at dispatch. Only human requests need a fresh
    // authorization check here, outside the transaction because it may use the same pool.
    if (
      !isNodeIdleUpgradeRequester(requester) &&
      !(await this.authorizeManual(nodeId, requester.userId, requester.sessionHash))
    )
      throw new Error('NODE_UPGRADE_AUTHORIZATION_EXPIRED');
    const token = randomBytes(32).toString('base64url');
    return this.store.updateNodeUpgrade(nodeId, (current) => {
      if (
        current === null ||
        current.attemptId !== attemptId ||
        current.requesterUserId !== requester.userId ||
        current.requesterSessionHash !== requester.sessionHash ||
        current.state !== 'WAITING_FOR_RUNS' ||
        current.legacy === true
      )
        throw new Error('NODE_UPGRADE_ATTEMPT_INVALID');
      if (current.reportCredentialHash !== undefined)
        throw new Error('NODE_UPGRADE_CREDENTIAL_ALREADY_ISSUED');
      return {
        next: {
          ...current,
          ...(status?.attemptId === attemptId && status.state === 'READY_TO_RESTART'
            ? { handoffNodeTime: status.updatedAt }
            : {}),
          reportCredentialHash: tokenDigest(token),
          reportCredentialExpiresAt: this.now() + 30 * 60_000
        },
        result: token
      };
    });
  }

  /** Same attempt fence as credential issuance, but no HTTP capability for the old installer. */
  async authorizeLegacyHandoff(
    nodeId: string,
    attemptId: string,
    processId?: string,
    isCurrentConnection: () => boolean = () => true
  ): Promise<void> {
    await this.store.updateNodeUpgrade(nodeId, (current) => {
      if (
        !isCurrentConnection() ||
        current?.attemptId !== attemptId ||
        current.state !== 'WAITING_FOR_RUNS' ||
        current.origin !== 'AUTO' ||
        current.legacy !== true ||
        current.legacyAuthorized === true ||
        (current.legacyProcessId !== undefined && current.legacyProcessId !== processId) ||
        !isNodeIdleUpgradeRequester({
          userId: current.requesterUserId,
          sessionHash: current.requesterSessionHash
        })
      )
        throw new Error('NODE_UPGRADE_ATTEMPT_INVALID');
      return {
        next: {
          ...current,
          legacyAuthorized: true,
          ...(processId === undefined ? {} : { legacyProcessId: processId })
        },
        result: undefined
      };
    });
  }

  async confirmLegacyResult(
    nodeId: string,
    version: string | undefined,
    result: LegacyNodeUpgradeResult
  ): Promise<void> {
    const changed = await this.store.updateNodeUpgrade(nodeId, (current) => {
      if (
        current?.attemptId !== result.attemptId ||
        current.legacyAuthorized !== true ||
        current.state !== 'WAITING_FOR_RUNS' ||
        (result.state === 'SUCCEEDED' && current.targetVersion !== version)
      )
        return { next: current, result: false };
      const succeeded = result.state === 'SUCCEEDED';
      const next: StoredNodeUpgrade = {
        ...current,
        state: result.state,
        requestAccepted: true,
        installed: succeeded,
        targetOnline: succeeded,
        operationEnded: true,
        updatedAt: this.now(),
        ...(result.state === 'FAILED'
          ? {
              failure: {
                code: result.errorCode,
                message: publicErrorMessage(result.errorCode),
                step: result.errorCode === LEGACY_RESTARTED ? 'CLOSING_NODE' : 'INSTALLING',
                kind: 'INSTALL'
              }
            }
          : {})
      };
      return { next, result: true, history: attemptRecord(nodeId, next) };
    });
    if (changed) this.onChange(nodeId, await this.snapshot(nodeId));
  }

  async report(
    nodeId: string,
    token: string,
    report: NodeUpgradeReport
  ): Promise<NodeUpgradeSnapshot> {
    const result = await this.store.updateNodeUpgrade(nodeId, (current) => {
      if (
        current === null ||
        current.attemptId !== report.attemptId ||
        current.reportCredentialHash === undefined ||
        current.reportCredentialExpiresAt === undefined ||
        current.reportCredentialExpiresAt <= this.now() ||
        !equalDigest(current.reportCredentialHash, tokenDigest(token))
      )
        throw new Error('NODE_UPGRADE_REPORT_UNAUTHORIZED');
      const merged = mergeUpgradeReport(current, report, this.now());
      const next =
        merged === current && current.requestAccepted === true
          ? current
          : { ...current, ...merged, requestAccepted: true };
      return {
        next,
        result: publicUpgradeSnapshot(next),
        ...(next === current ? {} : { history: attemptRecord(nodeId, next) })
      };
    });
    this.lastReport.set(nodeId, { attemptId: report.attemptId, receivedAt: this.now() });
    this.onChange(nodeId, { ...result, lastReportReceivedAt: this.now() });
    return result;
  }

  /** Consume local terminal facts under the same attempt fence as live HTTP reports. */
  async reconcileInstallation(
    nodeId: string,
    version: string,
    metadata: NonNullable<NodeCapabilities['metadata']>,
    firstReconciliation: boolean
  ): Promise<void> {
    const recovery = metadata.upgradeRecovery;
    if (!recovery && metadata.upgradeAttemptId)
      return this.confirmConnection(nodeId, metadata.upgradeAttemptId, version);
    if (!metadata.supervisedUpgrade) return;
    const unboundCode = metadata.upgrade?.errorCode;
    if (
      !recovery &&
      (!firstReconciliation ||
        metadata.supervisorVersion ||
        metadata.legacyUpgradeResult ||
        metadata.upgrade?.state !== 'FAILED' ||
        metadata.upgrade.attemptId ||
        unboundCode !== 'NODE_UPGRADE_INSTALL_RECLAIM_FAILED')
    )
      return;
    const changed = await this.store.updateNodeUpgrade(nodeId, (current) => {
      const unchanged = { next: current, result: false };
      if (
        !current ||
        current.state === 'SUCCEEDED' ||
        current.legacy ||
        (recovery && recovery.attemptId !== current.attemptId)
      )
        return unchanged;
      const { attemptId } = current;
      const now = this.now();
      // The Node stages the request before asking for a credential. Only that exact
      // interrupted request on a fresh source connection can fence a late authorization.
      const interrupted =
        recovery?.state === 'FAILED' && recovery.errorCode === 'NODE_UPGRADE_INSTALL_INTERRUPTED';
      if (
        !current.reportCredentialHash &&
        !(interrupted && firstReconciliation && current.state === 'WAITING_FOR_RUNS')
      )
        return unchanged;
      let merged: NodeUpgradeSnapshot;
      if (recovery?.state === 'SUCCEEDED') {
        if (current.targetVersion !== version) return unchanged;
        const installed = mergeUpgradeReport(
          current,
          { attemptId, step: 'WAITING_FOR_ONLINE', result: 'INSTALLED' },
          now
        );
        merged = confirmUpgradeConnection(installed, attemptId, version, now);
      } else {
        if (current.installed || current.targetOnline || current.operationEnded) return unchanged;
        // Historical management pushes omitted sourceVersion. Only an attempt-bound
        // failure on a strictly older release can settle one; never guess the source.
        if (current.sourceVersion === undefined) {
          if (
            !recovery ||
            current.origin === 'AUTO' ||
            (compareStableVersions(version, current.targetVersion) ?? 0) >= 0
          )
            return unchanged;
        } else if (current.sourceVersion !== version) return unchanged;
        // Pre-recovery Supervisors only restart the source after leaving the install loop.
        // Never attach an unbound result to a waiting, closing or newer in-process attempt.
        if (
          !recovery &&
          (current.step !== 'INSTALLING' ||
            (current.handoffNodeTime !== undefined &&
              metadata.upgrade!.updatedAt <= current.handoffNodeTime))
        )
          return unchanged;
        // A crash can leave only the PID journal after the detailed HTTP failure arrived.
        const code =
          interrupted && current.failure
            ? current.failure.code
            : (recovery?.errorCode ?? unboundCode!);
        const step = interrupted && current.step !== 'INSTALLING' ? 'CLOSING_NODE' : 'INSTALLING';
        merged = mergeUpgradeReport(
          current,
          {
            attemptId,
            step,
            result: 'FAILED',
            operationEnded: true,
            failure: {
              code,
              kind: 'INSTALL',
              step,
              message: 'The Node resumed on the previous version after the upgrade was interrupted.'
            }
          },
          now
        );
      }
      if (merged === current) return unchanged;
      const next = { ...current, ...merged, requestAccepted: true };
      return { next, result: true, history: attemptRecord(nodeId, next) };
    });
    if (changed) this.onChange(nodeId, await this.snapshot(nodeId));
  }

  async confirmConnection(nodeId: string, attemptId: string, version: string): Promise<void> {
    await this.store.updateNodeUpgrade(nodeId, (current) => {
      if (current === null) return { next: null, result: undefined };
      const merged = confirmUpgradeConnection(current, attemptId, version, this.now());
      const next = merged === current ? current : { ...current, ...merged };
      return {
        next,
        result: undefined,
        ...(next === current || (next.state === 'WAITING_FOR_RUNS' && !next.requestAccepted)
          ? {}
          : { history: attemptRecord(nodeId, next) })
      };
    });
    this.onChange(nodeId, await this.snapshot(nodeId));
  }

  async markAccepted(nodeId: string, attemptId: string, activeRunCount?: number): Promise<void> {
    const changed = await this.store.updateNodeUpgrade(nodeId, (current) => {
      // A late control receipt only updates the waiting phase. Reports already prove
      // acceptance, and terminal facts (including completedAt) must not be rewritten.
      if (
        current === null ||
        current.attemptId !== attemptId ||
        current.state !== 'WAITING_FOR_RUNS' ||
        (current.requestAccepted === true &&
          (activeRunCount === undefined || current.activeRunCount === activeRunCount))
      )
        return { next: current, result: false };
      const next: StoredNodeUpgrade = {
        ...current,
        requestAccepted: true,
        updatedAt: this.now(),
        ...(activeRunCount === undefined ? {} : { activeRunCount })
      };
      return { next, result: true, history: attemptRecord(nodeId, next) };
    });
    if (changed) this.onChange(nodeId, await this.snapshot(nodeId));
  }

  /**
   * Records that an automatic request may have left the Server without a usable receipt.
   * Called only after dispatch failed ambiguously; the attempt then stays publicly
   * pending and keeps the mutex instead of disappearing or being retried.
   */
  async markDispatched(nodeId: string, attemptId: string): Promise<void> {
    await this.store.updateNodeUpgrade(nodeId, (current) => {
      if (
        current === null ||
        current.attemptId !== attemptId ||
        current.state !== 'WAITING_FOR_RUNS' ||
        current.dispatchedAt !== undefined
      )
        return { next: current, result: undefined };
      const next: StoredNodeUpgrade = { ...current, dispatchedAt: this.now() };
      // Projected as pending confirmation, but no history row exists until a real fact.
      return { next, result: undefined };
    });
    this.onChange(nodeId, await this.snapshot(nodeId));
  }

  /**
   * Releases an automatic attempt after a local admission rejection. If the request
   * had already been marked dispatched, an unknown receipt keeps the pending attempt;
   * only a provably undelivered reservation is dropped. No history rewrite, no pause.
   */
  async releaseUndispatched(nodeId: string, attemptId: string): Promise<void> {
    await this.store.updateNodeUpgrade(nodeId, (current) => ({
      next: current?.attemptId === attemptId && isInternalAutoReservation(current) ? null : current,
      result: undefined
    }));
  }

  /** Reconciles abandoned attempts on the first authenticated report with no pending upgrade. */
  async releaseOrphanedAutoReservation(
    nodeId: string,
    startupAttemptId?: string,
    legacyStartup?: LegacyStartup,
    sourceVersion?: string
  ): Promise<void> {
    const changed = await this.store.updateNodeUpgrade(nodeId, (current) => {
      if (current === null || current.attemptId === startupAttemptId)
        return { next: current, result: false };
      if (isInternalAutoReservation(current)) return { next: null, result: false };
      // Under the same row lock, releasing the reservation fences delayed handoffs.
      if (
        current.state !== 'WAITING_FOR_RUNS' ||
        current.legacy !== true ||
        current.legacyProcessId === undefined ||
        sourceVersion === undefined ||
        current.sourceVersion !== sourceVersion ||
        legacyStartup === undefined ||
        legacyStartup.processId === current.legacyProcessId
      )
        return { next: current, result: false };
      // A legacy Supervisor does not run a Node child during installation. The new
      // source process is enough to end the attempt, even if its old intent is still on disk.
      const beforeStaging =
        current.legacyAuthorized !== true ||
        (legacyStartup.lastAttemptId !== undefined &&
          legacyStartup.lastAttemptId !== current.attemptId);
      const next: StoredNodeUpgrade = {
        ...current,
        state: 'FAILED',
        operationEnded: true,
        updatedAt: this.now(),
        failure: {
          code: beforeStaging ? LEGACY_HANDOFF_INTERRUPTED : LEGACY_RESTARTED,
          message: beforeStaging
            ? 'The Node restarted before handing the upgrade to its Supervisor.'
            : 'The Node restarted on the source version before completing the upgrade.',
          step: 'CLOSING_NODE',
          kind: 'INSTALL'
        }
      };
      return { next, result: true, history: attemptRecord(nodeId, next) };
    });
    if (changed) this.onChange(nodeId, await this.snapshot(nodeId));
  }

  async failBeforeHandoff(nodeId: string, attemptId: string, code: string): Promise<void> {
    await this.store.updateNodeUpgrade(nodeId, (current) => {
      if (
        current === null ||
        current.attemptId !== attemptId ||
        current.state !== 'WAITING_FOR_RUNS'
      )
        return { next: current, result: undefined };
      const next: StoredNodeUpgrade = {
        ...current,
        state: 'FAILED',
        operationEnded: true,
        updatedAt: this.now(),
        failure: {
          code,
          message: code.startsWith('NODE_UPGRADE_CREDENTIAL_')
            ? 'The Node could not obtain upgrade reporting authorization.'
            : code.startsWith('NODE_UPGRADE_HANDOFF_')
              ? 'The Node could not hand off the upgrade to its Supervisor.'
              : publicErrorMessage(code),
          step: 'CLOSING_NODE',
          kind: 'INSTALL'
        }
      };
      return { next, result: undefined, history: attemptRecord(nodeId, next) };
    });
    this.onChange(nodeId, await this.snapshot(nodeId));
  }

  async cancel(nodeId: string, attemptId: string): Promise<void> {
    await this.store.updateNodeUpgrade(nodeId, (current) => {
      if (current?.state !== 'WAITING_FOR_RUNS' || current.attemptId !== attemptId)
        return { next: current, result: undefined };
      const timestamp = this.now();
      // Callers reconcile a confirmed cancellation; visibility of a pending
      // reservation is not itself an acceptance receipt.
      if (!isVisibleAttempt(current)) return { next: null, result: undefined };
      return {
        next: null,
        result: undefined,
        history: {
          ...attemptRecord(nodeId, current),
          state: 'CANCELLED',
          updatedAt: timestamp,
          completedAt: timestamp
        }
      };
    });
    this.onChange(nodeId, await this.snapshot(nodeId));
  }

  /** A busy Node never accepted the attempt: release its reservation without writing history. */
  async discardBusy(nodeId: string, attemptId: string): Promise<void> {
    const clearedVisible = await this.store.updateNodeUpgrade(nodeId, (current) => {
      if (
        current === null ||
        current.attemptId !== attemptId ||
        current.state !== 'WAITING_FOR_RUNS' ||
        current.requestAccepted === true
      )
        return { next: current, result: false };
      return { next: null, result: isVisibleAttempt(current) };
    });
    if (clearedVisible) this.onChange(nodeId, await this.snapshot(nodeId));
  }

  async history(
    nodeId: string,
    page: NodeUpgradeHistoryPage
  ): Promise<{ readonly attempts: readonly NodeUpgradeAttemptRecord[]; readonly total: number }> {
    return this.store.listNodeUpgradeAttempts(nodeId, page);
  }

  async snapshot(nodeId: string): Promise<NodeUpgradeSnapshot | null> {
    return this.store.updateNodeUpgrade(nodeId, (current) => ({
      next: current,
      result:
        current === null || !isVisibleAttempt(current)
          ? null
          : {
              ...publicUpgradeSnapshot(current),
              ...(this.reportReceivedAt(nodeId, current.attemptId) === undefined
                ? {}
                : { lastReportReceivedAt: this.reportReceivedAt(nodeId, current.attemptId)! })
            }
    }));
  }

  reportReceivedAt(nodeId: string, attemptId: string): number | undefined {
    const last = this.lastReport.get(nodeId);
    return last?.attemptId === attemptId ? last.receivedAt : undefined;
  }
}

function isVisibleAttempt(snapshot: StoredNodeUpgrade): boolean {
  // Dispatch, acceptance, credential issuance and definite failure independently make an
  // automatic attempt visible. None requires a successful request receipt.
  return (
    (snapshot.origin ?? 'MANUAL') === 'MANUAL' ||
    snapshot.requestAccepted === true ||
    snapshot.state === 'FAILED' ||
    snapshot.reportCredentialHash !== undefined ||
    snapshot.legacyAuthorized === true ||
    snapshot.dispatchedAt !== undefined
  );
}

function isInternalAutoReservation(snapshot: StoredNodeUpgrade | null): boolean {
  return (
    snapshot?.origin === 'AUTO' &&
    snapshot.state === 'WAITING_FOR_RUNS' &&
    !isVisibleAttempt(snapshot)
  );
}

function attemptRecord(nodeId: string, snapshot: StoredNodeUpgrade): NodeUpgradeAttemptRecord {
  const terminal = snapshot.state === 'SUCCEEDED' || snapshot.state === 'FAILED';
  return {
    attemptId: snapshot.attemptId,
    nodeId,
    origin: snapshot.origin ?? 'MANUAL',
    sourceVersion: snapshot.sourceVersion ?? 'unknown',
    targetVersion: snapshot.targetVersion,
    state: snapshot.state,
    createdAt: snapshot.createdAt,
    updatedAt: snapshot.updatedAt,
    ...(terminal ? { completedAt: snapshot.updatedAt } : {}),
    ...(snapshot.failure === undefined ? {} : { failure: snapshot.failure })
  };
}

function tokenDigest(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function equalDigest(left: string, right: string): boolean {
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

function publicUpgradeSnapshot(record: StoredNodeUpgrade): NodeUpgradeSnapshot {
  const {
    handoffNodeTime: _handoffNodeTime,
    reportCredentialHash: _hash,
    reportCredentialExpiresAt: _expires,
    requesterUserId: _userId,
    requesterSessionHash: _sessionHash,
    origin: _origin,
    sourceVersion: _sourceVersion,
    legacy: _legacy,
    legacyAuthorized: _legacyAuthorized,
    legacyProcessId: _legacyProcessId,
    ...snapshot
  } = record;
  return snapshot;
}

const steps: readonly NodeUpgradeStep[] = ['CLOSING_NODE', 'INSTALLING', 'WAITING_FOR_ONLINE'];

/** Merge only facts from the current attempt; a repeat does not rewrite the snapshot. */
export function mergeUpgradeReport(
  snapshot: NodeUpgradeSnapshot,
  report: NodeUpgradeReport,
  now: number
): NodeUpgradeSnapshot {
  if (snapshot.attemptId !== report.attemptId || snapshot.state === 'SUCCEEDED') return snapshot;
  if (snapshot.state === 'FAILED') {
    if (
      report.result === 'FAILED' &&
      report.operationEnded === true &&
      snapshot.operationEnded !== true &&
      report.step === snapshot.step &&
      report.failure?.code === snapshot.failure?.code &&
      report.failure?.kind === snapshot.failure?.kind
    )
      return { ...snapshot, operationEnded: true, updatedAt: now };
    return snapshot;
  }
  if (snapshot.step !== undefined && steps.indexOf(report.step) < steps.indexOf(snapshot.step))
    return snapshot;
  if (report.result === 'FAILED' && report.failure === undefined) return snapshot;
  if (report.result !== 'FAILED' && report.failure !== undefined) return snapshot;
  if (report.result === 'INSTALLED' && report.step !== 'WAITING_FOR_ONLINE') return snapshot;
  if (report.result === 'FAILED' && report.failure?.step !== report.step) return snapshot;
  if (report.failure?.kind === 'START' && report.step !== 'WAITING_FOR_ONLINE') return snapshot;
  if (snapshot.installed && report.failure?.kind === 'INSTALL') return snapshot;
  const installed =
    snapshot.installed || report.result === 'INSTALLED' || report.failure?.kind === 'START';
  const state =
    installed && snapshot.targetOnline
      ? 'SUCCEEDED'
      : report.result === 'FAILED'
        ? 'FAILED'
        : 'UPGRADING';
  if (
    snapshot.state === state &&
    snapshot.step === report.step &&
    snapshot.installed === installed &&
    report.result !== 'FAILED'
  )
    return snapshot;
  return {
    ...snapshot,
    state,
    step: report.step,
    installed,
    updatedAt: now,
    ...(report.operationEnded === true && report.result === 'FAILED'
      ? { operationEnded: true }
      : {}),
    ...(report.failure === undefined ? {} : { failure: report.failure })
  };
}

/** Authentication and the actual connected version must be checked by the caller. */
export function confirmUpgradeConnection(
  snapshot: NodeUpgradeSnapshot,
  attemptId: string,
  version: string,
  now: number
): NodeUpgradeSnapshot {
  if (
    snapshot.attemptId !== attemptId ||
    snapshot.targetVersion !== version ||
    snapshot.state === 'SUCCEEDED' ||
    (snapshot.state === 'FAILED' && snapshot.failure?.kind !== 'START')
  )
    return snapshot;
  if (snapshot.targetOnline) return snapshot;
  return {
    ...snapshot,
    targetOnline: true,
    state: snapshot.installed ? 'SUCCEEDED' : snapshot.state,
    updatedAt: now
  };
}
