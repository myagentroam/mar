import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { NodeRuntimeState } from '../../src/runtime-state.js';
import { SessionQueryService } from '../../src/session/session-query-service.js';
import { RunWorkbenchService } from '../../src/service/run-workbench-service.js';
import { SessionLifecycleService } from '../../src/session/session-lifecycle-service.js';
import { WorkspaceQueueWorkbenchService } from '../../src/workspace/workspace-queue-workbench-service.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  );
});
async function fixture(capabilities: string[] = ['approval.respond']) {
  const root = await mkdtemp(join(tmpdir(), 'mar-cli-context-'));
  directories.push(root);
  const workspaces = ['local', 'foreign'].map((id) => ({
    id,
    path: join(root, id),
    kind: 'DIRECTORY' as const,
    gitSummary: null,
    createdAt: 1,
    updatedAt: 1
  }));
  await Promise.all(workspaces.map(({ path }) => mkdir(path)));
  const workspace = (id: string) => workspaces.find((value) => value.id === id);
  const runtime = new NodeRuntimeState(() => 'node', workspace);
  const sessions = workspaces.map((value) =>
    runtime.createAgentSession({
      workspaceId: value.id,
      runner: 'codex',
      cwd: value.path,
      externalSessionId: 'native-' + value.id
    })
  );
  const history = vi.fn();
  const segments = vi.fn();
  const goal = vi.fn(() => ({ status: 'active' }));
  const queries = new SessionQueryService({
    queuedCount: () => 0,
    runtime,
    workspace,
    goal,
    resolve: async (id) => runtime.getAgentSession(id),
    similar: () => undefined,
    present: (session) => ({ ...session, runtime: { capabilities } }),
    history,
    segments,
    historyQuery: {} as never,
    context: { read: vi.fn() } as never,
    runners: {} as never,
    discover: async () => [],
    workspaceIdForCwd: (cwd) => workspaces.find((value) => value.path === cwd)?.id
  });
  return { runtime, sessions, queries, history, segments, goal, workspace };
}

it('reads cold Session details and queues without loading or resuming the Session', async () => {
  const f = await fixture();
  const saved = f.sessions[0]!;
  const foreign = f.sessions[1]!;
  f.runtime.removeAgentSession(saved.id);
  const resolve = vi.fn(async (id: string, registeredOnly?: boolean) => {
    expect(registeredOnly).toBe(true);
    return [saved, foreign].find((session) => session.id === id);
  });
  const queries = new SessionQueryService({
    queuedCount: () => 0,
    runtime: f.runtime,
    workspace: f.workspace,
    resolve,
    similar: () => undefined,
    present: (session) => ({ ...session, runtime: { capabilities: [] } }),
    goal: () => null,
    history: f.history,
    segments: f.segments,
    historyQuery: {} as never,
    context: {} as never,
    runners: {} as never,
    discover: async () => [],
    workspaceIdForCwd: () => undefined
  }).operations();
  const emit = vi.fn();
  const coordinator = { resume: vi.fn() };
  const queues = new WorkspaceQueueWorkbenchService({
    runtime: f.runtime,
    resolve,
    coordinator: coordinator as never,
    emit,
    prepareInput: (_runner, input) => input
  }).operations();
  const input = { workspaceId: saved.workspaceId, sessionId: saved.id, registeredOnly: true };
  const compact = await queries['session.get']!({ ...input, view: 'marctl' });
  expect(compact).toMatchObject({
    view: 'marctl',
    workspaceId: saved.workspaceId,
    session: {
      id: saved.id,
      status: 'IDLE',
      runId: null,
      queuedCount: 0,
      latestMessage: null,
      recentTools: []
    }
  });
  expect(await queries['session.get']!(input)).toMatchObject({ session: { id: saved.id } });
  await expect(
    Promise.all([
      queries['session.runs']!(input),
      queues['workspace.queue.get']!(input),
      queries['session.goal.get']!(input)
    ])
  ).resolves.toEqual([
    { runs: [] },
    { queue: { version: 0, paused: false, items: [] } },
    { goal: null }
  ]);
  for (const sessionId of ['missing', foreign.id])
    await expect(queues['workspace.queue.get']!({ ...input, sessionId })).rejects.toThrow(
      'SESSION_NOT_FOUND'
    );
  await expect(queues['workspace.queue.pause']!(input)).rejects.toThrow('SESSION_NOT_FOUND');
  expect(f.runtime.getAgentSession(saved.id)).toBeUndefined();
  expect(f.runtime.activeWorkspaceLeaseCount()).toBe(0);
  expect(emit).not.toHaveBeenCalled();
  expect(coordinator.resume).not.toHaveBeenCalled();
});

