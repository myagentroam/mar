import { WorkspaceOperations } from '../../src/workspace-operations.js';
import { it, expect, vi } from 'vitest';
import { NodeRequestError } from '../../src/node-request-error.js';
import { ConversationCollaborationService } from '../../src/conversation-collaboration-service.js';
const source = { source: 'MANUAL' as const, userId: 3, conversationId: 'chat', revision: 7 };
const session = { id: 's', title: 'Work', runner: 'mar-agent', status: 'RUNNING', runId: 'r' };
const detail = {
  ...session,
  modelId: null,
  effort: null,
  queuedCount: 0,
  latestMessage: null,
  recentTools: [],
  pendingApprovals: [],
  pendingApprovalsTruncated: false
};
function fixture() {
  const execute = vi.fn().mockResolvedValue([[{ template_id: 'tpl' }]]);
  const directory = {
    wake: vi.fn(),
    inputs: {
      submitMessage: vi.fn(),
      executeCommand: vi.fn()
    },
    openTerminal: vi.fn(),
    nodes: vi.fn(async () => [{ id: 'node', name: 'Home', connected: true, canUseNode: true }]),
    workspaces: vi.fn(async () => [{ id: 'workspace', displayName: 'Documents' }]),
    authorizeConversation: vi.fn(async () => true),
    canUseWorkspace: vi.fn(async () => true),
    requestNode: vi.fn().mockResolvedValue({ view: 'marctl', session: detail, workspaceId: 'w' })
  };
  const network = vi.fn();
  const requestNode = vi.fn(
    async (
      ...args: Parameters<
        import('../../src/workspace-session.js').SessionDependencies['requestNode']
      >
    ) => {
      const [, op, data] = args;
      if (op === 'agent.network') return network(...args);
      if (op === 'session.get')
        return { session: { ...detail, runner: 'codex', id: data.sessionId, workspaceId: 'w' } };
      return directory.requestNode(...args);
    }
  );
  const work = new WorkspaceOperations({
    ...directory,
    sessions: {
      credentials: { environment: async () => ({}) } as never,
      secrets: { resolve: async () => ({}) },
      publicOrigin: undefined,
      requestNode,
      canUseWorkspace: directory.canUseWorkspace
    }
  });
  return {
    network,
    requestNode,
    work,
    service: new ConversationCollaborationService(
      { execute } as never,
      directory.authorizeConversation,
      work
    ),
    execute,
    directory
  };
}
it('retains a busy Workspace receipt off the user queue and refuses a moved source', async () => {
  const { directory, work } = fixture();
  const origin = {
    sourceNode: 'host',
    sourceWorkspace: 'w',
    conversationId: 's',
    messageId: 'm',
    revision: 1,
    userId: 3
  };
  const deliver = () => work.deliverWorkspaceReceipt(origin, 'watch', 'result');
  await expect(deliver()).rejects.toThrow('CONVERSATION_RUN_ACTIVE');
  directory.requestNode.mockResolvedValueOnce({
    view: 'marctl',
    session: { ...detail, runId: null, queuedCount: 1 },
    workspaceId: 'w'
  });
  await expect(deliver()).rejects.toThrow('CONVERSATION_RUN_ACTIVE');
  directory.requestNode.mockResolvedValueOnce({
    view: 'marctl',
    session: detail,
    workspaceId: 'wrong'
  });
  await expect(deliver()).rejects.toThrow('RESOURCE_ACCESS_DENIED');
  expect(directory.inputs.submitMessage).not.toHaveBeenCalled();
});
it('uses the exact receipt target permission, not directory visibility, and preserves lookup errors', async () => {
  const { service, directory } = fixture();
  const receiptTarget = vi.fn().mockResolvedValue({ nodeId: 'node', workspaceId: 'workspace' });
  directory.wake.mockReturnValue({ receiptTarget });
  const check = () =>
    service.invoke('host', {
      ...source,
      command: { action: 'receipt.check', subscriptionId: 'b73da34c-448e-410b-bf04-46898143cc76' }
    });
  directory.canUseWorkspace
    .mockResolvedValueOnce(false)
    .mockRejectedValueOnce(new Error('ECONNRESET'));
  await expect(check()).resolves.toEqual({ allowed: false });
  expect(directory.canUseWorkspace).toHaveBeenCalledWith(3, 'node', 'workspace');
  await expect(check()).rejects.toThrow('ECONNRESET');
  await expect(check()).resolves.toEqual({ allowed: true });
  receiptTarget.mockResolvedValueOnce(undefined);
  await expect(check()).resolves.toEqual({ allowed: false });
  expect(directory.canUseWorkspace).toHaveBeenCalledTimes(3);
  expect(directory.workspaces).not.toHaveBeenCalled();
});
it('matches remote references across the full visible directory before limiting results', async () => {
  const { service, directory } = fixture();
  const nodes = Array.from({ length: 101 }, (_, i) => ({
    id: String(i),
    name: 'Node ' + i,
    connected: true,
    canUseNode: true
  }));
  directory.nodes.mockResolvedValue(nodes);
  expect(
    await service.invoke('host', { ...source, command: { action: 'nodes', query: '100' } })
  ).toEqual({ nodes: [nodes[100]], truncated: false });
  for (const node of nodes.slice(0, 100)) node.name = '100';
  expect(
    await service.invoke('host', { ...source, command: { action: 'nodes', query: '100' } })
  ).toEqual({ nodes: [nodes[100]], truncated: false });
  nodes[0]!.name = 'Node 100';
  expect(
    await service.invoke('host', { ...source, command: { action: 'nodes', query: 'Node 100' } })
  ).toEqual({ nodes: [nodes[0], nodes[100]], truncated: false });
});
it('checks the source binding and template on each operation, including scheduled reads', async () => {
  const { service, execute, directory } = fixture();
  const read = () =>
    service.invoke('host', { ...source, command: { action: 'workspaces', query: 'docs' } });
  expect(await read()).toEqual({ workspaces: [], truncated: false });
  expect(execute).toHaveBeenCalledWith(
    expect.stringContaining('COALESCE(p.revision,d.collaboration_revision)=?'),
    [3, 'host', 'chat', 7]
  );
  execute.mockResolvedValueOnce([[]]);
  await expect(read()).rejects.toThrow('RESOURCE_ACCESS_DENIED');
  directory.authorizeConversation.mockResolvedValueOnce(false);
  await expect(read()).rejects.toThrow('RESOURCE_ACCESS_DENIED');
  expect(directory.nodes).toHaveBeenCalledTimes(1);
});
it('forwards only the public catalog, session and approval fields, including nested projections', async () => {
  const { service, directory } = fixture();
  const workspace = { nodeId: 'n', workspaceId: 'w' };
  const activity = {
    name: 'tool',
    summary: 'Review',
    at: 1,
    state: 'IN_PROGRESS',
    truncated: false
  };
  const summary = { ...session, latestActivity: { ...activity, kind: 'tool' } };
  const approval = {
    runId: 'r',
    approvalId: 'a',
    name: 'tool',
    summary: 'Review',
    truncated: false
  };
  const extra = { internal: 'not public' };
  directory.requestNode.mockResolvedValueOnce({
    view: 'marctl',
    sessions: [{ ...summary, ...extra, latestActivity: { ...summary.latestActivity, ...extra } }],
    nextCursor: null
  });
  expect(
    await service.invoke('host', { ...source, command: { ...workspace, action: 'list' } })
  ).toEqual({ view: 'marctl', sessions: [summary], nextCursor: null });
  const tool = { ...activity, runId: 'r' };
  directory.requestNode.mockResolvedValueOnce({
    view: 'marctl',
    workspaceId: 'w',
    session: {
      ...detail,
      ...extra,
      recentTools: [{ ...tool, ...extra }],
      pendingApprovals: [{ ...approval, input: 'private' }]
    }
  });
  expect(
    await service.invoke('host', {
      ...source,
      command: { ...workspace, action: 'view', sessionId: 's' }
    })
  ).toEqual({
    view: 'marctl',
    workspaceId: 'w',
    session: { ...detail, recentTools: [tool], pendingApprovals: [approval] }
  });
  const target = { workspaceId: 'w', sessionId: 's', runId: 'r', approvalId: 'a' };
  const item = {
    ...target,
    view: 'approval',
    expiresAt: Date.now() + 60000,
    details: { input: { command: 'pwd' } }
  };
  directory.requestNode.mockResolvedValueOnce({ ...item, details: { ...item.details, ...extra } });
  expect(
    await service.invoke('host', {
      ...source,
      command: { ...target, nodeId: 'n', action: 'approval.show' }
    })
  ).toEqual(item);
});
it('rejects malformed known public fields instead of passing arbitrary objects to the model', async () => {
  const { service, directory } = fixture();
  const workspace = { nodeId: 'n', workspaceId: 'w' };
  directory.requestNode.mockResolvedValueOnce({
    view: 'marctl',
    sessions: [{ ...session, latestActivity: null, title: { private: true } }]
  });
  await expect(
    service.invoke('host', { ...source, command: { ...workspace, action: 'list' } })
  ).rejects.toThrow('NODE_RESPONSE_INVALID');
  directory.requestNode.mockResolvedValueOnce({
    view: 'marctl',
    workspaceId: 'w',
    session: { ...detail, pendingApprovals: [{ raw: 'private' }] }
  });
  await expect(
    service.invoke('host', { ...source, command: { ...workspace, action: 'view', sessionId: 's' } })
  ).rejects.toThrow('NODE_RESPONSE_INVALID');
});
it('preserves the history relay deadline when searching from a hosted conversation', async () => {
  const { service, directory } = fixture();
  directory.requestNode.mockResolvedValueOnce({
    view: 'marctl',
    matches: [],
    nextCursor: null,
    partial: false,
    scan: { offset: 0, done: true }
  });
  await service.invoke('host', {
    ...source,
    command: { action: 'search', nodeId: 'n', workspaceId: 'w', query: 'needle' }
  });
  expect(directory.requestNode.mock.calls[0]?.[4]).toBe(30_000);
});
it('uses a scoped public session view, never a foreign workspace or raw runner response', async () => {
  const { service, directory } = fixture();
  const read = () =>
    service.invoke('host', {
      ...source,
      command: { action: 'view', nodeId: 'n', workspaceId: 'w', sessionId: 's' }
    });
  expect(await read()).toMatchObject({ session: { id: 's' } });
  expect(directory.requestNode).toHaveBeenCalledWith(
    'n',
    'session.get',
    { sessionId: 's', registeredOnly: true, workspaceId: 'w', view: 'marctl' },
    expect.objectContaining({ workspaceId: 'w', userId: 3 })
  );
  directory.requestNode.mockResolvedValueOnce({
    view: 'marctl',
    workspaceId: 'other',
    session: detail
  });
  await expect(read()).rejects.toThrow('NODE_RESPONSE_INVALID');
  directory.requestNode.mockResolvedValueOnce({ session: { id: 's' } });
  await expect(read()).rejects.toThrow('NODE_RESPONSE_INVALID');
});
it('rejects legacy, mismatched and cross-session results instead of reading the latest reply', async () => {
  const { service, directory } = fixture();
  const read = () =>
    service.invoke('host', {
      ...source,
      command: {
        action: 'history',
        nodeId: 'n',
        workspaceId: 'w',
        sessionId: 's',
        clientMessageId: 'B'
      }
    });
  await expect(read()).rejects.toThrow('NODE_RESPONSE_INVALID');
  const reply = {
    view: 'turn',
    sessionId: 's',
    workspaceId: 'w',
    clientMessageId: 'B',
    turnId: 't',
    status: 'FAILED',
    text: 'failure',
    truncated: false
  };
  for (const other of [
    { clientMessageId: 'C' },
    { sessionId: 'other' },
    { workspaceId: 'foreign' }
  ]) {
    directory.requestNode.mockResolvedValueOnce({ ...reply, ...other });
    await expect(read()).rejects.toThrow('NODE_RESPONSE_INVALID');
  }
  directory.requestNode.mockResolvedValueOnce({ ...reply, raw: 'private' });
  expect(await read()).toEqual(reply);
});
it('bounds the public approval after stripping extra fields and never decides an oversized operation', async () => {
  const { service, directory } = fixture();
  const target = { sessionId: 's', workspaceId: 'w', runId: 'r', approvalId: 'a' };
  const pending = { ...target, view: 'approval', expiresAt: Date.now() + 60000 };
  const address = { ...target, nodeId: 'n' };
  const command = 'x'.repeat(16000 - JSON.stringify({ command: '' }).length);
  directory.requestNode
    .mockResolvedValueOnce({ ...pending, details: { command, extra: 'ignored' } })
    .mockResolvedValueOnce({ ...pending, details: { command: command + 'x' } });
  await expect(
    service.invoke('host', { ...source, command: { ...address, action: 'approval.show' } })
  ).resolves.toEqual({ ...pending, details: { command } });
  await expect(
    service.invoke('host', {
      ...source,
      command: { ...address, action: 'approval.decide', decision: 'approve' }
    })
  ).rejects.toThrow('NODE_RESPONSE_INVALID');
  expect(directory.requestNode.mock.calls.map((call) => call[1])).toEqual([
    'session.get',
    'session.get'
  ]);
});
it('rejects unrelated and malformed approval views without writing', async () => {
  const { service, directory } = fixture();
  const target = { sessionId: 's', workspaceId: 'w', runId: 'r', approvalId: 'a' };
  const decide = () =>
    service.invoke('host', {
      ...source,
      command: { ...target, nodeId: 'n', action: 'approval.decide', decision: 'approve' }
    });
  await expect(decide()).rejects.toThrow('NODE_RESPONSE_INVALID');
  for (const raw of [
    { view: 'marctl' },
    { view: 'marctl', workspaceId: 'other', session: detail },
    { view: 'marctl', workspaceId: 'w', session: { ...detail, id: 'other' } }
  ]) {
    directory.requestNode.mockResolvedValueOnce(raw);
    await expect(decide()).rejects.toThrow('NODE_RESPONSE_INVALID');
  }
  directory.requestNode.mockResolvedValueOnce({
    ...target,
    view: 'approval',
    expiresAt: Date.now() + 60000,
    details: { command: { raw: true } }
  });
  await expect(decide()).rejects.toThrow('NODE_RESPONSE_INVALID');
  expect(directory.requestNode.mock.calls.map((c) => c[1])).toEqual(Array(5).fill('session.get'));
});
it('distinguishes a lost write receipt from a definite rejection or a failed read', async () => {
  const { service, directory } = fixture();
  const target = { sessionId: 's', workspaceId: 'w', runId: 'r', approvalId: 'a' };
  const pending = {
    ...target,
    view: 'approval',
    expiresAt: Date.now() + 60000,
    details: { command: 'pwd' }
  };
  const decide = () =>
    service.invoke('host', {
      ...source,
      command: { ...target, nodeId: 'n', action: 'approval.decide', decision: 'approve' }
    });
  const lost = new NodeRequestError(
    {
      error: 'NODE_OFFLINE',
      message: 'Connection closed.',
      details: 'No reply.',
      parameters: { count: 1 }
    },
    'relay-1'
  );
  const expired = new NodeRequestError(
    { error: 'APPROVAL_EXPIRED', message: 'The request expired.' },
    'relay-2',
    'node'
  );
  directory.requestNode
    .mockRejectedValueOnce(lost)
    .mockResolvedValueOnce(pending)
    .mockRejectedValueOnce(expired)
    .mockResolvedValueOnce(pending)
    .mockRejectedValueOnce(lost);
  await expect(decide()).rejects.toBe(lost);
  await expect(decide()).rejects.toBe(expired);
  await expect(decide()).rejects.toMatchObject({
    code: 'APPROVAL_DECISION_OUTCOME_UNKNOWN',
    upstreamRequestId: 'relay-1',
    publicDetails: 'Connection closed.\nNo reply.',
    publicParameters: { count: 1 }
  });
  expect(directory.requestNode).toHaveBeenCalledTimes(5);
});
it('reports an unconfirmed write as unknown without resubmitting it', async () => {
  const { service, directory } = fixture();
  const target = { sessionId: 's', workspaceId: 'w', runId: 'r', approvalId: 'a' };
  directory.requestNode
    .mockResolvedValueOnce({
      ...target,
      view: 'approval',
      expiresAt: Date.now() + 60000,
      details: { command: 'pwd' }
    })
    .mockResolvedValueOnce({ approval: { id: 'foreign', status: 'APPROVED' } });
  await expect(
    service.invoke('host', {
      ...source,
      command: { ...target, nodeId: 'n', action: 'approval.decide', decision: 'approve' }
    })
  ).rejects.toThrow('APPROVAL_DECISION_OUTCOME_UNKNOWN');
  expect(directory.requestNode.mock.calls.map((c) => c[1])).toEqual([
    'session.get',
    'run.approval.decide'
  ]);
});
for (const decision of ['approve', 'reject'] as const)
  it(
    'decides an exact pending approval without forwarding it to the chat user: ' + decision,
    async () => {
      const { service, directory } = fixture();
      const target = { sessionId: 's', runId: 'r', approvalId: 'a', workspaceId: 'w' };
      const request = {
        ...source,
        command: { ...target, nodeId: 'node', action: 'approval.decide' as const, decision }
      };
      const status = decision === 'approve' ? 'APPROVED' : 'REJECTED';
      const pending = {
        ...target,
        view: 'approval',
        expiresAt: Date.now() + 10000,
        details: { input: { command: 'pwd' } }
      };
      await expect(service.invoke('host', { ...request, source: 'SCHEDULED' })).rejects.toThrow(
        'RESOURCE_ACCESS_DENIED'
      );
      expect(directory.requestNode).not.toHaveBeenCalled();
      directory.requestNode.mockResolvedValueOnce({ ...pending, runId: 'old' });
      await expect(service.invoke('host', request)).rejects.toThrow('NODE_RESPONSE_INVALID');
      directory.requestNode
        .mockResolvedValueOnce(pending)
        .mockResolvedValueOnce({ approval: { id: 'a', status, payload: 'not for relay' } });
      expect(await service.invoke('host', request)).toEqual({
        sessionId: 's',
        runId: 'r',
        approvalId: 'a',
        decision: status
      });
      expect(directory.requestNode.mock.calls.map((call) => call[1])).toEqual([
        'session.get',
        'session.get',
        'run.approval.decide'
      ]);
      expect(directory.requestNode.mock.calls[0]![2]).toMatchObject({
        ...target,
        view: 'marctl',
        registeredOnly: true
      });
      expect(directory.requestNode.mock.calls.at(-1)![2]).toMatchObject({
        ...target,
        decision: status
      });
      expect(
        directory.requestNode.mock.calls.filter((c) => c[1] === 'run.approval.decide')
      ).toHaveLength(1);
    }
  );
