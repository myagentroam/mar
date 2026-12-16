import type { NodeAgentSession } from '../session/contracts.js';
import { sessionGroup } from '../session/session-presentation-service.js';
import type { NodeAgentRun } from '../runtime-model.js';
import {
  composerVisibleText,
  type RecentRunAttention,
  type RecentRunProjection,
  type RecentRunProjectionMessage
} from '@myagentroam/protocol';

const TERMINAL_TTL_MS = 12 * 60 * 60_000;
const CLEANUP_INTERVAL_MS = 5 * 60_000;
const TERMINAL_LIMIT = 100;

/** Owns the versioned, process-local recent Run view, not the underlying Run or its requests. */
export class RecentRunProjectionService {
  private readonly runsBySession = new Map<
    string,
    { readonly projection: RecentRunProjection; readonly runVersion: number }
  >();
  private readonly cleanupTimer: NodeJS.Timeout;

  constructor(
    private readonly emit: (message: RecentRunProjectionMessage) => void,
    private readonly now: () => number = Date.now
  ) {
    this.cleanupTimer = setInterval(() => this.cleanup(), CLEANUP_INTERVAL_MS);
    this.cleanupTimer.unref();
  }

  private hostedEnabled = false;

  connected(payload: unknown): void {
    this.hostedEnabled =
      typeof payload === 'object' &&
      payload !== null &&
      'conversationRecentRuns' in payload &&
      payload.conversationRecentRuns === true;
    this.emit({
      kind: 'SNAPSHOT',
      runs: this.snapshot().filter((run) => this.canPublish(run))
    });
  }

  projectConversation(input: {
    userId: number;
    nodeId: string;
    conversationId: string;
    runId: string;
    startedAt: number;
    status: RecentRunProjection['status'];
    completedAt?: number;
    userMessage?: string;
    userStop?: boolean;
  }): void {
    const { userId, nodeId, conversationId, runId, startedAt, status } = input;
    const key = hostedKey(userId, conversationId);
    const current = this.runsBySession.get(key)?.projection;
    const previous = current?.runId === runId ? current : undefined;
    if (
      previous?.completedAt != null ||
      (!previous && status !== 'RUNNING' && status !== 'CANCELLING')
    )
      return;
    const userMessage =
      input.userMessage === undefined ? previous?.userMessage : messagePreview(input.userMessage);
    const version = (previous?.version ?? 0) + 1;
    const projection: RecentRunProjection = {
      targetType: 'CONVERSATION',
      userId,
      nodeId,
      conversationId,
      runId,
      runner: 'mar-agent',
      status,
      ...(input.userStop ? { interruptionReason: 'USER_STOP' } : {}),
      ...(userMessage ? { userMessage } : {}),
      createdAt: startedAt,
      startedAt,
      sortAt: startedAt,
      completedAt: input.completedAt ?? null,
      updatedAt: input.completedAt ?? this.now(),
      version
    };
    this.publish(key, projection, version);
  }

  forgetConversation(userId: number, conversationId: string): void {
    this.runsBySession.delete(hostedKey(userId, conversationId));
  }

  record(
    run: NodeAgentRun,
    session: NodeAgentSession,
    userMessage?: string,
    pendingAttention?: RecentRunAttention
  ): void {
    if (!Number.isSafeInteger(run.initiatedByUserId) || run.initiatedByUserId === undefined) return;
    if (session.externalSessionId === null) return;
    const key = taskKey(run.initiatedByUserId, run.workspaceId, run.sessionId);
    const previous = this.runsBySession.get(key);
    const existing = previous?.projection;
    if (existing?.targetType === 'CONVERSATION') return;
    const sameRun = existing?.runId === run.id;
    if (sameRun && previous!.runVersion > run.version) return;
    if (!sameRun && existing !== undefined && newerThan(existing, run)) return;
    const startedAt = (sameRun ? existing.startedAt : null) ?? run.startedAt;
    const completedAt = terminal(run.status)
      ? ((sameRun ? existing.completedAt : null) ?? run.completedAt ?? run.updatedAt)
      : null;
    const latestUserMessage =
      messagePreview(userMessage) ?? (sameRun ? existing.userMessage : undefined);
    const attention = run.status === 'RUNNING' ? pendingAttention : undefined;
    const sessionTitle = session.customTitle ?? session.runnerTitle ?? session.id;
    const group = sessionGroup(session);
    if (
      sameRun &&
      previous!.runVersion === run.version &&
      existing.sessionTitle === sessionTitle &&
      existing.sessionGroup === group &&
      existing.userMessage === latestUserMessage &&
      existing.pendingAttention === attention &&
      existing.updatedAt === run.updatedAt &&
      existing.status === run.status &&
      existing.interruptionReason === run.interruptionReason
    )
      return;
    const projection: RecentRunProjection = {
      runId: run.id,
      nodeId: run.nodeId,
      workspaceId: run.workspaceId,
      sessionId: run.sessionId,
      sessionTitle,
      sessionGroup: group,
      ...(latestUserMessage === undefined ? {} : { userMessage: latestUserMessage }),
      runner: run.runner,
      status: run.status,
      ...(attention === undefined ? {} : { pendingAttention: attention }),
      ...(run.interruptionReason === undefined
        ? {}
        : { interruptionReason: run.interruptionReason }),
      createdAt: run.createdAt,
      startedAt,
      completedAt,
      sortAt: startedAt ?? run.createdAt,
      updatedAt: run.updatedAt,
      // An approval or answer may change without advancing the Run lifecycle version.
      version: sameRun ? Math.max(run.version, existing.version + 1) : run.version,
      userId: run.initiatedByUserId
    };
    this.publish(key, projection, run.version);
  }