it('returns only the explicit current Workspace and scoped canonical Session', async () => {
  const { queries, sessions, runtime } = await fixture();
  const local = sessions[0]!;
  const operations = queries.operations();
  expect(await operations['session.cli.context']!({ workspaceId: 'local' })).toMatchObject({
    workspace: { id: 'local' },
    session: null,
    run: null
  });
  runtime.promoteSessionIdentity(local.id, 'promoted-local');
  expect(
    await operations['session.cli.context']!({ workspaceId: 'local', sessionId: local.id })
  ).toMatchObject({ session: { id: 'promoted-local' } });
  await expect(
    operations['session.cli.context']!({ workspaceId: 'local', sessionId: sessions[1]!.id })
  ).rejects.toThrow('SESSION_NOT_FOUND');
  await expect(operations['session.cli.context']!({ workspaceId: 'missing' })).rejects.toThrow(
    'WORKSPACE_NOT_FOUND'
  );
});

it('rejects foreign Session reads before history, context or Goal lookup', async () => {
  const { queries, sessions, history, segments, goal } = await fixture();
  for (const operation of [
    'session.get',
    'session.runs',
    'session.turns.list',
    'session.context.read',
    'session.goal.get'
  ]) {
    await expect(
      queries.operations()[operation]!({
        workspaceId: 'local',
        sessionId: sessions[1]!.id,
        unit: 'SEGMENT'
      })
    ).rejects.toThrow('SESSION_NOT_FOUND');
  }
  expect(() =>
    queries.operations()['session.events.read']!({
      workspaceId: 'local',
      sessionId: sessions[1]!.id
    })
  ).toThrow('SESSION_NOT_FOUND');
  expect(history).not.toHaveBeenCalled();
  expect(segments).not.toHaveBeenCalled();
  expect(goal).not.toHaveBeenCalled();
});

