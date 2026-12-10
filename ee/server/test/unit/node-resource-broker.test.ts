import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEnvelope, NODE_PROTOCOL_VERSION } from '@myagentroam/protocol';
import { NodeRequestBroker } from '../../src/service/node-request-broker.js';
import { testNodeBrokerServices } from '../../../../test/support/node-broker-services.js';

const brokers: NodeRequestBroker[] = [];
afterEach(() => {
  for (const broker of brokers.splice(0)) broker.close();
});

function fixture(durableInput: boolean | null = true) {
  const sent: Array<{ id: string; payload: { operation: string; userAuthorization: unknown } }> =
    [];
  const authorize = vi.fn(
    async (_user: number, _node: string, _op: string, _data: unknown, workspace?: string) =>
      workspace === 'w'
  );
  const audit = vi.fn(async (_event: unknown) => undefined);
  let socket = { OPEN: 1, readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)) };
  let upgradeOnly = false;
  const services = { ...testNodeBrokerServices(), browserUseAllowed: vi.fn(async () => false) };
  const broker = new NodeRequestBroker(
    { audit },
    authorize,
    () => socket as never,
    {
      allows: (_socket, operation) => !upgradeOnly || operation === 'node.upgrade.request',
      ...(durableInput === null ? {} : { supportsDurableExecutionInput: () => durableInput })
    },
    services
  );
  brokers.push(broker);
  const user = { userId: 2, sessionHash: 'hash' };
  async function begin(operation: string, data: unknown, workspaceId?: string) {
    const count = sent.length;
    const promise = broker.request('n', operation, data, {
      ...user,
      ...(workspaceId === undefined ? {} : { workspaceId })
    });
    await vi.waitFor(() => expect(sent).toHaveLength(count + 1));
    const id = sent[count]!.id;
    return {
      promise,
      reply: (result: unknown) =>
        broker.resolve('n', createEnvelope('node.response', { result }, { replyTo: id }))
    };
  }
  async function call(operation: string, data: unknown, result: unknown, workspaceId?: string) {
    const pending = await begin(operation, data, workspaceId);
    pending.reply(result);
    return pending.promise;
  }
  function replaceConnection() {
    broker.rejectNode('n', new Error('NODE_CONNECTION_REPLACED'));
    socket = { ...socket };
  }
  return {
    broker,
    services,
    authorize,
    audit,
    sent,
    user,
    begin,
    call,
    replaceConnection,
    setUpgradeOnly: () => {
      upgradeOnly = true;
    }
  };
}

function gate<T>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

it.each([
  { operation: 'computer.use.open', data: {} },
  { operation: 'computer.use.attach', data: { terminalId: 'desktop', afterSequence: 0 } }
])('dispatches $operation only after Node-wide authorization', async ({ operation, data }) => {
  const f = fixture();
  await expect(f.broker.request('n', operation, data, f.user)).rejects.toThrow(
    'NODE_ACCESS_DENIED'
  );
  expect(f.sent).toHaveLength(0);
  expect(f.authorize).toHaveBeenLastCalledWith(2, 'n', operation, data, undefined);
  f.authorize.mockResolvedValueOnce(true);
  await expect(f.call(operation, data, { accepted: true })).resolves.toEqual({ accepted: true });
  expect(f.authorize).toHaveBeenLastCalledWith(2, 'n', operation, data, undefined);
});

it('relays the minimal schedule index only through the fixed internal operation on a business connection', async () => {
  const f = fixture();
  const scope = { workspaceId: 'w', afterTaskId: 'previous' };
  await expect(f.broker.request('n', 'schedule.index.list', scope, f.user)).rejects.toThrow(
    'OPERATION_UNSUPPORTED'
  );
  await expect(
    f.broker.request('n', 'schedule.task.list', scope, {
      userId: 0,
      sessionHash: 'scheduled-task-index'
    })
  ).rejects.toThrow('USER_AUTHORIZATION_REQUIRED');
  expect(f.sent).toHaveLength(0);
  const request = f.broker.requestScheduledTaskIndex('n', scope);
  const sent = f.sent[0]!;
  expect(sent.payload).toMatchObject({
    operation: 'schedule.index.list',
    data: scope,
    userAuthorization: {
      userId: 0,
      sessionHash: 'scheduled-task-index',
      nodeId: 'n',
      requestId: sent.id,
      operation: 'schedule.index.list',
      issuedAt: expect.any(Number),
      expiresAt: expect.any(Number)
    }
  });
  const result = { tasks: [], nextCursor: null };
  f.broker.resolve('n', createEnvelope('node.response', { result }, { replyTo: sent.id }));
  await expect(request).resolves.toEqual(result);
  expect(f.authorize).not.toHaveBeenCalled();
  f.setUpgradeOnly();
  await expect(f.broker.requestScheduledTaskIndex('n', scope)).rejects.toThrow(
    'NODE_UPGRADE_REQUIRED'
  );
  expect(f.sent).toHaveLength(1);
});

