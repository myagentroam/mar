import { isDeepStrictEqual } from 'node:util';
import type { NodeConversationTurn } from '../runtime-model.js';
import { runConversationItemId } from '../session/runtime/conversation-projection.js';
import {
  runPerformanceUsageSchema,
  type RunPerformance,
  type RunEvent
} from '@myagentroam/protocol';
import { isPlainRecord } from '../util/records.js';

// Compare projected public content, not event arrival, revisions or bookkeeping timestamps.
export function advancesVisibleResponse(
  event: Pick<RunEvent, 'runId' | 'eventType' | 'payload'>,
  previous: NodeConversationTurn | undefined,
  current: NodeConversationTurn | undefined
): boolean {
  if (!current || !isPlainRecord(event.payload)) return false;
  if (event.eventType === 'text.delta')
    return typeof event.payload.text === 'string' && !!event.payload.text.trim();
  if (event.eventType !== 'conversation.item' || typeof event.payload.itemId !== 'string')
    return false;
  const id = runConversationItemId(event.runId, event.payload.itemId);
  const item = current.items.find((candidate) => candidate.id === id);
  if (!item || !isPlainRecord(item.payload)) return false;
  const before = previous?.items.find((candidate) => candidate.id === id);
  const prior = isPlainRecord(before?.payload) ? before.payload : undefined;
  switch (item.kind) {
    case 'assistant_message':
      return (
        typeof item.payload.text === 'string' &&
        !!item.payload.text.trim() &&
        item.payload.text !== prior?.text
      );
    case 'reasoning':
      return (
        Array.isArray(item.payload.sections) &&
        item.payload.sections.some(
          (section) =>
            isPlainRecord(section) && typeof section.text === 'string' && section.text.trim()
        ) &&
        !isDeepStrictEqual(item.payload.sections, prior?.sections)
      );
    case 'command_execution':
    case 'tool_call':
    case 'file_change':
    case 'plan':
    case 'todo_list':
      return before?.status !== item.status || !isDeepStrictEqual(prior, item.payload);
    default:
      return false;
  }
}

export interface PerformanceRequest {
  readonly requestId: string;
  readonly revision: number;
  readonly usage: RunPerformance['usage'];
}

/** Only root conversation requests contribute to the displayed usage, independently of billing. */
export function performanceRequest(payload: unknown): PerformanceRequest | undefined {
  if (
    !isPlainRecord(payload) ||
    payload.purpose !== 'conversation' ||
    payload.agentRole !== 'root' ||
    typeof payload.requestId !== 'string' ||
    payload.requestId.length === 0 ||
    payload.requestId.length > 256 ||
    typeof payload.revision !== 'number' ||
    !Number.isSafeInteger(payload.revision) ||
    payload.revision < 1 ||
    !['running', 'succeeded', 'failed', 'cancelled', 'interrupted'].some(
      (state) => state === payload.state
    )
  )
    return;
  const parsed =
    payload.state === 'running'
      ? undefined
      : runPerformanceUsageSchema.safeParse({
          inputTokens: payload.inputTokens,
          outputTokens: payload.outputTokens,
          cacheReadTokens: payload.cacheReadTokens
        });
  const usage = parsed?.success ? parsed.data : undefined;
  return { requestId: payload.requestId, revision: payload.revision, usage };
}

/** One transient observation per Run. Request ordering restarts at each execution. */
export class RunPerformanceState {
  value?: RunPerformance;
  private requests?: {
    executionId: string;
    entries: Map<string, { order: number; revision: number }>;
    usageOrder: number;
  };

  update(performance: RunPerformance): boolean {
    // Another Execution starting within the Run must not restart its first-response wait.
    if (
      performance.lastVisibleResponseAt === null &&
      this.value?.lastVisibleResponseAt !== undefined
    )
      return false;
    this.value = {
      ...this.value,
      runId: performance.runId,
      ...(performance.lastVisibleResponseAt === undefined
        ? {}
        : { lastVisibleResponseAt: performance.lastVisibleResponseAt }),
      ...(performance.latencyMs === undefined ? {} : { latencyMs: performance.latencyMs }),
      ...(performance.tokensPerSecond === undefined
        ? {}
        : { tokensPerSecond: performance.tokensPerSecond }),
      ...(performance.usage === undefined ? {} : { usage: { ...performance.usage } })
    };
    return true;
  }

  updateUsage(runId: string, executionId: string, request: PerformanceRequest): boolean {
    if (this.requests?.executionId !== executionId)
      this.requests = { executionId, entries: new Map(), usageOrder: -1 };
    const requests = this.requests;
    let entry = requests.entries.get(request.requestId);
    if (entry !== undefined && request.revision <= entry.revision) return false;
    if (entry === undefined) {
      entry = { order: requests.entries.size, revision: request.revision };
      requests.entries.set(request.requestId, entry);
    } else entry.revision = request.revision;
    if (request.usage === undefined || entry.order < requests.usageOrder) return false;
    requests.usageOrder = entry.order;
    return this.update({ runId, usage: request.usage });
  }
}
