import { createWorkbenchMessageReceiptProjection } from '../../src/service/workbench-message-receipt-projection.js';
import { createWorkspaceViewCacheService } from '../../src/service/workspace-view-cache-service.js';
import { MarMessageBox } from '../../src/service/message-box-service.js';
import {
  parseComposerTags,
  composerVisibleText,
  type ComposerReference
} from '@myagentroam/protocol';
import { workspaceTargetRef } from './support/workspace-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import { computed, ref, shallowRef, watch } from 'vue';
import { createRunService } from '../../src/service/run-service.js';
import type { ComposerAttachment, Session, Workspace } from '../../src/model/workbench.js';
import {
  createWorkbenchSessionMessageService,
  type MessageSubmissionSource,
  resolveSessionWorkspaceId
} from '../../src/service/workbench-session-message-service.js';
import { replaceSessionIdentity } from '../../src/service/workbench-session-identity.js';
import {
  createWorkbenchSubmissionService,
  createWorkbenchSubmissionOwner,
  sessionSubmissionContext
} from '../../src/service/workbench-submission-service.js';
import { ApiError, apiErrorFromResponse } from '../../src/util/api-error.js';
import { createRunnerInteractionService } from '../../src/service/runner-interaction-service.js';
import { createWorkspaceSessionService } from '../../src/service/workspace-session-service.js';
import { createWorkspaceSessionPagingService } from '../../src/service/workspace-session-paging-service.js';
import { i18n, translate } from '../../src/service/locale-preference-service.js';
import { temporarySessionTitle } from '../../src/util/session-presentation.js';
import { createSessionDraftService } from '../../src/service/session-draft-service.js';

vi.mock('../../src/service/message-box-service.js', () => ({
  MarMessageBox: { confirm: vi.fn() }
}));

const session: Session = {
  id: 'session-1',
  workspaceId: 'workspace-from-session',
  runner: 'codex'
};

const workspace: Workspace = {
  id: 'workspace-from-list',
  path: '/workspace',
  kind: 'DIRECTORY'
};

describe('Session identity handoff', () => {
  it('does not bring the source Run and write permissions back onto an observed destination', () => {
    const source: Session = {
      ...session,
      activity: 'RUNNING',
      control: { level: 'MANAGED', capabilities: ['turn.start'] }
    };
    const destination: Session = {
      ...session,
      id: 'destination',
      activity: 'IDLE',
      control: { level: 'MANAGED', capabilities: ['history.read'] }
    };
    const selectedSessionId = ref<string | undefined>(source.id);
    const setSelectedSessionId = (id: string | undefined) => (selectedSessionId.value = id);
    const discovery = createWorkspaceSessionService({
      runs: ref([{ ...acceptedResult.run, status: 'RUNNING', sessionId: source.id }]),
      workspaceTarget: workspaceTargetRef(ref('node-1')),
      selectedSessionId,
      setSelectedSessionId,
      paging: createWorkspaceSessionPagingService(10),
      pageSize: 10,
      tabId: (nodeId, workspaceId) => `${nodeId}:${workspaceId}`,
      request: vi.fn() as never,
      notice: vi.fn(),
      errorMessage: String
    });
    discovery.projection.replaceAll([source, destination]);
    replaceSessionIdentity(
      {
        sessions: discovery.projection.sessions,
        selectedSessionId,
        setSelectedSessionId,
        removeSessionExact: discovery.projection.removeExact,
        currentSelectionRevision: () => 0,
        preserveRunning: discovery.preserveRunning,
        mergeSessions: discovery.merge,
        transferSubmission: () => undefined
      },
      source.id,
      destination
    );
    expect(selectedSessionId.value).toBe(destination.id);
    expect(discovery.projection.sessions.value).toEqual([destination]);
  });

  it('moves an unselected session admission to its replacement identity', () => {
    const old = { ...session, id: 'old' };
    const next = { ...session, id: 'next' };
    const sessions = ref<Session[]>([old]);
    const selectedSessionId = ref<string | undefined>('other');
    const submissions = createWorkbenchSubmissionOwner();
    const oldSlot = {},
      nextSlot = {};
    const finish = submissions.bind(() => oldSlot).begin('session:old')!;
    replaceSessionIdentity(
      {
        sessions,
        selectedSessionId,
        setSelectedSessionId: (id) => {
          selectedSessionId.value = id;
        },
        removeSessionExact: (item) => {
          sessions.value = sessions.value.filter((value) => value !== item);
        },
        currentSelectionRevision: () => 0,
        preserveRunning: (_current, value) => value,
        mergeSessions: (values) => {
          sessions.value = [...sessions.value, ...values];
        },
        transferSubmission: (previousId, nextId) =>
          submissions.transfer(oldSlot, nextSlot, previousId, nextId)
      },
      old.id,
      next
    );
    const replacement = submissions.bind(() => nextSlot);
    expect(selectedSessionId.value).toBe('other');
    expect(replacement.pending.value).toBe(true);
    expect(replacement.context.value).toBe('session:next');
    expect(replacement.begin('session:next')).toBeUndefined();
    expect(finish()).toBe(true);
  });
  it('does not restore an old selection when a synchronous list observer selects another session', () => {
    const draft: Session = { ...session, id: 'draft:one' };
    const saved: Session = { ...session, id: 'saved' };
    const sessions = ref<Session[]>([draft]);
    const selectedSessionId = ref<string | undefined>(draft.id);
    const submission = createWorkbenchSubmissionService();
    const finish = submission.begin(sessionSubmissionContext(draft.id))!;
    const stop = watch(
      sessions,
      () => {
        selectedSessionId.value = 'other';
      },
      { flush: 'sync' }
    );
    try {
      replaceSessionIdentity(
        {
          sessions,
          selectedSessionId,
          setSelectedSessionId: (id) => {
            selectedSessionId.value = id;
          },
          removeSessionExact: (item) => {
            sessions.value = sessions.value.filter((value) => value !== item);
          },
          currentSelectionRevision: () => 0,
          preserveRunning: (_current, next) => next,
          mergeSessions: (values) => {
            sessions.value = [...sessions.value, ...values];
          },
          transferSubmission: submission.transferSession
        },
        draft.id,
        saved
      );
      expect(selectedSessionId.value).toBe('other');
      expect(submission.context.value).toBe(sessionSubmissionContext(saved.id));
    } finally {
      stop();
      finish();
    }
  });

  it('does not promote a stale identity after a synchronous A to B to A selection', () => {
    const draft: Session = { ...session, id: 'draft:one' };
    const saved: Session = { ...session, id: 'saved' };
    const sessions = ref<Session[]>([draft]);
    const selectedSessionId = ref<string | undefined>(draft.id);
    const submission = createWorkbenchSubmissionService();
    const finish = submission.begin(sessionSubmissionContext(draft.id))!;
    let revision = 0;
    let switched = false;
    const stop = watch(
      sessions,
      () => {
        if (switched) return;
        switched = true;
        selectedSessionId.value = 'other';
        revision += 1;
        selectedSessionId.value = draft.id;
        revision += 1;
      },
      { flush: 'sync' }
    );
    try {
      replaceSessionIdentity(
        {
          sessions,
          selectedSessionId,
          setSelectedSessionId: (id) => {
            selectedSessionId.value = id;
          },
          removeSessionExact: (item) => {
            sessions.value = sessions.value.filter((value) => value !== item);
          },
          currentSelectionRevision: () => revision,
          preserveRunning: (_current, next) => next,
          mergeSessions: (values) => {
            sessions.value = [...sessions.value, ...values];
          },
          transferSubmission: submission.transferSession
        },
        draft.id,
        saved
      );
      expect(selectedSessionId.value).toBe(draft.id);
      expect(submission.context.value).toBe(sessionSubmissionContext(saved.id));
      expect(sessions.value.some((candidate) => candidate.id === draft.id)).toBe(true);
    } finally {
      stop();
      finish();
    }
  });

  it('does not remove a new same-ID session installed during identity handoff', () => {
    const draft: Session = { ...session, id: 'draft:one' };
    const reopened: Session = { ...draft, runnerTitle: 'reopened' };
    const saved: Session = { ...session, id: 'saved' };
    const sessions = ref<Session[]>([draft]);
    const selectedSessionId = ref<string | undefined>(draft.id);
    let revision = 0;
    replaceSessionIdentity(
      {
        sessions,
        selectedSessionId,
        setSelectedSessionId: (id) => {
          selectedSessionId.value = id;
        },
        removeSessionExact: (item) => {
          sessions.value = sessions.value.filter((value) => value !== item);
        },
        currentSelectionRevision: () => revision,
        preserveRunning: (_current, next) => next,
        mergeSessions: (values) => {
          revision += 1;
          sessions.value = [reopened, ...values];
        },
        transferSubmission: vi.fn()
      },
      draft.id,
      saved
    );
    expect(sessions.value).toContainEqual(reopened);
  });

  it('transfers submission when session discovery synchronously migrates the same native identity', () => {
    const draft = { ...session, id: 'draft:one', externalSessionId: 'native-one' };
    const saved = { ...session, id: 'saved', externalSessionId: 'native-one' };
    const selectedSessionId = ref<string | undefined>(draft.id);
    const discovery = createWorkspaceSessionService({
      runs: ref([]),
      selectedSessionId,
      setSelectedSessionId: (id) => {
        selectedSessionId.value = id;
      },
      workspaceTarget: workspaceTargetRef(ref('node-1')),
      paging: createWorkspaceSessionPagingService(30),
      pageSize: 30,
      tabId: (nodeId, workspaceId) => `${nodeId}:${workspaceId}`,
      request: vi.fn(),
      notice: vi.fn(),
      errorMessage: String
    });
    discovery.projection.replaceAll([draft]);
    const sessions = discovery.projection.sessions;
    const submission = createWorkbenchSubmissionService();
    const finish = submission.begin(sessionSubmissionContext(draft.id))!;
    try {
      replaceSessionIdentity(
        {
          sessions,
          selectedSessionId,
          setSelectedSessionId: (id) => {
            selectedSessionId.value = id;
          },
          removeSessionExact: discovery.projection.removeExact,
          currentSelectionRevision: () => 0,
          preserveRunning: discovery.preserveRunning,
          mergeSessions: discovery.merge,
          transferSubmission: submission.transferSession
        },
        draft.id,
        saved
      );
      expect(selectedSessionId.value).toBe(saved.id);
      expect(submission.context.value).toBe(sessionSubmissionContext(saved.id));
    } finally {
      finish();
    }
  });
  it.each([true, false])(
    'preserves the submission owner when the replaced session is selected: %s',
    (selected) => {
      const draft: Session = { ...session, id: 'draft:one' };
      const saved: Session = { ...session, id: 'saved' };
      const selectedSessionId = ref<string | undefined>(selected ? draft.id : 'other');
      const discovery = createWorkspaceSessionService({
        runs: ref([]),
        workspaceTarget: workspaceTargetRef(ref('node-1')),
        selectedSessionId,
        setSelectedSessionId: (id) => {
          selectedSessionId.value = id;
        },
        paging: createWorkspaceSessionPagingService(10),
        pageSize: 10,
        tabId: (nodeId, workspaceId) => `${nodeId}:${workspaceId}`,
        request: vi.fn() as never,
        notice: vi.fn(),
        errorMessage: String
      });
      discovery.projection.replaceAll([draft]);
      const sessions = discovery.projection.sessions;
      const submission = createWorkbenchSubmissionService();
      const finish = submission.begin(sessionSubmissionContext(draft.id))!;
      replaceSessionIdentity(
        {
          sessions,
          selectedSessionId,
          setSelectedSessionId: (id) => {
            selectedSessionId.value = id;
          },
          removeSessionExact: discovery.projection.removeExact,
          currentSelectionRevision: () => 0,
          preserveRunning: discovery.preserveRunning,
          mergeSessions: discovery.merge,
          transferSubmission: submission.transferSession
        },
        draft.id,
        saved
      );
      expect(sessions.value.map((value) => value.id)).toEqual(['saved']);
      expect(selectedSessionId.value).toBe(selected ? 'saved' : 'other');
      expect(submission.context.value).toBe(sessionSubmissionContext('saved'));
      expect(finish()).toBe(true);
    }
  );
});

