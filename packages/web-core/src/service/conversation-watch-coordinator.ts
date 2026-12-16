import {
  createWorkbenchWatchCoordinator as createSharedWatchCoordinator,
  type WorkbenchWatchCoordinatorOptions
} from './workbench-watch-coordinator.js';

interface ConversationWatch {
  beginSelectedConversationWatch(): Promise<void>;
  restartSelectedConversationWatch(): Promise<void>;
  pauseSelectedConversationWatch(): void;
  stopSelectedConversationWatch(): void;
  handleVisibility(): void;
  handleWatchEvent(event: unknown): boolean;
}

/** Adapts the Conversation lifecycle to the shared coordinator, which owns subscription exclusivity. */
export function createConversationWatchCoordinator(
  options: Omit<WorkbenchWatchCoordinatorOptions, 'extension'> & {
    readonly conversation: ConversationWatch;
  }
) {
  const { conversation, ...common } = options;
  const { beginExtension, restartExtension, stopExtension, ...coordinator } =
    createSharedWatchCoordinator({
      ...common,
      extension: {
        begin: () => conversation.beginSelectedConversationWatch(),
        restart: () => conversation.restartSelectedConversationWatch(),
        pause: () => conversation.pauseSelectedConversationWatch(),
        stop: () => conversation.stopSelectedConversationWatch(),
        handleVisibility: () => conversation.handleVisibility(),
        handleEvent: (event) => conversation.handleWatchEvent(event)
      }
    });
  return {
    ...coordinator,
    beginConversation: beginExtension,
    restartConversation: restartExtension,
    stopConversation: stopExtension
  };
}

/** Selects when to recover the active Conversation target; all Watch operations go through the coordinator. */
export function createConversationWatchRecovery(input: {
  readonly isActive: () => boolean;
  readonly selectedConversationId: () => string | undefined;
  readonly selectedNodeId: () => string | undefined;
  readonly coordinator: () =>
    | Pick<
        ReturnType<typeof createConversationWatchCoordinator>,
        'beginConversation' | 'restartConversation'
      >
    | undefined;
}) {
  return {
    restoreConnection(mode: 'begin' | 'restart'): void {
      if (!input.isActive() || input.selectedConversationId() === undefined) return;
      const coordinator = input.coordinator();
      if (coordinator === undefined) return;
      const recovery =
        mode === 'begin' ? coordinator.beginConversation() : coordinator.restartConversation();
      void recovery.catch(() => undefined);
    },
    resyncNode(nodeId: string): void {
      if (!input.isActive() || input.selectedNodeId() !== nodeId) return;
      void input
        .coordinator()
        ?.restartConversation()
        .catch(() => undefined);
    }
  };
}