it('relays only scoped public history pages and rejects raw legacy segments', async () => {
  const { service, directory } = fixture();
  const page = {
    view: 'history',
    workspaceId: 'w',
    sessionId: 's',
    messages: [{ kind: 'user_message', text: 'hello', turnId: 't', truncated: false }],
    nextCursor: 'next',
    truncated: false
  };
  const read = () =>
    service.invoke('host', {
      ...source,
      command: {
        nodeId: 'n',
        workspaceId: 'w',
        sessionId: 's',
        action: 'history',
        page: true,
        cursor: 'before'
      }
    });
  directory.requestNode
    .mockResolvedValueOnce({
      ...page,
      unit: 'SEGMENT',
      messages: [{ ...page.messages[0], raw: 'private' }]
    })
    .mockResolvedValueOnce({ ...page, sessionId: 'another' })
    .mockResolvedValueOnce({ unit: 'SEGMENT', segments: [] });
  await expect(read()).resolves.toEqual(page);
  expect(directory.requestNode.mock.calls[0]).toMatchObject([
    'n',
    'session.turns.list',
    expect.objectContaining({ cursor: 'before', registeredOnly: true, unit: 'SEGMENT' }),
    expect.anything()
  ]);
  await expect(read()).rejects.toThrow('NODE_RESPONSE_INVALID');
  await expect(read()).rejects.toThrow('NODE_RESPONSE_INVALID');
});
it('keeps controls scoped to manual calls and the selected Run; strips private goal fields', async () => {
  const { service, directory } = fixture();
  const target = { nodeId: 'n', workspaceId: 'w', sessionId: 's' };
  const stop = { ...target, action: 'stop' as const, runId: 'r' };
  await expect(
    service.invoke('host', { ...source, source: 'SCHEDULED', command: stop })
  ).rejects.toThrow('RESOURCE_ACCESS_DENIED');
  expect(directory.requestNode).not.toHaveBeenCalled();
  directory.requestNode.mockResolvedValueOnce({
    goal: { sessionId: 's', objective: 'review', status: 'active', inputTags: 'private' }
  });
  await expect(
    service.invoke('host', { ...source, command: { ...target, action: 'goal.get' } })
  ).resolves.toEqual({ sessionId: 's', goal: { objective: 'review', status: 'active' } });
  await expect(
    service.invoke('host', { ...source, command: { ...stop, runId: 'old' } })
  ).rejects.toThrow('RUN_STATE_CONFLICT');
  expect(directory.requestNode.mock.calls.map((c) => c[1])).toEqual([
    'session.goal.get',
    'session.get'
  ]);
});

