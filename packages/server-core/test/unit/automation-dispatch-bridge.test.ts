import { randomUUID } from 'node:crypto';
import type { AutomationDispatch, ExecutionPrepareResponse } from '@myagentroam/protocol';
import { describe, expect, it, vi } from 'vitest';
import { AutomationDispatchBridge } from '../../src/automation-dispatch-bridge.js';
import type { AutomationDispatchInput } from '../../src/automation-scheduler.js';

function setup() {
  const socket = {};
  const replaced = {};
  const begin = vi.fn(async () => {});
  const signal = new AbortController().signal;
  const executionId = randomUUID();
  const input: AutomationDispatchInput = {
    claim: {
      id: executionId,
      dueAt: 1,
      expiresAt: null,
      matchedTriggers: [0],
      task: {
        id: randomUUID(),
        nodeId: 'node',
        workspaceId: 'workspace',
        ownerUserId: 7,
        sessionId: 'session',
        newSession: null,
        name: 'Task',
        objective: 'Check the workspace.',
        runner: 'mar-agent',
        timezone: 'UTC',
        triggers: [],
        graceMinutes: 0,
        notifyOnTerminal: false,
        enabled: true,
        webhookEnabled: false,
        webhookGeneration: 1,
        revision: 2,
        nextRunAt: 1,
        createdAt: 0,
        updatedAt: 0
      }
    },
    begin,
    signal
  };
  const tap = Promise.withResolvers<void>();
  const response = Promise.withResolvers<unknown>();
  const send = vi.fn((_node: string, _connection: object, _payload: AutomationDispatch) => {
    tap.resolve();
    return response.promise;
  });
  const connection = vi.fn(() => socket);
  const authorize = vi.fn(
    async (): Promise<Extract<ExecutionPrepareResponse, { context: unknown }>['context']> => ({
      secretEnvironment: {}
    })
  );
  const bridge = new AutomationDispatchBridge({ connection, send, authorize });
  const prepare = {
    executionId,
    sessionId: 'session',
    runner: 'mar-agent' as const,
    modelId: 'model'
  };
  return {
    socket,
    replaced,
    input,
    executionId,
    prepare,
    tap,
    response,
    send,
    connection,
    authorize,
    bridge,
    begin
  };
}

describe('Server automation dispatch bridge', () => {
  it('binds the hosted gate to the dispatch socket and never requests Workspace access', async () => {
    const f = setup();
    const runId = randomUUID();
    const bridge: AutomationDispatchBridge = new AutomationDispatchBridge({
      connection: f.connection,
      authorize: f.authorize,
      send: f.send,
      conversation: async (_input, authorize) => {
        await expect(bridge.begin('node', f.socket, f.executionId)).rejects.toThrow(
          'SCHEDULE_DISPATCH_INVALID'
        );
        authorize();
        await expect(bridge.begin('node', f.replaced, f.executionId)).rejects.toThrow(
          'SCHEDULE_DISPATCH_INVALID'
        );
        await bridge.begin('node', f.socket, f.executionId);
        return { state: 'SUBMITTED', executionId: f.executionId, runId, sessionId: 'chat' };
      }
    });
    await expect(
      bridge.dispatch({
        ...f.input,
        claim: {
          ...f.input.claim,
          task: {
            ...f.input.claim.task,
            sessionId: 'chat',
            conversation: { id: 'chat', templateId: 'template' }
          }
        }
      })
    ).resolves.toEqual({ sessionId: 'chat', runId });
    expect(f.begin).toHaveBeenCalledTimes(1);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.authorize).not.toHaveBeenCalled();
  });
  it('never prepares a different session or a dispatch from a replacement connection', async () => {
    const f = setup();
    const dispatch = f.bridge.dispatch(f.input);
    const result = expect(dispatch).rejects.toThrow('SCHEDULE_RECEIPT_INVALID');
    await f.tap.promise;
    await expect(
      f.bridge.prepare('node', f.socket, { ...f.prepare, sessionId: 'other' })
    ).rejects.toThrow('SCHEDULE_SESSION_MISMATCH');
    f.connection.mockReturnValue(f.replaced);
    await expect(f.bridge.prepare('node', f.socket, f.prepare)).rejects.toThrow(
      'SCHEDULE_DISPATCH_INVALID'
    );
    expect(f.authorize).not.toHaveBeenCalled();
    f.response.resolve({ executionId: f.executionId, state: 'QUEUED', queueItemId: randomUUID() });
    await result;
    expect(f.begin).not.toHaveBeenCalled();
  });

  it('settles a gate racing transport timeout before reporting the dispatch failure', async () => {
    const f = setup();
    const gate = Promise.withResolvers<void>();
    const entering = Promise.withResolvers<void>();
    f.begin.mockImplementationOnce(() => {
      entering.resolve();
      return gate.promise;
    });
    const dispatch = f.bridge.dispatch(f.input);
    const result = expect(dispatch).rejects.toThrow('NODE_REQUEST_TIMEOUT');
    const settled = vi.fn();
    void dispatch.then(settled, settled);
    await f.tap.promise;
    await f.bridge.prepare('node', f.socket, f.prepare);
    const begin = f.bridge.begin('node', f.socket, f.executionId);
    const began = expect(begin).rejects.toThrow('SCHEDULE_DISPATCH_INVALID');
    await entering.promise;
    f.response.reject(new Error('NODE_REQUEST_TIMEOUT'));
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    gate.resolve();
    await began;
    await result;
    expect(f.authorize).toHaveBeenCalledExactlyOnceWith(
      'node',
      expect.objectContaining({ userId: 7, targetKind: 'existing' })
    );
  });
});

it.each([
  [false, true],
  [true, false],
  [true, true]
] as const)(
  'gates context on the claimed setting (%s) and webhook source (%s)',
  async (enabled, webhook) => {
    const f = setup();
    const task = { ...f.input.claim.task, webhookEnabled: true, webhookContextEnabled: enabled };
    const target = { event: 'push' as const, repository: 'org/repo', sha: 'a'.repeat(40) };
    const delivery = {
      channel: 'github' as const,
      deliveryId: 'id',
      taskId: task.id,
      workspaceId: task.workspaceId,
      generation: 1,
      target
    };
    const dispatch = f.bridge.dispatch({
      ...f.input,
      claim: { ...f.input.claim, task, ...(webhook ? { delivery } : {}) }
    });
    await f.tap.promise;
    const payload = f.send.mock.calls[0]![2];
    expect(payload).toMatchObject({ objective: task.objective });
    if (enabled && webhook)
      expect(payload).toMatchObject({ webhookContext: { provider: 'github', target } });
    else expect(payload).not.toHaveProperty('webhookContext');
    f.response.resolve(undefined);
    await expect(dispatch).rejects.toThrow('SCHEDULE_RECEIPT_INVALID');
  }
);