it('keeps B failure and public output distinct from A and C in the same Run', async () => {
  const { runtime, sessions, queries } = await fixture();
  const { id: sessionId, workspaceId } = sessions[0]!;
  const read = (selection: object) =>
    queries.operations()['session.get']!({
      sessionId,
      workspaceId,
      registeredOnly: true,
      view: 'marctl',
      __personalAgentRevision: 1,
      ...selection
    });
  const { run } = runtime.createMessageRun({ sessionId, clientMessageId: 'A', content: 'same' });
  for (const clientMessageId of ['B', 'C'])
    runtime.createQueueItem({ sessionId, clientMessageId, content: 'same' });
  expect(await read({ clientMessageId: 'B' })).toMatchObject({ status: 'QUEUED' });
  const finish = (name: string, status: 'SUCCEEDED' | 'FAILED') => {
    const execution = runtime.createExecution(run.id);
    runtime.appendRunEvent({
      runId: execution.id,
      sequence: runtime.lastRunSequence(run.id) + 1,
      eventType: 'run.running',
      status: 'RUNNING',
      payload: {}
    });
    runtime.appendRunEvent({
      runId: execution.id,
      sequence: runtime.lastRunSequence(run.id) + 1,
      eventType: 'conversation.item',
      payload: {
        itemId: name,
        kind: 'assistant_message',
        status: 'COMPLETED',
        payload: {
          text: name === 'A' ? '🌐'.repeat(4097) : 'reply ' + name,
          privateField: 'hidden'
        }
      }
    });
    runtime.appendRunEvent({
      runId: execution.id,
      sequence: runtime.lastRunSequence(run.id) + 1,
      eventType: status === 'FAILED' ? 'run.failed' : 'run.completed',
      payload: {},
      status
    });
  };
  finish('A', 'SUCCEEDED');
  expect(await read({ clientMessageId: 'A' })).toMatchObject({
    text: '🌐'.repeat(4096),
    truncated: true
  });
  const turnId = runtime.claimNextQueueItem(sessionId)!.turn.id;
  expect(await read({})).toMatchObject({ activeTurnId: turnId });
  finish('B', 'FAILED');
  const b = await read({ clientMessageId: 'B' });
  expect(b).toMatchObject({
    view: 'turn',
    turnId,
    status: 'FAILED',
    text: 'reply B',
    truncated: false
  });
  expect(JSON.stringify(b)).not.toContain('hidden');
  runtime.claimNextQueueItem(sessionId);
  finish('C', 'SUCCEEDED');
  runtime.finishRun(run.id, 'SUCCEEDED');
  runtime.removeTerminalRun(run.id);
  expect(await read({})).toMatchObject({ activeTurnId: null });
  expect(await read({ turnId })).toEqual(b);
  expect(await read({ clientMessageId: 'B' })).toEqual(b);
  expect(await read({ clientMessageId: 'C' })).toMatchObject({
    status: 'SUCCEEDED',
    text: 'reply C'
  });
  expect(await read({ clientMessageId: 'missing' })).toEqual({
    view: 'turn',
    sessionId,
    workspaceId,
    status: 'UNKNOWN',
    clientMessageId: 'missing'
  });
});

it('exposes only the exact public approval to a prepared Personal Agent for the initiating user', async () => {
  const capabilities: string[] = [];
  const { runtime, sessions, queries } = await fixture(capabilities);
  const session = sessions[0]!;
  const run = runtime.createMessageRun({
    sessionId: session.id,
    clientMessageId: 'work',
    content: 'inspect',
    initiatedByUserId: 7
  }).run;
  const a = runtime.createApproval({
    runId: run.id,
    approvalId: 'approval-a',
    expiresAt: Date.now() + 60000,
    payload: { toolName: 'read', input: { path: 'report' }, privateField: 'not-public' }
  });
  const get = queries.operations()['session.get']!;
  const input = {
    sessionId: session.id,
    workspaceId: session.workspaceId,
    view: 'marctl',
    runId: run.id,
    approvalId: a.id,
    __personalAgentRevision: 1,
    __requestUserId: 7
  };
  await expect(get(input)).rejects.toThrow('NODE_OPERATION_UNSUPPORTED');
  capabilities.push('approval.respond');
  const result = await get(input);
  expect(result).toMatchObject({ view: 'approval', details: { input: { path: 'report' } } });
  expect(JSON.stringify(result)).not.toContain('not-public');
  await expect(get({ ...input, __requestUserId: 8 })).rejects.toThrow();
  await expect(get({ ...input, runId: 'another' })).rejects.toThrow('APPROVAL_NOT_FOUND');
  runtime.decideApproval(a.id, 'REJECTED');
  await expect(get(input)).rejects.toThrow('APPROVAL_NOT_FOUND');
});
it('does not expose or decide a pending approval once cancellation starts', async () => {
  const { runtime, sessions, queries } = await fixture();
  const session = sessions[0]!;
  const run = runtime.createMessageRun({
    sessionId: session.id,
    clientMessageId: 'cancel',
    content: 'work',
    initiatedByUserId: 7
  }).run;
  const execution = runtime.createExecution(run.id);
  const approval = runtime.createApproval({
    runId: execution.id,
    approvalId: 'pending',
    expiresAt: Date.now() + 60000,
    payload: { command: 'pwd' }
  });
  const target = {
    workspaceId: session.workspaceId,
    sessionId: session.id,
    runId: run.id,
    approvalId: approval.id,
    __requestUserId: 7
  };
  const read = () =>
    queries.operations()['session.get']!({ ...target, __personalAgentRevision: 1, view: 'marctl' });
  expect(await read()).toMatchObject({ view: 'approval', runId: run.id });
  const control = vi.fn(),
    emitRun = vi.fn();
  const service = new RunWorkbenchService({
    runtime,
    control,
    emitRun,
    pauseQueue: vi.fn(),
    readImage: vi.fn(),
    respondUserInput: vi.fn(),
    runInterrupted: vi.fn(),
    markInterrupted: vi.fn()
  });
  const summary = () =>
    queries.operations()['session.get']!({
      workspaceId: session.workspaceId,
      sessionId: session.id,
      view: 'marctl',
      __personalAgentRevision: 1,
      __requestUserId: 7
    });
  expect(await summary()).toMatchObject({
    session: { pendingApprovals: [{ approvalId: approval.id }] }
  });
  runtime.transitionRun(run.id, 'CANCELLING');
  expect(await summary()).toMatchObject({ session: { pendingApprovals: [] } });
  await expect(read()).rejects.toThrow('APPROVAL_NOT_FOUND');
  expect(() =>
    service.operations()['run.approval.decide']!({ ...target, decision: 'APPROVED' })
  ).toThrow('APPROVAL_NOT_FOUND');
  expect(control).not.toHaveBeenCalled();
  expect(emitRun).not.toHaveBeenCalled();
});