describe('Composer command dismissal', () => {
  it.each([
    ['/plan', 'success'],
    ['/goal', 'success'],
    ['/goal --clear', 'success'],
    ['/plan', 'failure'],
    ['/goal', 'blocked'],
    ['/plan', 'invalid-skill'],
    ['/goal', 'draft']
  ])('preserves the draft when closing %s (%s)', async (closeInput, outcome) => {
    const harness = pendingRequestHarness();
    if (outcome === 'failure') harness.executeCommand.mockRejectedValueOnce(new Error('offline'));
    if (outcome === 'blocked') harness.submissionAvailable.mockReturnValue(false);
    if (outcome === 'invalid-skill') {
      harness.skillTokens.value = [
        {
          name: 'missing',
          source: 'WORKSPACE',
          skillFilePath: '/workspace/.agents/skills/missing/SKILL.md',
          available: false
        }
      ];
    }
    const originalSkillTokens = harness.skillTokens.value;
    const command = {
      id: closeInput.split(' ')[0]!.slice(1),
      runner: 'codex' as const,
      label: closeInput,
      description: '',
      inputHint: '',
      source: 'CODEX_APP_SERVER' as const,
      interaction: 'TOGGLE' as const,
      available: true,
      reasonCode: null
    };
    const interaction = createRunnerInteractionService({
      input: harness.inputValue,
      draftSessionOpen: { value: outcome === 'draft' },
      selectedSession: { value: session },
      profile: {
        value: {
          runner: 'codex',
          commands: [command],
          models: [],
          accessOptions: [],
          capabilities: []
        }
      }
    } as unknown as Parameters<typeof createRunnerInteractionService>[0]);
    if (outcome === 'draft') interaction.stageDraftCommand(command, closeInput);
    let sending: Promise<void> | undefined;
    interaction.closeCommandState(
      {
        commandId: command.id,
        active: true,
        label: closeInput,
        detail: null,
        closable: true,
        closeInput
      },
      (selected, input) => {
        sending = harness.service.send(undefined, true, undefined, { command: selected, input });
      }
    );
    expect(harness.inputValue.value).toBe('Immediate Message');
    await sending;
    if (outcome === 'blocked' || outcome === 'draft') {
      expect(harness.executeCommand).not.toHaveBeenCalled();
    } else {
      expect(harness.executeCommand).toHaveBeenCalledWith(session, command, closeInput);
    }
    expect(interaction.selectedCommand.value).toBeUndefined();
    expect(harness.selectedCommand.value).toBeUndefined();
    expect(interaction.deferredDraftCommands.value).toEqual([]);
    expect(harness.inputValue.value).toBe('Immediate Message');
    expect(harness.consumeAttachments).not.toHaveBeenCalled();
    expect(harness.skillTokens.value).toBe(originalSkillTokens);
  });
});

describe('Workbench session message workspace resolution', () => {
  it('Uses the workspaceId carried by the session when the Workspace list has not been restored', () => {
    expect(resolveSessionWorkspaceId(undefined, session)).toBe('workspace-from-session');
  });

  it('Uses the currently selected workspace when the Workspace list has been restored', () => {
    expect(resolveSessionWorkspaceId(workspace, session)).toBe('workspace-from-list');
  });
});

