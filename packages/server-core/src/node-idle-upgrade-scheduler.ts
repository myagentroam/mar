import { NODE_IDLE_UPGRADE_REQUESTER } from '@myagentroam/protocol';
import { NodeRequestAdmissionError, definiteNodeRejection } from './node-request-error.js';
import type { NodeUpgradeProgress } from './node-upgrade-progress.js';
import type { NodeUpgradeService } from './node-upgrade-service.js';

const CYCLE_MS = 15 * 60_000;
const BATCH_SIZE = 4;
const BATCH_PAUSE_MS = 2_000;

export interface NodeIdleUpgradePolicyNode<Connection extends object> {
  readonly id: string;
  readonly connected: boolean;
  readonly disabled: boolean;
  readonly idleUpgradeEnabled: boolean;
  readonly nodeAppVersion: string;
  readonly supervisedUpgrade: boolean;
  /** Fresh capability of this authenticated connection; never the stored metadata. */
  readonly registrySupported?: boolean;
  readonly idleOnlySupported: boolean;
  readonly progressSupported: boolean;
  readonly legacyProcessId?: string | undefined;
  /** Opaque handle of the connection the target was computed for. */
  readonly connection: Connection | undefined;
}

export interface NodeIdleUpgradeSchedulerOptions<Connection extends object> {
  readonly progress: Pick<
    NodeUpgradeProgress,
    | 'begin'
    | 'markAccepted'
    | 'markDispatched'
    | 'failBeforeHandoff'
    | 'discardBusy'
    | 'releaseUndispatched'
  >;
  readonly upgrades: Pick<NodeUpgradeService, 'availability'>;
  readonly policyEnabled: () => Promise<boolean>;
  /** One enumeration per cycle; only online IDs are enqueued. */
  readonly connectedNodeIds: () => readonly string[];
  /** Narrow per-ID lookup; never a full list scan per candidate. */
  readonly lookupNode: (
    nodeId: string
  ) => Promise<NodeIdleUpgradePolicyNode<Connection> | undefined>;
  readonly dispatch: (
    nodeId: string,
    data: {
      readonly targetVersion: string;
      readonly attemptId: string;
      readonly npmRegistry?: string;
    },
    expectedConnection: Connection
  ) => Promise<unknown>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onError?: (nodeId: string, error: unknown) => void;
}

/**
 * Server policy owner for idle auto-upgrade. Triggers only; the attempt owner keeps
 * mutex/history/credentials and the Node keeps idle truth. One coordination entry:
 * first fresh capability of an authenticated connection plus a fixed 15-minute cycle.
 * Never scans offline Nodes, waits for a restart, or retries without a new trigger.
 */
