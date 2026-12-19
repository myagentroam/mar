import type { InboundChannel } from './inbound-channel.js';
import type { AutomationDispatchInput } from './automation-dispatch-bridge.js';
import type { AutomationWebhookDelivery, StatusKey } from '@myagentroam/protocol';
import type { AutomationWebhookScope } from './automation-webhook-store.js';
import type {
  AutomationClaim,
  AutomationStore,
  AutomationSubmissionReceipt
} from './automation-store.js';
import type { SystemStatusOutcome, SystemStatusSink } from './system-status/system-status-sink.js';

type TriggerStore = Pick<
  AutomationStore,
  | 'recoverInterrupted'
  | 'due'
  | 'waiting'
  | 'nextWake'
  | 'claimTimed'
  | 'claimWebhook'
  | 'beginSubmission'
  | 'accepted'
  | 'releaseWebhook'
  | 'defer'
  | 'closeUnaccepted'
>;

export type { AutomationDispatchInput } from './automation-dispatch-bridge.js';
interface AutomationSchedulerOptions {
  readonly channels: Pick<InboundChannel, 'submit'>;
  readonly store: TriggerStore;
  readonly dispatch: (input: AutomationDispatchInput) => Promise<AutomationSubmissionReceipt>;
  readonly onChanged?: (scope: { nodeId: string; workspaceId: string }) => void;
  readonly onError: () => void;
  readonly now?: () => number;
  readonly status?: SystemStatusSink;
}

interface TimedCandidate {
  readonly task: AutomationClaim['task'];
  readonly dueAt: number;
  readonly claim?: AutomationClaim;
}

interface TimedLane {
  changed: boolean;
  readonly done: Promise<void>;
}

const BATCH_SIZE = 32;
const MAX_TIMED_NODES = 8;
const MINUTE = 60_000;
const STORE_RETRY_MS = 5_000;
const DISPATCH_RETRY_MS = 5_000;
const unavailable = new Set([
  'NODE_OFFLINE',
  'NODE_CONNECTION_REPLACED',
  'NODE_REQUEST_TIMEOUT',
  'SCHEDULE_CONTROL_UNAVAILABLE',
  'SCHEDULE_SERVER_UNAVAILABLE',
  'SCHEDULE_SERVER_STOPPED',
  'CONVERSATION_RUN_ACTIVE',
  'SCHEDULE_SESSION_BUSY'
]);

function failureCode(error: unknown): string {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,127}$/u.test(code)) return code;
  return error instanceof Error && /^[A-Z][A-Z0-9_]{0,127}$/u.test(error.message)
    ? error.message
    : 'SCHEDULE_EXECUTION_FAILED';
}

/** Single Server clock and dispatch owner. The Store owns durability; Node owns admission and Runs. */
export class AutomationScheduler {
  readonly #now: () => number;
  readonly #stopSignal = new AbortController();
  readonly #webhooks = new Set<Promise<unknown>>();
  readonly #timed = new Map<string, TimedLane>();
  readonly #deferred = new Map<string, { nodeId: string; until: number }>();
  #startedAt: number | undefined;
  #ready = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #active: Promise<void> | undefined;
  #wake = false;
  #storeRetryAt = 0;
  #storeFailures = 0;
  #wakeAt = 0;
  #scanStartedAt = 0;
  #fullSince = 0;

  constructor(private readonly options: AutomationSchedulerOptions) {
    this.#now = options.now ?? Date.now;
  }