it('uses the trusted work channel and never replays a missing start receipt or dispatches to a mismatched workspace', async () => {
  const { directory, service, network } = fixture();
  const request = {
    ...source,
    messageId: 'original',
    command: {
      action: 'start' as const,
      nodeId: 'n',
      workspaceId: 'w',
      runner: 'mar-agent' as const,
      content: 'Review',
      clientMessageId: 'key',
      wake: true as const
    }
  };
  const cancel = vi.fn(),
    register = vi.fn(async () => ({
      created: true,
      notifyId: 'id',
      expiresAt: Date.now() + 50000
    }));
  directory.wake.mockReturnValue({ register, subscriptions: { cancel } });
  const workspace = { id: 'w', path: '/project' };
  directory.requestNode.mockResolvedValueOnce({ workspace: { ...workspace, id: 'other' } });
  await expect(service.invoke('host', request)).rejects.toThrow('NODE_RESPONSE_INVALID');
  expect(register).not.toHaveBeenCalled();
  directory.requestNode.mockResolvedValueOnce({ workspace }).mockResolvedValueOnce({
    profiles: [{ runner: 'mar-agent', models: [{ id: 'default', isDefault: true }] }]
  });
  network.mockRejectedValueOnce(
    new NodeRequestError(
      { error: 'NODE_REQUEST_TIMEOUT', message: 'No receipt.' },
      'relay',
      'transport'
    )
  );
  await expect(service.invoke('host', request)).rejects.toMatchObject({
    code: 'MESSAGE_INPUT_NOT_CONFIRMED',
    upstreamRequestId: 'relay',
    publicDetails: 'No receipt.'
  });
  expect(network).toHaveBeenCalledExactlyOnceWith(
    'n',
    'agent.network',
    expect.objectContaining({
      workspaceId: 'w',
      action: 'start',
      input: expect.objectContaining({ modelId: 'default', clientMessageId: 'key' })
    }),
    expect.objectContaining({
      userId: 3,
      marctlCaller: { type: 'workspace' },
      preparedExecution: expect.objectContaining({
        dispatchHints: expect.objectContaining({
          delegatedWork: expect.objectContaining({
            origin: expect.objectContaining({ sourceNode: 'host', messageId: 'original' })
          })
        })
      })
    })
  );
  expect(cancel).not.toHaveBeenCalled();
  const startSource = network.mock.calls[0]![3].preparedExecution.dispatchHints.startSource;
  expect(startSource).toMatch(/^[a-f0-9]{64}$/);
  const query = {
    ...source,
    messageId: 'next',
    command: {
      action: 'session' as const,
      nodeId: 'n',
      workspaceId: 'w',
      command: { action: 'history.start', runner: 'mar-agent', clientMessageId: 'key' }
    }
  };
  directory.requestNode.mockResolvedValueOnce({
    accepted: true,
    sessionId: 's',
    status: 'SUCCEEDED',
    turnId: 't',
    secret: 'internal'
  });
  await expect(service.invoke('host', query)).resolves.toEqual({
    clientMessageId: 'key',
    accepted: true,
    sessionId: 's',
    status: 'SUCCEEDED',
    turnId: 't'
  });
  expect(directory.requestNode).toHaveBeenLastCalledWith(
    'n',
    'session.work.receipt',
    expect.objectContaining({ clientMessageId: 'key' }),
    expect.objectContaining({ preparedExecution: { dispatchHints: { startSource } } })
  );
  directory.canUseWorkspace.mockResolvedValueOnce(false);
  await expect(service.invoke('host', query)).rejects.toThrow('RESOURCE_ACCESS_DENIED');
  expect(network).toHaveBeenCalledOnce();
});

