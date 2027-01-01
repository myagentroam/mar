import { NodeRequestError } from '../../src/node-request-error.js';
import { scheduleTriggers, scheduleResults, fixture } from './support/marctl-sessions-fixture.js';
import { runtimeModel } from './support/runtime-model.js';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import type {
  MarAgentModelService,
  MarAgentRuntimeModelService
} from '../../src/session-run-contracts.js';

describe('Workspace-bound marctl agents', () => {
  it('routes both transports to the same scoped task service without inheriting the current session', async () => {
    const { relay, app, headers, automation, requestNode } = await fixture(true, false, {
      executionSource: 'parent'
    });
    const target = { nodeId: 'other', workspaceId: 'target' };
    const user = { userId: 7, sessionHash: 'a'.repeat(43) };
    const origin = {
      sourceNode: 'host',
      conversationId: 'chat',
      userId: 7,
      messageId: 'm',
      revision: 1
    };
    for (const body of [
      { action: 'schedule.list' },
      { action: 'schedule.get', taskId: 'task-b' },
      { action: 'schedule.runs', taskId: 'task-b', occurrencePage: 1 },
      { action: 'schedule.update', taskId: 'task-b', expectedRevision: 2, patch: { name: 'name' } },
      {
        action: 'schedule.create',
        name: 'name',
        objective: 'task',
        triggers: scheduleTriggers,
        target: { kind: 'newSession', runner: 'codex', model: { kind: 'default' } }
      }
    ]) {
      const result = await app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers,
        payload: { ...body, workspaceTarget: target }
      });
      expect(result.statusCode, result.body).toBe(200);
      expect(await relay(user, target, body, origin)).toEqual(result.json());
      expect(automation.mock.calls.at(-1)?.slice(0, 2)).toEqual(
        automation.mock.calls.at(-2)?.slice(0, 2)
      );
      expect(automation.mock.calls.at(-1)?.[0]).toEqual({ ...target, userId: 7 });
    }
    await expect(
      relay(user, { ...target, workspaceId: 'hidden' }, { action: 'show', sessionId: 's' }, origin)
    ).rejects.toThrow('RESOURCE_ACCESS_DENIED');
    expect(requestNode.mock.calls.every((c) => c[1] === 'session.cli.context')).toBe(true);
  });
  it('does not confirm an explicit start using another input receipt', async () => {
    const { app, headers, requestNode } = await fixture(true, false, {
      profiles: { profiles: [{ runner: 'codex' }] }
    });
    const original = requestNode.getMockImplementation()!;
    requestNode.mockImplementation(async (...args) => {
      if (args[1] === 'session.cli.context')
        return { workspace: { id: 'target', path: '/fixture' } };
      if (args[1] === 'agent.network')
        return { agentId: 'unrelated', start: { delivery: 'STARTED', clientMessageId: 'other' } };
      return original(...args);
    });
    const result = await app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers,
      payload: {
        action: 'network',
        workspaceTarget: { nodeId: 'other', workspaceId: 'target' },
        command: {
          operation: 'start',
          input: {
            content: 'Review',
            runner: 'codex',
            clientMessageId: 'expected',
            modelId: 'test-model'
          }
        }
      }
    });
    expect(result.json()).toMatchObject({ error: { code: 'MESSAGE_INPUT_NOT_CONFIRMED' } });
    expect(result.body).not.toContain('unrelated');
    expect(requestNode.mock.calls.filter(([, op]) => op === 'agent.network')).toHaveLength(1);
  });
  it('takes receipt identity from the authenticated execution and denies source overrides', async () => {
    const { app, headers, collaboration } = await fixture(true, false, {
      executionSource: 'source'
    });
    const command = {
      action: 'subscribe',
      nodeId: 'other',
      workspaceId: 'target',
      sessionId: 's',
      turnId: 't'
    };
    const post = (payload: unknown) =>
      app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers,
        payload: payload as Record<string, unknown>
      });
    expect((await post({ action: 'collaboration', command })).statusCode).toBe(200);
    expect(collaboration).toHaveBeenCalledWith(
      { userId: 7, nodeId: 'node', workspaceId: 'workspace', sessionId: 'source' },
      command
    );
    expect(
      (
        await post({
          action: 'collaboration',
          command: { ...command, origin: { conversationId: 'other' } }
        })
      ).statusCode
    ).toBe(400);
    expect(
      (
        await post({
          action: 'network',
          workspaceTarget: { nodeId: 'node', workspaceId: 'workspace' },
          command: { operation: 'stop', input: { agentId: 's' } }
        })
      ).statusCode
    ).toBe(403);
    for (const fields of [
      { action: 'start', runner: 'codex' },
      { action: 'send', sessionId: 's', deliveryIntent: 'QUEUE' }
    ]) {
      const result = await post({
        action: 'collaboration',
        command: {
          ...fields,
          workspaceId: 'workspace',
          nodeId: 'node',
          content: 'task',
          clientMessageId: 'id',
          wake: true
        }
      });
      expect(result.statusCode).toBe(403);
      expect(result.json()).toMatchObject({ error: { code: 'MARCTL_AGENT_NETWORK_REQUIRED' } });
    }
    expect(collaboration).toHaveBeenCalledOnce();
  });
  it('checks the live source before switching scope; never forwards its execution identity', async () => {
    const { app, headers, requestNode } = await fixture(true, false, { executionSource: 'source' });
    const command = () =>
      app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers,
        payload: {
          workspaceTarget: { nodeId: 'other', workspaceId: 'target' },
          action: 'network',
          command: { operation: 'list', input: {} }
        }
      });
    requestNode.mockRejectedValueOnce(new Error('MARCTL_EXECUTION_CREDENTIAL_INVALID'));
    expect((await command()).statusCode).not.toBe(200);
    expect(requestNode).toHaveBeenCalledTimes(1);
    expect(requestNode.mock.calls[0]).toMatchObject([
      'node',
      'session.cli.context',
      { workspaceId: 'workspace' },
      { marctlCaller: { type: 'execution' } }
    ]);
    requestNode.mockResolvedValueOnce({}).mockResolvedValueOnce({ sessions: [] });
    expect((await command()).statusCode).toBe(200);
    expect(requestNode.mock.calls.at(-1)?.slice(0, 4)).toMatchObject([
      'other',
      'agent.network',
      { workspaceId: 'target' },
      { marctlCaller: { type: 'workspace' } }
    ]);
    expect(requestNode.mock.calls.at(-1)?.[3]?.marctlCaller).toEqual({ type: 'workspace' });
  });
  it('scopes scan IDs to the authorized caller and target, and rejects scope overrides', async () => {
    const { app, headers, credentials, scope, requestNode } = await fixture(true, false, {
      executionSource: 'source'
    });
    const page = {
      view: 'marctl',
      matches: [],
      nextCursor: null,
      partial: false,
      scan: { offset: 0, done: false }
    };
    requestNode.mockResolvedValue(page);
    const makeRequest = (payload: object, authorization = headers.authorization) =>
      app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers: { authorization },
        payload
      });
    const id = '1'.repeat(32);
    const search = { action: 'search', query: 'needle', scan: { id } };
    expect((await makeRequest({ ...search, workspaceId: 'other' })).statusCode).toBe(400);
    expect(
      (await makeRequest({ ...search, scan: { id, offset: 0, cancel: true } })).statusCode
    ).toBe(400);
    expect(
      (await makeRequest({ action: 'history.window', sessionId: 'child', segmentId: 's' }))
        .statusCode
    ).toBe(400);
    expect(requestNode).not.toHaveBeenCalled();
    const first = await makeRequest(search);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ matches: [], partial: false, scan: page.scan });
    const terminal = credentials.issue({ userId: 7, sessionHash: 'a'.repeat(43) }, scope, {
      type: 'terminal'
    });
    expect((await makeRequest(search, `Bearer ${terminal}`)).statusCode).toBe(200);
    expect((await makeRequest({ ...search, sessionId: 'child' })).statusCode).toBe(200);
    expect((await makeRequest({ ...search, scan: { id, cancel: true } })).statusCode).toBe(200);
    const requests = requestNode.mock.calls;
    expect(requests.map(([node, operation, data]) => [node, operation, data.workspaceId])).toEqual(
      Array.from({ length: 4 }, () => ['node', 'workspace.sessions.history.search', 'workspace'])
    );
    const scans = requests.map(([, , data]) => data.scan as { id: string; cancel?: boolean });
    expect(new Set(scans.slice(0, 3).map((scan) => scan.id)).size).toBe(3);
    expect(scans[0]!.id).toMatch(/^[a-f0-9]{64}$/u);
    expect(scans[3]).toEqual({ id: scans[0]!.id, cancel: true });
  });
  it('rejects a scoped search hit from a different Session and a window without its anchor', async () => {
    const { app, headers, requestNode } = await fixture();
    const command = (payload: object) =>
      app.inject({ method: 'POST', url: '/api/marctl/sessions', headers, payload });
    requestNode.mockResolvedValueOnce({
      view: 'marctl',
      matches: [
        {
          sessionId: 'other',
          title: 'Other',
          timestamp: 1,
          messageRef: 'ref',
          snippet: { before: '', match: 'needle', after: '' }
        }
      ],
      nextCursor: null,
      partial: false,
      scan: { offset: 1, done: true }
    });
    const search = await command({
      action: 'search',
      query: 'needle',
      sessionId: 'target',
      scan: { id: '1'.repeat(32) }
    });
    expect(search.statusCode).toBe(502);
    expect(search.json()).toMatchObject({ error: { code: 'NODE_RESPONSE_INVALID' } });
    const originalRequest = requestNode.getMockImplementation()!;
    requestNode.mockImplementation((...args) =>
      args[1] === 'session.history.window'
        ? Promise.resolve({
            view: 'marctl',
            anchor: { segmentId: 'segment', itemId: 'item' },
            messages: []
          })
        : originalRequest(...args)
    );
    const window = await command({
      action: 'history.window',
      sessionId: 'target',
      messageRef: 'ref'
    });
    expect(window.statusCode).toBe(502);
    expect(window.json()).toMatchObject({ error: { code: 'NODE_RESPONSE_INVALID' } });
  });
  it('relays the literal query for an anchored history read and requires an explicit match result', async () => {
    const { app, headers, requestNode } = await fixture();
    const command = (query?: string) =>
      app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers,
        payload: { action: 'history.window', sessionId: 'target', messageRef: 'ref', query }
      });
    const anchor = { segmentId: 'segment', itemId: 'item' };
    const projected = {
      view: 'marctl',
      anchor,
      messages: [{ ...anchor, kind: 'user_message', text: 'needle', truncated: true }]
    };
    const original = requestNode.getMockImplementation()!;
    let windowResponse: object = { ...projected, queryMatched: true };
    requestNode.mockImplementation((...args) =>
      args[1] === 'session.history.window' ? Promise.resolve(windowResponse) : original(...args)
    );
    const focused = await command('needle');
    expect(focused.statusCode).toBe(200);
    expect(focused.json()).toEqual({
      sessionId: 'target',
      anchor,
      messages: projected.messages,
      queryMatched: true
    });
    expect(
      requestNode.mock.calls.find(([, operation]) => operation === 'session.history.window')?.[2]
    ).toMatchObject({
      workspaceId: 'workspace',
      sessionId: 'target',
      messageRef: 'ref',
      query: 'needle',
      view: 'marctl'
    });
    windowResponse = projected;
    expect((await command('needle')).json()).toMatchObject({
      error: { code: 'NODE_RESPONSE_INVALID' }
    });
    expect((await command()).json()).toEqual({
      sessionId: 'target',
      anchor,
      messages: projected.messages
    });
    expect((await command('two\nlines')).statusCode).toBe(400);
  });
  it('rejects removed Profile list queries before preparing models or contacting Node', async () => {
    const listForUser = vi.fn(async () => [
      {
        id: 'eligible',
        enabled: true,
        conversationModel: true,
        subagentModel: true,
        access: { private: 'not-for-node' }
      },
      { id: 'disabled', enabled: false, conversationModel: true, subagentModel: true },
      { id: 'no-subagent', enabled: true, conversationModel: true, subagentModel: false }
    ]);
    const prepare = vi.fn();
    const f = await fixture(true, false, {
      executionSource: 'parent',
      session: { runner: 'codex', modelId: 'parent-model' },
      marAgentModels: { listForUser } as unknown as MarAgentModelService,
      marAgentRuntimeModels: { prepare }
    });
    const response = await f.app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers: f.headers,
      payload: {
        action: 'network',
        command: { operation: 'list', input: { scope: 'profile', runner: 'mar-agent' } }
      }
    });
    expect(response.statusCode).toBe(400);
    expect(listForUser).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(f.requestNode).not.toHaveBeenCalled();
    expect(response.body).not.toContain('not-for-node');
  });
  it.each([undefined, 'parent'])(
    'relays compact list input and output without model resources for caller %s',
    async (executionSource) => {
      const f = await fixture(true, false, executionSource ? { executionSource } : {});
      const result = { currentAgentId: executionSource ?? null, sessions: [], truncated: false };
      f.requestNode.mockResolvedValue(result);
      for (const input of [{}, { scope: 'tree' }, { scope: 'active', query: 'Task', limit: 100 }]) {
        const response = await f.app.inject({
          method: 'POST',
          url: '/api/marctl/sessions',
          headers: f.headers,
          payload: { action: 'network', command: { operation: 'list', input } }
        });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual(result);
        const call = f.requestNode.mock.calls.at(-1)!;
        expect(call[1]).toBe('agent.network');
        expect(call[2]).toEqual({ workspaceId: 'workspace', action: 'list', input });
        expect(call[3]).not.toHaveProperty('preparedExecution');
      }
      expect(f.secrets.resolve).not.toHaveBeenCalled();
      for (const input of [
        { cursor: 'next' },
        { parent: 'p' },
        { agentId: 'p' },
        { runner: 'codex' },
        { scope: 'children' },
        { limit: 101 }
      ]) {
        f.requestNode.mockClear();
        const response = await f.app.inject({
          method: 'POST',
          url: '/api/marctl/sessions',
          headers: f.headers,
          payload: { action: 'network', command: { operation: 'list', input } }
        });
        expect(response.statusCode).toBe(400);
        expect(f.requestNode).not.toHaveBeenCalled();
      }
    }
  );
  it('supplies the authenticated safe model catalog for a MAR configuration update without issuing runtime credentials', async () => {
    const listForUser = vi.fn(async () => [
      {
        id: 'eligible',
        enabled: true,
        conversationModel: true,
        subagentModel: true,
        access: { private: 'not-for-node' }
      },
      { id: 'disabled', enabled: false, conversationModel: true, subagentModel: true }
    ]);
    const prepare = vi.fn();
    const f = await fixture(true, false, {
      executionSource: 'parent',
      session: { runner: 'mar-agent', parentSessionId: 'someone-else', modelId: 'old' },
      marAgentModels: { listForUser } as unknown as MarAgentModelService,
      marAgentRuntimeModels: { prepare }
    });
    const response = await f.app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers: f.headers,
      payload: { action: 'config', sessionId: 'unrelated', modelId: 'eligible', effort: 'high' }
    });
    expect(response.statusCode).toBe(200);
    expect(listForUser).toHaveBeenCalledExactlyOnceWith(7);
    expect(prepare).not.toHaveBeenCalled();
    const configured = f.requestNode.mock.calls.find(
      (call) => call[1] === 'session.config.update'
    )!;
    expect(configured[2]).toMatchObject({
      sessionId: 'unrelated',
      modelId: 'eligible',
      effort: 'high',
      marAgentModels: [
        { id: 'eligible', enabled: true, conversationModel: true, subagentModel: true },
        { id: 'disabled', enabled: false }
      ]
    });
    expect(JSON.stringify(configured)).not.toContain('not-for-node');
    expect(configured[2]).not.toHaveProperty('marAgentModel');
  });
  it.each([
    { goal: { clear: true } },
    { approval: { approvalId: 'approval', decision: 'approve' } },
    { approval: { approvalId: 'approval', decision: 'reject' } }
  ])('does not prepare model execution resources for control-only send %j', async (control) => {
    const prepare = vi.fn(async () => {
      throw new Error('MODEL_CONFIGURATION_UNAVAILABLE');
    });
    const f = await fixture(true, false, {
      executionSource: 'parent',
      session: { runner: 'mar-agent', modelId: 'unavailable-model' },
      marAgentRuntimeModels: { prepare }
    });
    const response = await f.app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers: f.headers,
      payload: {
        action: 'network',
        command: { operation: 'send', input: { agentId: 'unrelated', ...control } }
      }
    });
    expect(response.statusCode).toBe(200);
    expect(prepare).not.toHaveBeenCalled();
    const network = f.requestNode.mock.calls.find((call) => call[1] === 'agent.network')!;
    expect(network[2]).toMatchObject({
      action: 'send',
      input: { agentId: 'unrelated', ...control }
    });
    expect(network[2].input).not.toHaveProperty('clientMessageId');
    expect(network[3]).not.toHaveProperty('preparedExecution');
  });
  it('rejects malformed network approval decisions before contacting Node', async () => {
    const { app, headers, requestNode, secrets } = await fixture();
    for (const approval of [
      { approvalId: '', decision: 'approve' },
      { approvalId: 'approval', decision: 'APPROVED' },
      { approvalId: 'approval' },
      { approvalId: 'approval', decision: 'approve', runId: 'untrusted' }
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers,
        payload: {
          action: 'network',
          command: { operation: 'send', input: { agentId: 'target', approval } }
        }
      });
      expect(response.statusCode).toBe(400);
    }
    expect(requestNode).not.toHaveBeenCalled();
    expect(secrets.resolve).not.toHaveBeenCalled();
  });
  it('prepares target MAR resources for the execution goal.set alias through the shared network path', async () => {
    const prepare = vi.fn(async () => ({
      runtimeScopeId: 'goal-scope',
      model: runtimeModel('goal-model'),
      models: [runtimeModel('goal-model')]
    }));
    const f = await fixture(true, false, {
      executionSource: 'parent',
      session: { runner: 'mar-agent', modelId: 'goal-model' },
      marAgentRuntimeModels: { prepare }
    });
    const response = await f.app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers: f.headers,
      payload: { action: 'goal.set', sessionId: 'unrelated', content: 'Continue the work' }
    });
    expect(response.statusCode).toBe(200);
    expect(prepare).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ userId: 7, sessionId: 'unrelated', selectedModelId: 'goal-model' })
    );
    const network = f.requestNode.mock.calls.find((call) => call[1] === 'agent.network')!;
    expect(network[2]).toMatchObject({
      action: 'send',
      input: { agentId: 'unrelated', goal: { objective: 'Continue the work' } }
    });
    expect(network[3]).toMatchObject({
      preparedExecution: { model: { selected: { id: 'goal-model' } } }
    });
  });
  it('uses the target MAR Runner default instead of the parent model for an Execution start', async () => {
    const prepare = vi.fn(async (input: { readonly selectedModelId: string }) => ({
      runtimeScopeId: 'scope',
      model: runtimeModel(input.selectedModelId),
      models: []
    }));
    const f = await fixture(true, false, {
      executionSource: 'parent',
      session: { runner: 'mar-agent', modelId: 'parent-non-default' },
      profiles: {
        profiles: [{ runner: 'mar-agent', models: [] }],
        defaults: [{ runner: 'mar-agent', modelId: 'runner-default' }]
      },
      marAgentRuntimeModels: { prepare }
    });
    const response = await f.app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers: f.headers,
      payload: {
        action: 'network',
        command: {
          operation: 'start',
          input: { title: 'Child', content: 'Start work' }
        }
      }
    });
    expect(response.statusCode).toBe(200);
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({ selectedModelId: 'runner-default' })
    );
    const network = f.requestNode.mock.calls.find((call) => call[1] === 'agent.network')!;
    expect(network[2]).toMatchObject({ input: { modelId: 'runner-default' } });
  });
  it.each([undefined, 'source'])(
    'relays explicit peer starts without fallback for caller %s',
    async (executionSource) => {
      const f = await fixture(true, false, executionSource ? { executionSource } : {});
      const original = f.requestNode.getMockImplementation()!;
      const request = (input: Record<string, unknown>) =>
        f.app.inject({
          method: 'POST',
          url: '/api/marctl/sessions',
          headers: f.headers,
          payload: { action: 'network', command: { operation: 'start', input } }
        });
      const base = {
        title: 'Peer',
        content: 'Coordinate',
        runner: 'codex',
        clientMessageId: 'peer-msg'
      };
      for (const input of [
        { ...base, relation: 'invalid' },
        { ...base, relation: 'peer', parentSessionId: 'source' },
        ...(!executionSource ? [{ ...base, relation: 'child' }] : [])
      ]) {
        expect((await request(input)).statusCode).toBe(400);
        expect(f.requestNode).not.toHaveBeenCalled();
      }
      f.requestNode.mockImplementation(async (...args) => {
        if (args[1] === 'agent.network') throw new Error('MARCTL_EXECUTION_CREDENTIAL_INVALID');
        return original(...args);
      });
      expect((await request({ ...base, relation: 'peer' })).statusCode).not.toBe(200);
      const relays = f.requestNode.mock.calls.filter((call) => call[1] === 'agent.network');
      expect(relays).toHaveLength(1);
      expect(relays[0]?.[2]).toMatchObject({ action: 'start-peer', input: base });
      expect(relays[0]?.[2].input).not.toHaveProperty('parentSessionId');
      expect(relays[0]?.[2].input).not.toHaveProperty('relation');
    }
  );
  it.each(['start', 'send'] as const)(
    'prepares MAR model resources for an authenticated non-MAR Execution %s',
    async (operation) => {
      const prepare = vi.fn(async () => ({
        runtimeScopeId: 'scope',
        model: { id: 'eligible' },
        models: [{ id: 'eligible' }]
      }));
      const f = await fixture(true, false, {
        executionSource: 'parent',
        session:
          operation === 'send'
            ? { runner: 'mar-agent', modelId: 'eligible', parentSessionId: 'parent' }
            : { runner: 'codex', modelId: 'codex-model' },
        marAgentRuntimeModels: { prepare } as unknown as Pick<
          MarAgentRuntimeModelService,
          'prepare'
        >
      });
      const input =
        operation === 'start'
          ? { content: 'Start work', runner: 'mar-agent', modelId: 'eligible' }
          : { agentId: 'child', content: 'Continue work' };
      const response = await f.app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers: f.headers,
        payload: { action: 'network', command: { operation, input } }
      });
      expect(response.statusCode).toBe(200);
      expect(prepare).toHaveBeenCalledOnce();
      expect(prepare).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 7,
          selectedModelId: 'eligible',
          ...(operation === 'send' ? { sessionId: 'child' } : {})
        })
      );
      expect(f.requestNode.mock.calls.some((call) => call[1] === 'runner.profiles.list')).toBe(
        true
      );
      const network = f.requestNode.mock.calls.find((call) => call[1] === 'agent.network')!;
      expect(network[3]).toMatchObject({
        preparedExecution: {
          model: {
            runtimeScopeId: 'scope',
            selected: { id: 'eligible' },
            catalog: [{ id: 'eligible' }]
          }
        }
      });
      expect(network[2]).not.toHaveProperty('marAgentModel');
      expect(response.body).not.toContain('marAgentModel');
    }
  );
  it.each([undefined, false, true])(
    'projects search availability %s to trusted execution resources without changing the default',
    async (available) => {
      const prepare = vi.fn(async () => ({
        runtimeScopeId: 'scope',
        model: { id: 'eligible' },
        models: [{ id: 'eligible' }]
      }));
      const f = await fixture(true, false, {
        executionSource: 'parent',
        session: { runner: 'codex', modelId: 'codex-model' },
        marAgentRuntimeModels: { prepare } as unknown as Pick<
          MarAgentRuntimeModelService,
          'prepare'
        >,
        ...(available === undefined ? {} : { searchBackendAvailable: () => available })
      });
      const response = await f.app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers: f.headers,
        payload: {
          action: 'network',
          command: {
            operation: 'start',
            input: { content: 'work', runner: 'mar-agent', modelId: 'eligible' }
          }
        }
      });
      expect(response.statusCode).toBe(200);
      const network = f.requestNode.mock.calls.find((call) => call[1] === 'agent.network')!;
      const resources = network[3]?.preparedExecution;
      if (available === undefined) expect(resources?.dispatchHints).toBeUndefined();
      else expect(resources?.dispatchHints).toHaveProperty('searchBackendAvailable', available);
      expect(network[2]).not.toHaveProperty('searchBackendAvailable');
    }
  );
  it('prepares authorized MAR resources for an unrelated target without a relationship grant', async () => {
    const prepare = vi.fn(async () => ({
      runtimeScopeId: 'peer-scope',
      model: { id: 'eligible' },
      models: [{ id: 'eligible' }]
    }));
    const f = await fixture(true, false, {
      executionSource: 'parent',
      session: { runner: 'mar-agent', modelId: 'eligible', parentSessionId: 'someone-else' },
      marAgentRuntimeModels: { prepare } as unknown as Pick<MarAgentRuntimeModelService, 'prepare'>
    });
    const response = await f.app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers: f.headers,
      payload: {
        action: 'network',
        command: {
          operation: 'send',
          input: { agentId: 'unrelated', content: 'work', deliveryIntent: 'REPLACE_CURRENT' }
        }
      }
    });
    expect(response.statusCode).toBe(200);
    expect(prepare).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ userId: 7, sessionId: 'unrelated', selectedModelId: 'eligible' })
    );
    const network = f.requestNode.mock.calls.find((call) => call[1] === 'agent.network')!;
    expect(network[3]).toMatchObject({
      preparedExecution: {
        model: { runtimeScopeId: 'peer-scope', selected: { id: 'eligible' } }
      }
    });
    expect(response.body).not.toContain('marAgentModel');
  });
  it('does not prepare MAR resources for another Workspace or a claimed foreign parent', async () => {
    const prepare = vi.fn();
    const f = await fixture(true, false, {
      executionSource: 'parent',
      session: { runner: 'mar-agent', modelId: 'eligible', workspaceId: 'other-workspace' },
      marAgentRuntimeModels: { prepare } as unknown as Pick<MarAgentRuntimeModelService, 'prepare'>
    });
    for (const [operation, input] of [
      ['send', { agentId: 'unrelated', content: 'work' }],
      [
        'start',
        {
          parentSessionId: 'someone-else',
          runner: 'mar-agent',
          modelId: 'eligible',
          content: 'work'
        }
      ]
    ] as const) {
      const response = await f.app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers: f.headers,
        payload: { action: 'network', command: { operation, input } }
      });
      expect(response.statusCode).toBe(operation === 'send' ? 403 : 200);
    }
    expect(prepare).not.toHaveBeenCalled();
    for (const call of f.requestNode.mock.calls.filter((entry) => entry[1] === 'agent.network'))
      expect(call[3]).not.toHaveProperty('preparedExecution');
  });
  it.each(['goal.clear', 'goal.set'] as const)(
    'routes legacy %s through the Node network authorization',
    async (action) => {
      const f = await fixture(true, false, { executionSource: 'parent' });
      for (const target of ['child', 'sibling']) {
        const response = await f.app.inject({
          method: 'POST',
          url: '/api/marctl/sessions',
          headers: f.headers,
          payload: {
            action,
            sessionId: target,
            ...(action === 'goal.set' ? { content: 'Finish task' } : {})
          }
        });
        expect(response.statusCode).toBe(200);
        expect(f.requestNode).toHaveBeenLastCalledWith(
          'node',
          'agent.network',
          expect.objectContaining({
            action: 'send',
            input: {
              agentId: target,
              goal: action === 'goal.clear' ? { clear: true } : { objective: 'Finish task' }
            }
          }),
          expect.objectContaining({
            marctlCaller: expect.objectContaining({ sessionId: 'parent' })
          })
        );
      }
      expect(f.requestNode.mock.calls.some((call) => call[1] === 'session.command.execute')).toBe(
        false
      );
    }
  );
  it.each(['start', 'send', 'stop'] as const)(
    'rejects legacy execution %s without reaching a Node write',
    async (action) => {
      const f = await fixture(true, false, { executionSource: 'parent' });
      const payload =
        action === 'start'
          ? { action, runner: 'codex', content: 'work', clientMessageId: 'msg' }
          : action === 'send'
            ? {
                action,
                sessionId: 'sibling',
                content: 'work',
                clientMessageId: 'msg',
                deliveryIntent: 'SEND'
              }
            : { action, sessionId: 'sibling', runId: 'run' };
      const response = await f.app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers: f.headers,
        payload
      });
      expect(response.statusCode).toBe(409);
      expect(f.requestNode).not.toHaveBeenCalled();
    }
  );
  it('relays unified Agent commands with the authenticated Execution and a bounded wait', async () => {
    const f = await fixture(true, false, { executionSource: 'source' });
    const original = f.requestNode.getMockImplementation()!;
    f.requestNode.mockImplementation(async (...args) =>
      args[1] === 'agent.network'
        ? { waitOutcome: 'snapshot', agentId: 'child' }
        : original(...args)
    );
    const response = await f.app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers: f.headers,
      payload: {
        action: 'network',
        command: { operation: 'wait', input: { agentId: 'child', waitMs: 0 } }
      }
    });
    expect(response.statusCode).toBe(200);
    const network = f.requestNode.mock.calls.find((call) => call[1] === 'agent.network')!;
    expect(network[2]).toMatchObject({
      workspaceId: 'workspace',
      action: 'wait',
      input: { agentId: 'child', waitMs: 0 }
    });
    expect(network[3]).toMatchObject({
      marctlCaller: { type: 'execution', sessionId: 'source', executionId: 'execution-1' }
    });
    expect(network[4]).toBe(5_000);
    expect(network[5]).toBeInstanceOf(AbortSignal);
    const forged = await f.app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers: f.headers,
      payload: {
        action: 'network',
        command: {
          operation: 'wait',
          input: { agentId: 'child', __marctlCaller: { type: 'terminal' } }
        }
      }
    });
    expect(forged.statusCode).toBe(400);
  });
  it.each([
    [undefined, 35_000],
    [0, 5_000],
    [1, 15_000],
    [10_000, 15_000],
    [300_000, 305_000]
  ])('budgets Node wait time using its effective duration (%s)', async (waitMs, expected) => {
    const { app, headers, requestNode } = await fixture(true, false, { executionSource: 'source' });
    const response = await app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers,
      payload: {
        action: 'network',
        command: {
          operation: 'wait',
          input: { agentId: 'target', ...(waitMs === undefined ? {} : { waitMs }) }
        }
      }
    });
    expect(response.statusCode).toBe(200);
    const relay = requestNode.mock.calls.find((call) => call[1] === 'agent.network');
    expect(relay?.[4]).toBe(expected);
  });
  it('accepts real CLI subprocess requests over HTTP using the issued Workspace credential', async () => {
    const { app, headers, requestNode, automation } = await fixture(true, false, {
      executionSource: 'source'
    });
    const request = requestNode.getMockImplementation()!;
    const listResult = {
      currentAgentId: 'source',
      sessions: [
        { id: 'source', parentSessionId: null, title: 'Review', runner: 'codex', status: 'RUNNING' }
      ],
      truncated: false
    };
    const hit = {
      sessionId: 'target',
      title: 'Old review',
      timestamp: 10,
      messageRef: 'ref',
      snippet: { before: '', match: 'needle', after: '' }
    };
    const anchor = { segmentId: 'segment', itemId: 'item' };
    const messages = [{ ...anchor, kind: 'assistant_message', text: 'needle', truncated: false }];
    requestNode.mockImplementation(async (...args) => {
      if (args[1] === 'workspace.sessions.history.search') {
        expect(args[2]).toMatchObject({
          workspaceId: 'workspace',
          view: 'marctl',
          query: 'needle'
        });
        return {
          view: 'marctl',
          matches: [hit],
          nextCursor: null,
          partial: false,
          scan: { offset: 1, done: true }
        };
      }
      if (args[1] === 'session.history.window') {
        expect(args[2]).toMatchObject({
          workspaceId: 'workspace',
          view: 'marctl',
          sessionId: 'target',
          messageRef: hit.messageRef,
          query: 'needle'
        });
        return { view: 'marctl', anchor, messages, queryMatched: true };
      }
      if (args[1] === 'agent.network' && args[2].action === 'send') {
        const approval = (args[2].input as Record<string, unknown>).approval;
        return approval
          ? { agentId: 'target', approval: { status: 'applied' }, message: null }
          : {
              agentId: 'target',
              message: {
                status: 'accepted',
                result: {
                  run: { id: 'active-run' },
                  queueItemId: 'input',
                  delivery: 'ACCEPTED'
                }
              }
            };
      }
      return args[1] === 'agent.network' && args[2].action === 'list'
        ? listResult
        : request(...args);
    });
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    const cli = fileURLToPath(new URL('../../../marctl/bin/marctl.mjs', import.meta.url));
    const root = await mkdtemp(join(tmpdir(), 'marctl-schedule-http-'));
    const triggersFile = join(root, 'triggers.json');
    const hourlyTriggers = [...scheduleTriggers, { kind: 'hourly', minutes: [15, 45] }];
    try {
      await writeFile(triggersFile, JSON.stringify(hourlyTriggers));
      for (const args of [
        ['send', 'target', '--steer', '-m', 'Additional context', '--client-message-id', 'input'],
        ['send', 'target', '--approval', 'approval-1', '--decision', 'approve'],
        ['list', '--scope', 'active', '--query', 'Review', '--limit', '1'],
        ['search', 'needle', '--all'],
        ['history', 'target', '--message-ref', hit.messageRef, '--query', 'needle'],
        ['rename', '--title', 'reviewer#42 Updated'],
        ['config', '--effort', 'high'],
        ['schedule', 'list'],
        ['schedule', 'list', '--current', '--cursor', 'cursor', '--limit', '2'],
        ['schedule', 'get', '--task', 'task-b'],
        ['schedule', 'runs', '--task', 'task-b'],
        [
          'schedule',
          'create',
          '--name',
          'Check tests',
          '--triggers-file',
          triggersFile,
          '-m',
          'Check'
        ],
        [
          'schedule',
          'update',
          '--task',
          'task-b',
          '--expected-revision',
          '3',
          '--triggers-file',
          triggersFile
        ]
      ]) {
        const result = await promisify(execFile)(
          process.execPath,
          [cli, 'agents', ...args, '--json'],
          {
            timeout: 10_000,
            env: {
              ...process.env,
              MAR_CTL_CONTEXT_REQUIRED: '1',
              MAR_CTL_SERVER_URL: baseUrl,
              MAR_CTL_USER_TOKEN: headers.authorization.slice(7),
              MAR_CTL_SESSION_ID: 'source'
            }
          }
        );
        expect(result.stderr).toBe('');
        expect(JSON.parse(result.stdout)).toBeTypeOf('object');
        if (args[0] === 'schedule') {
          expect(JSON.parse(result.stdout)).toEqual(scheduleResults[args[1]!]);
        }
        if (args[0] === 'list') expect(JSON.parse(result.stdout)).toEqual(listResult);
        if (args[0] === 'search')
          expect(JSON.parse(result.stdout)).toEqual({
            matches: [hit],
            partial: false,
            truncated: false
          });
        if (args[0] === 'history')
          expect(JSON.parse(result.stdout)).toEqual({
            sessionId: 'target',
            anchor,
            messages,
            queryMatched: true
          });
        if (args[0] === 'send' && args.includes('--approval'))
          expect(JSON.parse(result.stdout)).toMatchObject({
            agentId: 'target',
            approval: { status: 'applied' },
            message: null
          });
        else if (args[0] === 'send')
          expect(JSON.parse(result.stdout)).toMatchObject({
            clientMessageId: 'input',
            agentId: 'target',
            message: {
              status: 'accepted',
              result: {
                run: { id: 'active-run' },
                queueItemId: 'input',
                delivery: 'ACCEPTED'
              }
            }
          });
      }
      expect(
        automation.mock.calls
          .map(([, command]) => command)
          .filter(({ action }) => action === 'list')
      ).toEqual([
        { action: 'list', limit: 20 },
        {
          action: 'list',
          sessionId: 'source',
          cursor: 'cursor',
          limit: 2
        }
      ]);
      expect(requestNode).toHaveBeenCalledWith(
        'node',
        'agent.network',
        {
          workspaceId: 'workspace',
          action: 'send',
          input: {
            agentId: 'target',
            approval: { approvalId: 'approval-1', decision: 'approve' },
            clientMessageId: expect.any(String)
          }
        },
        expect.not.objectContaining({ preparedExecution: expect.anything() })
      );
      expect(requestNode).toHaveBeenCalledWith(
        'node',
        'agent.network',
        {
          workspaceId: 'workspace',
          action: 'list',
          input: { scope: 'active', query: 'Review', limit: 1 }
        },
        expect.not.objectContaining({ preparedExecution: expect.anything() })
      );
      expect(requestNode).toHaveBeenCalledWith(
        'node',
        'session.metadata.update',
        { sessionId: 'source', workspaceId: 'workspace', customTitle: 'reviewer#42 Updated' },
        expect.any(Object)
      );
      expect(automation).toHaveBeenCalledWith(
        { nodeId: 'node', workspaceId: 'workspace', userId: 7 },
        {
          action: 'update',
          taskId: 'task-b',
          expectedRevision: 3,
          patch: { triggers: hourlyTriggers }
        },
        expect.any(Function)
      );
      expect(
        requestNode.mock.calls.some(([, operation]) => operation.startsWith('schedule.'))
      ).toBe(false);
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  });
  it('renames any authorized Session without using parent relationships or execution context', async () => {
    const { app, headers, requestNode, secrets } = await fixture();
    const result = await app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers,
      payload: { action: 'rename', sessionId: 'other', title: '  reviewer#42 Review  ' }
    });
    expect(result.statusCode).toBe(200);
    expect(requestNode).toHaveBeenCalledWith(
      'node',
      'session.metadata.update',
      { sessionId: 'other', workspaceId: 'workspace', customTitle: 'reviewer#42 Review' },
      expect.any(Object)
    );
    expect(secrets.resolve).not.toHaveBeenCalled();
  });
  it('gets, sets and clears a capability-backed prompt with a minimal response', async () => {
    const { app, headers, requestNode } = await fixture(true, false);
    requestNode.mockImplementation(async (_node, operation, data) => {
      if (operation === 'session.get')
        return {
          session: {
            id: data.sessionId,
            workspaceId: 'workspace',
            runtime: { capabilities: ['session.prompt'] },
            sessionPrompt: 'Existing instructions',
            internalExecutionId: 'DO_NOT_RETURN'
          }
        };
      if (operation === 'session.metadata.update')
        return {
          session: {
            sessionPrompt: data.sessionPrompt,
            executionPayload: 'DO_NOT_RETURN'
          }
        };
      return {};
    });

    for (const [payload, expected] of [
      [
        { action: 'prompt.get', sessionId: 'target' },
        { sessionId: 'target', sessionPrompt: 'Existing instructions' }
      ],
      [
        { action: 'prompt.set', sessionId: 'target', content: 'Updated instructions' },
        { sessionId: 'target', sessionPrompt: 'Updated instructions' }
      ],
      [
        { action: 'prompt.clear', sessionId: 'target' },
        { sessionId: 'target', sessionPrompt: null }
      ]
    ] as const) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers,
        payload
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(expected);
      expect(response.body).not.toContain('DO_NOT_RETURN');
    }
    expect(requestNode).toHaveBeenCalledWith(
      'node',
      'session.metadata.update',
      { sessionId: 'target', workspaceId: 'workspace', sessionPrompt: 'Updated instructions' },
      expect.any(Object)
    );
    expect(requestNode).toHaveBeenCalledWith(
      'node',
      'session.metadata.update',
      { sessionId: 'target', workspaceId: 'workspace', sessionPrompt: null },
      expect.any(Object)
    );
    expect(
      requestNode.mock.calls.filter(([, operation]) => operation === 'session.get')
    ).toHaveLength(3);
  });
  it('decides only approvals for a Run owned by the authorized Session', async () => {
    const { app, headers, requestNode } = await fixture(true, false, {
      session: { runtime: { capabilities: ['approval.respond'] } }
    });
    const fixtureRequest = requestNode.getMockImplementation()!;
    requestNode.mockImplementation(async (_node, operation, data) => {
      if (operation === 'session.runs')
        return {
          runs: [
            { id: 'foreign-run', sessionId: 'another-session' },
            { id: 'target-run', sessionId: 'target' }
          ]
        };
      if (operation === 'run.approval.decide')
        return {
          approval: {
            id: data.approvalId,
            status: data.decision,
            payload: 'DO_NOT_RETURN',
            internalExecutionId: 'DO_NOT_RETURN'
          }
        };
      return fixtureRequest(_node, operation, data);
    });

    const foreign = await app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers,
      payload: {
        action: 'approval.decide',
        sessionId: 'target',
        runId: 'foreign-run',
        approvalId: 'approval-1',
        decision: 'APPROVED'
      }
    });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json().error.code).toBe('RUN_NOT_FOUND');
    expect(
      requestNode.mock.calls.some(([, operation]) => operation === 'run.approval.decide')
    ).toBe(false);

    for (const [decision, expected] of [
      ['APPROVED', 'APPROVED'],
      ['REJECTED', 'REJECTED']
    ] as const) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers,
        payload: {
          action: 'approval.decide',
          sessionId: 'target',
          runId: 'target-run',
          approvalId: 'approval-1',
          decision
        }
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        sessionId: 'target',
        runId: 'target-run',
        approvalId: 'approval-1',
        decision: expected
      });
      expect(response.body).not.toContain('DO_NOT_RETURN');
    }
    expect(requestNode).toHaveBeenCalledWith(
      'node',
      'session.runs',
      expect.objectContaining({ sessionId: 'target', workspaceId: 'workspace' }),
      expect.any(Object)
    );
    expect(requestNode).toHaveBeenCalledWith(
      'node',
      'run.approval.decide',
      {
        runId: 'target-run',
        approvalId: 'approval-1',
        decision: 'APPROVED',
        workspaceId: 'workspace'
      },
      expect.any(Object)
    );
  });
  it('rejects unsupported, unauthorized, foreign-Workspace and malformed prompt/approval commands', async () => {
    const unsupported = await fixture(true, false, { session: { runtime: { capabilities: [] } } });
    for (const payload of [
      { action: 'prompt.get', sessionId: 'target' },
      { action: 'prompt.set', sessionId: 'target', content: 'instructions' },
      { action: 'prompt.clear', sessionId: 'target' },
      {
        action: 'approval.decide',
        sessionId: 'target',
        runId: 'run',
        approvalId: 'approval',
        decision: 'APPROVED'
      }
    ]) {
      const response = await unsupported.app.inject({
        method: 'POST',
        url: '/api/marctl/sessions',
        headers: unsupported.headers,
        payload
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('NODE_OPERATION_UNSUPPORTED');
    }
    expect(
      unsupported.requestNode.mock.calls.some(([, operation]) =>
        ['session.metadata.update', 'session.runs', 'run.approval.decide'].includes(operation)
      )
    ).toBe(false);

    const malformed = await fixture();
    for (const payload of [
      { action: 'prompt.set', sessionId: 'target', content: ' \t ' },
      { action: 'prompt.set', sessionId: 'target', content: 'x'.repeat(20_001) },
      { action: 'prompt.clear', sessionId: 'target', promptFile: 'role.txt' },
      {
        action: 'approval.decide',
        sessionId: 'target',
        runId: 'run',
        approvalId: 'approval',
        decision: 'approve'
      }
    ])
      expect(
        (
          await malformed.app.inject({
            method: 'POST',
            url: '/api/marctl/sessions',
            headers: malformed.headers,
            payload
          })
        ).statusCode
      ).toBe(400);
    expect(malformed.requestNode).not.toHaveBeenCalled();

    const denied = await fixture(true, false, { authorizedNode: false });
    for (const payload of [
      { action: 'prompt.get', sessionId: 'target' },
      {
        action: 'approval.decide',
        sessionId: 'target',
        runId: 'run',
        approvalId: 'approval',
        decision: 'APPROVED'
      }
    ])
      expect(
        (
          await denied.app.inject({
            method: 'POST',
            url: '/api/marctl/sessions',
            headers: denied.headers,
            payload
          })
        ).statusCode
      ).toBe(403);
    expect(denied.requestNode).not.toHaveBeenCalled();

    const foreign = await fixture(true, false, {
      session: {
        workspaceId: 'foreign',
        runtime: { capabilities: ['session.prompt', 'approval.respond'] }
      }
    });
    for (const payload of [
      { action: 'prompt.set', sessionId: 'target', content: 'instructions' },
      {
        action: 'approval.decide',
        sessionId: 'target',
        runId: 'run',
        approvalId: 'approval',
        decision: 'APPROVED'
      }
    ])
      expect(
        (
          await foreign.app.inject({
            method: 'POST',
            url: '/api/marctl/sessions',
            headers: foreign.headers,
            payload
          })
        ).statusCode
      ).toBe(403);
    expect(
      foreign.requestNode.mock.calls.filter(([, operation]) => operation === 'session.get')
    ).toHaveLength(2);
    expect(
      foreign.requestNode.mock.calls.some(([, operation]) =>
        ['session.metadata.update', 'session.runs', 'run.approval.decide'].includes(operation)
      )
    ).toBe(false);
  });
});

it.each(['session.get', 'agent.network'])(
  'distinguishes transport loss at %s from a confirmed refusal',
  async (stage) => {
    const f = await fixture(true, false, { executionSource: 'parent' });
    const original = f.requestNode.getMockImplementation()!;
    f.requestNode.mockImplementation(async (...args) => {
      if (args[1] === stage)
        throw new NodeRequestError(
          { error: 'NODE_REQUEST_TIMEOUT', message: 'Timed out.' },
          'upstream-id'
        );
      return original(...args);
    });
    const response = await f.app.inject({
      method: 'POST',
      url: '/api/marctl/sessions',
      headers: f.headers,
      payload: {
        action: 'network',
        command: {
          operation: 'send',
          input: { agentId: 's', content: 'task', clientMessageId: 'key' }
        }
      }
    });
    expect(response.json().error.code).toBe(
      stage === 'session.get' ? 'NODE_REQUEST_TIMEOUT' : 'MESSAGE_INPUT_NOT_CONFIRMED'
    );
    expect(f.requestNode.mock.calls.filter(([, op]) => op === 'agent.network')).toHaveLength(
      stage === 'session.get' ? 0 : 1
    );
  }
);