it('projects only the active owner’s pending questions with their exact conversation item IDs', async () => {
  const { runtime, sessions, queries } = await fixture(['user-input.respond']);
  const session = sessions[0]!;
  const run = runtime.createMessageRun({
    sessionId: session.id,
    clientMessageId: 'question-view',
    content: 'work',
    initiatedByUserId: 7
  }).run;
  const execution = runtime.createExecution(run.id);
  const question = {
    id: 'platform',
    prompt: 'Choose a platform',
    input: 'SINGLE_SELECT',
    options: [{ value: 'linux', label: 'Linux', description: null }],
    allowOther: false
  };
  runtime.appendRunEvent({
    runId: execution.id,
    sequence: 1,
    eventType: 'conversation.item',
    payload: {
      itemId: 'notify-item',
      kind: 'user_input_request',
      status: 'PENDING',
      payload: { requestId: 'answer-request', questions: [question], runnerPrivate: 'hidden' }
    }
  });
  const query = queries.operations()['session.get']!;
  const request = {
    workspaceId: session.workspaceId,
    sessionId: session.id,
    registeredOnly: true,
    view: 'questions',
    __personalAgentRevision: 2,
    __requestUserId: 7
  };

  expect(await query(request)).toEqual({
    view: 'questions',
    workspaceId: session.workspaceId,
    sessionId: session.id,
    runId: run.id,
    requests: [
      {
        requestId: 'answer-request',
        itemId: 'notify-item',
        questions: [question]
      }
    ]
  });
  await expect(query({ ...request, __requestUserId: 8 })).rejects.toThrow(
    'RUN_OWNED_BY_ANOTHER_USER'
  );
  await expect(query({ ...request, __personalAgentRevision: undefined })).rejects.toThrow(
    'RESOURCE_ACCESS_DENIED'
  );
  expect(
    await query({
      ...request,
      workspaceId: sessions[1]!.workspaceId,
      sessionId: sessions[1]!.id
    })
  ).toEqual({
    view: 'questions',
    workspaceId: sessions[1]!.workspaceId,
    sessionId: sessions[1]!.id,
    runId: null,
    requests: []
  });
});

