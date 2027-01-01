import { isPlainRecord } from '../util/records.js';
import { NODE_MCP } from '../mcp/naming.js';
import { randomUUID } from 'node:crypto';
import {
  type RunnerCommandState,
  parseComposerTags,
  serializeComposerTag
} from '@myagentroam/protocol';

export type GoalStatus = 'active' | 'completed' | 'blocked';

export interface GoalState {
  readonly id: string;
  readonly sessionId: string;
  readonly objective: string;
  readonly inputTags?: string;
  readonly startedAt: number;
  readonly revisionStartedAt: number;
  readonly revision: number;
  readonly status: GoalStatus;
  readonly turns: number;
  readonly consecutiveBlockedTurns: number;
  readonly lastBlockedTurn: number | null;
  readonly consecutiveNoProgressTurns: number;
}

export interface GoalExitSummary {
  readonly status: 'removed' | 'stopped';
  readonly elapsedWallMs: number;
  readonly turns: number;
}

export type GoalExecutionDisposition = 'continue' | 'blocked';

export function publicGoalStartText(objective: string): string {
  return serializeComposerTag('mar_goal_start', { objective: objective.trim() });
}

export function stripGoalStartPrompt(text: string): string {
  const first = parseComposerTags(text)[0];
  return first?.kind === 'mar_goal_start' || first?.kind === 'mar_goal_continue'
    ? text.slice(first.raw.length).trimStart()
    : text;
}

export function publicGoalHistoryText(text: string): string {
  const first = parseComposerTags(text)[0];
  if (first?.kind === 'mar_restart') return serializeComposerTag('mar_restart', {});
  if (first?.kind !== 'mar_goal_start' && first?.kind !== 'mar_goal_continue') return text;
  const marker =
    first.kind === 'mar_goal_start'
      ? serializeComposerTag('mar_goal_start', { objective: first.payload.objective })
      : serializeComposerTag('mar_goal_continue', {});
  return [marker, stripGoalStartPrompt(text)].filter(Boolean).join('\n');
}

export class GoalRuntime {
  private readonly goals = new Map<string, GoalState>();
  private readonly executionFailures = new Map<string, number>();

  constructor(
    private readonly changed: (goal: GoalState | undefined) => void,
    private readonly now: () => number = Date.now
  ) {}

  get(sessionId: string): GoalState | undefined {
    return this.goals.get(sessionId);
  }

  restartState(sessionId: string): { goal: GoalState; executionFailures: number } | undefined {
    const goal = this.goals.get(sessionId);
    return goal === undefined
      ? undefined
      : { goal: { ...goal }, executionFailures: this.executionFailures.get(sessionId) ?? 0 };
  }

  restoreRestartState(state: { goal: GoalState; executionFailures: number }): void {
    this.goals.set(state.goal.sessionId, { ...state.goal });
    this.executionFailures.set(state.goal.sessionId, state.executionFailures);
    this.changed(state.goal);
  }

  migrateSession(previousId: string, nextId: string): void {
    if (previousId === nextId) return;
    const goal = this.goals.get(previousId);
    if (goal !== undefined) {
      this.goals.delete(previousId);
      this.goals.set(nextId, { ...goal, sessionId: nextId });
    }
    const failures = this.executionFailures.get(previousId);
    if (failures !== undefined) {
      this.executionFailures.delete(previousId);
      this.executionFailures.set(nextId, failures);
    }
  }

  start(sessionId: string, objective: string, inputTags?: string): GoalState {
    const normalized = objective.trim();
    if (normalized.length === 0 || normalized.length > 20_000)
      throw new Error('GOAL_OBJECTIVE_INVALID');
    const current = this.goals.get(sessionId);
    const continuing = current?.status === 'active';
    const selectedInputTags = inputTags ?? (continuing ? current?.inputTags : undefined);
    const now = this.now();
    const goal: GoalState = {
      id: continuing ? current.id : randomUUID(),
      sessionId,
      objective: normalized,
      ...(selectedInputTags ? { inputTags: selectedInputTags } : {}),
      startedAt: continuing ? current.startedAt : now,
      revisionStartedAt: now,
      revision: continuing ? current.revision + 1 : 1,
      status: 'active',
      turns: 0,
      consecutiveBlockedTurns: 0,
      lastBlockedTurn: null,
      consecutiveNoProgressTurns: 0
    };
    this.goals.set(sessionId, goal);
    this.executionFailures.delete(sessionId);
    this.changed(goal);
    return goal;
  }