it('denies scheduled writes and remote capabilities', async () => {
  const { service, directory } = fixture();
  const ref = { nodeId: 'n', workspaceId: 'w', sessionId: 's', runId: 'r', approvalId: 'a' };
  for (const command of [
    { action: 'terminal', target: { nodeId: 'n', rows: 24, cols: 80, command: 'pwd' } },
    {
      action: 'terminal',
      target: { nodeId: 'n', rows: 24, cols: 80, copy: { mode: 'read', path: '/file' } }
    },
    { action: 'approval.show', ...ref, approvalId: 'other' },
    { action: 'approval.decide', ...ref, runId: 'other', decision: 'approve' }
  ] as const) {
    await expect(
      service.invoke('host', { ...source, source: 'SCHEDULED', command })
    ).rejects.toThrow('RESOURCE_ACCESS_DENIED');
  }
  expect(directory.requestNode).not.toHaveBeenCalled();
});

it('rejects remote operations without opening a delegated terminal for scheduled runs', async () => {
  const { service, directory } = fixture();
  await expect(
    service.invoke('host', {
      ...source,
      source: 'SCHEDULED',
      command: { action: 'terminal', target: { nodeId: 'n', rows: 24, cols: 80 } }
    })
  ).rejects.toThrow('RESOURCE_ACCESS_DENIED');
  expect(directory.openTerminal).not.toHaveBeenCalled();
});