describe('Browser download relay', () => {
  const attachmentId = '2fcc6166-ff9d-4f5f-939c-329cc03ae855';
  const command = {
    action: 'workspace',
    id: '768a17e3-0fec-4007-8e08-c7d9520fc53b',
    path: 'reports/result.bin'
  };

  it('waits longer for Workspace copies and audits only the authorized destination', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      const request = f.broker.requestBrowser(
        'n',
        'download',
        'g',
        { attachmentId, command },
        f.user,
        'w'
      );
      const sent = f.sent[0]!;
      expect(sent.payload.operation).toBe('browser.download');
      await vi.advanceTimersByTimeAsync(31_000);
      expect(f.audit).not.toHaveBeenCalled();
      f.broker.resolve('n', createEnvelope('node.response', { result: {} }, { replyTo: sent.id }));
      await expect(request).resolves.toEqual({});
      expect(f.audit).toHaveBeenCalledExactlyOnceWith({
        eventType: 'workspace.file.write',
        actorUserId: f.user.userId,
        result: 'SUCCESS',
        operationId: sent.id,
        nodeId: 'n',
        workspaceId: 'w',
        targetType: 'WORKSPACE',
        targetId: 'w',
        metadata: JSON.stringify({ action: 'workspace.file.write', relativePath: command.path })
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports an unknown copy result when the wait expires, without cancellation or a second audit', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      const request = f.broker.requestBrowser(
        'n',
        'download',
        'g',
        { attachmentId, command },
        f.user,
        'w'
      );
      const id = f.sent[0]!.id;
      const rejected = expect(request).rejects.toMatchObject({
        code: 'BROWSER_OUTCOME_UNKNOWN',
        upstreamRequestId: id
      });
      await Promise.all([rejected, vi.advanceTimersByTimeAsync(120_000)]);
      f.broker.resolve('n', createEnvelope('node.response', { result: {} }, { replyTo: id }));
      expect(f.sent).toHaveLength(1);
      expect(f.audit).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          eventType: 'workspace.file.write',
          result: 'FAILED',
          targetType: 'WORKSPACE',
          targetId: 'w',
          errorCode: 'BROWSER_OUTCOME_UNKNOWN'
        })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves definitive copy errors but treats a lost connection as uncertain after dispatch', async () => {
    const f = fixture();
    const save = () =>
      f.broker.requestBrowser('n', 'download', 'g', { attachmentId, command }, f.user, 'w');
    const conflict = save();
    f.broker.resolve(
      'n',
      createEnvelope(
        'node.response',
        { error: 'FILE_ALREADY_EXISTS', message: 'File already exists.' },
        { replyTo: f.sent[0]!.id }
      )
    );
    await expect(conflict).rejects.toMatchObject({ code: 'FILE_ALREADY_EXISTS' });
    expect(f.audit).toHaveBeenLastCalledWith(
      expect.objectContaining({ result: 'FAILED', errorCode: 'FILE_ALREADY_EXISTS' })
    );
    const interrupted = save();
    f.replaceConnection();
    await expect(interrupted).rejects.toMatchObject({ code: 'BROWSER_OUTCOME_UNKNOWN' });
  });

  it.each([{}, { result: null }, { error: 'FILE_ALREADY_EXISTS' }])(
    'does not confirm a Workspace save from an invalid Node reply %j',
    async (payload) => {
      const f = fixture();
      const pending = f.broker.requestBrowser(
        'n',
        'download',
        'g',
        { attachmentId, command },
        f.user,
        'w'
      );
      const id = f.sent[0]!.id;
      f.broker.resolve('n', createEnvelope('node.response', payload, { replyTo: id }));
      await expect(pending).rejects.toMatchObject({
        code: 'BROWSER_OUTCOME_UNKNOWN',
        upstreamRequestId: id
      });
      expect(f.audit).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          result: 'FAILED',
          errorCode: 'BROWSER_OUTCOME_UNKNOWN'
        })
      );
    }
  );

  it('keeps the normal timeout for unaudited download reads', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      const request = f.broker.requestBrowser(
        'n',
        'download',
        'g',
        { attachmentId, command: { action: 'list', offset: 0 } },
        f.user
      );
      const rejected = expect(request).rejects.toMatchObject({ code: 'NODE_REQUEST_TIMEOUT' });
      await Promise.all([rejected, vi.advanceTimersByTimeAsync(30_000)]);
      expect(f.audit).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

function activeObservations(broker: NodeRequestBroker): number {
  const scopes = (
    broker as unknown as {
      scopes: { nodes: Map<string, { observations: Set<unknown> }> };
    }
  ).scopes;
  return [...scopes.nodes.values()].reduce((total, node) => total + node.observations.size, 0);
}

describe('Node broker resource scope lifecycle', () => {
  it('requires exact Workspace authorization for history and rejects a known mismatched Session', async () => {
    const f = fixture();
    await f.call(
      'session.list',
      { workspaceId: 'w' },
      { sessions: [{ id: 's', workspaceId: 'w' }] },
      'w'
    );
    const query = { query: 'needle' };
    await expect(
      f.broker.request('n', 'workspace.sessions.history.search', query, f.user)
    ).rejects.toThrow('NODE_ACCESS_DENIED');
    await expect(
      f.broker.request(
        'n',
        'workspace.sessions.history.search',
        { ...query, workspaceId: 'other' },
        f.user
      )
    ).rejects.toThrow('NODE_ACCESS_DENIED');
    for (const operation of ['session.history.window', 'session.history.search']) {
      await expect(
        f.broker.request('n', operation, { workspaceId: 'other', sessionId: 's' }, f.user)
      ).rejects.toThrow('NODE_ACCESS_DENIED');
    }
    await expect(
      f.broker.request('n', 'session.history.search', { ...query, sessionId: 'unknown' }, f.user)
    ).rejects.toThrow('NODE_ACCESS_DENIED');
    expect(f.sent).toHaveLength(1);
    await f.call(
      'workspace.sessions.history.search',
      { ...query, workspaceId: 'w' },
      { matches: [] },
      'w'
    );
    await f.call(
      'session.history.window',
      { workspaceId: 'w', sessionId: 's' },
      { segments: [] },
      'w'
    );
    expect(f.authorize).toHaveBeenCalledWith(
      2,
      'n',
      'session.history.window',
      expect.anything(),
      'w'
    );
    await f.call(
      'session.history.search',
      { ...query, workspaceId: 'w', sessionId: 's' },
      { matches: [] },
      'w'
    );
    expect(f.authorize).toHaveBeenCalledWith(
      2,
      'n',
      'session.history.search',
      expect.anything(),
      'w'
    );
  });
  it.each(['schedule.task.update', 'schedule.task.remove', 'schedule.task.resolveProposal'])(
    'never dispatches %s without an exact Workspace grant',
    async (operation) => {
      const f = fixture();
      await expect(f.broker.request('n', operation, { taskId: 'task' }, f.user)).rejects.toThrow(
        'NODE_ACCESS_DENIED'
      );
      await expect(
        f.broker.request(
          'n',
          operation,
          { workspaceId: 'other', taskId: 'task' },
          { ...f.user, workspaceId: 'w' }
        )
      ).rejects.toThrow('NODE_ACCESS_DENIED');
      expect(f.authorize).not.toHaveBeenCalled();
      expect(f.sent).toHaveLength(0);
      const data = {
        workspaceId: 'w',
        taskId: 'task',
        expectedRevision: 2,
        patch: { objective: 'not audit metadata' }
      };
      f.authorize.mockResolvedValue(false);
      await expect(f.broker.request('n', operation, data, f.user)).rejects.toThrow(
        'NODE_ACCESS_DENIED'
      );
      expect(f.authorize).toHaveBeenCalledExactlyOnceWith(2, 'n', operation, data, 'w');
      expect(f.sent).toHaveLength(0);
      await vi.waitFor(() => expect(f.audit).toHaveBeenCalledTimes(3));
      expect(f.audit.mock.calls.at(-1)?.[0]).toMatchObject({
        eventType: operation,
        result: 'DENIED'
      });
      expect(JSON.stringify(f.audit.mock.calls)).not.toContain(data.patch.objective);
    }
  );

  it('rejects business requests before authorization or forwarding on an upgrade-only connection', async () => {
    const f = fixture();
    f.setUpgradeOnly();
    await expect(f.broker.request('n', 'workspace.list', {}, f.user)).rejects.toThrow(
      'NODE_UPGRADE_REQUIRED'
    );
    expect(f.authorize).not.toHaveBeenCalled();
    expect(f.sent).toHaveLength(0);
    const pending = await f.begin('node.upgrade.request', { targetVersion: '0.11.38' }, 'w');
    expect(f.authorize).toHaveBeenCalledOnce();
    expect(f.sent[0]).toMatchObject({
      version: NODE_PROTOCOL_VERSION,
      payload: { operation: 'node.upgrade.request' }
    });
    pending.reply({ accepted: true });
    await expect(pending.promise).resolves.toEqual({ accepted: true });
  });

  it.each(['workspaceId', 'conversationId'])(
    'forwards signed image capabilities without user authorization (%s)',
    async (scope) => {
      const f = fixture();
      f.authorize.mockResolvedValue(false);
      const data = {
        [scope]: 'w',
        sessionId: 's',
        resourceId: 'a'.repeat(64),
        expiresAt: Date.now() + 60_000,
        signature: 's'.repeat(43)
      };
      const promise = f.broker.request('n', 'model.resource.read', data, {
        userId: 0,
        sessionHash: 'model-resource'
      });
      await vi.waitFor(() => expect(f.sent).toHaveLength(1));
      expect(f.sent[0]).toMatchObject({
        payload: {
          operation: 'model.resource.read',
          data,
          userAuthorization: { userId: 0, sessionHash: 'model-resource' }
        }
      });
      expect(f.authorize).not.toHaveBeenCalled();
      const result = { mimeType: 'image/png', dataBase64: 'aW1hZ2U=' };
      f.broker.resolve(
        'n',
        createEnvelope('node.response', { result }, { replyTo: f.sent[0]!.id })
      );
      await expect(promise).resolves.toEqual(result);
    }
  );

  it.each([
    ['model.resource.read', 'other'],
    ['session.get', 'model-resource']
  ])('does not extend the image capability bypass to %s / %s', async (operation, sessionHash) => {
    const f = fixture();
    await expect(
      f.broker.request('n', operation, { workspaceId: 'w' }, { userId: 0, sessionHash })
    ).rejects.toThrow('USER_AUTHORIZATION_REQUIRED');
    expect(f.sent).toEqual([]);
    expect(f.authorize).not.toHaveBeenCalled();
  });

  it('reauthorizes a real user even with the internal image session marker', async () => {
    const f = fixture();
    f.authorize.mockResolvedValue(false);
    const data = { workspaceId: 'w', sessionId: 's' };
    await expect(
      f.broker.request('n', 'model.resource.read', data, {
        userId: 2,
        sessionHash: 'model-resource',
        workspaceId: 'w'
      })
    ).rejects.toThrow('NODE_ACCESS_DENIED');
    expect(f.authorize).toHaveBeenCalledWith(2, 'n', 'model.resource.read', data, 'w');
    expect(f.sent).toEqual([]);
  });

  it('does not learn identities from event bodies or noncanonical response slots', async () => {
    const f = fixture();
    await f.call(
      'session.events.read',
      { sessionId: 's' },
      { events: [{ sessionId: 'fake', workspaceId: 'w' }] },
      'w'
    );
    await expect(
      f.broker.request('n', 'session.get', { sessionId: 'fake' }, f.user)
    ).rejects.toThrow('NODE_ACCESS_DENIED');
    await f.call(
      'session.get',
      { sessionId: 's' },
      {
        session: { id: 's', workspaceId: 'w' },
        run: { id: 'fake-run', sessionId: 's', workspaceId: 'w', state: 'RUNNING', startedAt: 1 }
      },
      'w'
    );
    await expect(f.broker.request('n', 'run.get', { runId: 'fake-run' }, f.user)).rejects.toThrow(
      'NODE_ACCESS_DENIED'
    );
  });

  it('removes a deleted Session and its Runs without losing unrelated in-flight identities', async () => {
    const f = fixture();
    await f.call(
      'session.list',
      { workspaceId: 'w' },
      { sessions: [{ id: 'a', runner: 'codex', workspaceId: 'w' }] },
      'w'
    );
    await f.call(
      'run.get',
      { runId: 'r' },
      { run: { id: 'r', sessionId: 'a', workspaceId: 'w' } },
      'w'
    );
    const list = await f.begin('session.list', { workspaceId: 'w' }, 'w');
    await f.call('session.remove', { sessionId: 'a' }, { deleted: true });
    list.reply({
      sessions: [
        { id: 'a', runner: 'codex', workspaceId: 'w' },
        { id: 'b', runner: 'codex', workspaceId: 'w' }
      ]
    });
    await list.promise;
    await expect(f.broker.request('n', 'session.get', { sessionId: 'a' }, f.user)).rejects.toThrow(
      'NODE_ACCESS_DENIED'
    );
    await expect(f.broker.request('n', 'run.get', { runId: 'r' }, f.user)).rejects.toThrow(
      'NODE_ACCESS_DENIED'
    );
    await f.call('session.get', { sessionId: 'b' }, { session: { id: 'b', workspaceId: 'w' } });
  });

  it('rejects conflicting explicit scope before forwarding and preserves identity-only cancellation', async () => {
    const f = fixture();
    await f.call(
      'session.list',
      { workspaceId: 'w' },
      { sessions: [{ id: 's', workspaceId: 'w', runner: 'codex' }] },
      'w'
    );
    f.authorize.mockResolvedValue(true);
    const before = f.sent.length;
    await expect(
      f.broker.request(
        'n',
        'session.get',
        { sessionId: 's', workspaceId: 'other' },
        { ...f.user, workspaceId: 'w' }
      )
    ).rejects.toThrow('NODE_ACCESS_DENIED');
    expect(f.sent).toHaveLength(before);
    await f.call(
      'prompt-completion.cancel',
      { sessionId: 's', workspaceId: 'other' },
      { cancelled: true },
      'w'
    );
  });

  it('reauthorizes every indexed request and does not retry a revoked Workspace as Node-wide', async () => {
    const f = fixture();
    await f.call(
      'session.list',
      { workspaceId: 'w' },
      { sessions: [{ id: 's', workspaceId: 'w' }] }
    );
    f.authorize.mockResolvedValue(false);
    const before = f.sent.length;
    await expect(f.broker.request('n', 'session.get', { sessionId: 's' }, f.user)).rejects.toThrow(
      'NODE_ACCESS_DENIED'
    );
    expect(f.authorize.mock.lastCall).toEqual([2, 'n', 'session.get', { sessionId: 's' }, 'w']);
    expect(f.sent).toHaveLength(before);
    expect(activeObservations(f.broker)).toBe(0);
  });

  it.each([
    {
      operation: 'session.unwatch',
      data: {
        sessionId: 's',
        workspaceId: 'w',
        workbenchConnectionId: 'page',
        watchId: 'watch-123',
        position: 'secondary'
      }
    },
    {
      operation: 'workspace.unwatch',
      data: {
        workspaceId: 'w',
        workbenchConnectionId: 'page',
        watchId: 'watch-123'
      }
    }
  ])(
    'permits only identity-bound $operation after access is revoked',
    async ({ operation, data }) => {
      const f = fixture();
      f.authorize.mockResolvedValue(false);
      await expect(
        f.broker.request('n', 'session.watch', { sessionId: 's', workspaceId: 'w' }, f.user)
      ).rejects.toThrow('NODE_ACCESS_DENIED');
      await expect(
        f.broker.request('n', 'workspace.watch', { workspaceId: 'w' }, f.user)
      ).rejects.toThrow('NODE_ACCESS_DENIED');
      expect(f.sent).toHaveLength(0);
      await f.call(operation, data, { stopped: true });
      expect(f.sent[0]?.payload.operation).toBe(operation);
    }
  );

  it('audits conflicting scope denials without forwarding or consulting broader permissions', async () => {
    const f = fixture();
    await f.call(
      'session.get',
      { sessionId: 's' },
      { session: { id: 's', workspaceId: 'w' } },
      'w'
    );
    f.authorize.mockClear();
    await expect(
      f.broker.request('n', 'session.remove', { sessionId: 's', workspaceId: 'other' }, f.user)
    ).rejects.toThrow('NODE_ACCESS_DENIED');
    expect(f.sent).toHaveLength(1);
    expect(f.authorize).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(f.audit).toHaveBeenCalledOnce());
    expect(f.audit.mock.calls[0]?.[0]).toMatchObject({
      eventType: 'session.remove',
      result: 'DENIED',
      errorCode: 'NODE_ACCESS_DENIED'
    });
  });

  it('keeps known resources after failed or timed-out deletion attempts', async () => {
    const f = fixture();
    await f.call(
      'session.get',
      { sessionId: 's' },
      { session: { id: 's', workspaceId: 'w' } },
      'w'
    );
    await f.call('session.remove', { sessionId: 's' }, { deleted: false });
    await expect(
      f.broker.request('n', 'session.remove', { sessionId: 's' }, f.user, 5)
    ).rejects.toThrow('NODE_REQUEST_TIMEOUT');
    expect(activeObservations(f.broker)).toBe(0);
    await f.call('session.get', { sessionId: 's' }, { session: { id: 's', workspaceId: 'w' } });
    expect(f.authorize.mock.lastCall?.at(-1)).toBe('w');
  });

  it('does not carry delayed authorization into a replacement connection', async () => {
    const f = fixture();
    const authorization = gate<boolean>();
    f.authorize.mockReturnValueOnce(authorization.promise);
    const pending = f.broker.request('n', 'session.list', { workspaceId: 'w' }, f.user);
    const rejected = expect(pending).rejects.toThrow('NODE_OFFLINE');
    expect(activeObservations(f.broker)).toBe(0);
    f.replaceConnection();
    authorization.release(true);
    await rejected;
    expect(f.sent).toHaveLength(0);
    expect(activeObservations(f.broker)).toBe(0);
  });

  it('registers observations only after preparation and never sends old preparation to a new connection', async () => {
    const f = fixture();
    const preparation = gate<unknown>();
    const prepare = vi.fn(() => preparation.promise);
    f.services.gitForwarding.prepare = prepare;
    const pending = f.broker.request('n', 'session.list', { workspaceId: 'w' }, f.user);
    const rejected = expect(pending).rejects.toThrow('NODE_OFFLINE');
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
    expect(activeObservations(f.broker)).toBe(0);
    f.replaceConnection();
    preparation.release({ workspaceId: 'w' });
    await rejected;
    expect(f.sent).toHaveLength(0);
    expect(activeObservations(f.broker)).toBe(0);
  });

  it('discards resolved observations and deletions when the connection changes before continuation', async () => {
    const f = fixture();
    const list = await f.begin('session.list', { workspaceId: 'w' });
    list.reply({ sessions: [{ id: 'old', workspaceId: 'w' }] });
    f.replaceConnection();
    await list.promise;
    await expect(
      f.broker.request('n', 'session.get', { sessionId: 'old' }, f.user)
    ).rejects.toThrow('NODE_ACCESS_DENIED');
    await f.call(
      'session.get',
      { sessionId: 's' },
      { session: { id: 's', workspaceId: 'w' } },
      'w'
    );
    const deletion = await f.begin('session.remove', { sessionId: 's' });
    deletion.reply({ deleted: true });
    f.replaceConnection();
    const replacement = await f.begin('session.get', { sessionId: 's' }, 'w');
    replacement.reply({ session: { id: 's', workspaceId: 'w' } });
    await Promise.all([deletion.promise, replacement.promise]);
    await f.call('session.get', { sessionId: 's' }, { session: { id: 's', workspaceId: 'w' } });
  });

  it('releases sent observations on timeout, failure, disconnection and shutdown', async () => {
    const f = fixture();
    const timeout = f.broker.request('n', 'session.list', { workspaceId: 'w' }, f.user, 5);
    await expect(timeout).rejects.toThrow('NODE_REQUEST_TIMEOUT');
    expect(activeObservations(f.broker)).toBe(0);
    const failure = await f.begin('session.list', { workspaceId: 'w' });
    const failed = expect(failure.promise).rejects.toThrow('SESSION_NOT_FOUND');
    f.broker.resolve(
      'n',
      createEnvelope(
        'node.response',
        { error: 'SESSION_NOT_FOUND', message: 'Session not found.' },
        { replyTo: f.sent.at(-1)!.id }
      )
    );
    await failed;
    expect(activeObservations(f.broker)).toBe(0);
    const disconnected = await f.begin('session.list', { workspaceId: 'w' });
    const rejected = expect(disconnected.promise).rejects.toThrow('NODE_CONNECTION_REPLACED');
    f.replaceConnection();
    await rejected;
    expect(activeObservations(f.broker)).toBe(0);
    const closing = await f.begin('session.list', { workspaceId: 'w' });
    const closed = expect(closing.promise).rejects.toThrow('NODE_CONTROL_CLOSED');
    f.broker.close();
    await closed;
    expect(activeObservations(f.broker)).toBe(0);
  });

  it('fixes audit names at actual send time and keeps the snapshot after later renames', async () => {
    const f = fixture();
    await f.call(
      'session.start',
      { workspaceId: 'w' },
      {
        session: { id: 's', workspaceId: 'w', customTitle: 'Original' },
        run: { id: 'r', sessionId: 's', workspaceId: 'w' }
      }
    );
    const preparation = gate<unknown>();
    const prepare = vi.fn(async (_node: string, operation: string, data: unknown) =>
      operation === 'run.interrupt' ? preparation.promise : data
    );
    f.services.gitForwarding.prepare = prepare;
    const pending = f.broker.request('n', 'run.interrupt', { runId: 'r' }, f.user);
    await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
    await f.call(
      'session.metadata.update',
      { sessionId: 's' },
      { session: { id: 's', workspaceId: 'w', customTitle: 'At send' } }
    );
    preparation.release({ runId: 'r' });
    await vi.waitFor(() => expect(f.sent.at(-1)?.payload.operation).toBe('run.interrupt'));
    const interruptId = f.sent.at(-1)!.id;
    await f.call(
      'session.metadata.update',
      { sessionId: 's' },
      { session: { id: 's', workspaceId: 'w', customTitle: 'After send' } }
    );
    f.broker.resolve(
      'n',
      createEnvelope('node.response', { result: { accepted: true } }, { replyTo: interruptId })
    );
    await pending;
    await vi.waitFor(() =>
      expect(
        f.audit.mock.calls.some(
          ([event]) => (event as { eventType: string }).eventType === 'run.interrupt'
        )
      ).toBe(true)
    );
    const event = f.audit.mock.calls
      .map(([event]) => event as { eventType: string; metadata: string })
      .find((event) => event.eventType === 'run.interrupt');
    expect(JSON.parse(event!.metadata).sessionName).toBe('At send');
  });
});

