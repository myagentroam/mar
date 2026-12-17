import { computed, shallowRef } from 'vue';
import type { ConversationItem, ConversationTurn, Session } from '../model/workbench.js';
import {
  conversationRewindTarget,
  conversationRollbackBoundary
} from '../util/conversation-history.js';
import { composerMessagePresentation } from '../util/composer-message.js';
import { conversationItemText } from '../util/conversation-presentation.js';
import type { WorkbenchHttpService } from './workbench-http-service.js';
import type { createWorkbenchSessionSelectionService } from './workbench-session-selection-service.js';

export type BranchAsideResult = 'APPLIED' | 'STALE' | 'DRAFT_PRESERVED';

export type SessionHistoryMutationResult =
  | { readonly status: 'SKIPPED' }
  | { readonly status: BranchAsideResult; readonly session: Session }
  | {
      readonly status: 'FAILED';
      readonly phase: 'REQUEST' | 'APPLY';
      readonly error: unknown;
      readonly session?: Session;
    };

export function createWorkbenchSessionHistoryMutationService(options: {
  readonly current: () => { readonly nodeId: string; readonly session: Session } | undefined;
  readonly currentRevision: () => number;
  readonly canRewind: () => boolean;
  readonly canRollback: () => boolean;
  readonly confirmRewind: (position: 'before' | 'afterMessage' | 'afterTurn') => Promise<boolean>;
  readonly confirmRollback: () => Promise<boolean>;
  readonly request: WorkbenchHttpService['request'];
  readonly sessionPathId: (sessionId: string) => string;
  readonly beginSubmission: (context: string) => (() => void) | undefined;
  readonly draft: {
    isEmpty(): boolean;
    read(): string;
    restore(text: string): void;
    fill(text: string): void;
  };
  readonly replaceSession: (previousId: string, session: Session) => void;
  readonly openBranchAside?:
    ((session: Session, text: string) => Promise<BranchAsideResult> | undefined) | undefined;
  readonly openSession: ReturnType<typeof createWorkbenchSessionSelectionService>['openSession'];
  readonly invalidateDetail: (nodeId: string, session: Session) => void;
  readonly clearHistory: (sessionId: string) => void;
}) {
  // Keep the source locked through the POST and the destination through branch navigation.
  // A user-selected replacement has its own submission gate and must stay editable.
  const owner = shallowRef<ReturnType<typeof options.current>>();
  const pending = computed(() => {
    const selected = options.current();
    return (
      owner.value !== undefined &&
      selected?.nodeId === owner.value.nodeId &&
      selected.session.workspaceId === owner.value.session.workspaceId &&
      selected.session.id === owner.value.session.id
    );
  });

  function isCurrent(nodeId: string, session: Session, revision: number): boolean {
    const selected = options.current();
    return (
      options.currentRevision() === revision &&
      selected?.nodeId === nodeId &&
      selected.session.id === session.id &&
      selected.session.workspaceId === session.workspaceId
    );
  }

  async function rewind(
    turn: ConversationTurn,
    item: ConversationItem
  ): Promise<SessionHistoryMutationResult> {
    const source = options.current();
    const target = conversationRewindTarget(turn, item);
    if (
      source === undefined ||
      owner.value !== undefined ||
      !options.canRewind() ||
      target === undefined
    )
      return { status: 'SKIPPED' };
    let revision = options.currentRevision();
    const before = target.position === 'before';
    const body = {
      nodeId: source.nodeId,
      turnId: turn.turnId ?? turn.id,
      position: before ? 'BEFORE' : 'AFTER',
      boundary: target.boundary
    };
    if (
      !(await options.confirmRewind(target.position)) ||
      !options.canRewind() ||
      !isCurrent(source.nodeId, source.session, revision)
    )
      return { status: 'SKIPPED' };
    const release = options.beginSubmission('session:' + source.session.id);
    if (release === undefined) return { status: 'SKIPPED' };
    const previousDraft = options.draft.read();
    const restoredText = before ? conversationItemText(item.kind, item.payload) : '';
    let session: Session | undefined;
    owner.value = source;
    try {
      const response = await options.request<{ session: Session }>(
        '/api/agent-sessions/' + options.sessionPathId(source.session.id) + '/rewind',
        { method: 'POST', body: JSON.stringify(body) }
      );
      session = response.session;
      if (!isCurrent(source.nodeId, source.session, revision)) return { status: 'STALE', session };
      options.replaceSession(session.id, session);
      const aside =
        source.session.activity === 'RUNNING'
          ? options.openBranchAside?.(session, restoredText)
          : undefined;
      if (aside) return { status: await aside, session };
      owner.value = { nodeId: source.nodeId, session };
      const opening = options.openSession(session.id);
      revision = options.currentRevision();
      await opening;
      if (!isCurrent(source.nodeId, session, revision)) return { status: 'STALE', session };
      options.draft.fill(restoredText);
      return { status: 'APPLIED', session };
    } catch (error) {
      if (session !== undefined && isCurrent(source.nodeId, session, revision)) {
        try {
          owner.value = source;
          const opening = options.openSession(source.session.id, { skipSaveCurrent: true });
          revision = options.currentRevision();
          await opening;
        } catch {
          // The branch remains committed; recovery must never repeat the POST.
        }
        if (isCurrent(source.nodeId, source.session, revision))
          options.draft.restore(previousDraft);
      }
      return {
        status: 'FAILED',
        phase: session === undefined ? 'REQUEST' : 'APPLY',
        error,
        ...(session === undefined ? {} : { session })
      };
    } finally {
      owner.value = undefined;
      release();
    }
  }

  async function rollback(
    turn: ConversationTurn,
    item: ConversationItem
  ): Promise<SessionHistoryMutationResult> {
    const source = options.current();
    const boundary = conversationRollbackBoundary(turn);
    if (
      source === undefined ||
      owner.value !== undefined ||
      !options.canRollback() ||
      boundary === undefined ||
      item.kind !== 'user_message' ||
      item.status !== 'COMPLETED' ||
      !['SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED', 'LOST'].includes(turn.status)
    )
      return { status: 'SKIPPED' };
    let revision = options.currentRevision();
    const restoredText = options.draft.isEmpty()
      ? composerMessagePresentation(item.payload).text
      : '';
    const body = {
      nodeId: source.nodeId,
      turnId: turn.turnId ?? turn.id,
      itemId: item.id,
      boundary
    };
    if (
      !(await options.confirmRollback()) ||
      !options.canRollback() ||
      !isCurrent(source.nodeId, source.session, revision)
    )
      return { status: 'SKIPPED' };
    const release = options.beginSubmission('session:' + source.session.id);
    if (release === undefined) return { status: 'SKIPPED' };
    let session: Session | undefined;
    owner.value = source;
    try {
      const response = await options.request<{ session: Session }>(
        '/api/agent-sessions/' + options.sessionPathId(source.session.id) + '/rollback',
        { method: 'POST', body: JSON.stringify(body) }
      );
      session = response.session;
      // A committed rollback invalidates its source even when selection moved during the POST.
      options.invalidateDetail(source.nodeId, source.session);
      if (!isCurrent(source.nodeId, source.session, revision)) return { status: 'STALE', session };
      options.replaceSession(source.session.id, session);
      options.clearHistory(source.session.id);
      const opening = options.openSession(source.session.id, {
        preserveMobileWorkspaceSurface: true,
        deferInitialScroll: true,
        skipSaveCurrent: true
      });
      revision = options.currentRevision();
      await opening;
      if (!isCurrent(source.nodeId, source.session, revision)) return { status: 'STALE', session };
      // Only the initiating pane can restore text. Watch resets never write to a draft.
      if (restoredText && options.draft.isEmpty()) options.draft.fill(restoredText);
      return { status: 'APPLIED', session };
    } catch (error) {
      return {
        status: 'FAILED',
        phase: session === undefined ? 'REQUEST' : 'APPLY',
        error,
        ...(session === undefined ? {} : { session })
      };
    } finally {
      owner.value = undefined;
      release();
    }
  }

  return { pending, rewind, rollback };
}
