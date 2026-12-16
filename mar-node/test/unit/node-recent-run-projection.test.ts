import { describe, expect, it, vi } from 'vitest';
import { serializeComposerTag } from '@myagentroam/protocol';
import { RecentRunProjectionService } from '../../src/service/recent-run-projection-service.js';
import { NodeRuntimeState } from '../../src/runtime-state.js';
import type { NodeAgentSession } from '../../src/database.js';
import type { NodeAgentRun } from '../../src/runtime-model.js';

function session(): NodeAgentSession {
  return {
    id: 'session-1',
    nodeId: 'node-1',
    workspaceId: 'workspace-1',
    runner: 'codex',
    externalSessionId: 'session-1',
    nativeControl: 'MAR_MANAGED',
    cwd: '/workspace',
    modelId: null,
    effort: null,
    access: null,
    customTitle: null,
    runnerTitle: 'Test session',
    pinnedAt: null,
    titleSource: 'RUNNER',
    lastActivityAt: 100,
    createdAt: 100
  };
}

function run(status: NodeAgentRun['status'], version: number, updatedAt: number): NodeAgentRun {
  return {
    id: 'run-1',
    sessionId: 'session-1',
    nodeId: 'node-1',
    workspaceId: 'workspace-1',
    runner: 'codex',
    status,
    recoveryState: 'ACTIVE',
    version,
    clientMessageId: 'message-1',
    initiatedByUserId: 7,
    createdAt: 100,
    startedAt: 100,
    completedAt: ['SUCCEEDED', 'FAILED', 'INTERRUPTED'].includes(status) ? updatedAt : null,
    updatedAt
  };
}