it.each(['session.start', 'session.message', 'conversation.hosted.message'])(
  'rejects %s before preparing an input for a Node without durable receipts',
  async (operation) => {
    const f = fixture(null);
    f.authorize.mockResolvedValue(true);
    await expect(
      f.broker.request('n', operation, {}, { ...f.user, workspaceId: 'w' })
    ).rejects.toMatchObject({ code: 'NODE_UPGRADE_REQUIRED' });
    expect(f.sent).toEqual([]);
    expect(f.services.browserUseAllowed).not.toHaveBeenCalled();
  }
);

it.each([
  { operation: 'session.start', data: {} },
  { operation: 'session.message', data: {} },
  { operation: 'session.command.execute', data: { commandId: 'goal', input: '/goal Verify' } }
])(
  'projects Browser Use from authorized Server state for $operation, not the input',
  async ({ operation, data }) => {
    const f = fixture();
    f.services.browserUseAllowed.mockResolvedValueOnce(true);
    await f.call(operation, { ...data, __browserUseEnabled: false }, {}, 'w');
    await f.call(operation, { ...data, __browserUseEnabled: true }, {}, 'w');
    expect(f.sent.map(({ payload }) => payload.userAuthorization)).toMatchObject([
      { preparedExecution: { dispatchHints: { browserUseEnabled: true } } },
      { preparedExecution: { dispatchHints: { browserUseEnabled: false } } }
    ]);
    expect(f.services.browserUseAllowed).toHaveBeenCalledWith('n', { userId: 2, workspaceId: 'w' });
  }
);

it('does not project Browser Use for unrelated session commands', async () => {
  const f = fixture();
  f.services.browserUseAllowed.mockResolvedValue(true);
  await f.call('session.command.execute', { commandId: 'compact', input: '/compact' }, {}, 'w');
  expect(f.services.browserUseAllowed).not.toHaveBeenCalled();
  expect(f.sent[0]?.payload.userAuthorization).toMatchObject({
    preparedExecution: { dispatchHints: { browserUseEnabled: false } }
  });
});
