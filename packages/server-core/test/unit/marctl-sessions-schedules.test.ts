import { scheduleTriggers, scheduleResults, fixture } from './support/marctl-sessions-fixture.js';
import { describe, expect, it, vi } from 'vitest';

describe('Workspace-bound marctl agents', () => {
  it.each([false, true])(
    'dispatches task commands in the authenticated Workspace without provisioning a Run (scheduled=%s)',
    async (scheduled) => {
      const source = { type: 'execution', sessionId: 'source', executionId: 'execution-1' };
      const { app, headers, requestNode, secrets, automation, authorizedNode } = await fixture(
        true,
        scheduled,
        {
          executionSource: 'source'
        }
      );
      const existing = { kind: 'existing', sessionId: 'other' };
      const newSession = { kind: 'newSession', runner: 'codex', model: { kind: 'default' } };
      const fields = { name: 'Check', objective: 'Check', triggers: scheduleTriggers };
      const update = { taskId: 'task-b', expectedRevision: 3, patch: { objective: 'Review' } };
      const cases = [
        ['schedule.list', { limit: 2, sessionId: 'other', cursor: 'cursor' }, 'list'],
        ['schedule.get', { taskId: 'task-b' }, 'get'],
        ['schedule.runs', { taskId: 'task-b', occurrencePage: 1 }, 'runs'],
        ['schedule.create', { target: existing, ...fields }, 'create'],
        ['schedule.create', { target: newSession, ...fields }, 'create'],
        ['schedule.update', update, 'update']
      ] as const;
      for (const [action, data, operation] of cases) {
        requestNode.mockClear();
        const response = await app.inject({
          method: 'POST',
          url: '/api/marctl/sessions',
          headers,
          payload: { action, ...data }
        });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual(scheduleResults[operation]);
        expect(automation).toHaveBeenLastCalledWith(
          { nodeId: 'node', workspaceId: 'workspace', userId: 7 },
          expect.objectContaining({ action: operation }),
          expect.any(Function)
        );
        expect(requestNode).toHaveBeenNthCalledWith(
          1,
          'node',
          'session.get',
          { workspaceId: 'workspace', sessionId: 'source', registeredOnly: true },
          expect.objectContaining({ userId: 7, workspaceId: 'workspace', marctlCaller: source })
        );
        expect(requestNode.mock.calls.every(([, name]) => name === 'session.get')).toBe(true);
      }
      expect(secrets.resolve).not.toHaveBeenCalled();
      expect(authorizedNode).not.toHaveBeenCalled();
    }
  );
  it('rejects legacy and forged schedule input before contacting Node', async () => {
    const { app, headers, requestNode } = await fixture();
    const create = {
      action: 'schedule.create',
      name: 'Check',
      objective: 'Check',
      triggers: scheduleTriggers,
      target: { kind: 'existing', sessionId: 'other' }
    };
    const update = {
      action: 'schedule.update',
      taskId: 'task-b',
      expectedRevision: 1,
      patch: { objective: 'Check' }
    };
    for (const payload of [
      { action: 'schedule.get', sessionId: 'other' },
      { action: 'schedule.create', sessionId: 'other', cron: '0 9 * * *', content: 'Check' },
      { action: 'schedule.runs', taskId: 'task-b', occurrencePage: 0 },
      {
        ...create,
        triggers: [{ kind: 'daily', time: '24:00' }]
      },
      { ...create, groups: scheduleTriggers },
      { ...create, triggers: [{ kind: 'once', time: '09:00' }] },
      { ...create, ownerUserId: 99 },
      { ...create, target: { kind: 'newSession', runner: 'codex', model: { kind: 'fixed' } } },
      { ...update, workspaceId: 'foreign' },
      { ...update, sessionId: 'other' },
      { ...update, view: 'marctl' },
      { ...update, patch: {} },
      { ...update, patch: { ...update.patch, enabled: false } },
      { ...update, patch: { ...update.patch, target: { kind: 'existing', sessionId: 'other' } } }
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers,
        payload
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('MARCTL_SESSION_INPUT_INVALID');
    }
    expect(requestNode).not.toHaveBeenCalled();
  });
  it('preserves Server task-scope rejection without looking up the task on Node', async () => {
    const { app, headers, automation, requestNode } = await fixture();
    const call = (taskId: string) =>
      app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers,
        payload: { action: 'schedule.get', taskId }
      });
    automation.mockRejectedValueOnce(new Error('SCHEDULE_NOT_FOUND'));
    const foreign = await call('foreign-task');
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json().error.code).toBe('SCHEDULE_NOT_FOUND');
    expect(requestNode).not.toHaveBeenCalled();
  });
  it.each(['send', 'start'] as const)(
    'relays %s with the authenticated Execution rather than a client origin',
    async (operation) => {
      const { app, headers, requestNode } = await fixture(true, true, {
        executionSource: 'source'
      });
      const input =
        operation === 'start'
          ? { content: 'task', clientMessageId: 'source-input', runner: 'codex' }
          : {
              agentId: 'target',
              content: 'task',
              clientMessageId: 'source-input',
              deliveryIntent: 'QUEUE'
            };
      const response = await app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers,
        payload: { action: 'network', command: { operation, input } }
      });
      expect(response.statusCode).toBe(200);
      const network = requestNode.mock.calls.find((call) => call[1] === 'agent.network')!;
      expect(network[2]).toMatchObject({ action: operation, input });
      expect(network[2]).not.toHaveProperty('__marctlOrigin');
      expect(network[3]).toMatchObject({
        marctlCaller: { type: 'execution', sessionId: 'source', executionId: 'execution-1' }
      });
      expect(
        requestNode.mock.calls.some(
          (call) => call[1] === 'session.start' || call[1] === 'session.message'
        )
      ).toBe(false);
    }
  );
  it('marks terminal messages without inventing a Session and leaves Goal inputs unchanged', async () => {
    const { app, headers, requestNode } = await fixture();
    for (const payload of [
      {
        action: 'send',
        sessionId: 'target',
        content: 'task',
        clientMessageId: 'terminal',
        deliveryIntent: 'SEND'
      },
      { action: 'goal.set', sessionId: 'target', content: 'objective' }
    ])
      expect(
        (await app.inject({ method: 'POST', url: '/api/marctl/sessions', headers, payload }))
          .statusCode
      ).toBe(200);
    expect(requestNode.mock.calls.find(([, op]) => op === 'session.message')?.[2]).toMatchObject({
      __marctlOrigin: {}
    });
    expect(
      requestNode.mock.calls.find(([, op]) => op === 'session.command.execute')?.[2]
    ).not.toHaveProperty('__marctlOrigin');
  });
  it('routes stop by Session and rejects stale execution or run identifiers', async () => {
    const { app, headers, requestNode } = await fixture();
    const send = (input: Record<string, string>) =>
      app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers,
        payload: { action: 'network', command: { operation: 'stop', input } }
      });
    expect((await send({ agentId: 'target' })).statusCode).toBe(200);
    expect(requestNode.mock.calls.filter((call) => call[1] === 'agent.network')).toHaveLength(1);
    expect(requestNode.mock.calls.find((call) => call[1] === 'agent.network')?.[2]).toMatchObject({
      action: 'stop',
      input: { agentId: 'target' }
    });
    expect((await send({ agentId: 'target', executionId: 'old' })).statusCode).toBe(400);
    expect((await send({ agentId: 'target', runId: 'old' })).statusCode).toBe(400);
    expect(requestNode.mock.calls.filter((call) => call[1] === 'agent.network')).toHaveLength(1);
  });
  it('rejects legacy writes with a claimed execution source or parent before Node dispatch', async () => {
    const { app, headers, requestNode } = await fixture(true, true, { executionSource: 'source' });
    for (const payload of [
      {
        action: 'send',
        sessionId: 'target',
        sourceSessionId: 'other',
        content: 'message',
        clientMessageId: 'one',
        deliveryIntent: 'QUEUE'
      },
      {
        action: 'start',
        runner: 'codex',
        parentSessionId: 'other',
        content: 'message',
        clientMessageId: 'two'
      }
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers,
        payload
      });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ error: { code: 'MARCTL_AGENT_NETWORK_REQUIRED' } });
    }
    expect(requestNode).not.toHaveBeenCalled();
  });
  it('does not derive a Session origin from a terminal caller’s environment claim', async () => {
    const { app, headers, requestNode } = await fixture();
    const response = await app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers,
      payload: {
        action: 'send',
        sessionId: 'target',
        sourceSessionId: 'forged',
        content: 'message',
        clientMessageId: 'one',
        deliveryIntent: 'QUEUE'
      }
    });
    expect(response.statusCode).toBe(200);
    expect(
      requestNode.mock.calls.find(([, operation]) => operation === 'session.message')?.[2]
    ).toMatchObject({ __marctlOrigin: {} });
  });
  // Source title and ID projection are exercised through the Node network owner.

  it('rejects foreign or missing execution sources on the retired write route', async () => {
    const { app, credentials, scope, requestNode } = await fixture();
    requestNode.mockImplementation(async (_node, operation, data) => {
      if (operation === 'session.cli.context')
        return { workspace: { id: 'workspace', path: '/fixture' } };
      if (operation === 'session.get') {
        if (data.sessionId === 'missing') throw new Error('SESSION_NOT_FOUND');
        return {
          session: {
            id: data.sessionId,
            workspaceId: data.sessionId === 'foreign' ? 'other' : 'workspace',
            runner: 'codex'
          }
        };
      }
      return {};
    });
    for (const sourceSessionId of ['foreign', 'missing']) {
      const token = credentials.issue({ userId: 7 }, scope, {
        type: 'execution',
        sessionId: sourceSessionId,
        executionId: 'execution-1'
      });
      const response = await app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers: { authorization: `Bearer ${token}` },
        payload: {
          action: 'send',
          sessionId: 'target',
          content: 'task',
          clientMessageId: 'blocked',
          deliveryIntent: 'QUEUE',
          sourceSessionId
        }
      });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ error: { code: 'MARCTL_AGENT_NETWORK_REQUIRED' } });
    }
    expect(requestNode.mock.calls.some(([, op]) => op === 'session.message')).toBe(false);
  });
  it('rejects send without an explicit delivery intent before contacting Node', async () => {
    const { app, headers, requestNode } = await fixture();
    const result = await app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers,
      payload: { action: 'send', sessionId: 'target', content: 'notice', clientMessageId: 'input' }
    });
    expect(result.statusCode).toBe(400);
    expect(result.json().error.code).toBe('MARCTL_SESSION_INPUT_INVALID');
    expect(requestNode).not.toHaveBeenCalled();
  });
  it.each(['QUEUE', 'REPLACE_CURRENT', 'SEND'] as const)(
    'forwards explicit transport intents without a default (%s)',
    async (deliveryIntent) => {
      const { app, headers, requestNode } = await fixture();
      const result = await app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers,
        payload: {
          action: 'send',
          sessionId: 'target',
          content: 'notice',
          clientMessageId: 'input',
          deliveryIntent
        }
      });
      expect(result.statusCode).toBe(200);
      expect(requestNode).toHaveBeenCalledWith(
        'node',
        'session.message',
        expect.objectContaining({
          sessionId: 'target',
          deliveryIntent
        }),
        expect.any(Object)
      );
    }
  );
  it.each([{ modelId: 'next-model' }, { effort: 'high' }, { modelId: 'next-model', effort: '' }])(
    'forwards partial configuration without changing omitted fields: %j',
    async (configuration) => {
      const { app, headers, requestNode, secrets, instructions } = await fixture();
      const response = await app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers,
        payload: { action: 'config', sessionId: 'target', ...configuration }
      });
      expect(response.statusCode).toBe(200);
      expect(requestNode).toHaveBeenCalledWith(
        'node',
        'session.config.update',
        { workspaceId: 'workspace', sessionId: 'target', ...configuration },
        expect.any(Object)
      );
      expect(secrets.resolve).not.toHaveBeenCalled();
      expect(instructions.forWorkspace).not.toHaveBeenCalled();
    }
  );
  it('rejects empty, oversized and permission-changing configuration and foreign targets', async () => {
    const local = await fixture();
    for (const extra of [
      {},
      { model: 'old' },
      { modelId: 'next', model: 'old' },
      { modelId: '' },
      { effort: 'x'.repeat(121) },
      { modelId: 'x'.repeat(121) },
      { modelId: 'next', access: 'full-access' }
    ]) {
      const response = await local.app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers: local.headers,
        payload: { action: 'config', sessionId: 'target', ...extra }
      });
      expect(response.statusCode).toBe(400);
    }
    const foreign = await fixture(true, true, { session: { workspaceId: 'foreign' } });
    const response = await foreign.app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers: foreign.headers,
      payload: { action: 'config', sessionId: 'target', modelId: 'next' }
    });
    expect(response.statusCode).toBe(403);
    expect(
      foreign.requestNode.mock.calls.some(([, operation]) => operation === 'session.config.update')
    ).toBe(false);
  });
  it.each(['start', 'send', 'goal.set'] as const)(
    'marks %s dispatches for automatic notification suppression',
    async (action) => {
      const { app, headers, requestNode } = await fixture();
      const result = await app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers,
        payload: {
          action,
          content: 'delegated task',
          ...(action === 'start' ? { runner: 'codex' } : { sessionId: 'session-1' }),
          ...(action === 'goal.set' ? {} : { clientMessageId: 'marctl-input' }),
          ...(action === 'send' ? { deliveryIntent: 'QUEUE' } : {})
        }
      });
      expect(result.statusCode).toBe(200);
      expect(requestNode).toHaveBeenCalledWith(
        'node',
        action === 'start'
          ? 'session.start'
          : action === 'send'
            ? 'session.message'
            : 'session.command.execute',
        expect.objectContaining({ __suppressNotifications: true }),
        expect.any(Object)
      );
    }
  );
  it.each(['start', 'send'] as const)(
    'forwards search capability to terminal caller %s',
    async (action) => {
      for (const available of [undefined, false]) {
        const { app, headers, requestNode } = await fixture(true, true, {
          ...(available === undefined ? {} : { searchBackendAvailable: () => available })
        });
        const result = await app.inject({
          method: 'POST',
          url: '/api/marctl/sessions',
          headers,
          payload: {
            action,
            content: 'fixture',
            clientMessageId: `input-${action}`,
            ...(action === 'start'
              ? { runner: 'codex' }
              : { sessionId: 'session-1', deliveryIntent: 'QUEUE' })
          }
        });
        expect(result.statusCode).toBe(200);
        const operation = action === 'start' ? 'session.start' : 'session.message';
        const call = requestNode.mock.calls.find((call) => call[1] === operation)!;
        expect(call[2]).not.toHaveProperty('searchBackendAvailable');
        const hints = call[3]?.preparedExecution?.dispatchHints;
        if (available === undefined) expect(hints).toBeUndefined();
        else expect(hints).toHaveProperty('searchBackendAvailable', false);
      }
    }
  );
  it('relays only the compact response envelope without show fan-out or internal metadata', async () => {
    const { app, headers, requestNode } = await fixture();
    const session = {
      id: 's',
      title: 'Fixer',
      runner: 'codex',
      status: 'IDLE',
      runId: null,
      modelId: null,
      effort: null,
      queuedCount: 0,
      latestMessage: null,
      recentTools: []
    };
    requestNode.mockImplementation(async (_node, operation) => {
      if (operation === 'session.cli.context')
        return { workspace: { id: 'workspace', path: '/fixture' } };
      if (operation === 'session.get')
        return { view: 'marctl', workspaceId: 'workspace', session, secret: 'DO_NOT_INCLUDE' };
      if (operation === 'session.list')
        return { view: 'marctl', sessions: [], nextCursor: null, secret: 'DO_NOT_INCLUDE' };
      throw new Error('Unexpected fan-out: ' + operation);
    });
    for (const action of ['show', 'list']) {
      requestNode.mockClear();
      const result = await app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers,
        payload: { action, ...(action === 'show' ? { sessionId: 's' } : {}) }
      });
      expect(result.statusCode).toBe(200);
      expect(result.json()).toEqual(
        action === 'show' ? { session } : { sessions: [], nextCursor: null }
      );
      expect(requestNode.mock.calls.map((call) => call[1])).toEqual([
        'session.cli.context',
        action === 'show' ? 'session.get' : 'session.list'
      ]);
      expect(requestNode.mock.calls[1]![2]).toMatchObject({
        view: 'marctl',
        workspaceId: 'workspace',
        registeredOnly: true
      });
    }
  });
  it.each(['show', 'list'])(
    'rejects an old Node that ignores the compact view for %s',
    async (action) => {
      const { app, headers, requestNode } = await fixture();
      requestNode.mockImplementation(async (_node, operation) =>
        operation === 'session.cli.context'
          ? { workspace: { id: 'workspace', path: '/fixture' } }
          : {
              session: { id: 's', workspaceId: 'workspace', control: 'DO_NOT_INCLUDE' },
              sessions: [],
              secret: 'DO_NOT_INCLUDE'
            }
      );
      const result = await app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers,
        payload: { action, ...(action === 'show' ? { sessionId: 's' } : {}) }
      });
      expect(result.statusCode).toBe(502);
      expect(result.json().error.code).toBe('NODE_RESPONSE_INVALID');
      expect(result.body).not.toContain('DO_NOT_INCLUDE');
    }
  );
  it.each([undefined, 'other'])(
    'checks only the compact show envelope workspace (%s)',
    async (workspaceId) => {
      const { app, headers, requestNode } = await fixture();
      requestNode.mockImplementation(async (_node, operation) =>
        operation === 'session.cli.context'
          ? { workspace: { id: 'workspace', path: '/fixture' } }
          : { view: 'marctl', workspaceId, session: { id: 's', workspaceId: 'workspace' } }
      );
      const result = await app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers,
        payload: { action: 'show', sessionId: 's' }
      });
      expect(result.statusCode).toBe(403);
      expect(result.json().error.code).toBe('RESOURCE_ACCESS_DENIED');
    }
  );
  it('forces Node-local lookup for CLI lists, title searches and Session identity reads', async () => {
    const { app, headers, requestNode } = await fixture();
    for (const payload of [
      { action: 'list', query: 'fixer#42' },
      { action: 'show', sessionId: 'session-1' },
      { action: 'current' }
    ]) {
      const result = await app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers,
        payload
      });
      expect(result.statusCode).toBe(200);
    }
    const reads = requestNode.mock.calls.filter((call) =>
      ['session.cli.context', 'session.get', 'session.list'].includes(call[1])
    );
    expect(reads.length).toBeGreaterThan(3);
    for (const call of reads)
      expect(call[2]).toMatchObject({ workspaceId: 'workspace', registeredOnly: true });
    expect(reads.find((call) => call[1] === 'session.list')?.[2]).toMatchObject({
      query: 'fixer#42'
    });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/marctl/sessions',
          headers,
          payload: { action: 'list', registeredOnly: false }
        })
      ).statusCode
    ).toBe(400);
  });
  it('forwards creation parents and scoped local graph queries', async () => {
    const linked = await fixture();
    const invoke = (payload: object) =>
      linked.app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers: linked.headers,
        payload
      });
    expect(
      (
        await invoke({
          action: 'start',
          runner: 'codex',
          content: 'task',
          clientMessageId: 'parent-input',
          parentSessionId: 'source'
        })
      ).statusCode
    ).toBe(200);
    expect(linked.requestNode).toHaveBeenCalledWith(
      'node',
      'session.start',
      expect.objectContaining({ workspaceId: 'workspace', parentSessionId: 'source' }),
      expect.objectContaining({ workspaceId: 'workspace' })
    );
    expect((await invoke({ action: 'list', parentSessionId: 'source', limit: 1 })).statusCode).toBe(
      200
    );
    expect(linked.requestNode).toHaveBeenCalledWith(
      'node',
      'session.list',
      expect.objectContaining({
        workspaceId: 'workspace',
        registeredOnly: true,
        parentSessionId: 'source',
        limit: 1
      }),
      expect.any(Object)
    );
    expect((await invoke({ action: 'graph', sessionId: 'source' })).statusCode).toBe(200);
    expect(linked.requestNode).toHaveBeenCalledWith(
      'node',
      'session.graph',
      { workspaceId: 'workspace', registeredOnly: true, sessionId: 'source', limit: 100 },
      expect.any(Object)
    );
    expect((await invoke({ action: 'graph', sessionId: 'source', limit: 101 })).statusCode).toBe(
      400
    );
    const foreign = await fixture(true, true, { session: { workspaceId: 'foreign' } });
    expect(
      (
        await foreign.app.inject({
          method: 'POST',
          url: '/api/marctl/sessions',
          headers: foreign.headers,
          payload: { action: 'graph', sessionId: 'source' }
        })
      ).statusCode
    ).toBe(403);
    expect(
      foreign.requestNode.mock.calls.some(([, operation]) => operation === 'session.graph')
    ).toBe(false);
  });
  it('rejects missing context and target overrides before forwarding', async () => {
    const { app, headers, requestNode } = await fixture(false);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/marctl/sessions',
          headers,
          payload: { action: 'list' }
        })
      ).statusCode
    ).toBe(403);
    expect(requestNode).not.toHaveBeenCalled();
    const deniedNode = await fixture(true, true, { authorizedNode: false });
    expect(
      (
        await deniedNode.app.inject({
          method: 'POST',
          url: '/api/marctl/sessions',
          headers: deniedNode.headers,
          payload: { action: 'current' }
        })
      ).statusCode
    ).toBe(403);
    expect(deniedNode.requestNode).not.toHaveBeenCalled();
    const scoped = await fixture();
    const invalidOverrides = [
      { action: 'current', nodeId: 'other' },
      { action: 'list', workspaceId: 'other' },
      { action: 'history', sessionId: 'session', cursor: 'opaque-cursor', workspaceId: 'other' },
      {
        action: 'send',
        sessionId: 'session',
        content: 'message',
        clientMessageId: 'message-1',
        deliveryIntent: 'QUEUE',
        nodeId: 'other'
      },
      {
        action: 'watch',
        sessionId: 'session',
        workbenchConnectionId: 'connection-owned',
        watchId: 'watch-12345678',
        mode: 'initial',
        operation: 'session.unwatch'
      }
    ];
    for (const payload of invalidOverrides) {
      expect(
        (
          await scoped.app.inject({
            method: 'POST',
            url: '/api/marctl/sessions',
            headers: scoped.headers,
            payload
          })
        ).statusCode
      ).toBe(400);
    }
    expect(scoped.requestNode).not.toHaveBeenCalled();
  });
  it('keeps current, list and history cursors inside the authenticated Node/Workspace scope', async () => {
    const { app, headers, requestNode } = await fixture();
    const cursorError = Object.assign(new Error('SESSION_CURSOR_INVALID'), {
      code: 'SESSION_CURSOR_INVALID'
    });
    requestNode.mockImplementation(async (_node, operation, data) => {
      if (operation === 'session.cli.context')
        return { workspace: { id: 'workspace', path: '/fixture' }, session: null, run: null };
      if (operation === 'session.get')
        return {
          session: {
            id: data.sessionId,
            workspaceId: 'workspace',
            runner: 'codex',
            modelId: 'test-model'
          }
        };
      if (
        (operation === 'session.list' || operation === 'session.turns.list') &&
        data.cursor === 'foreign-workspace-cursor'
      )
        throw cursorError;
      return { accepted: true };
    });

    const current = await app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers,
      payload: { action: 'current' }
    });
    expect(current.statusCode).toBe(200);
    expect(current.json()).toMatchObject({
      nodeId: 'node',
      workspaceId: 'workspace',
      workspace: { id: 'workspace' }
    });
    const currentCall = requestNode.mock.calls.find((call) => call[1] === 'session.cli.context');
    expect(currentCall?.[0]).toBe('node');
    expect(currentCall?.[2]).toMatchObject({ workspaceId: 'workspace' });

    const listing = await app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers,
      payload: { action: 'list', cursor: 'foreign-workspace-cursor' }
    });
    expect(listing.statusCode).not.toBe(200);
    const listCall = requestNode.mock.calls.find((call) => call[1] === 'session.list');
    expect(listCall?.[0]).toBe('node');
    expect(listCall?.[2]).toEqual({
      view: 'marctl',
      cursor: 'foreign-workspace-cursor',
      limit: 20,
      workspaceId: 'workspace',
      registeredOnly: true
    });

    const history = await app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers,
      payload: { action: 'history', sessionId: 'session-1', cursor: 'foreign-workspace-cursor' }
    });
    expect(history.statusCode).not.toBe(200);
    const historyCall = requestNode.mock.calls.find((call) => call[1] === 'session.turns.list');
    expect(historyCall?.[0]).toBe('node');
    expect(historyCall?.[2]).toEqual({
      sessionId: 'session-1',
      unit: 'SEGMENT',
      cursor: 'foreign-workspace-cursor',
      limit: 10,
      workspaceId: 'workspace',
      registeredOnly: true
    });
  });
  it('creates a new same-Workspace Session with independent credentials and scheduled provenance', async () => {
    const { app, headers, credentials, requestNode, secrets, instructions } = await fixture(
      true,
      true,
      {
        profiles: {
          profiles: [
            { runner: 'codex', models: [{ id: 'codex-profile-default', isDefault: true }] },
            { runner: 'claude-code', models: [{ id: 'other-runner-default', isDefault: true }] }
          ],
          defaults: [
            { runner: 'codex', modelId: 'codex-workspace-default' },
            { runner: 'claude-code', modelId: 'claude-workspace-default' }
          ]
        }
      }
    );
    const titles = ['fixer#17 Add importer retries', 'reviewer#17 Review importer retries'];
    const responseBodies: string[] = [];
    for (const [index, title] of titles.entries()) {
      const result = await app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers,
        payload: {
          action: 'start',
          runner: 'codex',
          content: 'Develop fixture',
          clientMessageId: `message-${index + 1}`,
          effort: 'high',
          title
        }
      });
      expect(result.statusCode).toBe(200);
      expect(result.json()).toMatchObject({
        session: { id: 'native-new' },
        run: { id: 'new-run' }
      });
      responseBodies.push(result.body);
    }
    const starts = requestNode.mock.calls.filter((call) => call[1] === 'session.start');
    expect(starts.map((call) => call[2].customTitle)).toEqual(titles);
    const start = starts[0]!;
    expect(start[0]).toBe('node');
    expect(start[2]).toMatchObject({
      workspaceId: 'workspace',
      cwd: '/fixture',
      runner: 'codex',
      content: 'Develop fixture',
      modelId: 'codex-workspace-default',
      effort: 'high',
      customTitle: 'fixer#17 Add importer retries'
    });
    expect(start[3]?.preparedExecution?.personalInstructions).toEqual({ common: 'Account rule' });
    const environment = start[3]?.preparedExecution?.environment;
    expect(environment).toBeDefined();
    expect(environment!.MAR_CTL_USER_TOKEN).not.toBe(headers.authorization.slice(7));
    expect(
      await credentials.authenticateContext('Bearer ' + environment!.MAR_CTL_USER_TOKEN)
    ).toMatchObject({ scheduled: true, scope: { nodeId: 'node', workspaceId: 'workspace' } });
    expect(secrets.resolve).toHaveBeenCalledWith(7, 'node', 'workspace');
    expect(instructions.forWorkspace).toHaveBeenCalledWith(7);
    expect(responseBodies.join('\n')).not.toContain('not-public');
    expect(responseBodies.join('\n')).not.toContain(environment!.MAR_CTL_USER_TOKEN);
  });
  it('preserves channel identity when preparing a marctl message credential', async () => {
    const { app, headers, credentials, requestNode } = await fixture(true, false, {
      channel: true
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers,
      payload: {
        action: 'send',
        sessionId: 'target',
        content: 'channel message',
        clientMessageId: 'channel-input',
        deliveryIntent: 'SEND'
      }
    });

    expect(response.statusCode).toBe(200);
    const message = requestNode.mock.calls.find(([, operation]) => operation === 'session.message');
    const token = message?.[3]?.preparedExecution?.marctl?.token;
    expect(token).toBeDefined();
    expect(await credentials.authenticateContext('Bearer ' + token)).toMatchObject({
      scheduled: false,
      channel: true,
      scope: { nodeId: 'node', workspaceId: 'workspace' }
    });
  });
  it('prepares MAR Agent models with new or target Session scope for start, send and goal.set', async () => {
    const prepare = vi.fn(async (input: { readonly selectedModelId: string }) => ({
      runtimeScopeId: `runtime-${input.selectedModelId}`,
      models: []
    }));
    const { app, headers, requestNode } = await fixture(true, true, {
      session: { runner: 'mar-agent', modelId: 'target-session-model' },
      profiles: {
        profiles: [{ runner: 'mar-agent', models: [{ id: 'profile-model', isDefault: true }] }],
        defaults: [{ runner: 'mar-agent', modelId: 'workspace-default-model' }]
      },
      marAgentRuntimeModels: { prepare }
    });

    const start = await app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers,
      payload: {
        action: 'start',
        runner: 'mar-agent',
        content: 'start task',
        clientMessageId: 'start-input'
      }
    });
    const send = await app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers,
      payload: {
        action: 'send',
        sessionId: 'target',
        content: 'continue task',
        clientMessageId: 'send-input',
        deliveryIntent: 'QUEUE'
      }
    });
    const goal = await app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers,
      payload: { action: 'goal.set', sessionId: 'target', content: 'new objective' }
    });

    expect([start.statusCode, send.statusCode, goal.statusCode]).toEqual([200, 200, 200]);
    expect(prepare).toHaveBeenNthCalledWith(1, {
      userId: 7,
      nodeId: 'node',
      workspaceId: 'workspace',
      selectedModelId: 'workspace-default-model'
    });
    for (const callNumber of [2, 3])
      expect(prepare).toHaveBeenNthCalledWith(callNumber, {
        userId: 7,
        nodeId: 'node',
        workspaceId: 'workspace',
        sessionId: 'target',
        selectedModelId: 'target-session-model'
      });

    expect(
      requestNode.mock.calls.find(([, operation]) => operation === 'session.start')?.[2]
    ).toMatchObject({
      modelId: 'workspace-default-model'
    });
    expect(
      requestNode.mock.calls.find(([, operation]) => operation === 'session.start')?.[3]
        ?.preparedExecution?.model
    ).toMatchObject({ runtimeScopeId: 'runtime-workspace-default-model' });
    expect(
      requestNode.mock.calls.find(([, operation]) => operation === 'session.message')?.[2]
    ).toMatchObject({
      sessionId: 'target',
      deliveryIntent: 'QUEUE'
    });
    expect(
      requestNode.mock.calls.find(([, operation]) => operation === 'session.message')?.[3]
        ?.preparedExecution?.model
    ).toMatchObject({ runtimeScopeId: 'runtime-target-session-model' });
    expect(
      requestNode.mock.calls.find(([, operation]) => operation === 'session.command.execute')?.[2]
    ).toMatchObject({
      sessionId: 'target',
      commandId: 'goal',
      input: '/goal new objective'
    });
    expect(
      requestNode.mock.calls.find(([, operation]) => operation === 'session.command.execute')?.[3]
        ?.preparedExecution?.model
    ).toMatchObject({ runtimeScopeId: 'runtime-target-session-model' });
  });
  it('ships a usable marctl credential with an existing-session message, without naming an Execution', async () => {
    const f = await fixture();
    const response = await f.app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers: f.headers,
      payload: {
        action: 'send',
        sessionId: 'target',
        content: 'continue task',
        clientMessageId: 'prepared-dispatch',
        deliveryIntent: 'SEND'
      }
    });
    expect(response.statusCode).toBe(200);
    const request = f.requestNode.mock.calls.find(
      ([, operation]) => operation === 'session.message'
    )!;
    const prepared = request[3]?.preparedExecution?.marctl;
    expect(prepared).toBeDefined();
    const credential = await f.credentials.authenticateContext(`Bearer ${prepared!.token}`);
    expect(credential?.scope).toEqual(f.scope);
    expect(credential?.source).toEqual({
      type: 'execution',
      sessionId: 'target',
      bindingId: prepared!.bindingId
    });
    expect(request[2]).not.toHaveProperty('secretEnvironment');
    expect(response.body).not.toContain(prepared!.token);
  });
  it('does not prepare a MAR runtime model for a non-MAR Session continuation', async () => {
    const prepare = vi.fn(async () => ({ runtimeScopeId: 'unexpected-scope', models: [] }));
    const { app, headers, requestNode } = await fixture(true, true, {
      session: { runner: 'codex', modelId: 'codex-session-model' },
      marAgentRuntimeModels: { prepare }
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers,
      payload: {
        action: 'send',
        sessionId: 'target',
        content: 'continue task',
        clientMessageId: 'codex-input',
        deliveryIntent: 'SEND'
      }
    });

    expect(response.statusCode).toBe(200);
    expect(prepare).not.toHaveBeenCalled();
    const message = requestNode.mock.calls.find(
      ([, operation]) => operation === 'session.message'
    )?.[2];
    expect(message).not.toHaveProperty('marAgentRuntimeScopeId');
    expect(message).not.toHaveProperty('marAgentModel');
    expect(message).not.toHaveProperty('marAgentModels');
  });
  it('relays a terminal idempotent message receipt through marctl unchanged', async () => {
    const { app, headers, requestNode } = await fixture();
    const original = requestNode.getMockImplementation()!;
    const receipt = {
      session: { id: 'target' },
      run: { id: 'original-run', status: 'FAILED' },
      delivery: 'STARTED',
      idempotent: true
    };
    requestNode.mockImplementation(async (...args) =>
      args[1] === 'session.message' ? receipt : original(...args)
    );
    const response = await app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers,
      payload: {
        action: 'send',
        sessionId: 'target',
        clientMessageId: 'original-message',
        content: 'Retry',
        deliveryIntent: 'SEND'
      }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject(receipt);
  });
  it('forwards Node-issued accepted receipts through the marctl audit observer once', async () => {
    const recordSharedConversation = vi.fn().mockResolvedValue(undefined);
    const { app, headers, requestNode } = await fixture(true, true, {
      audits: { recordSharedConversation }
    });
    const originalRequestNode = requestNode.getMockImplementation()!;
    requestNode.mockImplementation(async (...args) => {
      const result = await originalRequestNode(...args);
      const receipt =
        args[1] === 'session.start'
          ? { sessionId: 'created-session', inputMode: 'NEW_SESSION' }
          : args[1] === 'session.message'
            ? { sessionId: 'target', inputMode: 'QUEUE' }
            : undefined;
      return receipt === undefined
        ? result
        : {
            ...(result !== null && typeof result === 'object' ? result : {}),
            auditReceipt: receipt
          };
    });

    const start = await app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers,
      payload: {
        action: 'start',
        runner: 'codex',
        content: 'audited start',
        clientMessageId: 'audited-start'
      }
    });
    expect(start.statusCode).toBe(200);
    await vi.waitFor(() => expect(recordSharedConversation).toHaveBeenCalledTimes(1));
    const send = await app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers,
      payload: {
        action: 'send',
        sessionId: 'target',
        content: 'audited send',
        clientMessageId: 'audited-send',
        deliveryIntent: 'QUEUE'
      }
    });
    expect(send.statusCode).toBe(200);
    await vi.waitFor(() => expect(recordSharedConversation).toHaveBeenCalledTimes(2));

    expect(recordSharedConversation.mock.calls.map(([event]) => event)).toMatchObject([
      {
        eventType: 'shared_conversation_input_accepted',
        actorUserId: 7,
        nodeId: 'node',
        workspaceId: 'workspace',
        clientMessageId: 'audited-start',
        userMessage: 'audited start',
        receipt: { sessionId: 'created-session', inputMode: 'NEW_SESSION' }
      },
      {
        eventType: 'shared_conversation_input_accepted',
        actorUserId: 7,
        nodeId: 'node',
        workspaceId: 'workspace',
        clientMessageId: 'audited-send',
        userMessage: 'audited send',
        receipt: { sessionId: 'target', inputMode: 'QUEUE' }
      }
    ]);
  });
  it('rejects attachment inputs on legacy and Agent Network routes before forwarding', async () => {
    const { app, headers, requestNode } = await fixture();
    for (const network of [false, true]) {
      for (const action of ['start', 'send']) {
        for (const attachment of [
          { attachments: [{ name: 'image.png', mime: 'image/png', dataBase64: 'aW1hZ2U=' }] },
          { attachments: [] },
          { attachments: [{ name: 42, mime: 'text/plain' }] },
          { attachmentIds: ['existing-image'] },
          { attachmentIds: [] }
        ]) {
          const input = {
            content: 'A valid text message does not make attachments acceptable',
            clientMessageId: 'invalid',
            ...(action === 'start'
              ? { runner: 'codex' }
              : network
                ? { agentId: 'target' }
                : { sessionId: 'target', deliveryIntent: 'QUEUE' }),
            ...attachment
          };
          const result = await app.inject({
            method: 'POST',
            url: '/api/marctl/sessions',
            headers,
            payload: network
              ? { action: 'network', command: { operation: action, input } }
              : { action, ...input }
          });
          expect(result.statusCode).toBe(400);
        }
      }
    }
    expect(requestNode).not.toHaveBeenCalled();
  });
  it('never interprets goal.set content as a destructive Goal command', async () => {
    const { app, headers, requestNode } = await fixture();
    for (const content of ['--clear', '  --clear  ']) {
      const result = await app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers,
        payload: { action: 'goal.set', sessionId: 'target', content }
      });
      expect(result.statusCode).toBe(400);
      expect(result.json().error.code).toBe('MARCTL_SESSION_INPUT_INVALID');
    }
    expect(requestNode).not.toHaveBeenCalled();
  });
  it('refuses a known other-Workspace identity even if the current user could otherwise access it', async () => {
    const { app, headers, requestNode } = await fixture();
    requestNode.mockImplementation(async (_node, operation, data) =>
      operation === 'session.cli.context'
        ? { workspace: { id: 'workspace', path: '/fixture' } }
        : {
            ...(data.view === 'marctl' ? { view: 'marctl', workspaceId: 'other' } : {}),
            session: { id: 'foreign', workspaceId: 'other', runner: 'codex' }
          }
    );
    const actions = [
      { action: 'show' },
      { action: 'history', cursor: 'foreign-cursor' },
      {
        action: 'send',
        clientMessageId: 'message',
        content: 'Do not execute',
        deliveryIntent: 'QUEUE'
      },
      { action: 'stop', runId: 'foreign-run' },
      { action: 'goal.get' },
      { action: 'goal.set', content: 'Do not set a goal' },
      { action: 'goal.clear' },
      {
        action: 'watch',
        workbenchConnectionId: 'connection-owned',
        watchId: 'watch-12345678',
        mode: 'initial'
      }
    ];
    for (const action of actions) {
      const payload = { ...action, sessionId: 'foreign' };
      expect(
        (await app.inject({ method: 'POST', url: '/api/marctl/sessions', headers, payload }))
          .statusCode
      ).toBe(403);
    }
    expect(
      requestNode.mock.calls.every((call) =>
        ['session.cli.context', 'session.get'].includes(call[1])
      )
    ).toBe(true);
  });
  it('cancels only the requested Run when it belongs to the target Session', async () => {
    const { app, headers, requestNode } = await fixture();
    requestNode.mockImplementation(async (_node, operation, data) => {
      if (operation === 'session.cli.context')
        return { workspace: { id: 'workspace', path: '/fixture' }, session: null, run: null };
      if (operation === 'session.get')
        return {
          session: {
            id: data.sessionId,
            workspaceId: 'workspace',
            runner: 'codex',
            modelId: 'test-model'
          }
        };
      if (operation === 'session.runs')
        return {
          runs: [
            { id: 'foreign-run', sessionId: 'another-session', status: 'RUNNING' },
            { id: 'target-run', sessionId: 'target-session', status: 'RUNNING' }
          ]
        };
      if (operation === 'run.cancel') return { cancelled: true, runId: data.runId };
      return { accepted: true };
    });

    const foreign = await app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers,
      payload: { action: 'stop', sessionId: 'target-session', runId: 'foreign-run' }
    });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toMatchObject({ error: { code: 'RUN_NOT_FOUND' } });
    expect(requestNode.mock.calls.some((call) => call[1] === 'run.cancel')).toBe(false);

    const target = await app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers,
      payload: { action: 'stop', sessionId: 'target-session', runId: 'target-run' }
    });
    expect(target.statusCode).toBe(200);
    const cancel = requestNode.mock.calls.find((call) => call[1] === 'run.cancel');
    expect(cancel?.[0]).toBe('node');
    expect(cancel?.[2]).toEqual({ runId: 'target-run', workspaceId: 'workspace' });
  });
  it('requires the authenticated user to own the Workbench connection and pins watch calls to its Workspace', async () => {
    const payload = {
      action: 'watch',
      sessionId: 'session-1',
      workbenchConnectionId: 'connection-owned',
      watchId: 'watch-12345678',
      mode: 'initial'
    };
    const denied = await fixture(true, false, { ownsConnection: false });
    const rejected = await denied.app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers: denied.headers,
      payload
    });
    expect(rejected.statusCode).toBe(403);
    expect(denied.ownsWorkbenchConnection).toHaveBeenCalledWith('a'.repeat(43), 'connection-owned');
    expect(
      denied.requestNode.mock.calls.some((call) =>
        ['session.watch', 'session.unwatch'].includes(call[1])
      )
    ).toBe(false);

    const owned = await fixture(true, false, { ownsConnection: true });
    for (const mode of ['initial', 'renew', 'stop'] as const) {
      const response = await owned.app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers: owned.headers,
        payload: { ...payload, mode }
      });
      expect(response.statusCode).toBe(200);
    }
    const watch = owned.requestNode.mock.calls.find((call) => call[1] === 'session.watch');
    expect(watch?.[0]).toBe('node');
    expect(watch?.[2]).toEqual({
      sessionId: 'session-1',
      workbenchConnectionId: 'connection-owned',
      watchId: 'watch-12345678',
      mode: 'initial',
      unit: 'SEGMENT',
      workspaceId: 'workspace'
    });
    const unwatch = owned.requestNode.mock.calls.find((call) => call[1] === 'session.unwatch');
    expect(unwatch?.[2]).toEqual({
      sessionId: 'session-1',
      workbenchConnectionId: 'connection-owned',
      watchId: 'watch-12345678',
      workspaceId: 'workspace'
    });
  });
  it('allows goal.clear on a Session without an effective model', async () => {
    const { app, headers, requestNode } = await fixture(true, true, {
      session: { id: 'model-less-agent', runner: 'mar-agent', modelId: null }
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers,
      payload: { action: 'goal.clear', sessionId: 'model-less-agent' }
    });

    expect(response.statusCode).toBe(200);
    const command = requestNode.mock.calls.find((call) => call[1] === 'session.command.execute');
    expect(command?.[2]).toMatchObject({
      sessionId: 'model-less-agent',
      commandId: 'goal',
      input: '/goal --clear',
      workspaceId: 'workspace'
    });
  });
});