describe('Node recent Run lightweight projection', () => {
  it('publishes current approval and answer state independently of Run status and clears it on stop', () => {
    const emit = vi.fn();
    const service = new RecentRunProjectionService(emit, () => 1_000);
    let now = 100;
    const runtime = new NodeRuntimeState(
      () => 'node-1',
      () => ({
        id: 'workspace-1',
        path: '/workspace',
        kind: 'DIRECTORY',
        gitSummary: null,
        createdAt: 1,
        updatedAt: 1
      }),
      () => now,
      (changedRun, changedSession, userMessage, pendingAttention) =>
        service.record(changedRun, changedSession, userMessage, pendingAttention)
    );
    try {
      const work = runtime.createAgentSession({
        workspaceId: 'workspace-1',
        runner: 'codex',
        externalSessionId: 'session-1',
        cwd: '/workspace'
      });
      const { run } = runtime.createMessageRun({
        sessionId: work.id,
        clientMessageId: 'request',
        content: 'Continue',
        initiatedByUserId: 7
      });
      const execution = runtime.createExecution(run.id);
      const addApproval = (approvalId: string, expiresAt: number) =>
        runtime.createApproval({ runId: execution.id, approvalId, payload: {}, expiresAt });
      const answerEvent = (sequence: number, status: string) =>
        runtime.appendRunEvent({
          runId: execution.id,
          sequence,
          eventType: 'conversation.item',
          payload: {
            itemId: 'question',
            kind: 'user_input_request',
            status,
            payload: { questions: [{}] }
          }
        });
      const snapshot = () => service.snapshot()[0]!;
      const running = snapshot();

      addApproval('first', 200);
      const awaitingApproval = snapshot();
      expect(awaitingApproval).toMatchObject({ status: 'RUNNING', pendingAttention: 'APPROVAL' });
      expect(awaitingApproval.version).toBeGreaterThan(running.version);
      answerEvent(1, 'PENDING');
      expect(snapshot().pendingAttention).toBe('BOTH');
      service.publishSnapshot();
      expect(emit).toHaveBeenLastCalledWith({ kind: 'SNAPSHOT', runs: [snapshot()] });

      now = 201;
      expect(runtime.getApproval('first')?.status).toBe('EXPIRED');
      expect(snapshot().pendingAttention).toBe('USER_INPUT');
      answerEvent(2, 'COMPLETED');
      expect(snapshot()).not.toHaveProperty('pendingAttention');
      addApproval('second', 300);
      runtime.decideApproval('second', 'APPROVED');
      expect(snapshot()).not.toHaveProperty('pendingAttention');
      addApproval('last', 300);
      runtime.transitionRun(run.id, 'CANCELLING');
      expect(snapshot().status).toBe('CANCELLING');
      expect(snapshot()).not.toHaveProperty('pendingAttention');
      expect(snapshot().startedAt).toBe(running.startedAt);
    } finally {
      service.dispose();
    }
  });

  it.each([
    { manuallyStopped: true, status: 'INTERRUPTED' as const, reason: 'USER_STOP' },
    { manuallyStopped: false, status: 'INTERRUPTED' as const, reason: undefined },
    { manuallyStopped: true, status: 'FAILED' as const, reason: undefined }
  ])(
    'preserves the terminal stop reason for manual=$manuallyStopped status=$status',
    ({ manuallyStopped, status, reason }) => {
      const service = new RecentRunProjectionService(vi.fn(), () => 1_000);
      let now = 100;
      const runtime = new NodeRuntimeState(
        () => 'node-1',
        () => ({
          id: 'workspace-1',
          path: '/workspace',
          kind: 'DIRECTORY',
          gitSummary: null,
          createdAt: 1,
          updatedAt: 1
        }),
        () => now++,
        (changedRun, changedSession, userMessage) =>
          service.record(changedRun, changedSession, userMessage)
      );
      try {
        const activeSession = runtime.createAgentSession({
          workspaceId: 'workspace-1',
          runner: 'codex',
          externalSessionId: 'session-1',
          cwd: '/workspace'
        });
        const created = runtime.createMessageRun({
          sessionId: activeSession.id,
          clientMessageId: 'stopped-message',
          content: 'Please work',
          initiatedByUserId: 7
        });
        runtime.transitionRun(created.run.id, 'RUNNING');
        if (manuallyStopped) runtime.transitionRun(created.run.id, 'CANCELLING');
        expect(service.snapshot()[0]).not.toHaveProperty('interruptionReason');

        const completed = runtime.finishRun(created.run.id, status);
        expect(completed.status).toBe(status);
        expect(completed.interruptionReason).toBe(reason);
        expect(service.snapshot()[0]).toEqual(
          expect.objectContaining({ runId: created.run.id, status })
        );
        expect(service.snapshot()[0]?.interruptionReason).toBe(reason);

        runtime.createMessageRun({
          sessionId: activeSession.id,
          clientMessageId: 'next-message',
          content: 'Continue',
          initiatedByUserId: 7
        });
        expect(service.snapshot()[0]?.status).toBe('RUNNING');
        expect(service.snapshot()[0]).not.toHaveProperty('interruptionReason');
      } finally {
        service.dispose();
      }
    }
  );

  it.each([
    {
      name: 'session origin longer than the preview limit',
      input: `${serializeComposerTag('mar_session_origin', {
        sessionId: 'origin-session',
        name: 'c'.repeat(480)
      })}\nPlease   review\nthis change`,
      expected: 'Please review this change'
    },
    {
      name: 'Goal objective without internal instructions',
      input: serializeComposerTag('mar_goal_start', {
        objective: 'Review <workspace> & fix issues',
        instruction: 'Internal instructions'
      }),
      expected: 'Review <workspace> & fix issues'
    },
    {
      name: 'steer message without its instruction wrapper',
      input: serializeComposerTag('mar_steer', { message: 'Please continue' }),
      expected: 'Please continue'
    },
    {
      name: 'scheduled objective',
      input: serializeComposerTag('mar_schedule', { objective: 'Check the workspace' }),
      expected: 'Check the workspace'
    },
    {
      name: 'literal markup in a code example',
      input: 'Explain this:\n```xml\n<mar_restart />\n```',
      expected: 'Explain this: ```xml <mar_restart /> ```'
    }
  ])('publishes only visible message text for $name', ({ input, expected }) => {
    const emit = vi.fn();
    const service = new RecentRunProjectionService(emit, () => 1_000);
    try {
      service.record(run('RUNNING', 1, 100), session(), input);
      expect(service.snapshot()[0]?.userMessage).toBe(expected);
      expect(emit).toHaveBeenLastCalledWith({
        kind: 'UPDATE',
        run: expect.objectContaining({ userMessage: expected })
      });
    } finally {
      service.dispose();
    }
  });

  it.each([
    ['restart', serializeComposerTag('mar_restart', {})],
    [
      'Goal continuation',
      serializeComposerTag('mar_goal_continue', {
        objective: 'Internal objective',
        instruction: 'Continue internally'
      })
    ],
    [
      'session origin only',
      serializeComposerTag('mar_session_origin', { sessionId: 'origin-session', name: 'Peer' })
    ]
  ])('does not expose %s or replace a valid summary with it', (_name, input) => {
    const emit = vi.fn();
    const service = new RecentRunProjectionService(emit, () => 1_000);
    try {
      service.record(run('RUNNING', 1, 100), session(), input);
      expect(service.snapshot()[0]).not.toHaveProperty('userMessage');
      expect(emit.mock.lastCall?.[0].run).not.toHaveProperty('userMessage');

      service.record(run('RUNNING', 2, 200), session(), 'User request');
      service.record(run('SUCCEEDED', 3, 300), session(), input);
      expect(service.snapshot()[0]?.userMessage).toBe('User request');
      expect(emit).toHaveBeenLastCalledWith({
        kind: 'UPDATE',
        run: expect.objectContaining({ userMessage: 'User request', status: 'SUCCEEDED' })
      });

      service.record(
        { ...run('RUNNING', 1, 500), id: 'run-2', createdAt: 400, startedAt: 400 },
        session(),
        input
      );
      expect(service.snapshot()[0]).not.toHaveProperty('userMessage');
    } finally {
      service.dispose();
    }
  });

  it('locks in the start time when a Run accepts input and does not reorder on terminal update', () => {
    const emit = vi.fn();
    const service = new RecentRunProjectionService(emit, () => 1_000);
    service.record(run('RUNNING', 1, 100), session());
    expect(service.snapshot()[0]).toMatchObject({ startedAt: 100, sortAt: 100 });
    service.record(run('RUNNING', 3, 300), session());
    service.record(run('SUCCEEDED', 4, 400), session());
    expect(service.snapshot()[0]).toMatchObject({
      status: 'SUCCEEDED',
      startedAt: 100,
      completedAt: 400,
      sortAt: 100
    });
    service.dispose();
  });

  it('ignores internal Runs without an initiating user', () => {
    const emit = vi.fn();
    const service = new RecentRunProjectionService(emit);
    const { initiatedByUserId: _initiatedByUserId, ...internal } = run('RUNNING', 1, 100);
    void _initiatedByUserId;
    service.record(internal, session());
    expect(service.snapshot()).toEqual([]);
    expect(emit).not.toHaveBeenCalled();
    service.dispose();
  });

  it('ignores temporary sessions without a native Runner identity', () => {
    const emit = vi.fn();
    const service = new RecentRunProjectionService(emit);
    service.record(run('RUNNING', 1, 100), { ...session(), externalSessionId: null });
    expect(service.snapshot()).toEqual([]);
    expect(emit).not.toHaveBeenCalled();
    service.dispose();
  });

  it('projects an upgraded identity as the official session with the same user message', () => {
    const emit = vi.fn();
    const service = new RecentRunProjectionService(emit);
    const runtime = new NodeRuntimeState(
      () => 'node-1',
      (id) =>
        id === 'workspace-1'
          ? {
              id,
              path: '/workspace',
              kind: 'DIRECTORY',
              gitSummary: null,
              createdAt: 1,
              updatedAt: 1
            }
          : undefined,
      () => 100,
      (changedRun, changedSession, userMessage) =>
        service.record(changedRun, changedSession, userMessage)
    );
    const bootstrap = runtime.createAgentSession({
      workspaceId: 'workspace-1',
      runner: 'codex',
      cwd: '/workspace'
    });
    runtime.createMessageRun({
      sessionId: bootstrap.id,
      clientMessageId: 'message-1',
      content: 'Continue investigating',
      initiatedByUserId: 7
    });
    expect(emit).not.toHaveBeenCalled();

    runtime.promoteSessionIdentity(bootstrap.id, 'native-session-1');

    expect(service.snapshot()).toEqual([
      expect.objectContaining({
        sessionId: 'native-session-1',
        userMessage: 'Continue investigating'
      })
    ]);
    service.dispose();
  });

  it('continuous Runs update the summary only from real user messages and ignore internal Goal continuations', () => {
    const service = new RecentRunProjectionService(vi.fn());
    const runtime = new NodeRuntimeState(
      () => 'node-1',
      () => ({
        id: 'workspace-1',
        path: '/workspace',
        kind: 'DIRECTORY',
        gitSummary: null,
        createdAt: 1,
        updatedAt: 1
      }),
      () => 100,
      (changedRun, changedSession, userMessage) =>
        service.record(changedRun, changedSession, userMessage)
    );
    const activeSession = runtime.createAgentSession({
      workspaceId: 'workspace-1',
      runner: 'codex',
      externalSessionId: 'session-1',
      cwd: '/workspace'
    });
    const created = runtime.createMessageRun({
      sessionId: activeSession.id,
      clientMessageId: 'message-1',
      content: 'First user message',
      initiatedByUserId: 7
    });
    runtime.createQueueItem({
      sessionId: activeSession.id,
      clientMessageId: 'message-2',
      content: 'User intervention',
      initiatedByUserId: 7
    });
    runtime.claimNextQueueItem(activeSession.id);
    expect(service.snapshot()[0]).toMatchObject({ userMessage: 'User intervention' });

    runtime.createQueueItem({
      sessionId: activeSession.id,
      clientMessageId: 'goal:continue-1',
      content: 'Goal Continue',
      initiatedByUserId: 7
    });
    runtime.claimNextQueueItem(activeSession.id);
    runtime.transitionRun(created.run.id, 'RUNNING');
    expect(service.snapshot()[0]).toMatchObject({ userMessage: 'User intervention' });
    service.dispose();
  });

  it('keeps the real user message summary when Conversation echoes attachment-enriched Runner input', () => {
    const service = new RecentRunProjectionService(vi.fn());
    const runtime = new NodeRuntimeState(
      () => 'node-1',
      () => ({
        id: 'workspace-1',
        path: '/workspace',
        kind: 'DIRECTORY',
        gitSummary: null,
        createdAt: 1,
        updatedAt: 1
      }),
      () => 100,
      (changedRun, changedSession, userMessage) =>
        service.record(changedRun, changedSession, userMessage)
    );
    const activeSession = runtime.createAgentSession({
      workspaceId: 'workspace-1',
      runner: 'codex',
      externalSessionId: 'session-1',
      cwd: '/workspace'
    });
    const created = runtime.createMessageRun({
      sessionId: activeSession.id,
      clientMessageId: 'message-with-attachment',
      content: 'Read the attachment',
      initiatedByUserId: 7
    });
    const runnerInput =
      'Read the attachment\n\nAttachments available in the Workspace:\n- .mar/temp-files/run/notes.pdf';

    runtime.updatePreparingTurnMessage(created.run.id, runnerInput, []);
    runtime.transitionRun(created.run.id, 'RUNNING');

    expect(runtime.currentRunMessageText(created.run.id)).toBe(runnerInput);
    expect(service.snapshot()[0]).toMatchObject({ userMessage: 'Read the attachment' });
    service.dispose();
  });

  it('replaces an older Run with a new Run in the same session without inheriting the old Run time', () => {
    const service = new RecentRunProjectionService(vi.fn(), () => 1_000);
    service.record(run('INTERRUPTED', 5, 300), session());
    service.record(
      {
        ...run('RUNNING', 2, 500),
        id: 'run-2',
        clientMessageId: 'message-2',
        createdAt: 400,
        startedAt: 400
      },
      session(),
      `  Fix\n${'issue'.repeat(120)}  `
    );
    service.record(run('INTERRUPTED', 6, 600), session());
    expect(service.snapshot()).toEqual([
      expect.objectContaining({
        runId: 'run-2',
        sessionId: 'session-1',
        status: 'RUNNING',
        createdAt: 400,
        startedAt: 400,
        completedAt: null,
        sortAt: 400,
        userMessage: `Fix ${'issue'.repeat(99)}i`
      })
    ]);
    service.dispose();
  });

  it('keeps a cleared parent classification as MAIN in the cached reconnect snapshot', () => {
    const emit = vi.fn();
    const service = new RecentRunProjectionService(emit, () => 1_000);
    try {
      service.record(run('RUNNING', 1, 100), { ...session(), parentSessionId: 'parent-1' });
      expect(service.snapshot()[0]).toMatchObject({ sessionGroup: 'CHILD' });

      service.clearSessionParent('workspace-1', 'session-1');
      service.publishSnapshot();

      expect(service.snapshot()[0]).toMatchObject({ sessionGroup: 'MAIN' });
      expect(emit).toHaveBeenLastCalledWith({
        kind: 'SNAPSHOT',
        runs: [expect.objectContaining({ sessionId: 'session-1', sessionGroup: 'MAIN' })]
      });
    } finally {
      service.dispose();
    }
  });

  it('keeps Work sessions with the same local ID in separate Workspaces across reconnects', () => {
    const service = new RecentRunProjectionService(vi.fn(), () => 1000);
    try {
      service.record(run('RUNNING', 1, 100), session());
      service.record(
        { ...run('RUNNING', 1, 200), id: 'run-2', workspaceId: 'workspace-2' },
        { ...session(), workspaceId: 'workspace-2' }
      );
      expect(
        service
          .snapshot()
          .map((item) => item.workspaceId)
          .sort()
      ).toEqual(['workspace-1', 'workspace-2']);
    } finally {
      service.dispose();
    }
  });

  it('keeps separate tasks for different initiating users in the same session', () => {
    const service = new RecentRunProjectionService(vi.fn(), () => 1_000);
    service.record(run('RUNNING', 1, 100), session());
    service.record(
      {
        ...run('RUNNING', 1, 200),
        id: 'run-user-8',
        clientMessageId: 'message-user-8',
        initiatedByUserId: 8,
        createdAt: 190
      },
      session()
    );
    expect(service.snapshot().map((item) => [item.userId, item.runId])).toEqual([
      [8, 'run-user-8'],
      [7, 'run-1']
    ]);
    service.dispose();
  });
});