export class NodeIdleUpgradeScheduler<Connection extends object> {
  private timer: NodeJS.Timeout | undefined;
  private draining: Promise<void> | undefined;
  private stopped = false;
  private readonly queued = new Set<string>();
  private readonly inFlight = new Set<string>();
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: NodeIdleUpgradeSchedulerOptions<Connection>) {
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  start(): void {
    if (this.timer !== undefined || this.stopped) return;
    this.timer = setInterval(() => void this.cycle(), CYCLE_MS);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    this.queued.clear();
  }

  /** Connection-entry trigger; both triggers share one bounded, rate-limited drain. */
  consider(nodeId: string): void {
    if (this.stopped) return;
    // An in-flight check may be bound to the previous connection. Keep one pending
    // first-report trigger, without starting a second check or bypassing its attempt.
    this.queued.add(nodeId);
    void this.runDrain();
  }

  private cycle(): void {
    if (this.stopped) return;
    for (const nodeId of this.options.connectedNodeIds())
      if (!this.inFlight.has(nodeId)) this.queued.add(nodeId);
    void this.runDrain();
  }

  /** Joins the current drain after stop(); shutdown must not close the database mid-write. */
  async drain(): Promise<void> {
    await this.draining;
  }

  private async runDrain(): Promise<void> {
    // An empty queue must not create a drain: its finally would clear the field before
    // the outer assignment parks a resolved promise there, blocking every later trigger.
    if (this.draining !== undefined || this.stopped || this.queued.size === 0) return;
    this.draining = (async () => {
      try {
        while (this.queued.size > 0 && !this.stopped) {
          const batch: string[] = [];
          for (const nodeId of this.queued) {
            this.queued.delete(nodeId);
            batch.push(nodeId);
            if (batch.length === BATCH_SIZE) break;
          }
          await Promise.all(batch.map((nodeId) => this.evaluateNode(nodeId)));
          if (this.queued.size > 0) await this.sleep(BATCH_PAUSE_MS);
        }
      } finally {
        this.draining = undefined;
      }
    })();
    await this.draining;
  }

  private async evaluateNode(nodeId: string): Promise<void> {
    if (this.stopped || this.inFlight.has(nodeId)) return;
    this.inFlight.add(nodeId);
    try {
      // One policy evaluation per check. After dispatch this follows the normal upgrade path.
      if (!(await this.options.policyEnabled()) || this.stopped) return;
      const node = await this.options.lookupNode(nodeId);
      if (
        node === undefined ||
        !node.connected ||
        node.disabled ||
        !node.idleUpgradeEnabled ||
        !node.idleOnlySupported ||
        node.connection === undefined
      )
        return;
      const availability = await this.options.upgrades.availability(
        node.nodeAppVersion,
        node.supervisedUpgrade,
        node.registrySupported === true
      );
      // Stop closes new reservations; a reservation already in flight is released below.
      if (availability.state !== 'AVAILABLE' || this.stopped) return;
      let attempt: { attemptId: string; existing: boolean };
      try {
        attempt = await this.options.progress.begin(
          nodeId,
          availability.targetVersion,
          NODE_IDLE_UPGRADE_REQUESTER,
          {
            origin: 'AUTO',
            sourceVersion: node.nodeAppVersion,
            ...(node.progressSupported
              ? {}
              : { legacy: true, legacyProcessId: node.legacyProcessId })
          }
        );
      } catch (error) {
        // Paused targets and in-progress conflicts are expected policy outcomes, not faults.
        if (
          error instanceof Error &&
          (error.message === 'NODE_UPGRADE_AUTO_PAUSED' ||
            error.message === 'NODE_UPGRADE_ALREADY_IN_PROGRESS')
        )
          return;
        throw error;
      }
      if (attempt.existing) return;
      // Dispatch is bound to the original socket by the control channel, without rereading policy.
      if (this.stopped) {
        await this.options.progress.releaseUndispatched(nodeId, attempt.attemptId);
        return;
      }
      let result: unknown;
      try {
        result = await this.options.dispatch(
          nodeId,
          {
            targetVersion: availability.targetVersion,
            attemptId: attempt.attemptId,
            ...(availability.npmRegistry ? { npmRegistry: availability.npmRegistry } : {})
          },
          node.connection
        );
      } catch (error) {
        // definiteNodeRejection only returns codes for requests that provably never
        // reached the Node (local admission) or were rejected by the Node itself.
        const code = definiteNodeRejection(error);
        if (code === 'NODE_UPGRADE_BUSY') {
          // Busy is a check result, not a failure: no lock, no history, next cycle retries.
          await this.options.progress.discardBusy(nodeId, attempt.attemptId);
          return;
        }
        if (error instanceof NodeRequestAdmissionError) {
          // Local admission: nothing was sent. Release the internal reservation without
          // failing or pausing the target; the next check retries.
          await this.options.progress.releaseUndispatched(nodeId, attempt.attemptId);
          return;
        }
        if (code !== undefined) {
          await this.options.progress.failBeforeHandoff(nodeId, attempt.attemptId, code);
          return;
        }
        // The send itself is ambiguous: keep the mutex, project pending confirmation,
        // never resend or infer failure.
        await this.options.progress.markDispatched(nodeId, attempt.attemptId);
        return;
      }
      // ALREADY_PENDING is also acceptance evidence: the Node holds this same attempt.
      const status = (result as { status?: unknown } | null)?.status;
      if (status === 'ACCEPTED' || status === 'ALREADY_PENDING') {
        await this.options.progress.markAccepted(nodeId, attempt.attemptId);
      } else
        // A reply without acceptance evidence is ambiguous; keep it pending, not failed.
        await this.options.progress.markDispatched(nodeId, attempt.attemptId);
    } catch (error) {
      this.options.onError?.(nodeId, error);
    } finally {
      this.inFlight.delete(nodeId);
    }
  }
}