it('validates scoped question answers against the live request before calling the Runner', async () => {
  const { runtime, sessions } = await fixture(['user-input.respond']);
  const session = sessions[0]!;
  const run = runtime.createMessageRun({
    sessionId: session.id,
    clientMessageId: 'question-answer',
    content: 'work',
    initiatedByUserId: 7
  }).run;
  const execution = runtime.createExecution(run.id);
  runtime.appendRunEvent({
    runId: execution.id,
    sequence: 1,
    eventType: 'conversation.item',
    payload: {
      itemId: 'notify-item',
      kind: 'user_input_request',
      status: 'PENDING',
      payload: {
        requestId: 'answer-request',
        questions: [
          {
            id: 'platform',
            prompt: 'Choose a platform',
            input: 'SINGLE_SELECT',
            options: [{ value: 'linux', label: 'Linux', description: null }],
            allowOther: false
          },
          {
            id: 'notes',
            prompt: 'Additional details',
            input: 'SHORT_TEXT',
            options: [],
            allowOther: true
          }
        ]
      }
    }
  });
  const respondUserInput = vi.fn();
  const service = new RunWorkbenchService({
    runtime,
    readImage: vi.fn(),
    respondUserInput,
    pauseQueue: vi.fn(),
    runInterrupted: vi.fn(),
    emitRun: vi.fn(),
    control: vi.fn(),
    markInterrupted: vi.fn()
  });
  const respond = service.operations()['run.user-input.respond']!;
  const target = {
    workspaceId: session.workspaceId,
    sessionId: session.id,
    runId: run.id,
    requestId: 'answer-request',
    __requestUserId: 7
  };

  expect(() =>
    respond({ ...target, runId: execution.id, answers: { platform: ['linux'], notes: ['ok'] } })
  ).toThrow('USER_INPUT_NOT_FOUND');
  expect(() =>
    respond({ ...target, requestId: 'stale', answers: { platform: ['linux'], notes: [''] } })
  ).toThrow('USER_INPUT_NOT_FOUND');
  expect(() =>
    respond({
      ...target,
      expectedItemId: 'other-item',
      answers: { platform: ['linux'], notes: ['ok'] }
    })
  ).toThrow('USER_INPUT_NOT_FOUND');
  expect(() =>
    respond({ ...target, workspaceId: 'foreign', answers: { platform: ['linux'], notes: ['ok'] } })
  ).toThrow('USER_INPUT_NOT_FOUND');
  expect(() => respond({ ...target, answers: { platform: ['windows'], notes: ['ok'] } })).toThrow(
    'USER_INPUT_INVALID'
  );
  expect(() =>
    respond({ ...target, answers: { platform: ['linux'], notes: ['ok'], extra: ['x'] } })
  ).toThrow('USER_INPUT_INVALID');
  expect(
    respond({
      ...target,
      expectedItemId: 'notify-item',
      answers: { platform: ['linux'], notes: ['use the tested image'] }
    })
  ).toEqual({
    accepted: true
  });
  expect(respondUserInput).toHaveBeenCalledTimes(1);
  expect(respondUserInput).toHaveBeenCalledWith(execution.id, 'answer-request', {
    platform: ['linux'],
    notes: ['use the tested image']
  });
});
it('rejects foreign Run cancellation before changing its state or pausing its queue', async () => {
  const { runtime, sessions } = await fixture();
  const run = runtime.createMessageRun({
    sessionId: sessions[1]!.id,
    clientMessageId: 'foreign-message',
    content: 'fixture',
    initiatedByUserId: 7
  }).run;
  const pauseQueue = vi.fn();
  const control = vi.fn();
  const service = new RunWorkbenchService({
    runtime,
    pauseQueue,
    control,
    readImage: vi.fn(),
    respondUserInput: vi.fn(),
    runInterrupted: vi.fn(),
    emitRun: vi.fn(),
    markInterrupted: vi.fn()
  });
  expect(() =>
    service.operations()['run.cancel']!({ runId: run.id, workspaceId: 'local', __requestUserId: 7 })
  ).toThrow('RUN_NOT_FOUND');
  expect(runtime.getRun(run.id)?.status).toBe('RUNNING');
  expect(pauseQueue).not.toHaveBeenCalled();
  expect(control).not.toHaveBeenCalled();
});

