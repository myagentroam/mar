import type { TabPlacement } from './workbench-tab-collection.js';
import { errorCode } from '../util/api-error.js';
import type { ConversationSnapshot, ConversationSummary } from '@myagentroam/protocol';

interface ConversationTarget {
  readonly nodeId: string;
  readonly conversationId: string;
}

export function conversationUnavailable(error: unknown): boolean {
  const code = errorCode(error);
  return (
    code === 'CONVERSATION_NOT_FOUND' ||
    code === 'CONVERSATION_NOT_AUTHORIZED' ||
    code === 'CONVERSATION_TEMPLATE_NOT_AUTHORIZED'
  );
}

/** Owns Conversation selection and fences route restoration against newer selection intents. */
export function createConversationSelectionService(options: {
  readonly workspace: {
    selectConversation(
      nodeId: string,
      conversationId: string,
      snapshot?: ConversationSnapshot
    ): void;
    locateConversation(nodeId: string, conversationId: string): Promise<unknown>;
    clearSelectedConversation(): void;
  };
  readonly onSelect?: (
    nodeId: string,
    id: string,
    snapshot: ConversationSnapshot | undefined,
    placement: TabPlacement
  ) => void;
  readonly onUnavailable?: (nodeId: string, id: string) => void;
  readonly markRead: (nodeId: string, conversationId: string) => void;
  readonly coordinator: () =>
    | {
        beginConversation(): Promise<void>;
        stopConversation(): void;
      }
    | undefined;
}) {
  let selectionGeneration = 0;

  async function openTarget(
    nodeId: string,
    conversationId: string,
    snapshot?: ConversationSnapshot,
    placement: TabPlacement = 'preserve'
  ): Promise<void> {
    const generation = ++selectionGeneration;
    options.workspace.selectConversation(nodeId, conversationId, snapshot);
    options.onSelect?.(nodeId, conversationId, snapshot, placement);
    await options.coordinator()?.beginConversation();
    if (generation === selectionGeneration) options.markRead(nodeId, conversationId);
  }

  function select(
    conversation: Pick<ConversationSummary, 'nodeId' | 'id'>,
    snapshot?: ConversationSnapshot,
    placement?: TabPlacement
  ): Promise<void> {
    return openTarget(conversation.nodeId, conversation.id, snapshot, placement);
  }

  function clear(): void {
    selectionGeneration += 1;
    options.coordinator()?.stopConversation();
    options.workspace.clearSelectedConversation();
  }

  async function restoreTarget(target: ConversationTarget, syncRoute: () => void): Promise<void> {
    const generation = selectionGeneration + 1;
    // Commit the route target before independent location and Watch reads begin.
    void openTarget(target.nodeId, target.conversationId).catch(() => undefined);
    try {
      await options.workspace.locateConversation(target.nodeId, target.conversationId);
    } catch (error) {
      if (generation !== selectionGeneration || !conversationUnavailable(error)) return;
      clear();
      options.onUnavailable?.(target.nodeId, target.conversationId);
      syncRoute();
    }
  }

  return { select, openTarget, clear, restoreTarget, revision: () => selectionGeneration };
}