it('keeps a hosted Run through reconnect, gates old peers and drops deleted targets', () => {
  const emit = vi.fn();
  const service = new RecentRunProjectionService(emit, () => 200);
  try {
    const target = { nodeId: 'node-1', userId: 7, conversationId: 'c', runId: 'r', startedAt: 100 };
    service.projectConversation({ ...target, status: 'RUNNING', userMessage: 'first' });
    service.publishSnapshot();
    expect(emit.mock.calls).toEqual([[{ kind: 'SNAPSHOT', runs: [] }]]);
    service.setFeatures({ conversationRecentRuns: true });
    service.projectConversation({ ...target, status: 'RUNNING', userMessage: 'next  line' });
    service.projectConversation({
      ...target,
      status: 'INTERRUPTED',
      completedAt: 150,
      userStop: true
    });
    service.publishSnapshot();
    expect(emit).toHaveBeenLastCalledWith({
      kind: 'SNAPSHOT',
      runs: [
        expect.objectContaining({
          targetType: 'CONVERSATION',
          userMessage: 'next line',
          interruptionReason: 'USER_STOP',
          version: 3
        })
      ]
    });
    service.record(run('RUNNING', 1, 100), session());
    service.setFeatures({});
    service.publishSnapshot();
    expect(emit).toHaveBeenLastCalledWith({
      kind: 'SNAPSHOT',
      runs: [expect.objectContaining({ sessionId: 'session-1' })]
    });
    service.setFeatures({ conversationRecentRuns: true });
    service.publishSnapshot();
    expect(emit).toHaveBeenLastCalledWith({
      kind: 'SNAPSHOT',
      runs: expect.arrayContaining([
        expect.objectContaining({ conversationId: 'c' }),
        expect.objectContaining({ sessionId: 'session-1' })
      ])
    });
    service.forgetConversation(7, 'c');
    expect(service.snapshot()).toEqual([expect.objectContaining({ sessionId: 'session-1' })]);
  } finally {
    service.dispose();
  }
});

it('retains a newly finished long chat in a full mixed reconnect snapshot', () => {
  const service = new RecentRunProjectionService(vi.fn(), () => 1000);
  try {
    const chat = {
      userId: 7,
      nodeId: 'node-1',
      conversationId: 'chat',
      runId: 'long',
      startedAt: 20
    };
    service.projectConversation({ ...chat, status: 'RUNNING' });
    for (let i = 0; i < 100; i++)
      service.record(
        { ...run('SUCCEEDED', 1, 300 + i), sessionId: 's' + i, id: 'r' + i },
        session()
      );
    service.projectConversation({ ...chat, status: 'SUCCEEDED', completedAt: 999 });
    const ids = service.snapshot().map((item) => item.runId);
    expect(ids).toContain('long');
    expect(ids).not.toContain('r0');
  } finally {
    service.dispose();
  }
});