  private canPublish(run: RecentRunProjection): boolean {
    return this.hostedEnabled || run.targetType !== 'CONVERSATION';
  }

  private publish(key: string, projection: RecentRunProjection, runVersion: number): void {
    this.runsBySession.set(key, { projection, runVersion });
    this.cleanup();
    if (this.canPublish(projection)) this.emit({ kind: 'UPDATE', run: projection });
  }

  snapshot(): readonly RecentRunProjection[] {
    this.cleanup();
    return [...this.runsBySession.values()]
      .map(({ projection }) => projection)
      .sort(compareRecentRuns);
  }

  clearSessionParent(workspaceId: string, sessionId: string): void {
    for (const [key, entry] of this.runsBySession)
      if (entry.projection.workspaceId === workspaceId && entry.projection.sessionId === sessionId)
        this.runsBySession.set(key, {
          ...entry,
          projection: { ...entry.projection, sessionGroup: 'MAIN' }
        });
  }

  dispose(): void {
    clearInterval(this.cleanupTimer);
  }

  private cleanup(): void {
    const cutoff = this.now() - TERMINAL_TTL_MS;
    for (const [key, { projection: run }] of this.runsBySession)
      if (run.completedAt !== null && run.completedAt <= cutoff) this.runsBySession.delete(key);
    const byUser = new Map<number, RecentRunProjection[]>();
    for (const { projection: run } of this.runsBySession.values()) {
      if (run.completedAt === null) continue;
      const values = byUser.get(run.userId) ?? [];
      values.push(run);
      byUser.set(run.userId, values);
    }
    for (const values of byUser.values())
      for (const run of values.sort(compareTerminals).slice(TERMINAL_LIMIT))
        this.runsBySession.delete(
          run.targetType === 'CONVERSATION'
            ? hostedKey(run.userId, run.conversationId)
            : taskKey(run.userId, run.workspaceId, run.sessionId)
        );
  }
}

// Retention follows completion time, not the start order used to reject stale Runs.
function compareTerminals(left: RecentRunProjection, right: RecentRunProjection): number {
  return (
    (right.completedAt ?? right.updatedAt) - (left.completedAt ?? left.updatedAt) ||
    compareRecentRuns(left, right)
  );
}

function compareRecentRuns(left: RecentRunProjection, right: RecentRunProjection): number {
  return (
    right.sortAt - left.sortAt ||
    right.createdAt - left.createdAt ||
    right.runId.localeCompare(left.runId)
  );
}

function newerThan(existing: RecentRunProjection, run: NodeAgentRun): boolean {
  return (
    existing.createdAt > run.createdAt ||
    (existing.createdAt === run.createdAt && existing.runId.localeCompare(run.id) > 0)
  );
}

function hostedKey(userId: number, id: string): string {
  return 'conversation:' + JSON.stringify([userId, id]);
}

function taskKey(userId: number, workspaceId: string, sessionId: string): string {
  return JSON.stringify([userId, workspaceId, sessionId]);
}

function messagePreview(value: string | undefined): string | undefined {
  const normalized =
    value === undefined ? undefined : composerVisibleText(value).replace(/\s+/gu, ' ');
  return normalized === undefined || normalized.length === 0 ? undefined : normalized.slice(0, 500);
}

function terminal(status: NodeAgentRun['status']): boolean {
  return ['SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED'].includes(status);
}