it('preserves an explicitly requested CLI title across native promotion and automatic titles', async () => {
  const { runtime, workspace } = await fixture();
  const service = new SessionLifecycleService({
    runtime,
    database: () =>
      ({
        getWorkspace: workspace,
        getRunnerDefaults: () => [],
        saveRunnerDefaults: vi.fn()
      }) as never,
    runners: {
      product: () => ({
        name: 'codex',
        prepareExecutionContext: () => undefined,
        defaultConfiguration: () => ({
          runner: 'codex',
          model: 'target-default',
          effort: 'low',
          access: 'read-only'
        })
      })
    } as never,
    projection: {} as never,
    identity: {} as never,
    present: (session) => session,
    emitSession: vi.fn(),
    invalidateWorkspaceSessions: vi.fn(),
    execute: vi.fn(),
    interceptedSessionId: () => undefined
  });
  const input = {
    runner: 'codex',
    workspaceId: 'local',
    cwd: workspace('local')!.path,
    customTitle: 'fixer#42 Preserve title'
  };
  const created = (await service.operations()['session.create']!(input)) as {
    session: { id: string };
  };
  runtime.promoteSessionIdentity(created.session.id, 'native-titled');
  runtime.setRunnerTitleFromNative('native-titled', 'Automatically generated title');
  expect(runtime.getAgentSession('native-titled')).toMatchObject({
    customTitle: input.customTitle,
    titleSource: 'CUSTOM'
  });
  await expect(
    service.operations()['session.create']!({ ...input, customTitle: 42 })
  ).rejects.toThrow('SESSION_INVALID');
});

it('preserves inline images and delegated notification policy on Session startup', async () => {
  const execute = vi.fn(async (operation: string) => {
    if (operation === 'session.create')
      return { session: { id: 'bootstrap', runner: 'codex', workspaceId: 'local' } };
    return { run: { id: 'run' }, delivery: 'STARTED', idempotent: false };
  });
  const service = new SessionLifecycleService({
    database: () => ({}) as never,
    runtime: {
      getAgentSession: () => ({ id: 'native' }),
      getWorkspaceRun: (runId: string, workspaceId: string) =>
        runId === 'run' && workspaceId === 'local' ? { id: runId } : undefined,
      conversationTurnForRun: () => ({ id: 'turn', items: [] })
    } as never,
    runners: { require: () => ({ prepareExecutionContext: () => undefined }) } as never,
    projection: {} as never,
    identity: { wait: async () => 'native', reject: vi.fn() } as never,
    present: (session) => session,
    emitSession: vi.fn(),
    invalidateWorkspaceSessions: vi.fn(),
    execute,
    interceptedSessionId: () => undefined
  });
  const attachments = [{ name: 'screen.png', mime: 'image/png', dataBase64: 'cG5n' }];
  await service.operations()['session.start']!({
    workspaceId: 'local',
    runner: 'codex',
    clientMessageId: 'image-only',
    __suppressNotifications: true,
    content: '',
    attachments
  });
  expect(execute).toHaveBeenCalledWith(
    'session.message',
    expect.objectContaining({ content: '', attachments, __suppressNotifications: true })
  );
  execute.mockClear();
  await expect(
    service.operations()['session.start']!({
      clientMessageId: 'invalid-image',
      content: '',
      attachments: [{ ...attachments[0], dataBase64: 'invalid base64' }]
    })
  ).rejects.toThrow('MESSAGE_ATTACHMENTS_INVALID');
  expect(execute).not.toHaveBeenCalled();
});

