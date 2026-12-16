import { ref, shallowRef } from 'vue';
import { conversationPayload, limitConversationHistory } from '../util/conversation-history.js';
import { isCompletedContextCompaction } from '../util/conversation-compaction.js';
import { createConversationProjectionState } from './conversation-projection-service.js';

export interface SessionContextUsage {
  readonly model: string | null;
  readonly usedTokens: number;
  readonly maxTokens: number;
  readonly percentage: number;
  readonly gcCount?: number;
  readonly gcReclaimedTokens?: number;
}

export function contextUsageAfterCompaction(
  item: unknown,
  current: SessionContextUsage | null | undefined
): SessionContextUsage | null | undefined {
  if (!isCompletedContextCompaction(item)) return current;
  if (conversationPayload(item.payload)?.retainedContext === true) return null;
  return current === null || current === undefined
    ? current
    : {
        ...current,
        usedTokens: 0,
        percentage: 0,
        ...(current.gcCount === undefined ? {} : { gcCount: 0 }),
        ...(current.gcCount === undefined && current.gcReclaimedTokens === undefined
          ? {}
          : { gcReclaimedTokens: 0 })
      };
}

export function createConversationStateService(onRecentWindowOverflow: () => void) {
  const { turns, nextCursor, projection } = createConversationProjectionState({
    onRecentWindowOverflow,
    limitHistory: limitConversationHistory
  });
  let detailRequest = 0;
  let pendingInitialRender:
    | {
        readonly version: number;
        readonly resolve: () => void;
        readonly timer: ReturnType<typeof setTimeout>;
      }
    | undefined;
  const initialRenderVersion = ref(0);

  function settleInitialRender(): void {
    if (pendingInitialRender === undefined) return;
    clearTimeout(pendingInitialRender.timer);
    pendingInitialRender.resolve();
    pendingInitialRender = undefined;
  }

  function beginInitialRender(): Promise<void> {
    settleInitialRender();
    initialRenderVersion.value += 1;
    const version = initialRenderVersion.value;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (pendingInitialRender?.version !== version) return;
        pendingInitialRender = undefined;
        resolve();
      }, 10_000);
      pendingInitialRender = {
        version,
        resolve,
        // Rendering must not leave the conversation permanently loading if its surface is removed.
        timer
      };
    });
  }

  function confirmInitialRender(version: number): void {
    if (pendingInitialRender?.version !== version) return;
    settleInitialRender();
  }

  return {
    turns,
    nextCursor,
    historyPruned: ref(false),
    projection,
    loadingInitial: ref(false),
    initialLoadFailed: ref(false),
    initialFailureCause: shallowRef<unknown>(),
    loadingOlder: ref(false),
    contextUsage: ref<SessionContextUsage | null>(),
    initialRenderVersion,
    beginInitialRender,
    confirmInitialRender,
    cancelInitialRender: settleInitialRender,
    nextDetailRequest: () => ++detailRequest,
    currentDetailRequest: () => detailRequest
  };
}
