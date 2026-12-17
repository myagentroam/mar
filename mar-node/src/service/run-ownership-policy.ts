import { AgentError } from '@myagentroam/agent';
import type { NodeAgentRun, NodeQueueItem } from '../runtime-model.js';
import type { NodeRuntimeState } from '../runtime-state.js';

export function assertRunOwner(run: NodeAgentRun, requestUserId: unknown): void {
  if (Number.isSafeInteger(requestUserId) && run.initiatedByUserId !== requestUserId)
    throw new AgentError('RUN_OWNED_BY_ANOTHER_USER', 'The run belongs to another user.');
}

/** Approval reads and decisions must address the same live execution. Cancellation keeps
 * the session lease until settlement, but no longer admits work. Runtime owns expiry/decision. */
export function requireOwnedApproval(
  runtime: NodeRuntimeState,
  target: { runId: unknown; approvalId: string; sessionId: unknown; workspaceId: unknown },
  requestUserId: unknown
) {
  const run = typeof target.runId === 'string' ? runtime.getRun(target.runId) : undefined;
  if (
    run?.status !== 'RUNNING' ||
    run.id !== target.runId ||
    (target.sessionId !== undefined && run.sessionId !== target.sessionId) ||
    (target.workspaceId !== undefined && run.workspaceId !== target.workspaceId) ||
    runtime.activeSessionRun(run.sessionId)?.id !== run.id
  )
    throw new Error('APPROVAL_NOT_FOUND');
  assertRunOwner(run, requestUserId);
  const approval = runtime.getApproval(target.approvalId);
  if (
    !approval ||
    (approval.runId !== run.id && approval.runId !== runtime.currentExecutionId(run.id))
  )
    throw new Error('APPROVAL_NOT_FOUND');
  return { run, approval };
}

export function assertQueueItemOwner(item: NodeQueueItem, requestUserId: unknown): void {
  if (Number.isSafeInteger(requestUserId) && item.initiatedByUserId !== requestUserId)
    throw new AgentError('RUN_OWNED_BY_ANOTHER_USER', 'The queued input belongs to another user.');
}

export function assertSessionControlOwner(
  runtime: NodeRuntimeState,
  sessionId: string,
  requestUserId: unknown
): void {
  if (!Number.isSafeInteger(requestUserId)) return;
  const active = runtime.activeSessionRun(sessionId);
  if (active !== undefined) {
    assertRunOwner(active, requestUserId);
    return;
  }
  for (const itemId of runtime.sessionQueue(sessionId).itemIds) {
    const item = runtime.getQueueItem(itemId);
    if (item !== undefined) assertQueueItemOwner(item, requestUserId);
  }
}