it('distinguishes uncertain remote writes from explicit failures without replay', async () => {
  const { service, directory } = fixture();
  const target = { nodeId: 'n', rows: 24, cols: 80 };
  for (const command of [
    { action: 'terminal', target: { ...target, command: 'pwd' } },
    { action: 'terminal', target: { ...target, copy: { mode: 'read', path: '/file' } } }
  ] as const) {
    const send = () => service.invoke('host', { ...source, command });
    directory.openTerminal.mockRejectedValueOnce(
      new NodeRequestError(
        {
          error: 'NODE_REQUEST_TIMEOUT',
          message: 'Lost reply.',
          details: 'No receipt.',
          parameters: { count: 1 }
        },
        'relay'
      )
    );
    await expect(send()).rejects.toMatchObject({
      code: 'REMOTE_OPERATION_OUTCOME_UNKNOWN',
      upstreamRequestId: 'relay',
      publicDetails: 'Lost reply.\nNo receipt.',
      publicParameters: { count: 1 }
    });
    directory.openTerminal.mockResolvedValueOnce({ terminalId: 'one', ticket: 'grant' });
    await expect(send()).resolves.toEqual({ terminalId: 'one', ticket: 'grant' });
    const denied = new NodeRequestError(
      { error: 'RESOURCE_ACCESS_DENIED', message: 'Denied.' },
      'reject',
      'node'
    );
    directory.openTerminal.mockRejectedValueOnce(denied);
    await expect(send()).rejects.toBe(denied);
  }
  expect(directory.openTerminal).toHaveBeenCalledTimes(6);
});

