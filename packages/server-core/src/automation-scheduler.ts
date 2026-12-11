import type { AutomationWebhookDelivery } from '@myagentroam/protocol';
import type { AutomationWebhookScope } from './automation-webhook-store.js';
import type {
  AutomationClaim,
  AutomationStore,
  AutomationSubmissionReceipt
} from './automation-store.js';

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

export interface AutomationDispatchInput {
  readonly claim: AutomationClaim;
  /** The dispatch bridge calls begin only at Node's final admission gate, not at send time. */
  readonly begin: () => Promise<void>;
  readonly signal: AbortSignal;
}

interface AutomationSchedulerOptions {
  readonly store: TriggerStore;
  readonly dispatch: (input: AutomationDispatchInput) => Promise<AutomationSubmissionReceipt>;
  readonly onChanged?: (scope: { nodeId: string; workspaceId: string }) => void;
  readonly onError: () => void;
  readonly now?: () => number;
}

const BATCH_SIZE = 32;
const MINUTE = 60_000;
const STORE_RETRY_MS = 5_000;
const unavailable = new Set([
  'NODE_OFFLINE',
  'NODE_CONNECTION_REPLACED',
  'SCHEDULE_CONTROL_UNAVAILABLE',
  'SCHEDULE_SERVER_UNAVAILABLE',
  'SCHEDULE_SERVER_STOPPED',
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
  #startedAt: number | undefined;
  #ready = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #active: Promise<void> | undefined;
  #wake = false;

  constructor(private readonly options: AutomationSchedulerOptions) {
    this.#now = options.now ?? Date.now;
  }

  async start(): Promise<void> {
    if (this.#startedAt !== undefined || this.#stopSignal.signal.aborted) return;
    this.#startedAt = this.#now();
    // Join recovery at shutdown; never recover while this scheduler accepts new deliveries.
    const recovery = this.options.store.recoverInterrupted();
    const startup = recovery.then(() => undefined);
    this.#active = startup;
    try {
      await startup;
      this.#ready = true;
    } catch (error) {
      this.#startedAt = undefined;
      throw error;
    } finally {
      this.#active = undefined;
    }
    this.changed();
  }

  changed(): void {
    if (!this.#ready || this.#stopSignal.signal.aborted) return;
    this.#wake = true;
    if (this.#active === undefined) this.#arm(this.#now());
  }

  stop(): void {
    this.#stopSignal.abort();
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  async drain(): Promise<void> {
    await Promise.allSettled([this.#active, ...this.#webhooks]);
  }

  webhook(scope: AutomationWebhookScope, delivery: AutomationWebhookDelivery) {
    if (!this.#ready || this.#stopSignal.signal.aborted)
      return Promise.reject(new Error('AUTOMATION_WEBHOOK_UNAVAILABLE'));
    const request = this.#admitWebhook(scope, delivery);
    this.#webhooks.add(request);
    return request.finally(() => this.#webhooks.delete(request));
  }

  async #admitWebhook(scope: AutomationWebhookScope, delivery: AutomationWebhookDelivery) {
    const claim = await this.options.store.claimWebhook(scope, delivery);
    if (claim === 'pending') throw new Error('AUTOMATION_WEBHOOK_UNAVAILABLE');
    if (claim !== 'verified' && claim !== 'duplicate') await this.#submit(claim);
    return { accepted: true } as const;
  }

  #arm(at: number): void {
    clearTimeout(this.#timer);
    if (this.#stopSignal.signal.aborted) return;
    const delay = Math.min(2_147_483_647, Math.max(0, at - this.#now()));
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#tick();
    }, delay);
    this.#timer.unref();
  }

  #tick(): void {
    this.#wake = false;
    const task = this.#runDue();
    this.#active = task.then(
      (next) => this.#settled(next),
      () => {
        this.options.onError();
        this.#settled(this.#now() + STORE_RETRY_MS);
      }
    );
  }

  #settled(next: number | null): void {
    this.#active = undefined;
    if (this.#wake) this.#arm(this.#now());
    else if (next !== null) this.#arm(next);
  }

  async #runDue(): Promise<number | null> {
    const { store } = this.options;
    const signal = this.#stopSignal.signal;
    const pending = (await store.waiting()).map((claim) => ({
      task: claim.task,
      dueAt: claim.dueAt,
      claim
    }));
    const due = (await store.due(this.#now(), BATCH_SIZE)).flatMap((task) =>
      task.nextRunAt === null ? [] : [{ task, dueAt: task.nextRunAt, claim: undefined }]
    );
    // A waiting claim and a newly due task compete for the same Session using the same order.
    type Candidate = (typeof pending)[number] | (typeof due)[number];
    const order = (a: Candidate, b: Candidate) =>
      a.dueAt - b.dueAt || (a.task.id < b.task.id ? -1 : a.task.id > b.task.id ? 1 : 0);
    const boundary = due.length === BATCH_SIZE ? due.at(-1) : undefined;
    // A full batch can hide newly due tasks earlier than a waiting claim.
    const candidates = [
      ...pending.filter((candidate) => boundary === undefined || order(candidate, boundary) <= 0),
      ...due
    ].sort(order);
    for (const { task, dueAt, claim: waiting } of candidates) {
      if (signal.aborted) return null;
      const claim = waiting ?? (await store.claimTimed(task, task.id, task.revision, dueAt));
      if (claim !== undefined) await this.#submit(claim);
    }
    return signal.aborted ? null : boundary === undefined ? store.nextWake() : this.#now();
  }

  async #submit(claim: AutomationClaim): Promise<void> {
    const { store } = this.options;
    const signal = this.#stopSignal.signal;
    const isWebhook = claim.delivery !== undefined;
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
      const receipt = await this.options.dispatch({
        claim,
        signal,
        begin: async () => {
          check();
          if (!(await store.beginSubmission(claim))) throw new Error('SCHEDULE_TASK_CHANGED');
          began = true;
        }
      });
      if (!began) throw new Error('SCHEDULE_RECEIPT_INVALID');
      await store.accepted(claim, receipt);
    } catch (error) {
      if (began)
        await store.closeUnaccepted(claim, 'FAILED', 'SCHEDULE_SUBMISSION_OUTCOME_UNKNOWN');
      else if (isWebhook) await store.releaseWebhook(claim);
      else {
        const code = failureCode(error);
        if (grace !== null && this.#now() < grace && unavailable.has(code))
          await store.defer(claim, code);
        else await store.closeUnaccepted(claim, 'SKIPPED', code);
      }
      if (isWebhook) throw error;
    } finally {
      this.options.onChanged?.(claim.task);
    }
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