function pendingRequestHarness(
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
      skillTokens: { value: readonly import('../../src/model/workbench.js').ComposerSkillToken[] };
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
    value: undefined as import('../../src/model/workbench.js').RunnerCommand | undefined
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
    value: [] as import('../../src/model/workbench.js').ComposerSkillToken[]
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

const acceptedResult = {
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

describe('Workbench Message Submission Status', () => {
  it('runs the accepted reading action only after a usable receipt, including a queued send', async () => {
    const acceptedAction = vi.fn();
    const captured = () => acceptedAction;
    const failed = pendingRequestHarness({ captureAcceptedAction: captured });
    const failure = failed.service.sendFromComposer();
    failed.rejectRequest(new ApiError('MESSAGE_INPUT_NOT_CONFIRMED', 'No receipt'));
    await failure;
    expect(acceptedAction).not.toHaveBeenCalled();

    const queued = pendingRequestHarness({ captureAcceptedAction: captured });
    const sending = queued.service.sendFromComposer();
    await vi.waitFor(() => expect(queued.request).toHaveBeenCalledOnce());
    expect(acceptedAction).not.toHaveBeenCalled();
    queued.resolveRequest({ session, queueItemId: 'queue', delivery: 'QUEUED_NEXT_TURN' });
    await sending;
    expect(acceptedAction).toHaveBeenCalledTimes(1);
  });
  it.each([false, true])(
    'does not replay a Run settled by Watch even if its Session snapshot did not change (switched: %s)',
    async (switched) => {
      const idle = { ...session, activity: 'IDLE' as const };
      const harness = pendingRequestHarness({ existingSession: idle });
      const sending = harness.service.sendFromComposer();
      // Run events can be observed before the Session changes. The same IDLE Session
      // can then settle the Run without replacing the Session object in discovery.
      harness.replaceRuns([acceptedResult.run]);
      expect(harness.settleSessionRuns(session.id)).toBe(true);
      if (switched) harness.selectedWorkspaceId.value = 'other-workspace';
      harness.resolveRequest({
        ...acceptedResult,
        session: { ...idle, activity: 'RUNNING' }
      });
      await sending;

      expect(harness.sessions.value).toEqual([idle]);
      expect(harness.runs.value).toEqual([]);
      expect(harness.openRun).not.toHaveBeenCalled();
      expect(harness.cacheRun).not.toHaveBeenCalled();
      expect(harness.inputValue.value).toBe('');
      expect(harness.notice).not.toHaveBeenCalled();
    }
  );

  it('does not publish running Session metadata from a receipt older than the terminal Watch Run', async () => {
    const idle = { ...session, activity: 'IDLE' as const };
    const harness = pendingRequestHarness({ existingSession: idle });
    const sending = harness.service.sendFromComposer();
    const completed = { ...acceptedResult.run, status: 'SUCCEEDED', version: 2 };
    harness.replaceRuns([completed]);
    harness.resolveRequest({
      ...acceptedResult,
      session: { ...idle, activity: 'RUNNING' },
      run: { ...acceptedResult.run, version: 1 }
    });
    await sending;

    expect(harness.sessions.value).toEqual([idle]);
    expect(harness.runs.value).toEqual([completed]);
    expect(harness.openRun).not.toHaveBeenCalled();
    expect(harness.inputValue.value).toBe('');
  });

  it('records the captured Composer body on acceptance under the authoritative session identity', async () => {
    const harness = pendingRequestHarness({ draft: true });
    harness.inputValue.value = '  First message\nwith formatting  ';
    harness.skillTokens.value = [
      {
        name: 'test-skill',
        source: 'WORKSPACE',
        skillFilePath: 'skills/test/SKILL.md',
        available: true
      }
    ];
    const sending = harness.service.sendFromComposer();
    await Promise.resolve();
    expect(harness.recordComposerSend).not.toHaveBeenCalled();
    const payload = JSON.parse(harness.request.mock.calls[0]![1]!.body as string);
    expect(parseComposerTags(payload.content)).toContainEqual(
      expect.objectContaining({ kind: 'mar_skills' })
    );
    harness.inputValue.value = 'new draft';
    harness.resolveRequest(acceptedResult);
    await sending;
    expect(harness.recordComposerSend).toHaveBeenCalledExactlyOnceWith(
      { nodeId: 'node-1', workspaceId: workspace.id, sessionId: session.id },
      payload.clientMessageId,
      '  First message\nwith formatting  '
    );
    expect(harness.inputValue.value).toBe('new draft');
  });

  it('does not record failed Composer submissions or successful non-Composer sends', async () => {
    const failed = pendingRequestHarness();
    const sending = failed.service.sendFromComposer();
    failed.rejectRequest(new Error('network failed'));
    await sending;
    expect(failed.recordComposerSend).not.toHaveBeenCalled();

    const internal = pendingRequestHarness();
    const continuation = internal.service.send();
    internal.resolveRequest(acceptedResult);
    await continuation;
    expect(internal.recordComposerSend).not.toHaveBeenCalled();
  });

  it('caches a late successful delivery without projecting it into another Workspace with the same Session id', async () => {
    const harness = pendingRequestHarness();
    const sending = harness.service.send();
    await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce());
    harness.selectedWorkspaceId.value = 'other-workspace';
    harness.resolveRequest(acceptedResult);
    await sending;
    expect(harness.openRun).not.toHaveBeenCalled();
    expect(harness.beginSessionWatch).not.toHaveBeenCalled();
    expect(harness.scrollToLatestAfterLayout).not.toHaveBeenCalled();
    expect(harness.runs.value).toEqual([]);
    expect(harness.cacheRun).toHaveBeenCalledWith(
      'node-1',
      session,
      expect.objectContaining({ id: 'run-1' })
    );
    expect(harness.submission.pending.value).toBe(false);
  });

  it.each([false, true])(
    'caches an acknowledged Run only if the background Session has not changed (%s)',
    async (updated) => {
      const cache = createWorkspaceViewCacheService((node, id) => `${node}:${id}`);
      const existingSession = { ...session, externalSessionId: 'native-session' };
      const harness = pendingRequestHarness({
        existingSession,
        cacheRun: cache.cacheAcknowledgedRun
      });
      const sending = harness.service.sendFromComposer();
      const observed = updated
        ? { ...existingSession, activity: 'IDLE' as const }
        : existingSession;
      cache.activate('node-1', session.workspaceId);
      cache.captureActive(
        {
          sessions: [observed],
          selectedSessionId: session.id,
          detail: {
            sessionId: session.id,
            runs: [],
            turns: [],
            nextCursor: null,
            contextUsage: undefined,
            lastAccessedAt: 1
          }
        },
        1
      );
      cache.deactivate();
      harness.selectedWorkspaceId.value = 'other-workspace';
      harness.resolveRequest(acceptedResult);
      await sending;

      expect(cache.detail('node-1', session.workspaceId, session.id)?.runs).toEqual(
        updated ? [] : [acceptedResult.run]
      );
      expect(harness.recordComposerSend).toHaveBeenCalledOnce();
    }
  );

  it.each([false, true])(
    'settles an accepted message without replaying stale Session or Run data (switched: %s)',
    async (switched) => {
      const harness = pendingRequestHarness();
      const sending = harness.service.sendFromComposer();
      expect(harness.request).toHaveBeenCalledOnce();
      const authoritative = {
        ...session,
        activity: 'IDLE' as const,
        control: { level: 'MANAGED', capabilities: ['history.read'] }
      };
      harness.sessions.value = [authoritative, { ...session, id: 'other-session' }];
      if (switched) harness.selectedSessionId.value = 'other-session';
      harness.inputValue.value = 'Newer draft';
      harness.resolveRequest(acceptedResult);
      await sending;

      expect(harness.sessions.value[0]).toBe(authoritative);
      expect(harness.selectedSessionId.value).toBe(switched ? 'other-session' : session.id);
      expect(harness.runs.value).toEqual([]);
      expect(harness.openRun).not.toHaveBeenCalled();
      expect(harness.cacheRun).not.toHaveBeenCalled();
      expect(harness.scrollToLatestAfterLayout).not.toHaveBeenCalled();
      expect(harness.consumeAttachments).toHaveBeenCalledOnce();
      expect(harness.recordComposerSend).toHaveBeenCalledOnce();
      expect(harness.inputValue.value).toBe('Newer draft');
      expect(harness.submission.pending.value).toBe(false);
    }
  );

  it('retires a pending clear even when the original session is immediately reselected', async () => {
    const { MarMessageBox } = await import('../../src/service/message-box-service.js');
    const harness = pendingRequestHarness();
    harness.selectedCommand.value = { id: 'clear', interaction: 'DESTRUCTIVE_ACTION' } as never;
    const sessionId = harness.selectedSessionId.value;
    vi.mocked(MarMessageBox.confirm).mockImplementationOnce(async () => {
      harness.selectedSessionId.value = 'other';
      harness.selectedSessionId.value = sessionId;
      return 'confirm' as Awaited<ReturnType<typeof MarMessageBox.confirm>>;
    });
    await harness.service.send();
    expect(harness.executeCommand).not.toHaveBeenCalled();
    expect(vi.mocked(MarMessageBox.confirm).mock.lastCall?.[2]?.signal?.aborted).toBe(true);
    expect(harness.submission.pending.value).toBe(false);
  });

  it('does not execute a destructive command after its confirmation crosses Workspaces', async () => {
    const { MarMessageBox } = await import('../../src/service/message-box-service.js');
    const harness = pendingRequestHarness();
    harness.selectedCommand.value = {
      id: 'clear',
      runner: 'mar-agent',
      label: '/clear',
      description: 'Clear',
      inputHint: '/clear',
      source: 'MAR_RUNTIME',
      interaction: 'DESTRUCTIVE_ACTION',
      available: true,
      reasonCode: null
    };
    let confirm!: () => void;
    vi.mocked(MarMessageBox.confirm).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          confirm = () => resolve('confirm' as Awaited<ReturnType<typeof MarMessageBox.confirm>>);
        })
    );
    const sending = harness.service.send(undefined, true);
    harness.selectedWorkspaceId.value = 'other-workspace';
    confirm();
    await sending;
    expect(harness.executeCommand).not.toHaveBeenCalled();
  });

  it.each([
    ['en-US', 2048, 768, 3, undefined, 'History pruned: 2 KiB → 768 B. Resources removed: 3.'],
    [
      'zh-CN',
      32332771,
      10667886,
      2314,
      undefined,
      '历史已裁剪：30.8 MiB → 10.2 MiB，已移除 2,314 项资源。'
    ],
    ['zh-CN', 0, 0, 0, 'below_threshold', '历史仅占 0 B，无需裁剪。'],
    [
      'en-US',
      33554432,
      33554432,
      0,
      'no_eligible_boundary',
      'No history can be safely pruned yet. History size: 32 MiB.'
    ],
    ['zh-CN', 33554432, 33554432, 0, undefined, '历史未裁剪，当前占用 32 MiB。']
  ] as const)(
    'confirms prune and reports readable sizes in %s for %i bytes (%#)',
    async (locale, previousBytes, retainedBytes, removedResourceCount, reason, expected) => {
      const originalLocale = i18n.global.locale.value;
      i18n.global.locale.value = locale;
      try {
        const { MarMessageBox } = await import('../../src/service/message-box-service.js');
        const harness = pendingRequestHarness();
        const command = {
          id: 'prune',
          runner: 'mar-agent' as const,
          label: '/prune',
          description: 'Prune old history',
          inputHint: '/prune',
          source: 'MAR_RUNTIME' as const,
          interaction: 'IMMEDIATE_ACTION' as const,
          available: true,
          reasonCode: null
        };
        harness.selectedCommand.value = command;
        vi.mocked(MarMessageBox.confirm).mockResolvedValueOnce(
          'confirm' as Awaited<ReturnType<typeof MarMessageBox.confirm>>
        );
        const pruned = previousBytes !== retainedBytes;
        harness.executeCommand.mockResolvedValueOnce({
          prune: {
            pruned,
            ...(reason ? { reason } : {}),
            previousBytes,
            retainedBytes,
            removedResourceCount
          }
        });

        await harness.service.send(undefined, true);

        expect(MarMessageBox.confirm).toHaveBeenLastCalledWith(
          expect.stringMatching(/20 MiB.*10 MiB.*(permanently remove older|永久移除)/iu),
          expect.stringMatching(/prune|裁剪/iu),
          expect.not.objectContaining({ type: expect.any(String) })
        );
        expect(harness.executeCommand).toHaveBeenCalledWith(session, command, '/prune');
        expect(harness.notice).toHaveBeenLastCalledWith(expected, pruned ? 'success' : 'info');
      } finally {
        i18n.global.locale.value = originalLocale;
      }
    }
  );

  it('does not clear a new Workspace command after an old command completes', async () => {
    const harness = pendingRequestHarness();
    const command = {
      id: 'test',
      runner: 'mar-agent' as const,
      label: '/test',
      description: 'Test',
      inputHint: '/test',
      source: 'MAR_RUNTIME' as const,
      interaction: 'IMMEDIATE_ACTION' as const,
      available: true,
      reasonCode: null
    };
    harness.selectedCommand.value = command;
    let complete!: () => void;
    harness.executeCommand.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = () => resolve({});
        })
    );
    const sending = harness.service.send();
    await vi.waitFor(() => expect(harness.executeCommand).toHaveBeenCalledOnce());
    harness.selectedWorkspaceId.value = 'other-workspace';
    harness.commandPickerOpen.value = true;
    complete();
    await sending;
    expect(harness.selectedCommand.value).toBe(command);
    expect(harness.commandPickerOpen.value).toBe(true);
  });
  it('settles only the submitted provisional identity after a failed start', async () => {
    const harness = pendingRequestHarness({ draft: true });
    const sending = harness.service.send();
    await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce());
    const other = { ...session, id: 'draft:other', workspaceId: 'another-workspace' };
    harness.sessions.value.push(other);
    harness.rejectRequest(new Error('failed'));
    await sending;
    expect(harness.sessions.value).toEqual([other]);
    expect(harness.draftOpen.value).toBe(true);
  });
  it('does not restore or remove another Workspace draft after a late failed start', async () => {
    const harness = pendingRequestHarness({ draft: true });
    const sending = harness.service.send();
    await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce());
    harness.selectedWorkspaceId.value = 'other-workspace';
    const other = { ...session, id: 'draft:other', workspaceId: 'other-workspace' };
    harness.sessions.value = [other];
    harness.rejectRequest(new Error('failed'));
    await sending;
    expect(harness.draftOpen.value).toBe(false);
    expect(harness.selectedSessionId.value).toBe('draft:session-1');
    expect(harness.sessions.value).toEqual([other]);
  });
  it('does not remove or deselect a later replacement with the same provisional identity', async () => {
    const harness = pendingRequestHarness({ draft: true });
    const sending = harness.service.send();
    await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce());
    const replacement = {
      id: 'draft:session-1',
      workspaceId: session.workspaceId,
      runner: 'codex' as const
    };
    harness.sessions.value = [replacement];
    harness.rejectRequest(new Error('failed'));
    await sending;
    expect(harness.sessions.value).toEqual([replacement]);
    expect(harness.selectedSessionId.value).toBe(replacement.id);
    expect(harness.draftOpen.value).toBe(false);
  });
  it.each(['SUCCEEDED', 'FAILED', 'INTERRUPTED'])(
    'accepts a terminal %s receipt without opening the old Run or restarting observation',
    async (status) => {
      const fixture = pendingRequestHarness();
      const active = { ...acceptedResult.run, id: 'newer-run', status: 'RUNNING' };
      fixture.replaceRuns([active as never]);
      const pending = fixture.service.send();
      fixture.resolveRequest({
        ...acceptedResult,
        run: { ...acceptedResult.run, status },
        idempotent: true
      });
      await pending;
      expect(fixture.inputValue.value).toBe('');
      expect(fixture.openRun).not.toHaveBeenCalled();
      expect(fixture.beginSessionWatch).not.toHaveBeenCalled();
      expect(fixture.appendUserMessage).not.toHaveBeenCalled();
      expect(fixture.runs.value.find((run) => run.id === active.id)).toEqual(active);
    }
  );
  it('does not send ordinary input during a pending session mutation, even after the submission gate expires', async () => {
    const harness = pendingRequestHarness();
    harness.submissionAvailable.mockReturnValue(false);
    await harness.service.send();
    await harness.service.sendFromComposer();
    expect(harness.request).not.toHaveBeenCalled();
    expect(harness.appendQueueItem).not.toHaveBeenCalled();
    expect(harness.submission.pending.value).toBe(false);
    expect(harness.inputValue.value).toBe('Immediate Message');
  });

  it.each([undefined, 'REPLACE_CURRENT'] as const)(
    'can admit only plain Composer input during a pending read, preserving the intent %s',
    async (intent) => {
      const harness = pendingRequestHarness({ busy: true });
      harness.submissionAvailable.mockImplementation((source) => source === 'composer-message');
      await harness.service.send(intent, true, 'Plan continuation');
      harness.selectedCommand.value = { id: 'compact', interaction: 'IMMEDIATE_ACTION' } as never;
      await harness.service.sendFromComposer(intent);
      expect(harness.executeCommand).not.toHaveBeenCalled();
      expect(harness.request).not.toHaveBeenCalled();

      harness.selectedCommand.value = undefined;
      const sending = harness.service.sendFromComposer(intent);
      expect(JSON.parse(String(harness.request.mock.calls[0]?.[1]?.body))).toMatchObject({
        deliveryIntent: intent ?? 'SEND'
      });
      harness.resolveRequest({ ...acceptedResult, delivery: 'QUEUED' });
      await sending;
    }
  );

  it('does not clear a same-ID session on another Node after confirmation', async () => {
    const { MarMessageBox } = await import('../../src/service/message-box-service.js');
    const harness = pendingRequestHarness();
    harness.selectedCommand.value = { id: 'clear', interaction: 'DESTRUCTIVE_ACTION' } as never;
    vi.mocked(MarMessageBox.confirm).mockImplementationOnce(async () => {
      harness.selectedNodeId.value = 'node-2';
      return 'confirm' as Awaited<ReturnType<typeof MarMessageBox.confirm>>;
    });
    await harness.service.send();
    expect(harness.executeCommand).not.toHaveBeenCalled();
    expect(harness.submission.pending.value).toBe(false);
  });

  it('preserves an unavailable selected command without issuing a request or acquiring the gate', async () => {
    const harness = pendingRequestHarness({ busy: true });
    harness.selectedCommand.value = { id: 'compact', interaction: 'IMMEDIATE_ACTION' } as never;
    harness.commandAvailable.mockReturnValue(false);
    await harness.service.send();
    expect(harness.request).not.toHaveBeenCalled();
    expect(harness.executeCommand).not.toHaveBeenCalled();
    expect(harness.submission.pending.value).toBe(false);
    expect(harness.inputValue.value).toBe('Immediate Message');
    expect(harness.selectedCommand.value).toEqual(expect.objectContaining({ id: 'compact' }));
  });

  it('Applies /fast directly for a new Codex session without staging it as message input', async () => {
    const harness = pendingRequestHarness({ draft: true });
    harness.inputValue.value = '';
    harness.selectedCommand.value = {
      id: 'fast',
      runner: 'codex',
      interaction: 'TOGGLE'
    } as never;

    const sending = harness.service.send(undefined, true);
    expect(harness.request).toHaveBeenCalledWith('/api/runner-commands', {
      method: 'POST',
      body: JSON.stringify({
        nodeId: 'node-1',
        runner: 'codex',
        commandId: 'fast',
        input: '/fast on'
      })
    });
    expect(harness.stageDraftCommand).not.toHaveBeenCalled();
    harness.resolveRequest({ enabled: true });
    await sending;
    expect(harness.fastEnabled.value).toBe(true);
    expect(harness.inputValue.value).toBe('');
    expect(harness.selectedCommand.value).toBeUndefined();
  });

  it('Does not apply a stale /fast response to another selected Node', async () => {
    const harness = pendingRequestHarness({ draft: true });
    harness.inputValue.value = '';
    harness.selectedCommand.value = {
      id: 'fast',
      runner: 'codex',
      interaction: 'TOGGLE'
    } as never;

    const sending = harness.service.send(undefined, true);
    harness.selectedNodeId.value = 'node-2';
    harness.resolveRequest({ enabled: true });
    await sending;
    expect(harness.fastEnabled.value).toBe(false);
  });

  it('Projects a new native session and starts its Watch without refreshing the session page', async () => {
    const draft = pendingRequestHarness({ draft: true });
    const sending = draft.service.send();
    draft.resolveRequest({
      ...acceptedResult,
      session: {
        ...session,
        id: 'native-created',
        workspaceId: workspace.id,
        runner: 'mar-agent',
        externalSessionId: 'native-created'
      },
      run: { ...acceptedResult.run, sessionId: 'native-created' }
    });
    await sending;
    expect(draft.request).toHaveBeenCalledTimes(1);
    expect(draft.selectedSessionId.value).toBe('native-created');
    expect(draft.sessions.value.map((session) => session.id)).toEqual(['native-created']);
    expect(draft.beginSessionWatch).toHaveBeenCalledExactlyOnceWith('native-created');

    const existing = pendingRequestHarness();
    const existingSend = existing.service.send();
    existing.resolveRequest(acceptedResult);
    await existingSend;
    expect(existing.request).toHaveBeenCalledTimes(1);
    expect(existing.beginSessionWatch).not.toHaveBeenCalled();
  });

  it.each([
    { draft: false, selection: 'source' },
    { draft: false, selection: 'destination' },
    { draft: true, selection: 'destination' },
    { draft: true, selection: 'different' }
  ])(
    'preserves the already projected destination when an identity-changing receipt arrives ($draft, $selection)',
    async ({ draft, selection }) => {
      const harness = pendingRequestHarness({ draft });
      const sending = harness.service.sendFromComposer();
      await Promise.resolve();
      expect(harness.request).toHaveBeenCalledOnce();
      const destination = {
        ...session,
        id: 'native-created',
        externalSessionId: 'native-created',
        activity: 'IDLE' as const,
        control: { level: 'MANAGED', capabilities: ['history.read'] }
      };
      const different = { ...session, id: 'different' };
      if (selection === 'destination') {
        harness.sessions.value = [destination];
        harness.selectedSessionId.value = destination.id;
      } else {
        harness.sessions.value = [...harness.sessions.value, destination];
        if (selection === 'different') {
          harness.sessions.value.push(different);
          harness.selectedSessionId.value = different.id;
        }
      }
      harness.resolveRequest({
        ...acceptedResult,
        session: { ...acceptedResult.session, id: destination.id, activity: 'RUNNING' },
        run: {
          ...acceptedResult.run,
          sessionId: destination.id,
          workspaceId: destination.workspaceId
        }
      });
      await sending;

      expect(harness.sessions.value).toHaveLength(selection === 'different' ? 2 : 1);
      expect(harness.sessions.value.find((item) => item.id === destination.id)).toBe(destination);
      expect(harness.selectedSessionId.value).toBe(
        selection === 'different' ? different.id : destination.id
      );
      expect(harness.runs.value).toEqual([]);
      expect(harness.openRun).not.toHaveBeenCalled();
      expect(harness.beginSessionWatch).toHaveBeenCalledTimes(
        draft && selection !== 'different' ? 1 : 0
      );
      expect(harness.recordComposerSend).toHaveBeenCalledOnce();
      expect(harness.inputValue.value).toBe('');
      expect(harness.submission.pending.value).toBe(false);
    }
  );

  it('Does not refresh the session page before a new session has a native identity', async () => {
    const harness = pendingRequestHarness({ draft: true });
    const sending = harness.service.send();
    harness.resolveRequest({
      ...acceptedResult,
      session: { ...session, id: 'bootstrap', workspaceId: workspace.id, externalSessionId: null },
      run: { ...acceptedResult.run, sessionId: 'bootstrap' }
    });
    await sending;
    expect(harness.request).toHaveBeenCalledTimes(1);
    expect(harness.beginSessionWatch).toHaveBeenCalledExactlyOnceWith('bootstrap');
  });

  it('Does not refresh a different Workspace when a new session finishes after switching away', async () => {
    const harness = pendingRequestHarness({ draft: true });
    const sending = harness.service.send();
    harness.selectedWorkspaceId.value = 'another-workspace';
    harness.resolveRequest({
      ...acceptedResult,
      session: {
        ...session,
        id: 'native-created',
        workspaceId: workspace.id,
        externalSessionId: 'native-created'
      },
      run: { ...acceptedResult.run, sessionId: 'native-created' }
    });
    await sending;
    expect(harness.request).toHaveBeenCalledTimes(1);
  });

  it('keeps the original node and attachments when draft creation yields across a workspace switch', async () => {
    const originalInput = ref('Immediate Message');
    const harness = pendingRequestHarness({
      draft: true,
      captureDraft: () => ({ input: originalInput, skillTokens: ref([]), persist: () => {} })
    });
    const sent: ComposerAttachment = {
      id: 'sent-file',
      nodeId: 'node-1',
      workspaceId: workspace.id,
      file: { name: 'image.png', size: 3, type: 'image/png' } as File,
      previewUrl: null,
      receivedBytes: 3,
      status: 'COMPLETED'
    };
    harness.attachments.value = [sent];
    const sending = harness.service.send();
    harness.selectedNodeId.value = 'node-2';
    harness.selectedWorkspaceId.value = 'workspace-2';
    harness.attachments.value = [];
    harness.resolveRequest(acceptedResult);
    await sending;
    expect(JSON.parse(String(harness.request.mock.calls[0]?.[1]?.body))).toMatchObject({
      nodeId: 'node-1',
      workspaceId: workspace.id,
      attachmentIds: ['sent-file']
    });
    expect(harness.inputValue.value).toBe('Immediate Message');
    expect(originalInput.value).toBe('');
  });

  it('Keeps the same submission context when a new session moves from a generic to a specific draft ID', () => {
    expect(sessionSubmissionContext(undefined)).toBe('session:draft');
    expect(sessionSubmissionContext('draft:session-1')).toBe('session:draft');
    expect(sessionSubmissionContext('session-1')).toBe('session:session-1');
  });

  it('Releases the shared Composer submission lock after eight seconds', async () => {
    vi.useFakeTimers();
    try {
      const submission = createWorkbenchSubmissionService();
      const finish = submission.begin();
      expect(finish).toBeTypeOf('function');
      expect(submission.pending.value).toBe(true);
      expect(submission.begin()).toBeUndefined();

      await vi.advanceTimersByTimeAsync(8_000);
      expect(submission.pending.value).toBe(false);
      expect(submission.begin()).toBeTypeOf('function');
      expect(finish?.()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Records the session context that starts submission and clears it when finished', () => {
    const submission = createWorkbenchSubmissionService();
    const finish = submission.begin('session:session-1');

    expect(submission.context.value).toBe('session:session-1');
    expect(finish?.()).toBe(true);
    expect(submission.context.value).toBeUndefined();
  });

  it('requires confirmation before submitting a destructive Runner command', async () => {
    const { MarMessageBox } = await import('../../src/service/message-box-service.js');
    const harness = pendingRequestHarness();
    harness.selectedCommand.value = {
      id: 'clear',
      runner: 'mar-agent',
      label: '/clear',
      description: 'Clear the session.',
      inputHint: '/clear',
      source: 'MAR_RUNTIME',
      interaction: 'DESTRUCTIVE_ACTION',
      available: true,
      reasonCode: null
    };
    vi.mocked(MarMessageBox.confirm).mockRejectedValueOnce('cancel');

    await harness.service.send(undefined, true);

    expect(harness.executeCommand).not.toHaveBeenCalled();
    expect(harness.inputValue.value).toBe('Immediate Message');
    expect(harness.submission.pending.value).toBe(false);
  });

  it('submits a destructive Runner command only after confirmation', async () => {
    const { MarMessageBox } = await import('../../src/service/message-box-service.js');
    const harness = pendingRequestHarness();
    harness.selectedCommand.value = {
      id: 'clear',
      runner: 'mar-agent',
      label: '/clear',
      description: 'Clear the session.',
      inputHint: '/clear',
      source: 'MAR_RUNTIME',
      interaction: 'DESTRUCTIVE_ACTION',
      available: true,
      reasonCode: null
    };
    vi.mocked(MarMessageBox.confirm).mockResolvedValueOnce(
      'confirm' as Awaited<ReturnType<typeof MarMessageBox.confirm>>
    );

    await harness.service.send(undefined, true);

    expect(harness.executeCommand).toHaveBeenCalledWith(
      expect.objectContaining({ id: session.id }),
      expect.objectContaining({ id: 'clear' }),
      '/clear'
    );
  });

  it('Keeps the draft and shows only the sending state for an existing session while HTTP is pending', async () => {
    const harness = pendingRequestHarness();

    const sending = harness.service.send();

    expect(harness.submission.pending.value).toBe(true);
    expect(harness.appendUserMessage).not.toHaveBeenCalled();
    expect(harness.appendActiveRun).not.toHaveBeenCalled();
    expect(harness.inputValue.value).toBe('Immediate Message');
    harness.resolveRequest(acceptedResult);
    await sending;
    expect(harness.inputValue.value).toBe('');
    expect(harness.consumeAttachments).toHaveBeenCalledWith([]);
  });

  it('Scrolls immediately when a valid message starts submitting and recalibrates after the authoritative projection', async () => {
    const harness = pendingRequestHarness();

    const sending = harness.service.send();

    expect(harness.scrollToLatest).toHaveBeenCalledOnce();
    expect(harness.scrollToLatestAfterLayout).not.toHaveBeenCalled();
    harness.resolveRequest(acceptedResult);
    await sending;
    expect(harness.scrollToLatestAfterLayout).toHaveBeenCalledOnce();
  });

  it('projects a delayed receipt without reclaiming the viewport after an upward gesture', async () => {
    const harness = pendingRequestHarness();
    const sending = harness.service.send();
    expect(harness.scrollToLatest).toHaveBeenCalledOnce();
    harness.following.value = false;
    harness.resolveRequest(acceptedResult);
    await sending;
    expect(harness.openRun).toHaveBeenCalledOnce();
    expect(harness.scrollToLatestAfterLayout).not.toHaveBeenCalled();
  });

  it('Does not scroll invalid messages or let a late response from a previous session recalibrate the current one', async () => {
    const invalid = pendingRequestHarness();
    invalid.inputValue.value = '   ';

    await invalid.service.send();

    expect(invalid.scrollToLatest).not.toHaveBeenCalled();
    expect(invalid.scrollToLatestAfterLayout).not.toHaveBeenCalled();

    const switched = pendingRequestHarness();
    const sending = switched.service.send();
    switched.selectedSessionId.value = 'session-2';
    switched.resolveRequest(acceptedResult);
    await sending;

    expect(switched.scrollToLatest).toHaveBeenCalledOnce();
    expect(switched.scrollToLatestAfterLayout).not.toHaveBeenCalled();
    expect(switched.beginSessionWatch).not.toHaveBeenCalled();
  });

  it('Ignores a legacy HTTP Turn after the first message creates a session', async () => {
    const harness = pendingRequestHarness({ draft: true });

    const sending = harness.service.send();
    await Promise.resolve();

    expect(harness.appendUserMessage).not.toHaveBeenCalled();
    expect(harness.appendActiveRun).not.toHaveBeenCalled();
    expect(harness.acceptConversationTurn).not.toHaveBeenCalled();
    const turn = {
      id: 'turn-created',
      sessionId: 'session-created',
      runId: 'run-1',
      status: 'RUNNING',
      startedAt: null,
      completedAt: null,
      items: []
    };
    harness.resolveRequest({
      ...acceptedResult,
      session: { ...session, id: 'session-created' },
      run: { ...acceptedResult.run, sessionId: 'session-created' },
      turn
    });
    await sending;
    expect(harness.acceptConversationTurn).not.toHaveBeenCalled();
    expect(harness.beginSessionWatch).toHaveBeenCalledWith('session-created');
  });

  it('Does not start a Watch for a session that was switched away from before the draft send returned', async () => {
    const harness = pendingRequestHarness({ draft: true });

    const sending = harness.service.send();
    await Promise.resolve();
    harness.selectedSessionId.value = 'session-2';
    harness.resolveRequest({
      ...acceptedResult,
      session: { ...session, id: 'session-created' },
      run: { ...acceptedResult.run, sessionId: 'session-created' }
    });
    await sending;

    expect(harness.beginSessionWatch).not.toHaveBeenCalled();
  });

  it('Does not project a FIFO queue item before a normal send finishes while another Run is active', async () => {
    const harness = pendingRequestHarness({ busy: true });

    const sending = harness.service.send();

    expect(harness.appendQueueItem).not.toHaveBeenCalled();
    expect(harness.appendUserMessage).not.toHaveBeenCalled();
    expect(harness.appendActiveRun).not.toHaveBeenCalled();
    harness.resolveRequest({ ...acceptedResult, delivery: 'QUEUED' });
    await sending;
  });

  it('Keeps the existing Session Watch after accepted queued and idle deliveries', async () => {
    const harness = pendingRequestHarness({ busy: true });

    const sending = harness.service.send();
    harness.resolveRequest({ ...acceptedResult, delivery: 'QUEUED' });
    await sending;

    expect(harness.beginSessionWatch).not.toHaveBeenCalled();
    for (const delivery of [undefined, 'STARTED']) {
      const idle = pendingRequestHarness();
      const idleSending = idle.service.send();
      idle.resolveRequest({ ...acceptedResult, delivery });
      await idleSending;
      expect(idle.beginSessionWatch).not.toHaveBeenCalled();
      expect(idle.openRun).toHaveBeenCalledWith(acceptedResult.run.id);
    }
  });

  it('settles an acknowledged queued retry without a Run after the queue was paused', async () => {
    const harness = pendingRequestHarness();
    const sending = harness.service.sendFromComposer();
    harness.resolveRequest({
      session,
      delivery: 'QUEUED',
      queueItemId: 'queued-1',
      idempotent: true
    });
    await sending;

    expect(harness.notice).not.toHaveBeenCalled();
    expect(harness.inputValue.value).toBe('');
    expect(harness.recordComposerSend).toHaveBeenCalledOnce();
    expect(harness.consumeAttachments).toHaveBeenCalledOnce();
    expect(harness.submission.pending.value).toBe(false);
    expect(harness.runs.value).toEqual([]);
    expect(harness.openRun).not.toHaveBeenCalled();
    expect(harness.beginSessionWatch).not.toHaveBeenCalled();
  });

  it('settles a background identity handoff without replaying a Run when the cache already knows the destination', async () => {
    const migrateSessionCache = vi.fn(() => true);
    const harness = pendingRequestHarness({ migrateSessionCache });
    const sending = harness.service.sendFromComposer();
    harness.selectedWorkspaceId.value = 'other-workspace';
    const destination = { ...session, id: 'native-session', externalSessionId: 'native-session' };
    harness.resolveRequest({
      ...acceptedResult,
      session: destination,
      run: { ...acceptedResult.run, sessionId: destination.id }
    });
    await sending;

    expect(migrateSessionCache).toHaveBeenCalledExactlyOnceWith(
      'node-1',
      session.workspaceId,
      session.id,
      destination.id,
      destination
    );
    expect(harness.cacheRun).not.toHaveBeenCalled();
    expect(harness.openRun).not.toHaveBeenCalled();
    expect(harness.recordComposerSend).toHaveBeenCalledOnce();
  });

  it.each([
    { delivery: 'ACCEPTED' },
    { delivery: 'QUEUED' },
    { delivery: 'STARTED', queueItemId: 'promoted-queue-item' }
  ])(
    'Settles input without projecting the previous Run carried by the receipt (%j)',
    async (disposition) => {
      const harness = pendingRequestHarness({ busy: true });
      const runsBefore = harness.runs.value;

      const sending = harness.service.send('REPLACE_CURRENT');

      expect(harness.appendUserMessage).not.toHaveBeenCalled();
      expect(harness.appendActiveRun).not.toHaveBeenCalled();
      expect(harness.appendQueueItem).not.toHaveBeenCalled();
      harness.resolveRequest({ ...acceptedResult, ...disposition });
      await sending;
      expect(harness.runs.value).toBe(runsBefore);
      expect(harness.openRun).not.toHaveBeenCalled();
      expect(harness.beginSessionWatch).not.toHaveBeenCalled();
    }
  );

  it('Preserves input when sending fails without rolling back business projections', async () => {
    const harness = pendingRequestHarness();
    const error = new Error('REQUEST_FAILED');

    const sending = harness.service.send();
    harness.rejectRequest(error);
    await sending;

    expect(harness.removeUserMessage).not.toHaveBeenCalled();
    expect(harness.removeActiveRun).not.toHaveBeenCalled();
    expect(harness.removeQueueItem).not.toHaveBeenCalled();
    expect(harness.inputValue.value).toBe('Immediate Message');
    expect(harness.notice).toHaveBeenCalledWith(
      expect.stringContaining('REQUEST_FAILED'),
      'error',
      error
    );
  });

  it('submits only the attachment ID without inline content for a Composer attachment', async () => {
    const harness = pendingRequestHarness();
    harness.attachments.value = [
      {
        id: '00000000-0000-4000-8000-000000000001',
        file: { name: 'notes.pdf', type: 'application/pdf', size: 3 } as File,
        previewUrl: null,
        nodeId: 'node-1',
        workspaceId: workspace.id,
        uploadId: 'upload-1',
        receivedBytes: 3,
        status: 'COMPLETED'
      }
    ];

    const sending = harness.service.send();
    const body = JSON.parse(String(harness.request.mock.calls[0]?.[1]?.body));

    expect(body.attachmentIds).toEqual(['00000000-0000-4000-8000-000000000001']);
    expect(body.attachments).toBeUndefined();
    expect(body.computerUse).toBe(false);
    harness.resolveRequest(acceptedResult);
    await sending;
  });

  it.each([
    { prompt: '', name: 'notes.pdf', title: undefined },
    { prompt: '  \n  ', name: 'pasted-text.txt', title: undefined },
    { prompt: '  Explain\nthis attachment  ', name: 'notes.txt', title: 'Explain this attachment' }
  ])(
    'starts a new session with $name and prompt "$prompt" without an empty title',
    async (input) => {
      const harness = pendingRequestHarness({ draft: true });
      harness.inputValue.value = input.prompt;
      harness.attachments.value = [
        {
          id: '00000000-0000-4000-8000-000000000001',
          file: { name: input.name, type: 'text/plain', size: 3 } as File,
          previewUrl: null,
          nodeId: 'node-1',
          workspaceId: workspace.id,
          receivedBytes: 3,
          status: 'COMPLETED'
        }
      ];
      const sending = harness.service.send();
      try {
        await vi.waitFor(() => expect(harness.request).toHaveBeenCalledTimes(1));
        const [url, init] = harness.request.mock.calls[0]!;
        const body = JSON.parse(String(init?.body));
        expect(url).toBe('/api/agent-sessions/start');
        expect(body.content).toBe(input.prompt.trim());
        expect(body.attachmentIds).toEqual(['00000000-0000-4000-8000-000000000001']);
        if (input.title === undefined) expect(body).not.toHaveProperty('title');
        else expect(body.title).toBe(input.title);
      } finally {
        harness.resolveRequest(acceptedResult);
        await sending;
      }
      expect(harness.attachments.value).toEqual([]);
      expect(harness.notice).not.toHaveBeenCalled();
    }
  );

  it('settles the captured draft, not the newly selected session, after a delayed start', async () => {
    const draft = {
      input: ref('Immediate Message'),
      skillTokens: ref<readonly import('../../src/model/workbench.js').ComposerSkillToken[]>([]),
      persist: vi.fn(),
      createdSession: vi.fn()
    };
    const harness = pendingRequestHarness({ draft: true, captureDraft: () => draft });
    const sending = harness.service.send();
    await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce());
    harness.selectedSessionId.value = 'other-session';
    harness.resolveRequest(acceptedResult);
    await sending;
    expect(draft.createdSession).toHaveBeenCalledWith(acceptedResult.session);
    expect(draft.input.value).toBe('');
    expect(draft.persist).toHaveBeenCalled();
    expect(harness.inputValue.value).toBe('Immediate Message');
  });

  it.each([
    ['success', 'New input after switching'],
    ['failure', 'New input after switching'],
    ['success', 'Immediate Message '],
    ['success', ' Immediate Message'],
    ['success', 'Immediate Message\n']
  ] as const)(
    'preserves newer Pane input after switching sessions during a delayed %s: %j',
    async (outcome, newerInput) => {
      const target = ref({
        kind: 'session' as const,
        nodeId: 'node-1',
        workspaceId: workspace.id,
        sessionId: session.id
      });
      const drafts = createSessionDraftService({
        target,
        storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }
      });
      const main = drafts.bindTarget(target);
      const aside = drafts.bindTarget(target, 'aside');
      main.input.value = 'Immediate Message';
      aside.input.value = 'Aside input';
      const harness = pendingRequestHarness({ captureDraft: () => main.slot.value });
      const sending = harness.service.send();
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce());
      target.value = { ...target.value, sessionId: 'another-session' };
      harness.selectedSessionId.value = 'another-session';
      expect(main.input.value).toBe('Immediate Message');
      main.input.value = newerInput;
      if (outcome === 'success') harness.resolveRequest(acceptedResult);
      else harness.rejectRequest(new ApiError('RUN_EXECUTION_NOT_FOUND', 'Execution not found'));
      await sending;
      expect(main.input.value).toBe(newerInput);
      expect(aside.input.value).toBe('Aside input');
    }
  );

  it.each(['success', 'failure'] as const)(
    'does not send another Session’s reply quote or settle it after a late %s',
    async (outcome) => {
      const a = {
        kind: 'session' as const,
        nodeId: 'node-1',
        workspaceId: workspace.id,
        sessionId: session.id
      };
      const b = { ...a, sessionId: 'session-b' };
      const target = ref(a);
      const drafts = createSessionDraftService({
        target,
        storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }
      });
      const aQuote: ComposerReference = {
        type: 'quote',
        source: 'assistant',
        id: 'quote-a',
        messageId: 'reply-a',
        label: 'Reply excerpt',
        text: 'Excerpt from A'
      };
      const bQuote = { ...aQuote, id: 'quote-b', messageId: 'reply-b', text: 'Excerpt from B' };
      drafts.references.value = [aQuote];
      target.value = b;
      const harnessB = pendingRequestHarness({ captureDraft: () => drafts.slot.value });
      const sessionB = { ...session, id: b.sessionId };
      harnessB.sessions.value = [sessionB];
      harnessB.selectedSessionId.value = b.sessionId;
      drafts.input.value = 'For B only';
      const sendingB = harnessB.service.send();
      await vi.waitFor(() => expect(harnessB.request).toHaveBeenCalledOnce());
      expect(JSON.parse(String(harnessB.request.mock.calls[0]?.[1]?.body))).toMatchObject({
        content: 'For B only'
      });
      harnessB.resolveRequest({
        ...acceptedResult,
        session: sessionB,
        run: { ...acceptedResult.run, sessionId: b.sessionId }
      });
      await sendingB;
      expect(drafts.input.value).toBe('');

      target.value = a;
      const harness = pendingRequestHarness({ captureDraft: () => drafts.slot.value });
      const sendingA = harness.service.send();
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce());
      expect(JSON.parse(String(harness.request.mock.calls[0]?.[1]?.body)).content).toContain(
        'Excerpt from A'
      );
      target.value = b;
      harness.selectedSessionId.value = b.sessionId;
      drafts.references.value = [bQuote];
      if (outcome === 'success') harness.resolveRequest(acceptedResult);
      else harness.rejectRequest(new ApiError('RUN_EXECUTION_NOT_FOUND', 'Execution not found'));
      await sendingA;
      expect(drafts.references.value).toEqual([bQuote]);
      target.value = a;
      expect(drafts.references.value).toEqual(outcome === 'success' ? [] : [aQuote]);
    }
  );

  it.each(
    (['close', 'evict', 'reopen', 'failure', 'delete', 'sign-out'] as const).flatMap((scenario) =>
      (['main', 'aside'] as const).map((pane) => ({ scenario, pane }))
    )
  )(
    'settles the durable captured $pane message after Workspace $scenario without reviving old input',
    async ({ scenario, pane }) => {
      const values = new Map<string, string>();
      const storage = {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => void values.set(key, value),
        removeItem: (key: string) => void values.delete(key),
        get length() {
          return values.size;
        },
        key: (index: number) => [...values.keys()][index] ?? null
      };
      const target = {
        kind: 'session' as const,
        nodeId: 'node-1',
        workspaceId: workspace.id,
        sessionId: session.id
      };
      const drafts = createSessionDraftService({ target: ref(undefined), storage });
      const original = drafts.forTarget(target, pane);
      original.input.value = 'Immediate Message';
      const reply: ComposerReference = {
        type: 'quote',
        source: 'assistant',
        id: 'pending-quote',
        label: 'Reply excerpt',
        messageId: 'reply',
        text: 'Pending reply excerpt'
      };
      original.references.value = [reply];
      const sibling = pane === 'main' ? 'aside' : 'main';
      const aside = drafts.forTarget(target, sibling);
      aside.input.value = 'Aside input';
      const siblingReply = { ...reply, id: 'sibling-quote', text: 'Sibling reply excerpt' };
      aside.references.value = [siblingReply];
      const other = { ...target, nodeId: 'other-node' };
      drafts.forTarget(other).input.value = 'Other host input';
      drafts.forTarget(other).persist();
      const harness = pendingRequestHarness({ captureDraft: () => original });
      const sending = harness.service.send();
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce());
      if (scenario === 'evict')
        for (let index = 0; index < 65; index++)
          drafts.forTarget({ ...target, workspaceId: `evict-${index}` });
      else drafts.releaseWorkspace(target.nodeId, target.workspaceId);
      const composerKey =
        pane === 'main'
          ? `mar.workbench.draft.node-1.${workspace.id}`
          : `mar.workbench.aside-draft.${JSON.stringify([target.nodeId, target.workspaceId])}`;
      expect(JSON.parse(storage.getItem(composerKey)!).input).toBe('Immediate Message');
      if (scenario === 'reopen') {
        drafts.forTarget(target, pane).input.value = 'New input';
        drafts.forTarget(target, pane).persist();
      } else if (scenario === 'delete')
        drafts.releaseSession(target.nodeId, target.workspaceId, target.sessionId);
      else if (scenario === 'sign-out') drafts.clear();
      if (scenario === 'failure') harness.rejectRequest(new Error('request failed'));
      else harness.resolveRequest(acceptedResult);
      await sending;
      const restored = createSessionDraftService({ target: ref(target), storage });
      const expected =
        scenario === 'reopen'
          ? 'New input'
          : scenario === 'failure' || scenario === 'delete'
            ? 'Immediate Message'
            : '';
      expect(restored.forTarget(target, pane).input.value).toBe(expected);
      expect(drafts.forTarget(target, pane).input.value).toBe(expected);
      const expectedReferences = scenario === 'reopen' || scenario === 'failure' ? [reply] : [];
      expect(restored.forTarget(target, pane).references.value).toEqual(expectedReferences);
      expect(drafts.forTarget(target, pane).references.value).toEqual(expectedReferences);
      expect(restored.forTarget(target, sibling).input.value).toBe(
        scenario === 'sign-out' ? '' : 'Aside input'
      );
      expect(restored.forTarget(target, sibling).references.value).toEqual(
        scenario === 'sign-out' || scenario === 'delete' ? [] : [siblingReply]
      );
      expect(restored.forTarget(other).input.value).toBe(
        scenario === 'sign-out' ? '' : 'Other host input'
      );
      // A stale slot never gains arbitrary write access from its former submission.
      original.input.value = 'stale mutation';
      expect(original.persist()).toBe(false);
      expect(
        createSessionDraftService({ target: ref(target), storage }).forTarget(target, pane).input
          .value
      ).toBe(expected);
    }
  );

  it('blocks sending while an attachment is still uploading with a warning', async () => {
    const harness = pendingRequestHarness({ attachmentsPending: true });

    await harness.service.send();

    expect(harness.request).not.toHaveBeenCalled();
    expect(harness.inputValue.value).toBe('Immediate Message');
    expect(harness.notice).toHaveBeenCalledWith(
      translate(
        'generated.workbenchSessionMessageService.attachmentsAreStillUploadingOrFailedWait'
      ),
      'warning'
    );
  });

  it('settles sent attachments after editing and sends the next message without stale IDs', async () => {
    const harness = pendingRequestHarness();
    const sent: ComposerAttachment = {
      id: 'sent-file',
      nodeId: 'node-1',
      workspaceId: workspace.id,
      file: { name: 'image.png', size: 3, type: 'image/png' } as File,
      previewUrl: null,
      receivedBytes: 3,
      status: 'COMPLETED'
    };
    const added = { ...sent, id: 'next-file' };
    harness.attachments.value = [sent];
    const first = harness.service.send();
    expect(harness.retainAttachments).toHaveBeenCalledWith([sent]);
    expect(harness.releaseAttachments).not.toHaveBeenCalled();
    harness.inputValue.value = 'Next message';
    harness.attachments.value = [sent, added];
    harness.resolveRequest(acceptedResult);
    await first;
    expect(harness.releaseAttachments).toHaveBeenCalledTimes(1);
    expect(harness.inputValue.value).toBe('Next message');
    expect(harness.attachments.value).toEqual([added]);
    await harness.service.send();
    const next = JSON.parse(String(harness.request.mock.calls[1]?.[1]?.body));
    expect(next.content).toBe('Next message');
    expect(next.attachmentIds).toEqual(['next-file']);
  });

  it.each(['node', 'workspace'])(
    'does not clear an identical draft on another %s after success',
    async (target) => {
      const submitted = ref('Immediate Message');
      const harness = pendingRequestHarness({
        captureDraft: () => ({ input: submitted, skillTokens: ref([]), persist: () => {} })
      });
      const sending = harness.service.send();
      if (target === 'node') harness.selectedNodeId.value = 'node-2';
      else harness.selectedWorkspaceId.value = 'workspace-2';
      harness.resolveRequest(acceptedResult);
      await sending;
      expect(harness.inputValue.value).toBe('Immediate Message');
      expect(submitted.value).toBe('');
    }
  );

  it('clears submitted text even when a new attachment was added during submission', async () => {
    const harness = pendingRequestHarness();
    const sending = harness.service.send();
    const added: ComposerAttachment = {
      id: 'next-file',
      nodeId: 'node-1',
      workspaceId: workspace.id,
      file: { name: 'note.txt', size: 3, type: 'text/plain' } as File,
      previewUrl: null,
      receivedBytes: 3,
      status: 'COMPLETED'
    };
    harness.attachments.value = [added];
    harness.resolveRequest(acceptedResult);
    await sending;
    expect(harness.inputValue.value).toBe('');
    expect(harness.attachments.value).toEqual([added]);
  });

  it('Preserves attachments and retries with a new message ID after an explicit send failure', async () => {
    const harness = pendingRequestHarness({ busy: true });
    harness.attachments.value = [
      {
        id: '00000000-0000-4000-8000-000000000001',
        file: { name: 'notes.pdf', type: 'application/pdf', size: 3 } as File,
        previewUrl: null,
        nodeId: 'node-1',
        workspaceId: workspace.id,
        uploadId: 'upload-1',
        receivedBytes: 3,
        status: 'COMPLETED'
      }
    ];

    const first = harness.service.send('REPLACE_CURRENT');
    const firstBody = JSON.parse(String(harness.request.mock.calls[0]?.[1]?.body));
    harness.rejectRequest(
      new ApiError('RUN_EXECUTION_NOT_FOUND', 'The current execution was not found.')
    );
    await first;

    expect(harness.attachments.value.map((attachment) => attachment.id)).toEqual([
      '00000000-0000-4000-8000-000000000001'
    ]);
    expect(harness.consumeAttachments).not.toHaveBeenCalled();

    expect(harness.releaseAttachments).toHaveBeenCalledTimes(1);
    await harness.service.send('REPLACE_CURRENT');
    const secondBody = JSON.parse(String(harness.request.mock.calls[1]?.[1]?.body));
    expect(secondBody.attachmentIds).toEqual(firstBody.attachmentIds);
    expect(secondBody.clientMessageId).not.toBe(firstBody.clientMessageId);
  });

  it.each([
    new TypeError('Failed to fetch'),
    apiErrorFromResponse({}, 502),
    apiErrorFromResponse({}, 503),
    apiErrorFromResponse({}, 504),
    new ApiError('NODE_REQUEST_TIMEOUT', 'The Node response timed out.'),
    new ApiError('MESSAGE_INPUT_NOT_CONFIRMED', 'The input write could not be confirmed.')
  ])('keeps the draft and original message ID after an uncertain send (%s)', async (error) => {
    const harness = pendingRequestHarness();

    const first = harness.service.send();
    const firstBody = JSON.parse(String(harness.request.mock.calls[0]?.[1]?.body));
    harness.rejectRequest(error);
    await first;

    expect(harness.inputValue.value).toBe('Immediate Message');
    expect(harness.request).toHaveBeenCalledOnce();
    expect(harness.notice).toHaveBeenCalledWith(
      translate('errors.MESSAGE_INPUT_NOT_CONFIRMED'),
      'warning',
      error
    );
    await harness.service.send();
    const secondBody = JSON.parse(String(harness.request.mock.calls[1]?.[1]?.body));
    expect(secondBody.clientMessageId).toBe(firstBody.clientMessageId);
  });

  it('keeps each unconfirmed send ID when sends to two sessions are interleaved', async () => {
    const harness = pendingRequestHarness();
    const otherSession = { ...session, id: 'session-2' };
    harness.sessions.value = [session, otherSession];
    const unconfirmed = new ApiError('MESSAGE_INPUT_NOT_CONFIRMED', 'The reply was lost.');
    harness.request.mockRejectedValueOnce(unconfirmed).mockRejectedValueOnce(unconfirmed);

    await harness.service.sendFromComposer();
    harness.selectedSessionId.value = otherSession.id;
    await harness.service.sendFromComposer();

    harness.selectedSessionId.value = session.id;
    harness.request.mockResolvedValueOnce(acceptedResult);
    await harness.service.sendFromComposer();
    expect(harness.request.mock.calls[2]).toEqual(harness.request.mock.calls[0]);

    harness.selectedSessionId.value = otherSession.id;
    harness.inputValue.value = 'Immediate Message';
    harness.request.mockResolvedValueOnce({ ...acceptedResult, session: otherSession });
    await harness.service.sendFromComposer();
    expect(harness.request.mock.calls[3]).toEqual(harness.request.mock.calls[1]);
  });

  it('keeps stopped text without resending or reusing its consumed attachment', async () => {
    const harness = pendingRequestHarness();
    const sent: ComposerAttachment = {
      id: 'sent-file',
      nodeId: 'node-1',
      workspaceId: workspace.id,
      file: { name: 'image.png', size: 3, type: 'image/png' } as File,
      previewUrl: null,
      receivedBytes: 3,
      status: 'COMPLETED'
    };
    harness.attachments.value = [sent];
    const first = harness.service.send();
    const firstBody = JSON.parse(String(harness.request.mock.calls[0]?.[1]?.body));
    expect(harness.inputValue.value).toBe('Immediate Message');
    harness.rejectRequest(new ApiError('MESSAGE_SEND_CANCELLED', 'The send was stopped.'));
    await first;

    expect(harness.inputValue.value).toBe('Immediate Message');
    expect(harness.request).toHaveBeenCalledOnce();
    expect(harness.notice).not.toHaveBeenCalled();
    expect(harness.attachments.value).toEqual([]);
    await harness.service.send();
    const secondBody = JSON.parse(String(harness.request.mock.calls[1]?.[1]?.body));
    expect(secondBody.attachmentIds).toEqual([]);
    expect(secondBody.clientMessageId).not.toBe(firstBody.clientMessageId);
  });

  it('Serializes skill tokens into hidden model input tags and clears them after success', async () => {
    const harness = pendingRequestHarness();
    harness.skillTokens.value = [
      {
        name: 'db-query',
        source: 'WORKSPACE',
        skillFilePath: '/workspace/.agents/skills/db-query/SKILL.md',
        available: true
      }
    ];
    harness.inputValue.value = 'Immediate Message';

    const sending = harness.service.send();
    const body = JSON.parse(String(harness.request.mock.calls[0]?.[1]?.body));
    expect(composerVisibleText(body.content)).toBe('Immediate Message');
    expect(parseComposerTags(body.content)).toContainEqual(
      expect.objectContaining({
        kind: 'mar_skills',
        payload: expect.objectContaining({
          action: 'use',
          skills: [
            {
              name: 'db-query',
              source: 'WORKSPACE',
              path: '/workspace/.agents/skills/db-query/SKILL.md'
            }
          ]
        })
      })
    );
    harness.resolveRequest(acceptedResult);
    await sending;
    expect(harness.skillTokens.value).toEqual([]);
  });

  it('Allows sending selected skills when the body is empty', async () => {
    const harness = pendingRequestHarness();
    harness.skillTokens.value = [
      {
        name: 'db-query',
        source: 'WORKSPACE',
        skillFilePath: '/workspace/.agents/skills/db-query/SKILL.md',
        available: true
      }
    ];
    harness.inputValue.value = '';

    const sending = harness.service.send();
    const body = JSON.parse(String(harness.request.mock.calls[0]?.[1]?.body));
    expect(composerVisibleText(body.content)).toBe('');
    expect(parseComposerTags(body.content)).toContainEqual(
      expect.objectContaining({
        kind: 'mar_skills',
        payload: expect.objectContaining({ action: 'use' })
      })
    );
    expect(body.content).not.toContain('[invoke skill]');
    harness.resolveRequest(acceptedResult);
    await sending;

    expect(harness.skillTokens.value).toEqual([]);
  });

  it('Blocks sending and preserves the complete draft when a skill token is invalid', async () => {
    const harness = pendingRequestHarness();
    harness.skillTokens.value = [
      {
        name: 'db-query',
        source: 'WORKSPACE',
        skillFilePath: '/workspace/.agents/skills/db-query/SKILL.md',
        available: false
      }
    ];
    harness.inputValue.value = 'Immediate Message';

    await harness.service.send();

    expect(harness.request).not.toHaveBeenCalled();
    expect(harness.inputValue.value).toBe('Immediate Message');
    expect(harness.skillTokens.value).toHaveLength(1);
    expect(harness.notice).toHaveBeenCalledWith(translate('composer.skillUnavailable'), 'warning');
  });

  it('Does not clear only the body and leave an orphaned skill token when token state changes during sending', async () => {
    const harness = pendingRequestHarness();
    harness.skillTokens.value = [
      {
        name: 'db-query',
        source: 'WORKSPACE',
        skillFilePath: '/workspace/.agents/skills/db-query/SKILL.md',
        available: true
      }
    ];
    harness.inputValue.value = 'Immediate Message';

    const sending = harness.service.send();
    harness.skillTokens.value = harness.skillTokens.value.map((token) => ({ ...token }));
    harness.resolveRequest(acceptedResult);
    await sending;

    expect(harness.inputValue.value).toBe('Immediate Message');
    expect(harness.skillTokens.value).toHaveLength(1);
  });

  it('Releases the submission state after eight seconds, preserves the draft, and retries with the same message ID', async () => {
    vi.useFakeTimers();
    try {
      const harness = pendingRequestHarness();
      const first = harness.service.send();

      await vi.advanceTimersByTimeAsync(7_999);
      expect(harness.submission.pending.value).toBe(true);
      expect(harness.notice).not.toHaveBeenCalled();
      await harness.service.send();
      expect(harness.request).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(harness.submission.pending.value).toBe(false);
      expect(harness.releaseAttachments).not.toHaveBeenCalled();
      expect(harness.inputValue.value).toBe('Immediate Message');
      expect(harness.notice).toHaveBeenCalledWith(
        translate('workbench.submissionTimedOut'),
        'warning'
      );

      const second = harness.service.send();
      const firstBody = JSON.parse(String(harness.request.mock.calls[0]?.[1]?.body));
      const secondBody = JSON.parse(String(harness.request.mock.calls[1]?.[1]?.body));
      expect(secondBody.clientMessageId).toBe(firstBody.clientMessageId);

      harness.resolveRequest(acceptedResult);
      await Promise.all([first, second]);
      expect(harness.inputValue.value).toBe('');
      expect(harness.releaseAttachments).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a timed-out new session through start without sending its local draft ID to Node', async () => {
    vi.useFakeTimers();
    try {
      const harness = pendingRequestHarness({ draft: true });
      const first = harness.service.send();
      await vi.advanceTimersByTimeAsync(8_000);
      expect(harness.draftOpen.value).toBe(false);
      expect(harness.selectedSessionId.value).toBe('draft:session-1');
      expect(harness.notice).toHaveBeenCalledWith(
        translate('workbench.submissionTimedOut'),
        'warning'
      );
      const second = harness.service.send();
      await Promise.resolve();
      expect(harness.request.mock.calls.map((call) => call[0])).toEqual([
        '/api/agent-sessions/start',
        '/api/agent-sessions/start'
      ]);
      const firstBody = JSON.parse(String(harness.request.mock.calls[0]?.[1]?.body));
      const secondBody = JSON.parse(String(harness.request.mock.calls[1]?.[1]?.body));
      expect(secondBody.clientMessageId).toBe(firstBody.clientMessageId);
      expect(secondBody).toEqual(firstBody);
      harness.resolveRequest(acceptedResult);
      await Promise.all([first, second]);
      expect(harness.inputValue.value).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    new ApiError('NODE_REQUEST_TIMEOUT', 'The Node response timed out.'),
    new ApiError('MESSAGE_INPUT_NOT_CONFIRMED', 'The input write could not be confirmed.'),
    new ApiError('NETWORK_UNAVAILABLE', 'The network connection was lost.'),
    apiErrorFromResponse({}, 502),
    apiErrorFromResponse({}, 503),
    apiErrorFromResponse({}, 504),
    new SyntaxError('Unexpected end of JSON input'),
    new TypeError('Failed to read the response body')
  ])('reuses the provisional session and original start request after %s', async (error) => {
    const harness = pendingRequestHarness({ draft: true });
    const first = harness.service.send();
    await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce());
    harness.rejectRequest(error);
    await first;

    expect(harness.selectedSessionId.value).toBe('draft:session-1');
    expect(harness.inputValue.value).toBe('Immediate Message');
    await harness.service.send();
    expect(harness.request.mock.calls[1]).toEqual(harness.request.mock.calls[0]);
  });

  it('does not treat a local failure before dispatch as an unconfirmed send', async () => {
    const harness = pendingRequestHarness({ draft: true });
    const error = new TypeError('Unable to update the scroll position');
    harness.scrollToLatest.mockImplementationOnce(() => {
      throw error;
    });

    await harness.service.sendFromComposer();

    expect(harness.request).not.toHaveBeenCalled();
    expect(harness.sessions.value).toEqual([]);
    expect(harness.draftOpen.value).toBe(true);
    expect(harness.inputValue.value).toBe('Immediate Message');
    expect(harness.notice).toHaveBeenCalledWith(expect.any(String), 'error', error);
  });

  it('preserves an earlier unconfirmed start when a local failure prevents the retry', async () => {
    const harness = pendingRequestHarness({ draft: true });
    const first = harness.service.sendFromComposer();
    await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce());
    harness.rejectRequest(apiErrorFromResponse({}, 504));
    await first;

    harness.scrollToLatest.mockImplementationOnce(() => {
      throw new TypeError('Unable to update the scroll position');
    });
    await harness.service.sendFromComposer();
    expect(harness.request).toHaveBeenCalledOnce();
    expect(harness.selectedSessionId.value).toBe('draft:session-1');
    expect(harness.inputValue.value).toBe('Immediate Message');

    harness.request.mockResolvedValueOnce(acceptedResult);
    await harness.service.sendFromComposer();
    expect(harness.request.mock.calls[1]).toEqual(harness.request.mock.calls[0]);
    expect(harness.inputValue.value).toBe('');
  });

  it.each([undefined, {}, { session: { ...session, id: '' } }, { session: { ...session, id: 1 } }])(
    'does not settle a send when its success response lacks a session identity (%j)',
    async (result) => {
      const harness = pendingRequestHarness({ draft: true });
      const first = harness.service.sendFromComposer();
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce());
      harness.resolveRequest(result);
      await first;

      expect(harness.selectedSessionId.value).toBe('draft:session-1');
      expect(harness.inputValue.value).toBe('Immediate Message');
      expect(harness.consumeAttachments).not.toHaveBeenCalled();
      expect(harness.recordComposerSend).not.toHaveBeenCalled();
      expect(harness.submission.pending.value).toBe(false);
      expect(harness.notice).toHaveBeenCalledWith(
        translate('errors.MESSAGE_INPUT_NOT_CONFIRMED'),
        'warning',
        expect.any(Error)
      );

      harness.request.mockResolvedValueOnce(acceptedResult);
      await harness.service.sendFromComposer();
      expect(harness.request.mock.calls[1]).toEqual(harness.request.mock.calls[0]);
      expect(harness.inputValue.value).toBe('');
    }
  );

  it.each([
    { draft: false, code: 'NODE_OFFLINE' },
    { draft: true, code: 'NODE_OFFLINE' },
    { draft: false, code: 'CSRF_INVALID' },
    { draft: true, code: 'CSRF_INVALID' }
  ])(
    'keeps the original send identity after retry rejection $code (new session: $draft)',
    async ({ draft, code }) => {
      const harness = pendingRequestHarness({ draft });
      const first = harness.service.send();
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce());
      harness.rejectRequest(apiErrorFromResponse({}, 504));
      await first;

      const rejection = new ApiError(code, 'The retry did not reach the Node.');
      harness.request.mockRejectedValueOnce(rejection);
      await harness.service.send();
      expect(harness.request.mock.calls[1]).toEqual(harness.request.mock.calls[0]);
      expect(harness.inputValue.value).toBe('Immediate Message');
      expect(harness.notice).toHaveBeenLastCalledWith(expect.any(String), 'error', rejection);
      if (draft) expect(harness.selectedSessionId.value).toBe('draft:session-1');

      harness.request.mockResolvedValueOnce(acceptedResult);
      await harness.service.send();
      expect(harness.request.mock.calls[2]).toEqual(harness.request.mock.calls[0]);
      expect(harness.inputValue.value).toBe('');
    }
  );

  it('starts a new send only after a retry confirms that the original input was stopped', async () => {
    const harness = pendingRequestHarness({ draft: true });
    const first = harness.service.send();
    await vi.waitFor(() => expect(harness.request).toHaveBeenCalledOnce());
    harness.rejectRequest(apiErrorFromResponse({}, 504));
    await first;

    harness.request.mockRejectedValueOnce(new ApiError('MESSAGE_SEND_CANCELLED', 'Input stopped.'));
    await harness.service.send();
    expect(harness.request.mock.calls[1]).toEqual(harness.request.mock.calls[0]);
    expect(harness.sessions.value).toEqual([]);
    expect(harness.draftOpen.value).toBe(true);
    expect(harness.inputValue.value).toBe('Immediate Message');

    harness.request.mockResolvedValueOnce(acceptedResult);
    await harness.service.send();
    const messageId = (index: number) =>
      JSON.parse(String(harness.request.mock.calls[index]?.[1]?.body)).clientMessageId;
    expect(messageId(2)).not.toBe(messageId(0));
    expect(harness.inputValue.value).toBe('');
  });

  it.each(['MESSAGE_SEND_CANCELLED', 'NODE_OFFLINE'])(
    'restores the new-session composer on a definitive first send failure after the local waiting window (%s)',
    async (code) => {
      vi.useFakeTimers();
      try {
        const harness = pendingRequestHarness({ draft: true });
        const first = harness.service.send();
        await vi.advanceTimersByTimeAsync(8_000);
        harness.rejectRequest(new ApiError(code, 'The first send did not reach the SDK.'));
        await first;
        expect(harness.sessions.value).toEqual([]);
        expect(harness.draftOpen.value).toBe(true);
        expect(harness.inputValue.value).toBe('Immediate Message');
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it.each(['original', 'retry'] as const)(
    'settles a retried send only once when the %s response arrives first',
    async (firstResponse) => {
      vi.useFakeTimers();
      const harness = pendingRequestHarness();
      const original = Promise.withResolvers<typeof acceptedResult>();
      const retry = Promise.withResolvers<typeof acceptedResult>();
      harness.request.mockReturnValueOnce(original.promise).mockReturnValueOnce(retry.promise);
      try {
        const originalSend = harness.service.sendFromComposer();
        await vi.advanceTimersByTimeAsync(8_000);
        const retrySend = harness.service.sendFromComposer();
        expect(harness.request.mock.calls[1]).toEqual(harness.request.mock.calls[0]);

        const [first, second] =
          firstResponse === 'original' ? [original, retry] : [retry, original];
        first.resolve(acceptedResult);
        await (firstResponse === 'original' ? originalSend : retrySend);
        expect(harness.inputValue.value).toBe('');
        expect(harness.submission.pending.value).toBe(false);
        harness.inputValue.value = 'Immediate Message';

        second.resolve(acceptedResult);
        await Promise.all([originalSend, retrySend]);
        expect(harness.inputValue.value).toBe('Immediate Message');
        expect(harness.consumeAttachments).toHaveBeenCalledOnce();
        expect(harness.recordComposerSend).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it.each(['original', 'retry'] as const)(
    'settles a cancelled start once when the %s response arrives first',
    async (firstResponse) => {
      vi.useFakeTimers();
      const harness = pendingRequestHarness({ draft: true });
      const original = Promise.withResolvers<typeof acceptedResult>();
      const retry = Promise.withResolvers<typeof acceptedResult>();
      harness.request.mockReturnValueOnce(original.promise).mockReturnValueOnce(retry.promise);
      try {
        const originalSend = harness.service.sendFromComposer();
        await vi.advanceTimersByTimeAsync(8_000);
        const retrySend = harness.service.sendFromComposer();
        await vi.advanceTimersByTimeAsync(0);
        expect(harness.request).toHaveBeenCalledTimes(2);
        expect(harness.request.mock.calls[1]).toEqual(harness.request.mock.calls[0]);

        const [first, second] =
          firstResponse === 'original' ? [original, retry] : [retry, original];
        const cancellation = new ApiError('MESSAGE_SEND_CANCELLED', 'Input stopped.');
        first.reject(cancellation);
        await (firstResponse === 'original' ? originalSend : retrySend);
        expect(harness.sessions.value).toEqual([]);
        expect(harness.draftOpen.value).toBe(true);
        expect(harness.inputValue.value).toBe('Immediate Message');
        expect(harness.submission.pending.value).toBe(false);

        harness.request.mockResolvedValueOnce(acceptedResult);
        await harness.service.sendFromComposer();
        expect(harness.request.mock.calls[2]).not.toEqual(harness.request.mock.calls[0]);
        second.reject(cancellation);
        await Promise.all([originalSend, retrySend]);
        expect(harness.consumeAttachments).toHaveBeenCalledTimes(2); // One cancellation and one success.
        expect(harness.inputValue.value).toBe('');
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('does not warn about a pending retry after the original send succeeds', async () => {
    vi.useFakeTimers();
    const harness = pendingRequestHarness();
    const original = Promise.withResolvers<typeof acceptedResult>();
    const retry = Promise.withResolvers<typeof acceptedResult>();
    harness.request.mockReturnValueOnce(original.promise).mockReturnValueOnce(retry.promise);
    try {
      const originalSend = harness.service.send();
      await vi.advanceTimersByTimeAsync(8_000);
      const retrySend = harness.service.send();
      expect(harness.request.mock.calls[1]).toEqual(harness.request.mock.calls[0]);
      original.resolve(acceptedResult);
      await originalSend;
      harness.notice.mockClear();

      await vi.advanceTimersByTimeAsync(8_000);
      expect(harness.notice).not.toHaveBeenCalled();
      harness.inputValue.value = 'Another message';
      const nextSend = harness.service.send();
      retry.reject(new ApiError('NODE_REQUEST_TIMEOUT', 'The Node response timed out.'));
      await retrySend;

      expect(harness.notice).not.toHaveBeenCalled();
      expect(harness.submission.pending.value).toBe(true);
      expect(harness.inputValue.value).toBe('Another message');
      harness.resolveRequest(acceptedResult);
      await nextSend;
    } finally {
      vi.useRealTimers();
    }
  });

  it('Clears an unchanged draft after a late success but preserves content edited by the user', async () => {
    vi.useFakeTimers();
    try {
      const unchanged = pendingRequestHarness();
      const unchangedSending = unchanged.service.send();
      await vi.advanceTimersByTimeAsync(8_000);
      unchanged.resolveRequest(acceptedResult);
      await unchangedSending;
      expect(unchanged.inputValue.value).toBe('');

      const changed = pendingRequestHarness();
      const changedSending = changed.service.send();
      await vi.advanceTimersByTimeAsync(8_000);
      changed.inputValue.value = 'User-edited draft';
      changed.resolveRequest(acceptedResult);
      await changedSending;
      expect(changed.inputValue.value).toBe('User-edited draft');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['node', 'workspace', 'session', 'new draft'])(
    'does not show a submission timeout after switching %s',
    async (target) => {
      vi.useFakeTimers();
      try {
        const harness = pendingRequestHarness({ draft: target === 'new draft' });
        const sending = harness.service.send();
        await Promise.resolve();
        if (target === 'node') harness.selectedNodeId.value = 'other-node';
        if (target === 'workspace') harness.selectedWorkspaceId.value = 'other-workspace';
        if (target === 'session') harness.selectedSessionId.value = 'other-session';
        if (target === 'new draft') harness.selectedSessionId.value = undefined;
        await vi.advanceTimersByTimeAsync(8_000);
        expect(harness.notice).not.toHaveBeenCalled();
        expect(harness.submission.pending.value).toBe(false);
        harness.resolveRequest(acceptedResult);
        await sending;
      } finally {
        vi.useRealTimers();
      }
    }
  );
});