it('uses only the scoped session view for send and never exposes the active run as the queued input', async () => {
  const { service, requestNode, network } = fixture();
  network.mockResolvedValue({
    agentId: 's',
    message: {
      status: 'accepted',
      result: {
        run: { id: 'active' },
        delivery: 'QUEUED',
        queueItemId: 'queued'
      }
    }
  });
  const command = {
    action: 'send' as const,
    nodeId: 'n',
    workspaceId: 'w',
    sessionId: 's',
    content: 'test',
    deliveryIntent: 'QUEUE' as const,
    clientMessageId: 'request'
  };
  expect(await service.invoke('host', { ...source, messageId: 'original', command })).toEqual({
    sessionId: 's',
    workspaceId: 'w',
    clientMessageId: 'request',
    delivery: 'QUEUED',
    queueItemId: 'queued'
  });
  expect(requestNode.mock.calls.map((call) => call[1])).toEqual(['session.get', 'agent.network']);
  expect(network).toHaveBeenCalledOnce();
});

it('does not reserve a wake or report an ambiguous submission when runner discovery fails', async () => {
  const { service, directory, network } = fixture();
  const register = vi
    .fn()
    .mockResolvedValue({ created: true, notifyId: 'id', expiresAt: Date.now() + 10000 });
  directory.wake.mockReturnValue({ register, subscriptions: { cancel: vi.fn() } });
  const error = new NodeRequestError(
    { error: 'NODE_REQUEST_TIMEOUT', message: 'No profile.' },
    'read'
  );
  directory.requestNode
    .mockResolvedValueOnce({ workspace: { id: 'w', path: '/w' } })
    .mockRejectedValueOnce(error);
  await expect(
    service.invoke('host', {
      ...source,
      messageId: 'input',
      command: {
        action: 'start',
        nodeId: 'n',
        workspaceId: 'w',
        runner: 'codex',
        clientMessageId: 'request',
        wake: true,
        content: 'Check'
      }
    })
  ).rejects.toBe(error);
  expect(register).not.toHaveBeenCalled();
  expect(network).not.toHaveBeenCalled();
});

