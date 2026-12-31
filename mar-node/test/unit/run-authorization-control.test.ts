import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createEnvelope, type NodeEnvelope } from '@myagentroam/protocol';
import { RunAuthorizationControl } from '../../src/service/run-authorization-control.js';

function recordingControl(sent: NodeEnvelope[]) {
  return new RunAuthorizationControl((envelope) => {
    sent.push(envelope);
    return true;
  });
}

const request = {
  userId: 7,
  workspaceId: 'workspace',
  sessionId: 'session',
  runner: 'mar-agent' as const,
  modelId: 'selected'
};
afterEach(() => vi.useRealTimers());

describe('execution resource control', () => {
  it('requests fresh leases for just the authenticated target without sending prompt data', async () => {
    const sent: NodeEnvelope[] = [];
    const control = recordingControl(sent);
    control.connected();
    const target = { userId: 7, workspaceId: 'workspace' };
    expect(await control.temporaryEnvironment(target)).toBeUndefined();
    expect(sent).toHaveLength(0);
    control.setFeatures({ temporaryEnvironment: { apiVersion: 1 } });
    const result = control.temporaryEnvironment(target);
    expect(sent[0]).toMatchObject({ type: 'execution.temporary-environment', payload: target });
    const secretEnvironment = { TEST: 'test-only' };
    control.handle(
      createEnvelope(
        'execution.temporary-environment.response',
        { context: { secretEnvironment } },
        { replyTo: sent[0]!.id }
      )
    );
    await expect(result).resolves.toEqual(secretEnvironment);
    control.close();
  });
  const createSchedule = {
    userId: 1,
    conversationId: 'chat',
    templateId: 'template',
    command: {
      action: 'create',
      name: 'Morning',
      objective: 'Report',
      triggers: [{ kind: 'daily', time: '07:00' }]
    }
  };

  it.each([
    'offline',
    'refused',
    'throw',
    'disconnect',
    'timeout',
    'invalid',
    'empty',
    'malformed-id',
    'blank-error',
    'success'
  ])('distinguishes unsent schedule creation from missing receipts: %s', async (mode) => {
    vi.useFakeTimers();
    const sent: NodeEnvelope[] = [];
    const control = new RunAuthorizationControl((envelope) => {
      if (mode === 'throw') throw new Error('not sent');
      if (mode === 'refused') return false;
      sent.push(envelope);
      return true;
    });
    if (mode !== 'offline') control.connected();
    const pending = control.invokeAutomationTool(createSchedule, new AbortController().signal);
    if (['offline', 'throw', 'refused'].includes(mode)) {
      control.disconnected();
      await expect(pending).rejects.toMatchObject({
        code: 'SCHEDULE_SERVER_UNAVAILABLE',
        publicMessage: expect.stringContaining('not sent')
      });
      expect(sent).toHaveLength(0);
      return;
    }
    const requestId = sent[0]!.id;
    const result = {
      taskId: mode === 'malformed-id' ? 'not-a-task-id' : randomUUID(),
      revision: 1,
      nextRunAt: 100,
      timezone: 'UTC',
      enabled: true
    };
    if (mode === 'disconnect') control.disconnected();
    else if (mode === 'blank-error')
      control.handle(
        createEnvelope(
          'automation.tool.call.response',
          { error: { code: '', message: '' } },
          { replyTo: requestId }
        )
      );
    else if (mode === 'timeout') vi.advanceTimersByTime(15000);
    else
      control.handle(
        createEnvelope(
          'automation.tool.call.response',
          mode === 'invalid' ? {} : { result: mode === 'empty' ? {} : result },
          { replyTo: requestId }
        )
      );
    if (mode === 'success') await expect(pending).resolves.toEqual(result);
    else
      await expect(pending).rejects.toMatchObject({
        code: 'SCHEDULE_OUTCOME_UNKNOWN',
        details: { requestId },
        publicMessage: expect.stringContaining('List tasks')
      });
    expect(sent).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    control.close();
  });

  it.each(['before', 'cancelled-offline', 'during', 'after', 'read'])(
    'distinguishes cancellation at the schedule send boundary: %s',
    async (mode) => {
      vi.useFakeTimers();
      const sent: NodeEnvelope[] = [];
      const controller = new AbortController();
      const control = new RunAuthorizationControl((envelope) => {
        sent.push(envelope);
        if (mode === 'during') controller.abort();
        return true;
      });
      if (mode !== 'cancelled-offline') control.connected();
      const preCancelled = mode === 'before' || mode === 'cancelled-offline';
      if (preCancelled) controller.abort();
      const pending = control.invokeAutomationTool(
        mode === 'read' ? { ...createSchedule, command: { action: 'list' } } : createSchedule,
        controller.signal
      );
      controller.abort();
      expect(sent).toHaveLength(preCancelled ? 0 : 1);
      if (preCancelled || mode === 'read') {
        await expect(pending).rejects.toBe(controller.signal.reason);
      } else {
        await expect(pending).rejects.toMatchObject({
          code: 'SCHEDULE_OUTCOME_UNKNOWN',
          details: { requestId: sent[0]!.id },
          publicMessage: expect.stringContaining('List tasks')
        });
      }
      expect(vi.getTimerCount()).toBe(0);
      control.close();
    }
  );

  it.each(['receipt', 'cancel'])(
    'settles schedule creation once when %s arrives first',
    async (first) => {
      const controller = new AbortController();
      const sent: NodeEnvelope[] = [];
      const control = recordingControl(sent);
      control.connected();
      const pending = control.invokeAutomationTool(createSchedule, controller.signal);
      const requestId = sent[0]!.id;
      const result = {
        taskId: randomUUID(),
        revision: 1,
        nextRunAt: 100,
        timezone: 'UTC',
        enabled: true
      };
      if (first === 'cancel') controller.abort();
      control.handle(
        createEnvelope('automation.tool.call.response', { result }, { replyTo: requestId })
      );
      if (first === 'receipt') controller.abort();
      if (first === 'receipt') await expect(pending).resolves.toEqual(result);
      else
        await expect(pending).rejects.toMatchObject({
          code: 'SCHEDULE_OUTCOME_UNKNOWN',
          details: { requestId }
        });
      expect(sent).toHaveLength(1);
      control.close();
    }
  );

  it('keeps disconnection during a schedule read distinct from a lost creation receipt', async () => {
    const control = new RunAuthorizationControl(() => true);
    control.connected();
    const pending = control.invokeAutomationTool(
      { ...createSchedule, command: { action: 'list' } },
      new AbortController().signal
    );
    control.disconnected();
    await expect(pending).rejects.toThrow('SCHEDULE_SERVER_UNAVAILABLE');
  });

  it('preserves the hosted schedule error code, public message and request ID', async () => {
    const sent: NodeEnvelope[] = [];
    const control = recordingControl(sent);
    control.connected();
    const pending = control.invokeAutomationTool(createSchedule, new AbortController().signal);
    const requestId = sent[0]!.id;
    const error = {
      code: 'CONVERSATION_TEMPLATE_CONFLICT',
      message: 'The conversation template changed.'
    };
    control.handle(
      createEnvelope('automation.tool.call.response', { error }, { replyTo: requestId })
    );
    await expect(pending).rejects.toMatchObject({
      code: error.code,
      publicMessage: error.message,
      details: { requestId }
    });
    control.close();
  });

  it.each([
    { action: 'search' as const, query: 'needle' },
    { action: 'history' as const, sessionId: 's', messageRef: 'ref' }
  ])('allows the full target history deadline for $action', async (selector) => {
    vi.useFakeTimers();
    const sent: NodeEnvelope[] = [];
    const control = recordingControl(sent);
    control.connected();
    const reply = control.invokePersonalAgent(
      {
        source: 'MANUAL',
        userId: 1,
        conversationId: 'chat',
        revision: 1,
        command: { ...selector, nodeId: 'node', workspaceId: 'workspace' }
      },
      new AbortController().signal
    );
    const verified = expect(reply).resolves.toEqual({ matches: [] });
    vi.advanceTimersByTime(30_000);
    control.handle(
      createEnvelope(
        'personal-agent.call.response',
        { result: { matches: [] } },
        { replyTo: sent[0]!.id }
      )
    );
    await verified;
    control.close();
  });
  it('keeps only public and correlated Personal Agent failure fields', async () => {
    const sent: NodeEnvelope[] = [];
    const control = recordingControl(sent);
    control.connected();
    const call = (error: unknown) => {
      const reply = control.invokePersonalAgent(
        {
          source: 'MANUAL',
          userId: 1,
          conversationId: 'chat',
          revision: 1,
          command: { action: 'nodes' }
        },
        new AbortController().signal
      );
      control.handle(
        createEnvelope(
          'personal-agent.call.response',
          { error, extra: true },
          { replyTo: sent.at(-1)!.id }
        )
      );
      return reply;
    };
    const error = {
      code: 'APPROVAL_EXPIRED',
      message: 'The request expired.',
      details: 'No decision.',
      parameters: { count: 1 },
      upstreamRequestId: 'relay-1',
      extra: 'private'
    };
    const failure = await call(error).catch((reason: unknown) => reason);
    expect(failure).toMatchObject({ code: error.code, publicMessage: error.message });
    expect(failure).toHaveProperty('details', {
      details: error.details,
      parameters: error.parameters,
      upstreamRequestId: 'relay-1',
      requestId: sent[0]!.id
    });
    await expect(call({ ...error, upstreamRequestId: 1 })).rejects.toMatchObject({
      code: 'NODE_RESPONSE_INVALID'
    });
    control.close();
  });
  it('reports a lost remote command receipt as uncertain rather than a message submission failure', async () => {
    const sent: NodeEnvelope[] = [];
    const control = recordingControl(sent);
    control.connected();
    const pending = control.invokePersonalAgent(
      {
        source: 'MANUAL',
        userId: 1,
        conversationId: 'chat',
        revision: 1,
        command: { action: 'terminal', target: { nodeId: 'n', rows: 24, cols: 80, command: 'pwd' } }
      },
      new AbortController().signal
    );
    control.disconnected();
    await expect(pending).rejects.toMatchObject({
      code: 'REMOTE_OPERATION_OUTCOME_UNKNOWN',
      details: { requestId: sent[0]!.id }
    });
    control.close();
  });
  it.each(['disconnect', 'timeout', 'invalid', 'mixed', 'wrong', 'success'])(
    'requires a single matching receipt for an approval decision: %s',
    async (mode) => {
      vi.useFakeTimers();
      const sent: NodeEnvelope[] = [];
      const control = recordingControl(sent);
      const decide = () =>
        control.invokePersonalAgent(
          {
            source: 'MANUAL',
            userId: 1,
            conversationId: 'chat',
            revision: 1,
            command: {
              action: 'approval.decide',
              nodeId: 'node',
              workspaceId: 'workspace',
              sessionId: 'session',
              runId: 'run',
              approvalId: 'approval',
              decision: 'approve'
            }
          },
          new AbortController().signal
        );
      await expect(decide()).rejects.toThrow('PERSONAL_AGENT_SERVER_UNAVAILABLE');
      control.connected();
      const pending = decide();
      const id = sent[0]!.id;
      if (mode === 'disconnect') control.disconnected();
      else if (mode === 'timeout') vi.advanceTimersByTime(15000);
      const receipt = {
        sessionId: 'session',
        runId: 'run',
        approvalId: 'approval',
        decision: 'APPROVED'
      };
      if (mode !== 'disconnect' && mode !== 'timeout') {
        const result =
          mode === 'invalid'
            ? {}
            : mode === 'wrong'
              ? { ...receipt, runId: 'other' }
              : { ...receipt, extra: true };
        const payload =
          mode === 'mixed'
            ? { result, error: { code: 'APPROVAL_EXPIRED', message: 'Expired.' } }
            : { result };
        control.handle(createEnvelope('personal-agent.call.response', payload, { replyTo: id }));
      }
      if (mode === 'success') await expect(pending).resolves.toEqual(receipt);
      else
        await expect(pending).rejects.toMatchObject({
          code: 'APPROVAL_DECISION_OUTCOME_UNKNOWN',
          publicMessage:
            'The approval decision could not be confirmed. Check work history instead of retrying.',
          details: { requestId: id }
        });
      expect(sent).toHaveLength(1);
      control.close();
    }
  );
  it('uses dispatch-specific correlation and ignores the permit after caller cancellation', async () => {
    const sent: NodeEnvelope[] = [];
    const control = recordingControl(sent);
    control.connected();
    const { userId: _userId, workspaceId: _workspaceId, ...target } = request;
    const executionId = randomUUID();
    const controller = new AbortController();
    const prepare = control.prepareAutomation({ ...target, executionId }, controller.signal);
    expect(sent[0]).toMatchObject({
      type: 'automation.execution.prepare',
      payload: { ...target, executionId }
    });
    control.handle(
      createEnvelope(
        'automation.execution.prepare.response',
        { context: { secretEnvironment: {} } },
        { replyTo: sent[0]!.id }
      )
    );
    await expect(prepare).resolves.toEqual({ secretEnvironment: {} });
    const permit = control.beginAutomation(executionId, controller.signal);
    expect(sent[1]).toMatchObject({ type: 'automation.execution.begin', payload: { executionId } });
    controller.abort(new Error('SCHEDULE_TASK_CHANGED'));
    control.handle(
      createEnvelope(
        'automation.execution.begin.response',
        { context: { secretEnvironment: {} } },
        { replyTo: sent[1]!.id }
      )
    );
    await expect(permit).rejects.toThrow('SCHEDULE_TASK_CHANGED');
    control.close();
  });
  it('correlates fresh resources without accepting a response from another operation', async () => {
    const sent: NodeEnvelope[] = [];
    const control = recordingControl(sent);
    control.connected();
    const pending = control.prepare(request);
    expect(sent[0]).toMatchObject({ type: 'execution.prepare', payload: request });
    const context = {
      secretEnvironment: { FRESH: 'new-resource' },
      gitConfiguration: { credentials: [] }
    };
    control.handle(
      createEnvelope(
        'schedule.authorize.response',
        { context: {} },
        {
          replyTo: sent[0]!.id
        }
      )
    );
    control.handle(
      createEnvelope(
        'execution.prepare.response',
        { context },
        {
          replyTo: sent[0]!.id
        }
      )
    );
    await expect(pending).resolves.toEqual(context);
    control.close();
  });

  it('fails pending preparation on disconnect and ignores replies from the old connection', async () => {
    const sent: NodeEnvelope[] = [];
    const control = recordingControl(sent);
    control.connected();
    const first = expect(control.prepare(request)).rejects.toThrow('EXECUTION_SERVER_UNAVAILABLE');
    control.disconnected();
    await first;
    control.connected();
    const second = control.prepare(request);
    control.handle(
      createEnvelope(
        'execution.prepare.response',
        {
          context: { secretEnvironment: { STALE: 'old' } }
        },
        { replyTo: sent[0]!.id }
      )
    );
    control.handle(
      createEnvelope(
        'execution.prepare.response',
        {
          context: { secretEnvironment: { FRESH: 'new' } }
        },
        { replyTo: sent[1]!.id }
      )
    );
    await expect(second).resolves.toEqual({ secretEnvironment: { FRESH: 'new' } });
    control.close();
  });

  it.each(['invalid', 'denied', 'timeout'] as const)(
    'settles %s preparation explicitly',
    async (mode) => {
      vi.useFakeTimers();
      const sent: NodeEnvelope[] = [];
      const control = recordingControl(sent);
      control.connected();
      const code =
        mode === 'invalid'
          ? 'EXECUTION_AUTH_RESPONSE_INVALID'
          : mode === 'denied'
            ? 'WORKSPACE_ACCESS_DENIED'
            : 'EXECUTION_AUTH_TIMEOUT';
      const pending = expect(control.prepare(request)).rejects.toThrow(code);
      if (mode === 'timeout') await vi.advanceTimersByTimeAsync(15_000);
      else
        control.handle(
          createEnvelope(
            'execution.prepare.response',
            mode === 'invalid' ? {} : { error: { code, message: 'Workspace access is denied.' } },
            {
              replyTo: sent[0]!.id
            }
          )
        );
      await pending;
      control.close();
    }
  );
});