it('returns bounded released Run summaries for read-only Session queries without restoring execution state', async () => {
  const { runtime, sessions, queries } = await fixture();
  const run = runtime.createMessageRun({
    sessionId: sessions[0]!.id,
    clientMessageId: 'fast-input',
    content: 'fixture'
  }).run;
  runtime.transitionRun(run.id, 'RUNNING');
  runtime.transitionRun(run.id, 'SUCCEEDED');
  runtime.removeTerminalRun(run.id);
  expect(runtime.getRun(run.id)).toBeUndefined();
  expect(runtime.listRunsForSession(run.sessionId)).toEqual([]);
  const result = await queries.operations()['session.runs']!({
    sessionId: run.sessionId,
    workspaceId: 'local'
  });
  expect(result).toMatchObject({
    runs: [expect.objectContaining({ id: run.id, sessionId: run.sessionId, status: 'SUCCEEDED' })]
  });
  runtime.resetAgentSessionHistory(run.sessionId, Date.now());
  expect(runtime.listRunsForSession(run.sessionId, { includeTerminal: true })).toEqual([]);
  expect(() =>
    runtime.adoptRun({
      runId: run.id,
      sessionId: run.sessionId,
      runner: run.runner,
      cwd: '/fixture'
    })
  ).toThrow('RUN_TERMINAL');
});

it('evicts old terminal summaries at the existing bound and migrates their native Session identity', async () => {
  const { runtime, sessions } = await fixture();
  let oldest = '';
  for (let index = 0; index < 1025; index++) {
    const run = runtime.createMessageRun({
      sessionId: sessions[0]!.id,
      clientMessageId: 'terminal-' + index,
      content: 'fixture'
    }).run;
    oldest ||= run.id;
    runtime.transitionRun(run.id, 'RUNNING');
    runtime.transitionRun(run.id, 'SUCCEEDED');
    runtime.removeTerminalRun(run.id);
  }
  runtime.promoteSessionIdentity(sessions[0]!.id, 'native-terminal');
  const summaries = runtime.listRunsForSession('native-terminal', { includeTerminal: true });
  expect(summaries).toHaveLength(1024);
  expect(summaries.some((run) => run.id === oldest)).toBe(false);
  expect(
    summaries.every((run) => run.sessionId === 'native-terminal' && run.status === 'SUCCEEDED')
  ).toBe(true);
});

it('pages registered Personal Agent history using only searchable message text', async () => {
  const { queries, sessions, segments } = await fixture();
  const session = sessions[0]!;
  const items = [
    { kind: 'tool_call', payload: { input: 'secret' } },
    { kind: 'user_message', payload: { text: 'pending', delivery: 'PENDING' } },
    { id: 'a', kind: 'assistant_message', payload: { text: 'x'.repeat(4001), raw: 'secret' } }
  ];
  segments.mockResolvedValue({
    segments: [{ sessionId: session.id, turnId: 'turn', items }],
    nextCursor: 'older'
  });
  const page = await queries.operations()['session.turns.list']!({
    workspaceId: session.workspaceId,
    sessionId: session.id,
    view: 'marctl',
    registeredOnly: true,
    unit: 'SEGMENT',
    __personalAgentRevision: 1,
    cursor: 'before',
    limit: 10
  });
  expect(segments).toHaveBeenCalledWith(session, { cursor: 'before', limit: 10 });
  expect(page).toEqual({
    view: 'history',
    workspaceId: session.workspaceId,
    sessionId: session.id,
    nextCursor: 'older',
    truncated: false,
    messages: [
      { turnId: 'turn', kind: 'assistant_message', text: 'x'.repeat(4000), truncated: true }
    ]
  });
});

it('retains the newest public messages in chronological order when a page overflows', async () => {
  const { queries, sessions, segments } = await fixture();
  const session = sessions[0]!;
  const items = Array.from({ length: 21 }, (_, i) => ({
    kind: 'assistant_message',
    payload: { text: String(i) }
  }));
  segments.mockResolvedValue({
    segments: [
      { sessionId: session.id, turnId: 'a', items: items.slice(0, 19) },
      { sessionId: session.id, turnId: 'b', items: items.slice(19) }
    ],
    nextCursor: 'older'
  });
  const result = await queries.operations()['session.turns.list']!({
    workspaceId: session.workspaceId,
    sessionId: session.id,
    registeredOnly: true,
    unit: 'SEGMENT',
    __personalAgentRevision: 1,
    limit: 10
  });
  expect(result).toMatchObject({
    truncated: true,
    nextCursor: 'older',
    messages: items.slice(1).map((item) => ({ text: item.payload.text }))
  });
});