it('returns a current watch receipt only after binding and never redispatches a duplicate', async () => {
  const { service, directory, network } = fixture();
  const expiresAt = Date.now() + 60000;
  const binding = { notifyId: 'subscription', expiresAt };
  const bind = vi
    .fn()
    .mockResolvedValue({ subscriptionId: binding.notifyId, expiresAt, bound: true });
  const register = vi
    .fn()
    .mockResolvedValueOnce({ ...binding, created: true, bound: false })
    .mockResolvedValueOnce({ ...binding, created: false, bound: false, settled: false })
    .mockResolvedValueOnce({ ...binding, created: false, bound: true, settled: true });
  directory.wake.mockReturnValue({ register, bind });
  network.mockResolvedValue({
    agentId: 's',
    message: {
      status: 'accepted',
      result: {
        queueItemId: 'queued',
        delivery: 'QUEUED'
      }
    }
  });
  const send = () =>
    service.invoke('host', {
      ...source,
      messageId: 'original',
      command: {
        action: 'send',
        nodeId: 'n',
        workspaceId: 'w',
        sessionId: 's',
        content: 'test',
        deliveryIntent: 'QUEUE',
        clientMessageId: 'input',
        wake: true
      }
    });
  const expected = { subscriptionId: 'subscription', expiresAt, clientMessageId: 'input' };
  await expect(send()).resolves.toMatchObject({ ...expected, bound: true, delivery: 'QUEUED' });
  await expect(send()).resolves.toMatchObject({ ...expected, bound: false, duplicate: true });
  await expect(send()).resolves.toMatchObject({
    ...expected,
    bound: false,
    settled: true,
    duplicate: true
  });
  expect(bind).toHaveBeenCalledOnce();
  expect(network).toHaveBeenCalledOnce();
});
it('does not report a consumed subscription as active when a turn settles between lookup and registration', async () => {
  const { service, directory } = fixture();
  directory.requestNode.mockResolvedValueOnce({
    view: 'turn',
    workspaceId: 'w',
    sessionId: 's',
    turnId: 'turn',
    clientMessageId: 'input',
    status: 'RUNNING',
    text: '',
    truncated: false
  });
  directory.wake.mockReturnValue({
    register: async () => ({
      notifyId: 'existing',
      bound: true,
      settled: true,
      created: false,
      expiresAt: Date.now() + 10000
    })
  });
  await expect(
    service.invoke('host', {
      ...source,
      command: {
        action: 'subscribe',
        nodeId: 'n',
        workspaceId: 'w',
        sessionId: 's',
        turnId: 'turn'
      }
    })
  ).resolves.toMatchObject({ settled: true, bound: false, subscriptionId: 'existing' });
  expect(directory.requestNode).toHaveBeenCalledOnce();
});

it.each([
  ['bound', { bound: true }],
  ['settled', { settled: true }],
  ['contradictory', { bound: true, settled: true }],
  ['missing', {}]
] as const)(
  'requires exactly one subscription outcome without retrying: %s',
  async (outcome, receipt) => {
    const { service, directory } = fixture();
    const target = { workspaceId: 'w', sessionId: 's', turnId: 'turn' };
    directory.requestNode
      .mockResolvedValueOnce({
        view: 'turn',
        ...target,
        clientMessageId: 'input',
        status: 'RUNNING',
        text: '',
        truncated: false
      })
      .mockResolvedValueOnce(receipt);
    const confirmed = { subscriptionId: 'pending', bound: true, expiresAt: Date.now() + 60000 };
    const bind = vi.fn().mockResolvedValue(confirmed);
    const cancel = vi.fn();
    directory.wake.mockReturnValue({
      register: async () => ({
        notifyId: 'pending',
        created: true,
        expiresAt: confirmed.expiresAt,
        bound: false
      }),
      bind,
      subscriptions: { cancel }
    });
    const request = service.invoke('host', {
      ...source,
      command: { action: 'subscribe', nodeId: 'n', ...target }
    });
    if (outcome === 'bound') {
      await expect(request).resolves.toEqual(confirmed);
      expect(bind).toHaveBeenCalledOnce();
      expect(cancel).not.toHaveBeenCalled();
    } else {
      if (outcome === 'settled')
        await expect(request).resolves.toEqual({ sessionId: 's', turnId: 'turn', settled: true });
      else await expect(request).rejects.toThrow('NODE_RESPONSE_INVALID');
      expect(bind).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledExactlyOnceWith(source.userId, 'pending');
    }
    expect(directory.requestNode).toHaveBeenCalledTimes(2);
  }
);

it.each(['MANUAL', 'APPROVAL'] as const)(
  'uses ordinary dispatch and follow-up watches after %s',
  async (kind) => {
    const { service, directory, network } = fixture();
    const target = { nodeId: 'n', workspaceId: 'w', sessionId: 's' };
    const actor = {
      ...source,
      source: kind,
      messageId: 'original',
      wake:
        kind === 'MANUAL'
          ? undefined
          : {
              kind: 'approval' as const,
              ...target,
              sessionId: 'other',
              runId: 'r',
              approvalId: 'a',
              messageId: 'original'
            }
    };
    const command = {
      ...target,
      action: 'send' as const,
      content: 'Fix findings',
      deliveryIntent: 'QUEUE' as const,
      clientMessageId: 'fix',
      wake: true as const
    };
    const register = vi.fn().mockResolvedValue({
      created: true,
      bound: false,
      notifyId: 'next',
      expiresAt: Date.now() + 60000
    });
    directory.wake.mockReturnValue({
      register,
      bind: async () => ({ subscriptionId: 'next', bound: true })
    });
    network.mockResolvedValue({
      agentId: 's',
      message: {
        status: 'accepted',
        result: {
          delivery: 'QUEUED',
          queueItemId: 'q'
        }
      }
    });
    await expect(service.invoke('host', { ...actor, command })).resolves.toMatchObject({
      bound: true,
      subscriptionId: 'next',
      delivery: 'QUEUED'
    });
    expect(register).toHaveBeenCalledWith(
      'n',
      expect.objectContaining({
        origin: expect.objectContaining({ messageId: 'original' }),
        clientMessageId: 'fix'
      })
    );
    expect(network).toHaveBeenCalledOnce();
  }
);

