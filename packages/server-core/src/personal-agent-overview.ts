import type { PersonalAgentCommand, RecentRun, ServerNotification } from '@myagentroam/protocol';
import { z } from 'zod';

export interface OverviewSources {
  runs(userId: number): Promise<readonly RecentRun[]>;
  notifications(userId: number): Promise<readonly ServerNotification[]>;
}
type Query = Extract<PersonalAgentCommand, { action: 'overview' | 'runs' | 'notifications' }>;
const active = (run: RecentRun) => run.status === 'RUNNING' || run.status === 'CANCELLING';
const terminalTime = (run: RecentRun) => run.completedAt ?? run.updatedAt;
const runRank = (run: RecentRun) => [
  Number(!!run.pendingAttention),
  Number(active(run)),
  active(run) ? run.startedAt : terminalTime(run),
  run.createdAt,
  run.runId,
  run.nodeId,
  run.workspaceId ?? '',
  run.sessionId ?? run.conversationId
];
const notificationRank = (item: ServerNotification) => [item.createdAt, item.id];
type Rank = (string | number)[];
function compare(a: Rank, b: Rank) {
  for (const [i, x] of a.entries()) {
    const y = b[i]!;
    if (x === y) continue;
    if (typeof x === 'number') return Number(y) - x;
    return String(y).localeCompare(x) || (x < y ? 1 : -1);
  }
  return 0;
}
// Cursors are positions in a newly authorized snapshot, never grants or cached rows.
function page<T>(rows: T[], rank: (row: T) => Rank, query: Exclude<Query, { action: 'overview' }>) {
  const { limit = 10, cursor, ...scope } = query;
  const filter = JSON.stringify(scope);
  let start = 0;
  rows.sort((a, b) => compare(rank(a), rank(b)));
  if (cursor) {
    let decoded: unknown;
    try {
      decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    } catch {
      throw new Error('DIRECTORY_CURSOR_INVALID');
    }
    const pos = z
      .object({ filter: z.literal(filter), rank: z.array(z.union([z.number(), z.string()])) })
      .safeParse(decoded).data?.rank;
    const numeric = query.action === 'runs' ? 4 : 1;
    if (
      !pos ||
      pos.length !== numeric * 2 ||
      pos.some((x, i) => typeof x !== (i < numeric ? 'number' : 'string'))
    )
      throw new Error('DIRECTORY_CURSOR_INVALID');
    while (start < rows.length && compare(rank(rows[start]!), pos) <= 0) start++;
  }
  const items = rows.slice(start, start + limit);
  const nextCursor =
    start + limit < rows.length
      ? Buffer.from(JSON.stringify({ filter, rank: rank(items.at(-1)!) })).toString('base64url')
      : null;
  return { items, nextCursor };
}
function projectRun(run: RecentRun) {
  const {
    nodeId,
    runId,
    sessionTitle: title,
    status,
    startedAt,
    completedAt,
    updatedAt,
    pendingAttention,
    interruptionReason
  } = run;
  const target =
    run.targetType === 'CONVERSATION'
      ? { targetType: run.targetType, conversationId: run.conversationId }
      : {
          targetType: 'WORKSPACE_SESSION',
          workspaceId: run.workspaceId,
          workspaceName: run.workspaceName,
          sessionId: run.sessionId
        };
  return {
    ...target,
    nodeId,
    runId,
    title,
    status,
    startedAt,
    completedAt,
    updatedAt,
    pendingAttention,
    interruptionReason
  };
}
function summary({ id, title, kind, label, read, createdAt, target }: ServerNotification) {
  return { id, title, kind, label, read, createdAt, target };
}
export async function readPersonalOverview(sources: OverviewSources, userId: number, query: Query) {
  const asOf = Date.now();
  const runs = async () => (await sources.runs(userId)).filter((r) => r.sessionGroup !== 'CHILD');
  const notes = async () =>
    (await sources.notifications(userId)).filter(
      (n) => n.target.targetType !== 'WORKSPACE_SESSION' || n.target.sessionGroup !== 'CHILD'
    );
  const since = 'since' in query && query.since ? Date.parse(query.since) : 0;
  if (query.action === 'notifications') {
    const visible = await notes();
    if (query.id) {
      const notification = visible.find((n) => n.id === query.id);
      if (!notification) throw new Error('NOTIFICATION_NOT_FOUND');
      return { asOf, notification: { ...summary(notification), message: notification.message } };
    }
    const result = page(
      visible.filter((n) => n.createdAt >= since && (!query.unread || !n.read)),
      notificationRank,
      query
    );
    return { asOf, notifications: result.items.map(summary), nextCursor: result.nextCursor };
  }
  if (query.action === 'runs') {
    const result = page(
      (await runs()).filter(
        (r) =>
          (active(r) ? r.updatedAt : terminalTime(r)) >= since &&
          (!query.active || active(r)) &&
          (!query.failed || r.status === 'FAILED') &&
          (!query.attention || r.pendingAttention)
      ),
      runRank,
      query
    );
    return { asOf, runs: result.items.map(projectRun), nextCursor: result.nextCursor };
  }
  const [work, inbox] = await Promise.allSettled([runs(), notes()]);
  if (work.status === 'rejected' && inbox.status === 'rejected')
    throw new Error('SERVICE_UNAVAILABLE');
  const visible = work.status === 'fulfilled' ? work.value : undefined;
  const unread = inbox.status === 'fulfilled' ? inbox.value.filter((n) => !n.read) : undefined;
  return {
    asOf,
    unavailable: !visible ? ['runs'] : !unread ? ['notifications'] : [],
    ...(visible && {
      active: visible.filter(active).length,
      pendingApproval: visible.filter(
        (r) => r.pendingAttention === 'BOTH' || r.pendingAttention === 'APPROVAL'
      ).length,
      pendingInput: visible.filter(
        (r) => r.pendingAttention === 'BOTH' || r.pendingAttention === 'USER_INPUT'
      ).length,
      failed: visible.filter((r) => r.status === 'FAILED').length,
      interrupted: visible.filter((r) => r.status === 'INTERRUPTED' && !r.interruptionReason)
        .length,
      runs: page(visible, runRank, { action: 'runs' }).items.map(projectRun),
      moreRuns: visible.length > 10
    }),
    ...(unread && {
      unread: unread.length,
      notifications: page(unread, notificationRank, { action: 'notifications' }).items.map(summary),
      moreNotifications: unread.length > 10
    })
  };
}