  async start(): Promise<void> {
    if (this.#startedAt !== undefined || this.#stopSignal.signal.aborted) return;
    this.#startedAt = this.#now();
    this.#gauge({ inFlight: 0 });
    // Join recovery at shutdown; never recover while this scheduler accepts new deliveries.
    const recovery = this.options.store.recoverInterrupted();
    const startup = recovery.then(() => undefined);
    this.#active = startup;
    try {
      await startup;
      if (this.#stopSignal.signal.aborted) return;
      this.#ready = true;
      this.#gauge({ running: 1 });
    } catch (error) {
      this.#startedAt = undefined;
      throw error;
    } finally {
      this.#active = undefined;
    }
    this.#requestPass();
  }

  changed(nodeId: string): void {
    if (!this.#ready || this.#stopSignal.signal.aborted) return;
    const lane = this.#timed.get(nodeId);
    if (lane !== undefined) lane.changed = true;
    for (const [id, waiting] of this.#deferred)
      if (waiting.nodeId === nodeId) this.#deferred.delete(id);
    this.#requestPass();
  }

  #requestPass(): void {
    this.#wake = true;
    if (this.#active === undefined) this.#arm(this.#now());
  }

  stop(): void {
    this.#stopSignal.abort();
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#wakeAt = 0;
    this.#fullSince = 0;
    this.#gauge({ running: 0, wakeAt: 0, scanStartedAt: 0, fullSince: 0, inFlight: 0 });
  }

  async drain(): Promise<void> {
    await Promise.allSettled([
      this.#active,
      ...Array.from(this.#timed.values(), ({ done }) => done),
      ...this.#webhooks
    ]);
  }

  webhook(scope: AutomationWebhookScope, delivery: AutomationWebhookDelivery) {
    if (!this.#ready || this.#stopSignal.signal.aborted) {
      const stopped = this.#stopSignal.signal.aborted;
      this.#record(
        stopped ? 'skip' : 'failure',
        stopped ? 'AUTOMATION_WEBHOOK_SKIPPED' : 'AUTOMATION_WEBHOOK_FAILED',
        'webhook'
      );
      return Promise.reject(new Error('AUTOMATION_WEBHOOK_UNAVAILABLE'));
    }
    const request = this.#admitWebhook(scope, delivery);
    this.#webhooks.add(request);
    return request.finally(() => this.#webhooks.delete(request));
  }

  async #admitWebhook(scope: AutomationWebhookScope, delivery: AutomationWebhookDelivery) {
    let claim: Awaited<ReturnType<TriggerStore['claimWebhook']>>;
    try {
      claim = await this.options.store.claimWebhook(scope, delivery);
    } catch (error) {
      this.#record('failure', 'AUTOMATION_WEBHOOK_FAILED', 'webhook');
      throw error;
    }
    if (claim === 'pending') {
      this.#record('failure', 'AUTOMATION_WEBHOOK_FAILED', 'webhook');
      throw new Error('AUTOMATION_WEBHOOK_UNAVAILABLE');
    }
    if (claim === 'verified' || claim === 'duplicate')
      this.#record('skip', 'AUTOMATION_WEBHOOK_SKIPPED', 'webhook');
    else await this.#submit(claim);
    return { accepted: true } as const;
  }

  #arm(at: number): void {
    clearTimeout(this.#timer);
    if (this.#stopSignal.signal.aborted) return;
    const delay = Math.min(
      2_147_483_647,
      Math.max(0, Math.max(at, this.#storeRetryAt) - this.#now())
    );
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#tick();
    }, delay);
    this.#wakeAt = this.#now() + delay;
    this.#gauge({ wakeAt: this.#wakeAt });
    this.#timer.unref();
  }

  #tick(): void {
    this.#wake = false;
    this.#scanStartedAt = this.#now();
    const wakeDelayMs = Math.max(0, this.#scanStartedAt - this.#wakeAt);
    this.#wakeAt = 0;
    this.#gauge({ wakeDelayMs, wakeAt: 0, scanStartedAt: this.#scanStartedAt });
    const task = this.#runDue();
    this.#active = task.then(
      (next) => this.#settled(next),
      () => {
        this.#storeFailed();
        this.#settled(this.#storeRetryAt);
      }
    );
  }

  #settled(next: number | null): void {
    this.#active = undefined;
    this.#scanStartedAt = 0;
    this.#gauge({ scanStartedAt: 0 });
    if (this.#wake) this.#arm(this.#now());
    else if (next !== null) this.#arm(next);
  }

  #storeFailed(): void {
    this.#storeRetryAt = this.#now() + STORE_RETRY_MS;
    this.options.onError();
    // Store errors and lane saturation are not additional dispatch outcomes.
    this.#gauge({ storeFailures: ++this.#storeFailures });
    this.#gauge({ retrying: 1 });
  }

  async #runDue(): Promise<number | null> {
    const { store } = this.options;
    const signal = this.#stopSignal.signal;
    if (signal.aborted) return null;
    if (this.#timed.size === MAX_TIMED_NODES) {
      if (!this.#fullSince) this.#fullSince = this.#now();
      this.#gauge({ fullSince: this.#fullSince });
      return null;
    }
    // Keep this snapshot for both reads. A lane that finishes during selection
    // requests another pass; its older tasks must not be overtaken by this pass.
    const activeNodes = [...this.#timed.keys()];
    const busy = new Set(activeNodes);
    const pending = (await store.waiting(activeNodes)).map((claim) => ({
      task: claim.task,
      dueAt: claim.dueAt,
      claim
    }));
    if (signal.aborted) return null;
    const now = this.#now();
    for (const [id, { until }] of this.#deferred) if (until <= now) this.#deferred.delete(id);
    const due = (await store.due(now, BATCH_SIZE, activeNodes)).flatMap((task) =>
      task.nextRunAt === null ? [] : [{ task, dueAt: task.nextRunAt }]
    );
    // A waiting claim and a newly due task compete for the same Session using the same order.
    const order = (a: TimedCandidate, b: TimedCandidate) =>
      a.dueAt - b.dueAt || (a.task.id < b.task.id ? -1 : a.task.id > b.task.id ? 1 : 0);
    const boundary = due.length === BATCH_SIZE ? due.at(-1) : undefined;
    // A full batch can hide newly due tasks earlier than a waiting claim.
    const candidates = [
      ...pending.filter(
        (candidate) =>
          !this.#deferred.has(candidate.claim.id) &&
          (boundary === undefined || order(candidate, boundary) <= 0)
      ),
      ...due
    ].sort(order);
    for (const candidate of candidates) {
      if (signal.aborted) return null;
      if (this.#timed.size === MAX_TIMED_NODES) return null;
      const { nodeId } = candidate.task;
      if (busy.has(nodeId)) continue;
      busy.add(nodeId);
      // The lane covers claiming through receipt settlement, not the lifetime of a Run.
      const lane: TimedLane = {
        changed: false,
        done: Promise.resolve()
          .then(() => this.#runTimed(candidate, lane))
          .then(
            () => this.#releaseNode(nodeId),
            () => {
              this.#storeFailed();
              this.#releaseNode(nodeId);
            }
          )
      };
      this.#timed.set(nodeId, lane);
      this.#gauge({ inFlight: this.#timed.size });
      if (this.#timed.size === MAX_TIMED_NODES) {
        this.#fullSince ||= this.#now();
        this.#gauge({ fullSince: this.#fullSince });
      }
    }
    if (signal.aborted || this.#timed.size === MAX_TIMED_NODES) return null;
    if (boundary !== undefined) return this.#now();
    let next = await store.nextWake([...busy]);
    if (this.#storeRetryAt && now >= this.#storeRetryAt) {
      this.#storeRetryAt = 0;
      this.#gauge({ retrying: 0 });
    }
    for (const { task, claim } of pending) {
      if (busy.has(task.nodeId)) continue;
      const retryAt = this.#deferred.get(claim.id)?.until;
      if (retryAt !== undefined && (next === null || retryAt < next)) next = retryAt;
    }
    return next;
  }

  async #runTimed({ task, dueAt, claim: waiting }: TimedCandidate, lane: TimedLane): Promise<void> {
    if (this.#stopSignal.signal.aborted) return;
    const claim =
      waiting ?? (await this.options.store.claimTimed(task, task.id, task.revision, dueAt));
    if (!waiting && claim !== undefined)
      this.#gauge({ claimDelayMs: Math.max(0, this.#now() - dueAt) });
    lane.changed = false;
    if (claim !== undefined) await this.#submit(claim, lane);
  }

  #releaseNode(nodeId: string): void {
    this.#timed.delete(nodeId);
    this.#gauge({ inFlight: this.#timed.size });
    if (this.#timed.size < MAX_TIMED_NODES && this.#fullSince) {
      this.#fullSince = 0;
      this.#gauge({ fullSince: 0 });
    }
    if (!this.#stopSignal.signal.aborted) this.#requestPass();
  }

  async #submit(claim: AutomationClaim, lane?: TimedLane): Promise<void> {
    const { store } = this.options;
    const signal = this.#stopSignal.signal;
    const isWebhook = claim.delivery !== undefined;
    const startedAt = performance.now();
    const grace =
      claim.expiresAt !== null && claim.expiresAt > claim.dueAt ? claim.expiresAt : null;
    const deadline = grace ?? claim.dueAt + MINUTE;
    const check = () => {
      if (signal.aborted) throw new Error('SCHEDULE_SERVER_STOPPED');
      if (isWebhook) return;
      if (grace === null && claim.dueAt < this.#startedAt!)
        throw new Error('SCHEDULE_SERVER_RESTARTED');
      if (this.#now() >= deadline) throw new Error('SCHEDULE_EXPIRED');
    };
    let began = false;
    try {
      check();
      const input: AutomationDispatchInput = {
        claim,
        signal,
        begin: async () => {
          check();
          if (!(await store.beginSubmission(claim))) throw new Error('SCHEDULE_TASK_CHANGED');
          began = true;
        }
      };
      const receipt = isWebhook
        ? await this.options.channels.submit({ channel: 'WEBHOOK', input })
        : await this.options.dispatch(input);
      if (!began) throw new Error('SCHEDULE_RECEIPT_INVALID');
      await store.accepted(claim, receipt);
      this.#record(
        'success',
        undefined,
        isWebhook ? 'webhook' : 'automation',
        performance.now() - startedAt
      );
    } catch (error) {
      if (began) {
        this.#record(
          'unknown',
          'AUTOMATION_SUBMISSION_UNKNOWN',
          isWebhook ? 'webhook' : 'automation',
          performance.now() - startedAt
        );
        await store.closeUnaccepted(claim, 'FAILED', 'SCHEDULE_SUBMISSION_OUTCOME_UNKNOWN');
      } else if (isWebhook) {
        await store.releaseWebhook(claim);
        const failure = failureCode(error);
        const skip = [
          'SCHEDULE_EXPIRED',
          'SCHEDULE_TASK_CHANGED',
          'SCHEDULE_SERVER_STOPPED',
          'SCHEDULE_SERVER_RESTARTED'
        ].includes(failure);
        this.#record(
          skip ? 'skip' : 'failure',
          skip ? 'AUTOMATION_WEBHOOK_SKIPPED' : 'AUTOMATION_WEBHOOK_FAILED',
          'webhook',
          performance.now() - startedAt
        );
      } else {
        const failure = failureCode(error);
        const code =
          signal.aborted && failure === 'NODE_REQUEST_CANCELLED'
            ? 'SCHEDULE_SERVER_STOPPED'
            : failure;
        const now = this.#now();
        if (grace !== null && now < grace && unavailable.has(code)) {
          await store.defer(claim, code);
          // Refilling a free lane is not a Node availability event. Only timeouts
          // need a timed retry when the connection stayed open and sent no wake.
          if (!lane?.changed)
            this.#deferred.set(claim.id, {
              nodeId: claim.task.nodeId,
              until:
                code === 'NODE_REQUEST_TIMEOUT' ? Math.min(grace, now + DISPATCH_RETRY_MS) : grace
            });
        } else {
          await store.closeUnaccepted(claim, 'SKIPPED', code);
          const skip = [
            'SCHEDULE_EXPIRED',
            'SCHEDULE_TASK_CHANGED',
            'SCHEDULE_SERVER_STOPPED',
            'SCHEDULE_SERVER_RESTARTED'
          ].includes(code);
          this.#record(
            skip ? 'skip' : 'failure',
            skip
              ? code === 'SCHEDULE_EXPIRED'
                ? 'AUTOMATION_EXPIRED'
                : 'AUTOMATION_SKIPPED'
              : 'AUTOMATION_DISPATCH_FAILED',
            isWebhook ? 'webhook' : 'automation',
            performance.now() - startedAt
          );
        }
      }
      if (isWebhook) throw error;
    } finally {
      this.options.onChanged?.(claim.task);
    }
  }

  #gauge(values: Record<string, number>): void {
    this.options.status?.gauge('automation', values);
  }
  #record(
    outcome: SystemStatusOutcome,
    reason?: string,
    key: StatusKey = 'automation',
    ms?: number
  ): void {
    this.options.status?.record(key, outcome, reason, ms);
  }
}

/** Delivers ordinary Session metadata writes without delaying time-sensitive execution claims. */
export class AutomationSessionPins {
  #active: Promise<void> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #dirty = false;
  #stopped = false;