it.each(['start', 'send'] as const)(
  'prepares the same %s for explicit sessions and receipt dispatch',
  async (action) => {
    const { directory, service, network } = fixture();
    const target = { nodeId: 'n', workspaceId: 'w' };
    const clientMessageId = 'i'.repeat(512);
    const from = { ...source, messageId: 'manual' };
    const message = { content: 'same', clientMessageId };
    const bind = vi.fn(async () => ({ bound: true }));
    const register = vi.fn(async () => ({ created: true, notifyId: 'watch', expiresAt: 10000 }));
    directory.wake.mockReturnValue({ register, bind });
    const fields =
      action === 'start'
        ? { runner: 'mar-agent' as const, title: 'test' }
        : { deliveryIntent: 'QUEUE' as const };
    if (action === 'start')
      for (let i = 0; i < 2; i++)
        directory.requestNode
          .mockResolvedValueOnce({ workspace: { id: 'w', path: '/w' } })
          .mockResolvedValueOnce({
            profiles: [{ runner: 'mar-agent', models: [{ id: 'fallback', isDefault: true }] }],
            defaults: [{ runner: 'mar-agent', modelId: 'selected' }]
          });
    const result = { delivery: 'STARTED', run: { id: 'r' } };
    network.mockResolvedValue({
      agentId: 's',
      ...(action === 'start'
        ? { start: { ...result, clientMessageId } }
        : { message: { status: 'accepted', result } })
    });
    const input = { ...fields, ...message, ...(action === 'send' ? { agentId: 's' } : {}) };
    await service.invoke('host', {
      ...from,
      command: {
        action: 'session',
        ...target,
        command: { action: 'network', command: { operation: action, input } }
      }
    });
    expect(register).not.toHaveBeenCalled();
    await expect(
      service.invoke('host', {
        ...from,
        command:
          action === 'start'
            ? { ...target, ...message, action, runner: 'mar-agent', title: 'test', wake: true }
            : { ...target, ...message, action, sessionId: 's', deliveryIntent: 'QUEUE', wake: true }
      })
    ).resolves.toMatchObject({ clientMessageId, bound: true });
    expect(network).toHaveBeenCalledTimes(2);
    const [ordinary, watched] = network.mock.calls;
    const expected = structuredClone(ordinary!);
    if (action === 'start') expect(expected[2].input.modelId).toBe('selected');
    expected[3].preparedExecution.dispatchHints.delegatedWork.binding = {
      notifyId: 'watch',
      expiresAt: 10000
    };
    expect(watched).toEqual(expected);
    expect(directory.canUseWorkspace).toHaveBeenCalledTimes(2);
    expect(register.mock.invocationCallOrder[0]).toBeLessThan(network.mock.invocationCallOrder[1]!);
    expect(bind.mock.invocationCallOrder[0]).toBeGreaterThan(network.mock.invocationCallOrder[1]!);
  }
);

it.each(['rejected', 'unknown', 'mismatch'] as const)(
  'never retries a %s send receipt',
  async (kind) => {
    const { directory, service, network } = fixture();
    const cancel = vi.fn(),
      bind = vi.fn();
    directory.wake.mockReturnValue({
      register: async () => ({ created: true, notifyId: 'watch', expiresAt: 10000 }),
      bind,
      subscriptions: { cancel }
    });
    if (kind === 'rejected')
      network.mockRejectedValue(
        new NodeRequestError({ error: 'RESOURCE_ACCESS_DENIED', message: 'Denied' }, 'id', 'node')
      );
    else
      network.mockResolvedValue({
        agentId: 'other',
        message:
          kind === 'unknown'
            ? { status: 'unknown' }
            : { status: 'accepted', result: { delivery: 'STARTED' } }
      });
    await expect(
      service.invoke('host', {
        ...source,
        messageId: 'src',
        command: {
          action: 'send',
          nodeId: 'n',
          workspaceId: 'w',
          sessionId: 's',
          deliveryIntent: 'QUEUE',
          clientMessageId: 'key',
          content: 'task',
          wake: true
        }
      })
    ).rejects.toThrow(
      kind === 'rejected' ? 'RESOURCE_ACCESS_DENIED' : 'MESSAGE_INPUT_NOT_CONFIRMED'
    );
    expect(network).toHaveBeenCalledOnce();
    expect(bind).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(kind === 'rejected' ? 1 : 0);
  }
);
