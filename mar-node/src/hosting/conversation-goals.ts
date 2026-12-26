import { randomUUID } from 'node:crypto';
import { composerVisibleText } from '@myagentroam/protocol';
import { composerResourceInputTags } from '../service/composer-message-input.js';
import { GoalRuntime, goalCommandState, publicGoalHistoryText } from '../service/goal-runtime.js';
import type { ConversationRuntimeRunInput } from './runtime-contracts.js';

export interface HostedGoalTurn {
  readonly clientMessageId: string;
  readonly first: boolean;
  readonly prompt: string;
  readonly userPrompt: string;
  readonly tools: NonNullable<ConversationRuntimeRunInput['goal']>;
  reserve(): void;
  finish(
    status: 'SUCCEEDED' | 'INTERRUPTED' | 'FAILED' | 'REPLACED',
    progressed?: boolean
  ): boolean;
}
type Launch = (turn: HostedGoalTurn) => Promise<unknown>;
type PreparationFailure = (goalId: string, revision: number, error: unknown) => void;
interface Revision {
  readonly onPreparationFailure: PreparationFailure | undefined;
  readonly clientMessageId: string;
  readonly launch: Launch;
  turn?: HostedGoalTurn;
  retry?: NodeJS.Timeout;
  preparationFailures: number;
}

/** GoalRuntime owns completion and retry policy. The hosted drain owns the execution slot. */
export class ConversationGoals {
  private readonly pending = new Set<string>();
  private readonly revisions = new Map<string, Revision>();
  private readonly runtime: GoalRuntime;
  constructor(
    private readonly publish: (id: string) => void,
    now: () => number,
    private readonly wake: (id: string) => void
  ) {
    this.runtime = new GoalRuntime(() => {}, now);
  }
  state(id: string) {
    const goal = this.runtime.get(id);
    if (goal?.status === 'active') return { ...goalCommandState(goal), startedAt: goal.startedAt };
    return this.pending.has(id) ? goalCommandState() : undefined;
  }
  active(id: string) {
    return this.runtime.get(id)?.status === 'active';
  }
  get busy() {
    return this.revisions.size > 0;
  }
  close() {
    for (const id of this.revisions.keys()) this.clear(id);
    this.pending.clear();
  }
  begin(id: string) {
    if (this.state(id)) return;
    this.pending.add(id);
    this.publish(id);
  }
  clear(id: string) {
    this.retire(id, this.pending.delete(id));
  }
  // A new pending tag may already belong to the next Goal while this turn settles.
  private retire(id: string, pending = false) {
    clearTimeout(this.revisions.get(id)?.retry);
    this.revisions.delete(id);
    if (this.runtime.clear(id) || pending) this.publish(id);
  }
  start(
    id: string,
    clientMessageId: string,
    content: string,
    launch: Launch,
    onPreparationFailure?: PreparationFailure
  ) {
    if (this.revisions.get(id)?.clientMessageId === clientMessageId) return;
    this.runtime.start(id, composerVisibleText(content), composerResourceInputTags(content));
    clearTimeout(this.revisions.get(id)?.retry);
    this.revisions.set(id, {
      clientMessageId,
      launch,
      onPreparationFailure,
      preparationFailures: 0
    });
    this.publish(id);
  }
  /** Reserve exactly one turn. A clear, edit or settlement retires all its capabilities. */
  claim(id: string, source: 'direct' | 'background' = 'background') {
    const revision = this.revisions.get(id);
    const goal = this.runtime.get(id);
    if (!revision || revision.turn || revision.retry || goal?.status !== 'active') return;
    const first = goal.turns === 0;
    // A rejected direct send leaves the draft in the editor. Restore its pending tag too.
    const wasPending = this.pending.delete(id);
    const prompt = this.runtime.prompt(id, first ? 'start' : 'continue', 'local');
    const current = () => this.revisions.get(id) === revision && revision.turn === turn;
    const get = () => {
      if (!current()) throw new Error('GOAL_CAPABILITY_STALE');
      const {
        objective,
        status,
        turns,
        retryRequired,
        revision: version,
        id: goalId
      } = this.runtime.get(id)!;
      return { id: goalId, revision: version, objective, status, turns, retryRequired };
    };
    const retryLater = () => {
      revision.retry = setTimeout(() => {
        delete revision.retry;
        this.wake(id);
      }, 15_000);
    };
    let reserved = false;
    const turn: HostedGoalTurn = {
      clientMessageId: first ? revision.clientMessageId : randomUUID(),
      first,
      prompt,
      userPrompt: publicGoalHistoryText(prompt),
      tools: {
        get,
        update: (status) => {
          get();
          const updated = this.runtime.update(id, goal.id, goal.revision, status);
          if (updated.status === 'active') return get();
          this.publish(id);
          return { ...get(), elapsedWallMs: this.runtime.elapsedWallMs(updated) };
        }
      },
      reserve: () => {
        if (!current()) throw new Error('GOAL_CAPABILITY_STALE');
        reserved = true;
        revision.preparationFailures = 0;
        this.runtime.recordTurn(id);
        this.publish(id);
      },
      finish: (status, progressed = false) => {
        if (!current()) return false;
        delete revision.turn;
        if (status === 'REPLACED' && this.active(id)) return true;
        if (
          status === 'INTERRUPTED' ||
          this.runtime.get(id)?.status !== 'active' ||
          this.runtime.recordExecutionResult(id, { failed: status === 'FAILED', progressed }) !==
            'continue'
        ) {
          this.retire(id);
          return false;
        }
        if (status === 'FAILED') retryLater();
        return true;
      }
    };
    revision.turn = turn;
    return {
      clientMessageId: turn.clientMessageId,
      run: async () => {
        try {
          return await revision.launch(turn);
        } catch (error) {
          // Only autonomous preparation is safe to replay, never a dispatched execution.
          if (current()) {
            delete revision.turn;
            if (source === 'background' && !reserved) {
              if (++revision.preparationFailures <= 3) retryLater();
              else {
                this.retire(id);
                revision.onPreparationFailure?.(goal.id, goal.revision, error);
              }
            } else {
              if (source === 'direct' && !reserved && wasPending) this.pending.add(id);
              this.retire(id);
            }
          }
          throw error;
        }
      }
    };
  }
}
