import {
  session,
  workspace,
  pendingRequestHarness,
  acceptedResult
} from './support/session-message-fixture.js';
import { createWorkspaceViewCacheService } from '../../src/service/workspace-view-cache-service.js';
import { parseComposerTags } from '@myagentroam/protocol';
import { workspaceTargetRef } from './support/workspace-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import { ref, watch } from 'vue';
import type { ComposerAttachment, Session } from '../../src/model/workbench.js';
import { resolveSessionWorkspaceId } from '../../src/service/workbench-session-message-service.js';
import { replaceSessionIdentity } from '../../src/service/workbench-session-identity.js';
import {
  createWorkbenchSubmissionService,
  createWorkbenchSubmissionOwner,
  sessionSubmissionContext
} from '../../src/service/workbench-submission-service.js';
import { ApiError } from '../../src/util/api-error.js';
import { createRunnerInteractionService } from '../../src/service/runner-interaction-service.js';
import { createWorkspaceSessionService } from '../../src/service/workspace-session-service.js';
import { createWorkspaceSessionPagingService } from '../../src/service/workspace-session-paging-service.js';
import { i18n } from '../../src/service/locale-preference-service.js';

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
});