  elapsedWallMs(goal: GoalState): number {
    return Math.max(0, this.now() - goal.startedAt);
  }

  exitSummary(sessionId: string, status: GoalExitSummary['status']): GoalExitSummary | undefined {
    const goal = this.get(sessionId);
    if (goal === undefined || goal.status !== 'active') return undefined;
    return { status, elapsedWallMs: this.elapsedWallMs(goal), turns: goal.turns };
  }

  recordTurn(sessionId: string): GoalState | undefined {
    const current = this.goals.get(sessionId);
    if (current?.status !== 'active') return current;
    const goal = { ...current, turns: current.turns + 1 };
    this.goals.set(sessionId, goal);
    return goal;
  }

  recordExecutionResult(
    sessionId: string,
    input: { readonly failed: boolean; readonly progressed: boolean }
  ): GoalExecutionDisposition {
    const current = this.goals.get(sessionId);
    if (current?.status !== 'active') return 'continue';
    if (!input.failed && !input.progressed && current.lastBlockedTurn !== current.turns) {
      this.executionFailures.delete(sessionId);
      const consecutiveNoProgressTurns = current.consecutiveNoProgressTurns + 1;
      const blocked = consecutiveNoProgressTurns >= 3;
      const goal = {
        ...current,
        consecutiveNoProgressTurns,
        ...(blocked ? { status: 'blocked' as const } : {})
      };
      this.goals.set(sessionId, goal);
      this.changed(goal);
      return blocked ? 'blocked' : 'continue';
    }
    if (!input.failed) {
      this.executionFailures.delete(sessionId);
      if (current.consecutiveNoProgressTurns > 0) {
        const goal = {
          ...current,
          consecutiveNoProgressTurns: 0
        };
        this.goals.set(sessionId, goal);
        this.changed(goal);
      }
      return 'continue';
    }
    if (current.consecutiveNoProgressTurns > 0) {
      const goal = {
        ...current,
        consecutiveNoProgressTurns: 0
      };
      this.goals.set(sessionId, goal);
    }
    const failures = (this.executionFailures.get(sessionId) ?? 0) + 1;
    this.executionFailures.set(sessionId, failures);
    if (failures <= 3) return 'continue';
    const blocked = {
      ...(this.goals.get(sessionId) ?? current),
      status: 'blocked' as const
    };
    this.goals.set(sessionId, blocked);
    this.changed(blocked);
    return 'blocked';
  }

  resume(sessionId: string): GoalState | undefined {
    const current = this.goals.get(sessionId);
    if (current?.status !== 'active') return current;
    if (current.consecutiveNoProgressTurns === 0) return current;
    const goal = {
      ...current,
      consecutiveNoProgressTurns: 0
    };
    this.goals.set(sessionId, goal);
    this.changed(goal);
    return goal;
  }

  blockAfterRuntimeFailure(sessionId: string, goalId: string, revision: number): GoalState {
    const current = this.requireCurrent(sessionId, goalId, revision);
    const blocked = { ...current, status: 'blocked' as const };
    this.goals.set(sessionId, blocked);
    this.executionFailures.delete(sessionId);
    this.changed(blocked);
    return blocked;
  }

  update(
    sessionId: string,
    goalId: string,
    revision: number,
    status: Exclude<GoalStatus, 'active'>,
    newBlocker = false
  ): GoalState {
    const current = this.requireCurrent(sessionId, goalId, revision);
    if (status === 'blocked') {
      // One report per execution. An intervening execution without a report breaks the streak.
      if (!newBlocker && current.lastBlockedTurn === current.turns) return current;
      const consecutiveBlockedTurns =
        !newBlocker && current.lastBlockedTurn === current.turns - 1
          ? current.consecutiveBlockedTurns + 1
          : 1;
      // Three consecutive reports schedule one more real attempt before a final block.
      if (consecutiveBlockedTurns <= 3) {
        const retry = { ...current, consecutiveBlockedTurns, lastBlockedTurn: current.turns };
        this.goals.set(sessionId, retry);
        this.changed(retry);
        return retry;
      }
    }
    const goal = { ...current, status };
    this.goals.set(sessionId, goal);
    this.changed(goal);
    return goal;
  }