  constructor(
    private readonly options: {
      store: Pick<AutomationStore, 'dueSessionPins' | 'settleSessionPin' | 'nextSessionPinAt'>;
      deliver: (pin: import('./automation-store.js').AutomationSessionPin) => Promise<void>;
      onError: () => void;
      now: () => number;
    }
  ) {}

  changed(): void {
    if (this.#stopped) return;
    if (this.#active !== undefined) this.#dirty = true;
    else this.#arm(0);
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
  }

  async drain(): Promise<void> {
    await this.#active;
  }

  #arm(delay: number): void {
    if (this.#stopped) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(
      () => {
        this.#active = this.#pass().then((next) => {
          this.#active = undefined;
          const dirty = this.#dirty;
          this.#dirty = false;
          if (dirty) this.#arm(0);
          else if (next !== null) this.#arm(Math.max(0, next - this.options.now()));
        });
      },
      Math.min(delay, 2_147_483_647)
    );
    this.#timer.unref();
  }

  async #pass(): Promise<number | null> {
    const { deliver, store, now, onError } = this.options;
    try {
      const pins = await store.dueSessionPins(now());
      if (this.#stopped) return null;
      const writes = await Promise.allSettled(
        pins.map(async (pin) => {
          let retryAt: number | undefined;
          try {
            await deliver(pin);
          } catch (error) {
            if (failureCode(error) !== 'SESSION_NOT_FOUND') retryAt = now() + 30_000;
          }
          await store.settleSessionPin(pin, retryAt);
        })
      );
      if (writes.some((write) => write.status === 'rejected'))
        throw new Error('SCHEDULE_PIN_WRITE_FAILED');
      return this.#stopped ? null : await store.nextSessionPinAt();
    } catch {
      onError();
      return now() + STORE_RETRY_MS;
    }
  }
}
