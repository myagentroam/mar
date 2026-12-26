import { createWorkbenchMessageReceiptProjection } from '../../../src/service/workbench-message-receipt-projection.js';
import { workspaceTargetRef } from './workspace-fixture.js';
import { vi } from 'vitest';
import { computed, ref, shallowRef } from 'vue';
import { createRunService } from '../../../src/service/run-service.js';
import type { ComposerAttachment, Session, Workspace } from '../../../src/model/workbench.js';
import {
  createWorkbenchSessionMessageService,
  type MessageSubmissionSource
} from '../../../src/service/workbench-session-message-service.js';
import {
  createWorkbenchSubmissionService,
  createWorkbenchSubmissionOwner
} from '../../../src/service/workbench-submission-service.js';
import { temporarySessionTitle } from '../../../src/util/session-presentation.js';

vi.mock('../../../src/service/message-box-service.js', () => ({
  MarMessageBox: { confirm: vi.fn() }
}));

export const session: Session = {
  id: 'session-1',
  workspaceId: 'workspace-from-session',
  runner: 'codex'
};

export const workspace: Workspace = {
  id: 'workspace-from-list',
  path: '/workspace',
  kind: 'DIRECTORY'
};

export function pendingRequestHarness(
  input: {
    draft?: boolean;
    existingSession?: Session;
    busy?: boolean;
    attachmentsPending?: boolean;
    captureAcceptedAction?: () => () => void;
    migrateSessionCache?: Parameters<
      typeof createWorkbenchMessageReceiptProjection
    >[0]['migrateSessionCache'];
    cacheRun?: Parameters<
      typeof createWorkbenchMessageReceiptProjection
    >[0]['cacheAcknowledgedRun'];
    captureDraft?: () => {
      input: { value: string };
      skillTokens: {
        value: readonly import('../../../src/model/workbench.js').ComposerSkillToken[];
      };
      persist: () => void;
      createdSession?: (session: Session) => void;
    };
  } = {}
) {
  let resolveRequest!: (value: unknown) => void;
  let rejectRequest!: (reason: unknown) => void;
  const requestPending = new Promise((resolve, reject) => {
    resolveRequest = resolve;
    rejectRequest = reject;
  });
  const initialSession = input.draft ? undefined : (input.existingSession ?? session);
  const draftSession = { ...session, id: 'draft:session-1' };
  const appendUserMessage = vi.fn();
  const appendActiveRun = vi.fn();
  const appendQueueItem = vi.fn();
  const acceptConversationTurn = vi.fn();
  const removeUserMessage = vi.fn();
  const removeActiveRun = vi.fn();
  const removeQueueItem = vi.fn();
  const consumeAttachments = vi.fn((submitted: readonly ComposerAttachment[]) => {
    attachments.value = attachments.value.filter((attachment) => !submitted.includes(attachment));
  });
  const releaseAttachments = vi.fn();
  const retainAttachments = vi.fn(() => releaseAttachments);
  const following = ref(true);
  const scrollToLatest = vi.fn();
  const scrollToLatestAfterLayout = vi.fn(async () => undefined);
  const beginSessionWatch = vi.fn();
  const openRun = vi.fn();
  const selectedCommand = {
    value: undefined as import('../../../src/model/workbench.js').RunnerCommand | undefined
  };
  const executeCommand = vi.fn(async () => ({}));
  const commandAvailable = vi.fn(() => true);
  const submissionAvailable = vi.fn((_source: MessageSubmissionSource) => true);
  const stageDraftCommand = vi.fn();
  const commandPickerOpen = { value: false };
  const cacheRun = vi.fn(input.cacheRun);
  const fastEnabled = { value: false };
  const request = vi.fn((path: string, init?: RequestInit) => {
    void path;
    void init;
    return requestPending;
  });
  const inputValue = { value: 'Immediate Message' };
  const skillTokens = {
    value: [] as import('../../../src/model/workbench.js').ComposerSkillToken[]
  };
  const selectedSessionId = ref(initialSession?.id);
  const selectedNodeId = { value: 'node-1' };
  const selectedWorkspaceId = { value: workspace.id };
  const sessions = shallowRef<Session[]>(initialSession === undefined ? [] : [initialSession]);
  const draftOpen = { value: input.draft === true };
  const attachments = { value: [] as ComposerAttachment[] };
  const replaceSession = vi.fn((previousId: string, next: Session) => {
    const wasSelected = selectedSessionId.value === previousId;
    sessions.value = sessions.value
      .filter((candidate) => candidate.id !== previousId && candidate.id !== next.id)
      .concat(next);
    if (wasSelected) selectedSessionId.value = next.id;
  });
  const runState = createRunService(selectedSessionId);
  if (input.busy) runState.replaceRuns([{ ...acceptedResult.run, status: 'RUNNING' }]);
  const runs = runState.runs;
  const submission = createWorkbenchSubmissionService();
  const submissionOwner = createWorkbenchSubmissionOwner();
  const notice = vi.fn();
  const recordComposerSend = vi.fn();
  const workspaceTarget = workspaceTargetRef(selectedNodeId, selectedWorkspaceId);
  const selectedSession = computed(() =>
    sessions.value.find((candidate) => candidate.id === selectedSessionId.value)
  );
  const service = createWorkbenchSessionMessageService({
    workspaceTarget,
    selectedSessionId,
    selectedWorkspace: { value: workspace },
    selectedSession,
    selectedRunId: { value: undefined },
    sessions,
    removeSessionExact: (target: Session) => {
      sessions.value = sessions.value.filter((candidate) => candidate !== target);
    },
    attachments,
    attachmentsPending: { value: input.attachmentsPending === true },
    composerOpen: { value: true },
    draftOpen,
    draft: {
      restore: () => {
        draftOpen.value = true;
        selectedSessionId.value = undefined;
      },
      create: async (title: string) => {
        draftSession.runnerTitle = title;
        draftOpen.value = false;
        selectedSessionId.value = draftSession.id;
        sessions.value = [draftSession];
        return draftSession;
      }
    },
    selectedCommand,
    commandAvailable,
    submissionAvailable,
    captureComposerSend: () => recordComposerSend,
    commandPickerOpen,
    deferredCommands: { value: [] },
    fastEnabled,
    captureDraft: () => {
      const target = workspaceTarget.value!;
      const id = selectedSessionId.value;
      return {
        ...(input.captureDraft?.() ?? { input: inputValue, skillTokens, persist: () => {} }),
        submissionSlot: submissionOwner.forTarget(
          id === undefined || id.startsWith('draft:')
            ? { ...target, kind: 'workspace' }
            : { ...target, kind: 'session', sessionId: id }
        )
      };
    },
    activeRun: { value: undefined },
    loading: { value: false },
    notice,
    request,
    stageDraftCommand,
    executeCommand,
    sessionPathId: (value: string) => value,
    temporaryTitle: temporarySessionTitle,
    sessionTitle: () => 'Session',
    appendUserMessage,
    removeUserMessage,
    bindUserTurn: vi.fn(),
    appendActiveRun,
    removeActiveRun,
    appendQueueItem,
    replaceQueueItem: vi.fn(),
    removeQueueItem,
    consumeAttachments,
    retainAttachments,
    markSessionActive: vi.fn(),
    forgetSessionActivity: vi.fn(),
    acceptMessage: createWorkbenchMessageReceiptProjection({
      workspaceTarget,
      selectedSessionId,
      selectedSession,
      sessions,
      replaceSession,
      runProjection: runState,
      migrateSessionCache: input.migrateSessionCache ?? (() => false),
      openRun,
      cacheAcknowledgedRun: cacheRun,
      beginSessionWatch,
      following,
      scrollToLatestAfterLayout
    }),
    captureAcceptedAction: input.captureAcceptedAction,
    acceptConversationTurn,
    scrollToLatest,
    rollbackCached: vi.fn(),
    errorMessage: String,
    beginSubmission: submission.begin
  } as never);
  return {
    service,
    recordComposerSend,
    runs,
    replaceRuns: runState.replaceRuns,
    settleSessionRuns: runState.settleSessionRuns,
    submission,
    notice,
    resolveRequest,
    rejectRequest,
    appendUserMessage,
    appendActiveRun,
    appendQueueItem,
    acceptConversationTurn,
    removeUserMessage,
    removeActiveRun,
    removeQueueItem,
    consumeAttachments,
    retainAttachments,
    releaseAttachments,
    request,
    inputValue,
    selectedWorkspaceId,
    selectedSessionId,
    draftOpen,
    selectedNodeId,
    attachments,
    skillTokens,
    selectedCommand,
    commandPickerOpen,
    cacheRun,
    stageDraftCommand,
    fastEnabled,
    executeCommand,
    beginSessionWatch,
    commandAvailable,
    openRun,
    submissionAvailable,
    sessions,
    following,
    scrollToLatest,
    scrollToLatestAfterLayout
  };
}

export const acceptedResult = {
  session,
  run: {
    id: 'run-1',
    sessionId: session.id,
    workspaceId: session.workspaceId,
    status: 'RUNNING',
    recoveryState: 'ACTIVE',
    clientMessageId: 'server-id'
  },
  delivery: 'STARTED'
};