  clear(sessionId: string): boolean {
    const removed = this.goals.delete(sessionId);
    this.executionFailures.delete(sessionId);
    if (removed) this.changed(undefined);
    return removed;
  }

  prompt(sessionId: string, kind: 'start' | 'continue'): string {
    const goal = this.goals.get(sessionId);
    if (goal?.status !== 'active') throw new Error('GOAL_NOT_ACTIVE');
    const heading =
      kind === 'start' ? 'A Goal has started or changed.' : 'Continue the active Goal.';
    const update = NODE_MCP.goal.tools.update;
    const instruction = `${heading}
Keep working toward the Goal. Do not give a final response while actionable work remains.
When the Goal is complete, call ${update} with status="completed".
If you cannot make further progress, call ${update} with status="blocked".`;
    const marker = serializeComposerTag(kind === 'start' ? 'mar_goal_start' : 'mar_goal_continue', {
      objective: goal.objective,
      instruction
    });
    return [marker, goal.inputTags].filter(Boolean).join('\n');
  }

  // Workspace continuations are queued before the current turn can request a retry.
  // Resolve this at dispatch, before recordTurn, and preserve resource and restart tags.
  executionPrompt(sessionId: string, input: string): string {
    const goal = this.goals.get(sessionId);
    if (goal?.status !== 'active' || goal.lastBlockedTurn !== goal.turns) return input;
    const first = parseComposerTags(input)[0];
    if (first?.kind !== 'mar_goal_continue' || !first.payload.instruction) return input;
    return (
      serializeComposerTag(first.kind, {
        ...first.payload,
        instruction: first.payload.instruction + '\nRetry the blocked work.'
      }) + input.slice(first.raw.length)
    );
  }

  private requireCurrent(sessionId: string, goalId: string, revision: number): GoalState {
    const current = this.goals.get(sessionId);
    if (current === undefined || current.id !== goalId) throw new Error('GOAL_NOT_FOUND');
    if (current.revision !== revision) throw new Error('GOAL_REVISION_STALE');
    if (current.status !== 'active') throw new Error('GOAL_NOT_ACTIVE');
    return current;
  }
}

/** The same pending tag and active card are used in both composers. */
export function goalCommandState(goal?: GoalState): RunnerCommandState {
  return {
    commandId: 'goal',
    active: true,
    label: 'Goal',
    detail: goal?.objective.slice(0, 500) ?? null,
    closable: true,
    closeInput: goal ? '/goal' : '/goal --clear',
    ...(goal
      ? {
          goal: {
            id: goal.id,
            objective: goal.objective,
            revision: goal.revision,
            status: goal.status,
            turns: goal.turns
          }
        }
      : {})
  };
}
const goalReadToolNames = new Set([
  `${NODE_MCP.goal.name}.${NODE_MCP.goal.tools.get}`,
  `${NODE_MCP.goal.name}_${NODE_MCP.goal.tools.get}`,
  `mcp__${NODE_MCP.goal.name}__${NODE_MCP.goal.tools.get}`
]);

export function isGoalProgressItem(item: unknown): boolean {
  if (!isPlainRecord(item) || typeof item.kind !== 'string') return false;
  if (item.kind === 'command_execution' || item.kind === 'file_change') return true;
  if (item.kind !== 'tool_call' || !isPlainRecord(item.payload)) return false;
  const toolName = item.payload.toolName;
  return (
    typeof toolName === 'string' &&
    !goalReadToolNames.has(toolName) &&
    !(item.payload.namespace === NODE_MCP.goal.name && toolName === NODE_MCP.goal.tools.get)
  );
}
