import {
  model,
  watchFixture,
  createConversation
} from './support/node-conversation-watch-fixture.js';
import { ConversationGoals } from '../../src/hosting/conversation-goals.js';
import * as bundledCommands from '../../src/bundled-commands.js';
import { serializeComposerTag } from '@myagentroam/protocol';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { WorkbenchEvent } from '../../../packages/protocol/src/index.js';
import { projectPreparedExecution } from '../../src/service/node-prepared-execution.js';

function goalFailures(events: WorkbenchEvent[]) {
  return events
    .map((e) => e.payload as { kind: string; event?: { payload: { kind: string } } })
    .filter(
      (p) => p.kind === 'notification' && p.event?.payload.kind === 'GOAL_PREPARATION_FAILED'
    );
}

describe('Node hosted conversation watch', () => {
  it('marks each pending hosted retry and keeps its prompt out of public history', async () => {
    const goals = new ConversationGoals(vi.fn(), Date.now, vi.fn());
    let round = 0;
    goals.start('chat', 'first', 'Check', async (turn) => {
      turn.reserve();
      round++;
      expect(turn.prompt.includes('Retry the blocked work')).toBe(round > 1 && round <= 4);
      expect(turn.userPrompt).not.toContain('Retry the blocked work');
      if (round <= 3) expect(turn.tools.update('blocked')).toMatchObject({ status: 'active' });
      if (round === 5)
        expect(turn.tools.update('completed')).toMatchObject({ status: 'completed' });
      expect(turn.finish('SUCCEEDED', true)).toBe(round < 5);
    });
    try {
      for (let i = 0; i < 5; i++) await goals.claim('chat')!.run();
      expect(goals.claim('chat')).toBeUndefined();
    } finally {
      goals.close();
    }
  });
  it('restores pending intent on direct rejection and never replays a reserved start', async () => {
    const goals = new ConversationGoals(vi.fn(), Date.now, vi.fn());
    goals.begin('chat');
    goals.start('chat', 'first', 'Check', async () => {
      throw new Error('not ready');
    });
    await expect(goals.claim('chat', 'direct')!.run()).rejects.toThrow('not ready');
    expect(goals.state('chat')).toMatchObject({ closeInput: '/goal --clear' });
    expect(goals.busy).toBe(false);
    goals.start('chat', 'second', 'Check', async (turn) => {
      turn.reserve();
      throw new Error('unconfirmed');
    });
    await expect(goals.claim('chat')!.run()).rejects.toThrow('unconfirmed');
    expect(goals.state('chat')).toBeUndefined();
    expect(goals.busy).toBe(false);
  });
  it('retries a deferred first start with the original message identity', async () => {
    vi.useFakeTimers();
    const goals = new ConversationGoals(vi.fn(), Date.now, vi.fn());
    try {
      goals.start('chat', 'original', 'Check', async () => {
        throw new Error('not ready');
      });
      await expect(goals.claim('chat')!.run()).rejects.toThrow('not ready');
      expect(goals.state('chat')?.goal?.turns).toBe(0);
      vi.advanceTimersByTime(15_000);
      expect(goals.claim('chat')?.clientMessageId).toBe('original');
    } finally {
      goals.close();
      vi.useRealTimers();
    }
  });
  it('bounds continuation preparation retries without counting rejected turns', async () => {
    vi.useFakeTimers();
    const wake = vi.fn();
    const goals = new ConversationGoals(vi.fn(), Date.now, wake);
    try {
      goals.start('chat', 'original', 'Check', async (turn) => {
        if (!turn.first) throw new Error('unavailable');
        turn.reserve();
        return turn.finish('SUCCEEDED');
      });
      await goals.claim('chat')!.run();
      for (let attempt = 0; attempt < 4; attempt++) {
        await expect(goals.claim('chat')!.run()).rejects.toThrow('unavailable');
        expect(goals.claim('chat')).toBeUndefined();
        if (attempt < 3) expect(goals.state('chat')?.goal?.turns).toBe(1);
        vi.advanceTimersByTime(15_000);
      }
      expect(wake).toHaveBeenCalledTimes(3);
      expect(goals.busy).toBe(false);
    } finally {
      goals.close();
      vi.useRealTimers();
    }
  });
  it('keeps a new pending Goal when the completed turn settles', async () => {
    const goals = new ConversationGoals(vi.fn(), Date.now, vi.fn());
    goals.start('chat', 'original', 'Check', async (turn) => {
      turn.reserve();
      turn.tools.update('completed');
      goals.begin('chat');
      turn.finish('SUCCEEDED');
    });
    await goals.claim('chat')!.run();
    expect(goals.state('chat')).toMatchObject({ commandId: 'goal', closeInput: '/goal --clear' });
    expect(goals.busy).toBe(false);
  });
  it('delays hosted Goal retries and revokes the timer on edit', async () => {
    vi.useFakeTimers();
    const wake = vi.fn();
    const goals = new ConversationGoals(vi.fn(), Date.now, wake);
    try {
      const fail = async (
        turn: import('../../src/hosting/conversation-goals.js').HostedGoalTurn
      ) => {
        turn.reserve();
        return turn.finish('FAILED');
      };
      goals.start('chat', 'first', 'Verify', fail);
      await goals.claim('chat')!.run();
      vi.advanceTimersByTime(14_999);
      expect(goals.claim('chat')).toBeUndefined();
      expect(wake).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(wake).toHaveBeenCalledExactlyOnceWith('chat');
      await goals.claim('chat')!.run();
      goals.start('chat', 'second', 'Verify again', fail);
      vi.advanceTimersByTime(15_000);
      expect(wake).toHaveBeenCalledTimes(1);
      expect(goals.claim('chat')?.clientMessageId).toBe('second');
    } finally {
      goals.close();
      vi.useRealTimers();
    }
  });
  it.each(['clear', 'stop'])(
    'retires edited hosted Goals on %s without leaking queue entries',
    async (action) => {
      const f = await watchFixture();
      const conversationId = await createConversation(f);
      const ops = f.service.operations();
      const target = { conversationId, __requestUserId: 7, __marAgentModels: [model] };
      const send = (prompt: string, goal: string) =>
        ops['conversation.runtime.message']!({
          ...target,
          prompt,
          goal,
          clientMessageId: randomUUID()
        });
      const read = async () =>
        (
          (await ops['conversation.runtime.get']!(
            target
          )) as import('@myagentroam/protocol').ConversationRuntimeSnapshot
        ).queue!;
      try {
        await send('/goal', 'begin');
        expect((await read()).goal).toMatchObject({ commandId: 'goal', active: true });
        await send('first', 'start');
        const first = f.runtime.startRun.mock.calls[0]![0];
        await send('changed', 'start');
        expect(() => first.goal!.update('completed')).toThrow('GOAL_CAPABILITY_STALE');
        expect(await read()).toMatchObject({
          items: [],
          goal: { goal: { objective: 'changed', revision: 2, turns: 0 } }
        });
        if (action === 'clear') await send('/goal --clear', 'clear');
        else await ops['conversation.runtime.interrupt']!(target);
        expect((await read()).goal).toBeUndefined();
        expect((await read()).paused).toBe(action === 'stop');
        f.completeRun({
          status: action === 'stop' ? 'INTERRUPTED' : 'SUCCEEDED',
          completedAt: 2300
        });
        await vi.waitFor(() => expect(f.service.active).toBe(false));
        expect(f.runtime.startRun).toHaveBeenCalledTimes(1);
      } finally {
        await f.service.dispose();
        f.database.close();
      }
    }
  );
  it('delivers a failed deferred Goal even when connector admission never reaches the runtime', async () => {
    const f = await watchFixture();
    const conversationId = await createConversation(f);
    const ops = f.service.operations();
    const target = { conversationId, __requestUserId: 7, __marAgentModels: [model] };
    const send = ops['conversation.runtime.message']!;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await send({ ...target, clientMessageId: randomUUID(), prompt: 'Busy' });
      await expect(
        send({
          ...target,
          clientMessageId: randomUUID(),
          prompt: 'Check',
          goal: 'start',
          __marAgentConnectors: [
            {
              packageId: 'missing',
              instanceId: 'example',
              version: '1',
              configVersion: 1,
              bindingRevision: 1,
              config: {},
              scenes: ['HOSTED']
            }
          ]
        })
      ).resolves.toMatchObject({ goalAccepted: true });
      const snapshot = (await ops['conversation.runtime.get']!(
        target
      )) as import('@myagentroam/protocol').ConversationRuntimeSnapshot;
      const goal = snapshot.queue!.goal!.goal!;
      f.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
      await vi.waitFor(async () => {
        const current = (await ops['conversation.runtime.get']!(
          target
        )) as import('@myagentroam/protocol').ConversationRuntimeSnapshot;
        expect(current.conversation.activity.status).toBe('IDLE');
      });
      await vi.advanceTimersByTimeAsync(45_000);
      expect(goalFailures(f.events)).toHaveLength(1);
      expect(goalFailures(f.events)[0]).toMatchObject({
        event: {
          payload: {
            conversationId,
            runId: goal.id,
            templateId: 'template-1',
            errorCode: 'CONNECTOR_VERSION_UNAVAILABLE',
            notificationId: expect.stringContaining(':' + goal.id + ':' + goal.revision)
          }
        }
      });
      expect(f.runtime.startRun).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      await f.service.dispose();
      f.database.close();
    }
  });
  it.each(['shutdown', 'remove', 'edit'])(
    'ignores a stale final preparation failure after %s',
    async (action) => {
      vi.useFakeTimers();
      const goals = new ConversationGoals(vi.fn(), Date.now, vi.fn());
      const failed = vi.fn();
      const late = Promise.withResolvers<void>();
      let attempts = 0;
      try {
        goals.start(
          'chat',
          'original',
          'Check',
          async () => {
            if (++attempts === 4) await late.promise;
            throw new Error('CONNECTOR_VERSION_UNAVAILABLE');
          },
          failed
        );
        for (let i = 0; i < 3; i++) {
          await expect(goals.claim('chat')!.run()).rejects.toThrow('CONNECTOR_VERSION_UNAVAILABLE');
          vi.advanceTimersByTime(15_000);
        }
        const pending = goals.claim('chat')!.run();
        if (action === 'edit') goals.start('chat', 'edited', 'Updated', vi.fn());
        else if (action === 'shutdown') goals.close();
        else goals.clear('chat');
        late.resolve();
        await expect(pending).rejects.toThrow('CONNECTOR_VERSION_UNAVAILABLE');
        expect(failed).not.toHaveBeenCalled();
        expect(goals.active('chat')).toBe(action === 'edit');
      } finally {
        goals.close();
        vi.useRealTimers();
      }
    }
  );
  it.each([
    ['deferred', new Error('CONNECTOR_VERSION_UNAVAILABLE'), 'CONNECTOR_VERSION_UNAVAILABLE'],
    [
      'continuation',
      Object.assign(new Error('PRIVATE_IDENTIFIER'), { code: 'CONNECTOR_VERSION_UNAVAILABLE' }),
      'CONNECTOR_VERSION_UNAVAILABLE'
    ],
    ['continuation', new Error('PRIVATE_IDENTIFIER'), 'CONVERSATION_START_FAILED']
  ] as const)(
    'notifies once after %s Goal preparation exhausts retries, then drains FIFO ($#)',
    async (phase, failure, expectedCode) => {
      const f = await watchFixture();
      const conversationId = await createConversation(f);
      const ops = f.service.operations();
      const target = { conversationId, __requestUserId: 7, __marAgentModels: [model] };
      const send = (prompt: string, goal?: 'start') =>
        ops['conversation.runtime.message']!({
          ...target,
          clientMessageId: randomUUID(),
          prompt,
          goal
        });
      const failures = () => goalFailures(f.events);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        if (phase === 'deferred') {
          await send('Busy');
          await expect(send('Private objective', 'start')).resolves.toMatchObject({
            goalAccepted: true
          });
        } else await send('Private objective', 'start');
        await send('Next');
        for (let i = 0; i < 4; i++) f.runtime.startRun.mockRejectedValueOnce(failure);
        f.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
        for (let i = 0; i < 3; i++) {
          await vi.waitFor(() => expect(f.runtime.startRun).toHaveBeenCalledTimes(i + 2));
          expect(failures()).toHaveLength(0);
          await vi.advanceTimersByTimeAsync(15_000);
        }
        await vi.waitFor(() => expect(f.runtime.startRun).toHaveBeenCalledTimes(6));
        expect(f.runtime.startRun.mock.calls[5]![0].userPrompt).toBe('Next');
        expect(failures()).toEqual([
          expect.objectContaining({
            event: expect.objectContaining({
              payload: expect.objectContaining({
                targetType: 'CONVERSATION',
                conversationId,
                userId: 7,
                errorCode: expectedCode,
                notificationId: expect.stringMatching(/^goal:/)
              })
            })
          })
        ]);
        expect(JSON.stringify(failures())).not.toMatch(/Private objective|PRIVATE_IDENTIFIER/);
      } finally {
        vi.useRealTimers();
        await f.service.dispose();
        f.database.close();
      }
    }
  );
  it('pauses the backlog when Stop retires a Goal after the SDK has settled', async () => {
    const f = await watchFixture();
    const conversationId = await createConversation(f);
    const ops = f.service.operations();
    const target = { conversationId, __requestUserId: 7, __marAgentModels: [model] };
    const completion = Promise.withResolvers<{ status: 'SUCCEEDED'; completedAt: number }>();
    f.runtime.startRun.mockImplementationOnce(async (input) => {
      input.reserveExecution!();
      return {
        run: { id: 'settling', status: 'RUNNING', startedAt: 2000, completedAt: null },
        completion: completion.promise,
        cancel: () => false
      };
    });
    try {
      await ops['conversation.runtime.message']!({
        ...target,
        clientMessageId: randomUUID(),
        goal: 'start',
        prompt: 'Review'
      });
      await ops['conversation.runtime.message']!({
        ...target,
        clientMessageId: randomUUID(),
        prompt: 'Publish later'
      });
      completion.resolve({ status: 'SUCCEEDED', completedAt: 2300 });
      const result = await ops['conversation.runtime.interrupt']!(target);
      const read = async () =>
        (await ops['conversation.runtime.get']!(
          target
        )) as import('@myagentroam/protocol').ConversationRuntimeSnapshot;
      const snapshot = await read();
      expect(snapshot.queue).toMatchObject({ paused: true, items: [{ content: 'Publish later' }] });
      expect(snapshot.queue?.goal).toBeUndefined();
      expect(result).toEqual({ interrupted: true });
      await vi.waitFor(async () =>
        expect((await read()).conversation.activity.status).toBe('IDLE')
      );
      expect(f.runtime.startRun).toHaveBeenCalledTimes(1);
      expect(goalFailures(f.events)).toHaveLength(0);
    } finally {
      completion.resolve({ status: 'SUCCEEDED', completedAt: 2300 });
      f.completeRun({ status: 'SUCCEEDED', completedAt: 2400 });
      await f.service.dispose();
      f.database.close();
    }
  });
  it('runs a hosted Goal across turns and invalidates its tools on completion', async () => {
    const f = await watchFixture();
    const conversationId = await createConversation(f);
    const send = (goal: string, prompt: string) =>
      f.service.operations()['conversation.runtime.message']!({
        conversationId,
        clientMessageId: randomUUID(),
        goal,
        prompt,
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModels: [model]
      });
    try {
      await expect(send('begin', '/goal')).resolves.toMatchObject({ goalAccepted: true });
      expect(f.runtime.startRun).not.toHaveBeenCalled();
      await send('start', 'Verify the report');
      await f.service.operations()['conversation.runtime.message']!({
        conversationId,
        clientMessageId: randomUUID(),
        prompt: '/goal is plain text without a command intent',
        __requestUserId: 7,
        __marAgentModels: [model]
      });
      const first = f.runtime.startRun.mock.calls[0]![0];
      expect(first.userPrompt).toContain('Verify the report');
      expect(first.userPrompt).not.toContain('update_goal');
      expect(first.prompt).toContain('update_goal');
      const next = Promise.withResolvers<{ status: 'SUCCEEDED'; completedAt: number }>();
      f.runtime.startRun.mockImplementationOnce(async (input) => {
        input.reserveExecution!();
        return {
          run: { id: 'second', status: 'RUNNING', startedAt: 2400, completedAt: null },
          completion: next.promise,
          cancel: () => true
        };
      });
      f.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
      await vi.waitFor(() => expect(f.runtime.startRun).toHaveBeenCalledTimes(2));
      const second = f.runtime.startRun.mock.calls[1]![0];
      expect(second.clientMessageId).not.toBe(first.clientMessageId);
      expect(second.prompt).toContain('mar_goal_continue');
      expect(() => first.goal!.update('completed')).toThrow('GOAL_CAPABILITY_STALE');
      expect(second.goal!.get()).toMatchObject({ turns: 2, objective: 'Verify the report' });
      expect(second.goal!.update('completed')).toMatchObject({
        status: 'completed',
        elapsedWallMs: expect.any(Number)
      });
      f.runtime.startRun.mockImplementationOnce(async () => ({
        run: { id: 'ordinary', status: 'RUNNING', startedAt: 2600, completedAt: null },
        completion: Promise.resolve({ status: 'SUCCEEDED' as const, completedAt: 2700 }),
        cancel: () => true
      }));
      next.resolve({ status: 'SUCCEEDED', completedAt: 2500 });
      await vi.waitFor(() => expect(f.service.active).toBe(false));
      expect(f.runtime.startRun).toHaveBeenCalledTimes(3);
      expect(f.runtime.startRun.mock.calls[2]![0].goal).toBeUndefined();
      expect(f.runtime.startRun.mock.calls[2]![0].prompt).toBe(
        '/goal is plain text without a command intent'
      );
    } finally {
      await f.service.dispose();
      f.database.close();
    }
  });

  it.each([
    [128, 0],
    [127, 1],
    [128, 1]
  ])(
    'launches with host bindings alongside %i regular and %i temporary variables',
    async (count, extra) => {
      const temporary: Record<string, string> = extra ? { LATE_KEY: 'fixture' } : {};
      const f = await watchFixture(undefined, undefined, async () => temporary);
      const commands = vi
        .spyOn(bundledCommands, 'sandboxCommands')
        .mockReturnValue({ commands: [], mounts: [], environment: { HOST_TOOL: 'available' } });
      try {
        const conversationId = await createConversation(f);
        const environment = Object.fromEntries(
          Array.from({ length: count }, (_, i) => ['KEY_' + i, 'x'])
        );
        const sent = f.service.operations()['conversation.runtime.message']!({
          conversationId,
          __requestUserId: 7,
          __marAgentModels: [model],
          __hostedProcess: { environment },
          attachmentIds: [],
          prompt: 'Run',
          clientMessageId: randomUUID()
        });
        await sent;
        expect(f.runtime.startRun.mock.calls[0]![0].executionEnvironment).toMatchObject({
          ...environment,
          ...temporary,
          HOST_TOOL: 'available'
        });
      } finally {
        commands.mockRestore();
        f.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
        await f.service.dispose();
        f.database.close();
      }
    }
  );
  it('preserves the launch environment when steering with a newly created secret', async () => {
    let secrets: Record<string, string> = {};
    const read = vi.fn(async () => secrets);
    const f = await watchFixture(undefined, undefined, read);
    const completion = Promise.withResolvers<{ status: 'SUCCEEDED'; completedAt: number }>();
    try {
      const conversationId = await createConversation(f);
      const steer = vi.fn(async () => ({ status: 'handled' as const }));
      f.runtime.startRun.mockImplementationOnce(async () => ({
        run: { id: 'running', status: 'RUNNING', startedAt: 2000, completedAt: null },
        completion: completion.promise,
        steer,
        cancel: () => false
      }));
      const send = f.service.operations()['conversation.runtime.message']!;
      const request = {
        conversationId,
        __requestUserId: 7,
        __marAgentModels: [model],
        attachmentIds: []
      };
      await send({ ...request, clientMessageId: 'first', prompt: 'Run' });
      secrets = { LATE_KEY: 'fixture' };
      await send({
        ...request,
        clientMessageId: 'second',
        prompt:
          'Use this ' +
          serializeComposerTag('mar_references', {
            references: [{ type: 'secret', name: 'LATE_KEY', temporaryId: randomUUID() }]
          }),
        deliveryIntent: 'REPLACE_CURRENT'
      });
      expect(steer).toHaveBeenCalledOnce();
      expect(read).toHaveBeenCalledOnce();
      expect(f.runtime.startRun).toHaveBeenCalledOnce();
      expect(f.runtime.startRun.mock.calls[0]![0].executionEnvironment).not.toHaveProperty(
        'LATE_KEY'
      );
    } finally {
      completion.resolve({ status: 'SUCCEEDED', completedAt: 2300 });
      await f.service.dispose();
      f.database.close();
    }
  });
  it('replays a missing directory binding before scheduling in an older chat', async () => {
    const f = await watchFixture();
    try {
      const conversationId = await createConversation(f);
      expect(f.store.acknowledgeDirectoryChange(conversationId, 1)).toBe(true);
      f.database.raw
        .prepare('DELETE FROM conversation_directory_state WHERE conversation_id=?')
        .run(conversationId);
      const operation = 'conversation.runtime.message';
      const baseline = { templateId: 'previous', sourceVersion: 6 };
      await f.service.operations()[operation]!(
        projectPreparedExecution(
          operation,
          {
            conversationId,
            clientMessageId: randomUUID(),
            prompt: 'Schedule a check',
            attachmentIds: [],
            __requestUserId: 7
          },
          {
            model: { selected: model, catalog: [model] },
            dispatchHints: { conversationDirectoryBaseline: baseline }
          },
          undefined
        )
      );
      expect(f.store.pendingDirectoryChanges()).toMatchObject([
        {
          kind: 'template',
          userId: 7,
          conversationId,
          previousTemplateId: 'previous',
          templateId: 'template-1',
          version: 7
        }
      ]);
      const invoke = f.runtime.startRun.mock.calls[0]![0].automationTool!;
      const signal = new AbortController().signal;
      const pending = invoke(
        {
          action: 'create',
          name: 'Morning',
          objective: 'Report',
          triggers: [{ kind: 'daily', time: '07:00' }]
        },
        signal
      );
      await invoke({ action: 'list' }, signal);
      expect(f.automationTool).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ command: { action: 'list' } }),
        signal
      );
      expect(f.store.acknowledgeDirectoryChange(conversationId, 7)).toBe(true);
      await pending;
      expect(f.automationTool).toHaveBeenCalledTimes(2);
      expect(f.store.pendingDirectoryChanges()[0]).toMatchObject({ kind: 'activity', version: 8 });
    } finally {
      f.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
      await f.service.dispose();
    }
  });
  it('waits for the hosted binding before creating a task but not for activity or title sync', async () => {
    const f = await watchFixture();
    try {
      const conversationId = await createConversation(f);
      await f.service.operations()['conversation.runtime.message']!({
        conversationId,
        clientMessageId: randomUUID(),
        prompt: 'Schedule a check',
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModel: model,
        __marAgentModels: [model]
      });
      const invoke = f.runtime.startRun.mock.calls[0]![0].automationTool!;
      const command = {
        action: 'create' as const,
        name: 'Morning',
        objective: 'Report',
        triggers: [{ kind: 'daily' as const, time: '07:00' }]
      };
      const cancel = new AbortController();
      const cancelled = invoke(command, cancel.signal);
      cancel.abort();
      await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
      const { signal } = new AbortController();
      const lateCancel = new AbortController();
      const cancelledAtAck = invoke(command, lateCancel.signal);
      const pending = invoke(command, signal);
      await invoke({ action: 'list' }, signal);
      expect(f.automationTool).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ command: { action: 'list' } }),
        signal
      );
      expect(f.store.acknowledgeDirectoryChange(conversationId, 1)).toBe(true);
      lateCancel.abort();
      await expect(cancelledAtAck).rejects.toMatchObject({ name: 'AbortError' });
      await pending;
      expect(f.automationTool).toHaveBeenCalledTimes(2);
      expect(f.automationTool).toHaveBeenLastCalledWith(
        { userId: 7, conversationId, templateId: 'template-1', command },
        signal
      );
    } finally {
      f.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
      await f.service.dispose();
    }
  });
  it('does not request a live tab for a Mini App callback', async () => {
    const f = await watchFixture();
    try {
      const conversationId = await createConversation(f);
      const id = randomUUID();
      await f.service.operations()['conversation.runtime.message']!({
        conversationId,
        clientMessageId: id,
        prompt: 'Report status',
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModels: [model],
        __miniAppDelivery: {
          appId: randomUUID(),
          deliveryId: id,
          callback: true,
          deadline: Date.now() + 60000
        }
      });
      expect(f.runtime.startRun).toHaveBeenCalledOnce();
      expect(f.hosted).not.toHaveBeenCalled();
    } finally {
      f.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
      await f.service.dispose();
    }
  });
  it.each(['ordinary', 'manual', 'scheduled', 'review', 'approval'])(
    'limits the PA command source to the prepared chat: %s',
    async (mode) => {
      const f = await watchFixture();
      try {
        const conversationId = await createConversation(f);
        const id = randomUUID();
        const send = f.service.operations()['conversation.runtime.message']!;
        const workWake =
          mode === 'review'
            ? {
                kind: 'review' as const,
                messageId: 'original'
              }
            : mode === 'approval'
              ? {
                  kind: 'approval' as const,
                  messageId: 'original',
                  nodeId: 'n',
                  workspaceId: 'w',
                  sessionId: 's',
                  runId: 'r',
                  approvalId: 'a'
                }
              : undefined;
        const data = projectPreparedExecution(
          'conversation.runtime.message',
          {
            conversationId,
            clientMessageId: id,
            prompt: 'Check status',
            attachmentIds: [],
            __personalAgentRevision: 99,
            ...(mode === 'scheduled'
              ? { __automation: { executionId: id, notifyOnTerminal: false } }
              : {})
          },
          {
            model: { selected: model, catalog: [model] },
            ...(mode === 'ordinary'
              ? {}
              : { dispatchHints: { personalAgentRevision: 3, ...(workWake ? { workWake } : {}) } })
          },
          undefined
        );
        await send({ ...data, __requestUserId: 7 });
        expect(f.hosted).toHaveBeenCalledTimes(workWake || mode === 'scheduled' ? 0 : 1);
        const profile = f.processExecutorFactory.mock.calls
          .at(-1)![0]
          .mountedCommands?.find(({ command }) => command.name === 'marctl');
        if (workWake)
          expect(f.runtime.startRun.mock.calls[0]?.[0]).toMatchObject({
            marctl: true,
            automationTool: expect.any(Function)
          });
        if (mode === 'ordinary') expect(profile).toBeUndefined();
        else {
          const call = (args: string[]) =>
            promisify(execFile)(profile!.command.source, args, {
              cwd: profile!.mount.source,
              env: { ...process.env, MARCTL_SOCKET: 'relay.sock' }
            });
          const { stdout } = await call(['nodes']);
          expect(JSON.parse(stdout)).toEqual({
            messageId: workWake?.messageId ?? id,
            userId: 7,
            conversationId,
            revision: 3,
            source: mode === 'scheduled' ? 'SCHEDULED' : 'MANUAL',
            command: { action: 'nodes' }
          });
          if (mode === 'scheduled')
            await expect(
              call([
                'agents',
                'approval',
                'show',
                '--node',
                'n',
                '--workspace',
                'w',
                '--session',
                's',
                '--run',
                'r',
                '--approval',
                'a'
              ])
            ).rejects.toMatchObject({ stderr: expect.stringContaining('RESOURCE_ACCESS_DENIED') });
        }
      } finally {
        f.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
        await f.service.dispose();
      }
    }
  );
  it('does not acknowledge a provisional webhook after deletion takes the conversation lock', async () => {
    const f = await watchFixture();
    const conversationId = await createConversation(f);
    const ops = f.service.operations();
    const send = ops['conversation.runtime.message']!;
    const message = {
      conversationId,
      clientMessageId: randomUUID(),
      prompt: 'first',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    };
    await send(message);
    const gate = Promise.withResolvers<void>();
    const reserve = vi.fn();
    f.scheduling.beginConversation.mockImplementationOnce(async () => {
      await gate.promise;
      return reserve;
    });
    const id = randomUUID();
    const outcome = expect(
      send({
        ...message,
        clientMessageId: id,
        __automation: { executionId: id, source: 'webhook', notifyOnTerminal: false }
      })
    ).rejects.toThrow('CONVERSATION_STATE_INVALID');
    const deleted = ops['conversation.runtime.delete']!({ conversationId, __requestUserId: 7 });
    gate.resolve();
    f.completeRun({ status: 'INTERRUPTED', completedAt: 2300 });
    await Promise.all([
      outcome,
      expect(deleted).resolves.toEqual({ deletedConversationId: conversationId })
    ]);
    expect(reserve).not.toHaveBeenCalled();
    expect(f.scheduling.removeConversationQueueItem).not.toHaveBeenCalled();
    expect(f.runtime.startRun).toHaveBeenCalledOnce();
    await f.service.dispose();
  });
  it('starts a ready head while a later webhook waits for its permit', async () => {
    const f = await watchFixture();
    const conversationId = await createConversation(f);
    const send = f.service.operations()['conversation.runtime.message']!;
    const message = {
      conversationId,
      clientMessageId: randomUUID(),
      prompt: 'first',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    };
    const gate = Promise.withResolvers<void>();
    await send(message);
    await send({ ...message, clientMessageId: randomUUID(), prompt: 'ready' });
    f.runtime.startRun.mockImplementationOnce(async () => {
      return {
        run: { id: 'ready', status: 'RUNNING', startedAt: 2400, completedAt: null },
        completion: Promise.resolve({ status: 'SUCCEEDED' as const, completedAt: 2500 }),
        cancel: vi.fn(() => true)
      };
    });
    f.scheduling.beginConversation.mockImplementationOnce(async () => {
      await gate.promise;
      throw new Error('permit denied');
    });
    const id = randomUUID();
    const rejected = expect(
      send({
        ...message,
        clientMessageId: id,
        __automation: { executionId: id, source: 'webhook', notifyOnTerminal: false }
      })
    ).rejects.toThrow('permit denied');
    f.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
    try {
      await vi.waitFor(() => expect(f.runtime.startRun).toHaveBeenCalledTimes(2));
      expect(f.runtime.startRun.mock.calls[1]![0].prompt).toBe('ready');
    } finally {
      gate.resolve();
      await rejected;
      await f.service.dispose();
    }
  });
  it('releases a failed webhook head and runs the next accepted input', async () => {
    const f = await watchFixture();
    const conversationId = await createConversation(f);
    const send = f.service.operations()['conversation.runtime.message']!;
    const msg = {
      conversationId,
      clientMessageId: randomUUID(),
      prompt: 'first',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    };
    await send(msg);
    const id = randomUUID();
    const receipt = (await send({
      ...msg,
      clientMessageId: id,
      __automation: { executionId: id, source: 'webhook', notifyOnTerminal: false }
    })) as { queueItemId: string };
    await send({ ...msg, clientMessageId: randomUUID(), prompt: 'last' });
    f.runtime.startRun
      .mockRejectedValueOnce(new Error('CONVERSATION_START_FAILED'))
      .mockResolvedValueOnce({
        run: { id: 'last', status: 'RUNNING', startedAt: 2500, completedAt: null },
        completion: Promise.resolve({ status: 'SUCCEEDED', completedAt: 2600 }),
        cancel: vi.fn(() => true)
      });
    f.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
    await vi.waitFor(() => expect(f.runtime.startRun).toHaveBeenCalledTimes(3));
    expect(f.scheduling.removeConversationQueueItem).toHaveBeenCalledExactlyOnceWith(
      id,
      7,
      receipt.queueItemId
    );
    expect(f.runtime.startRun.mock.calls[2]![0].prompt).toBe('last');
    await f.service.dispose();
  });
  it('finishes deletion and discards every queued webhook despite a failed removal report', async () => {
    const f = await watchFixture();
    const conversationId = await createConversation(f);
    const operations = f.service.operations();
    const send = operations['conversation.runtime.message']!;
    const message = {
      conversationId,
      clientMessageId: randomUUID(),
      prompt: 'first',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    };
    await send(message);
    for (const id of [randomUUID(), randomUUID()])
      await send({
        ...message,
        clientMessageId: id,
        __automation: { executionId: id, source: 'webhook', notifyOnTerminal: false }
      });
    f.scheduling.publishFact.mockImplementationOnce(() => {
      throw new Error('fact unavailable');
    });
    const deletion = operations['conversation.runtime.delete']!({
      conversationId,
      __requestUserId: 7
    });
    f.completeRun({ status: 'INTERRUPTED', completedAt: 2300 });
    await expect(deletion).resolves.toEqual({ deletedConversationId: conversationId });
    expect(f.scheduling.removeConversationQueueItem).toHaveBeenCalledTimes(2);
    expect(f.scheduling.publishFact).toHaveBeenCalledTimes(2);
    expect(f.runtime.startRun).toHaveBeenCalledOnce();
    expect(f.service.active).toBe(false);
    await f.service.dispose();
  });
  it('keeps an accepted webhook Run in charge of the FIFO when reporting its start fails', async () => {
    const f = await watchFixture();
    const conversationId = await createConversation(f);
    const send = f.service.operations()['conversation.runtime.message']!;
    const msg = (prompt: string) => ({
      conversationId,
      clientMessageId: randomUUID(),
      prompt,
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });
    await send(msg('first'));
    const hook = msg('hook');
    await send({
      ...hook,
      __automation: { executionId: hook.clientMessageId, source: 'webhook', notifyOnTerminal: true }
    });
    await send(msg('last'));
    const gate = Promise.withResolvers<{ status: 'SUCCEEDED'; completedAt: number }>();
    f.runtime.startRun
      .mockResolvedValueOnce({
        run: { id: 'hook', status: 'RUNNING', startedAt: 2400, completedAt: null },
        completion: gate.promise,
        cancel: vi.fn(() => true)
      })
      .mockResolvedValueOnce({
        run: { id: 'last', status: 'RUNNING', startedAt: 2600, completedAt: null },
        completion: Promise.resolve({ status: 'SUCCEEDED', completedAt: 2700 }),
        cancel: vi.fn(() => true)
      });
    f.scheduling.publishFact.mockImplementation(() => {
      throw new Error('fact unavailable');
    });
    f.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
    try {
      await vi.waitFor(() => expect(f.scheduling.observeConversation).toHaveBeenCalledOnce());
      expect(f.scheduling.removeConversationQueueItem).not.toHaveBeenCalled();
      expect(f.runtime.startRun).toHaveBeenCalledTimes(2);
      gate.resolve({ status: 'SUCCEEDED', completedAt: 2500 });
      await vi.waitFor(() => expect(f.runtime.startRun).toHaveBeenCalledTimes(3));
      expect(f.scheduling.observeConversation).toHaveBeenCalledTimes(2);
      expect(f.events.map((e) => e.payload)).toContainEqual(
        expect.objectContaining({
          kind: 'notification',
          event: expect.objectContaining({
            runId: 'hook',
            payload: expect.objectContaining({ kind: 'RUN_TERMINAL', outcome: 'SUCCEEDED' })
          })
        })
      );
    } finally {
      gate.resolve({ status: 'SUCCEEDED', completedAt: 2500 });
      await f.service.dispose();
    }
  });
  it.each(['manual', 'webhook'])(
    'pauses on Stop and resumes with a new %s input first',
    async (source) => {
      const temporaryId = randomUUID();
      const current = vi.fn(async (): Promise<Record<string, string>> => ({
        TEST_KEY: 'fixture-only'
      }));
      const f = await watchFixture(undefined, undefined, current);
      const conversationId = await createConversation(f);
      const ops = f.service.operations();
      const target = { __requestUserId: 7, conversationId };
      const tag = serializeComposerTag('mar_references', {
        references: [{ type: 'secret', name: 'TEST_KEY', temporaryId }]
      });
      const send = (prompt: string, hook = false) => {
        const clientMessageId = randomUUID();
        return ops['conversation.runtime.message']!({
          ...target,
          clientMessageId,
          prompt,
          attachmentIds: [],
          __marAgentModel: model,
          __marAgentModels: [model],
          ...(hook
            ? {
                __automation: {
                  executionId: clientMessageId,
                  notifyOnTerminal: false,
                  source: 'webhook'
                }
              }
            : {})
        });
      };
      const read = async () =>
        (
          (await ops['conversation.runtime.get']!({
            ...target,
            __marAgentModels: [model]
          })) as import('@myagentroam/protocol').ConversationRuntimeSnapshot
        ).queue!;
      try {
        await send('active');
        await send('second\n' + tag);
        await send('third\n' + tag);
        await send('remove');
        await ops['conversation.runtime.interrupt']!(target);
        const stopping = await read();
        // A second client can still see Execute before its Stop event arrives.
        await expect(
          ops['conversation.runtime.queue']!({
            ...target,
            command: { action: 'execute', queueItemId: stopping.items[0]!.queueItemId }
          })
        ).rejects.toThrow('CONVERSATION_RUN_ACTIVE');
        const afterRejectedExecution = await read();
        f.completeRun({ status: 'INTERRUPTED', completedAt: 2300 });
        await vi.waitFor(async () =>
          expect(
            (
              (await ops['conversation.runtime.get']!({
                ...target,
                __marAgentModels: [model]
              })) as { run: unknown }
            ).run
          ).toBeNull()
        );
        expect(afterRejectedExecution).toEqual(stopping);
        const queue = await read();
        expect(queue.paused).toBe(true);
        expect(f.runtime.startRun).toHaveBeenCalledOnce();
        const [second, third, remove] = queue.items.map((i) => i.queueItemId);
        const change = (command: object) =>
          ops['conversation.runtime.queue']!({ ...target, command });
        await change({ action: 'edit', queueItemId: third, content: 'edited' });
        await change({
          action: 'reorder',
          expectedVersion: queue.version,
          queueItemIds: [third, second, remove]
        });
        await change({ action: 'delete', queueItemId: remove });
        await expect(async () =>
          change({
            action: 'reorder',
            expectedVersion: queue.version,
            queueItemIds: [second, third]
          })
        ).rejects.toThrow('QUEUE_VERSION_CONFLICT');
        expect((await read()).paused).toBe(true);
        expect((await read()).items[0]).toEqual({ ...queue.items[1], content: 'edited' });
        f.runtime.startRun.mockImplementation(async () => ({
          run: { id: randomUUID(), status: 'RUNNING', startedAt: 2400, completedAt: null },
          completion: Promise.resolve({ status: 'SUCCEEDED' as const, completedAt: 2500 }),
          cancel: vi.fn(() => true)
        }));
        current
          .mockResolvedValueOnce({})
          .mockResolvedValueOnce({ TEST_KEY: 'fixture-only' })
          .mockResolvedValueOnce({});
        await send('new', source === 'webhook');
        await vi.waitFor(() => expect(f.runtime.startRun).toHaveBeenCalledTimes(4));
        expect(f.runtime.startRun.mock.calls[1]![0].prompt).toContain('new');
        expect(f.runtime.startRun.mock.calls.slice(2).map(([input]) => input.prompt)).toEqual([
          'edited',
          'second\n' + tag
        ]);
        expect(current).toHaveBeenCalledWith({ userId: 7, conversationId });
        expect(f.runtime.startRun.mock.calls[0]![0].executionEnvironment).toHaveProperty(
          'TEST_KEY',
          'fixture-only'
        );
        expect(f.runtime.startRun.mock.calls[2]![0].executionEnvironment).toHaveProperty(
          'TEST_KEY',
          'fixture-only'
        );
        expect(f.runtime.startRun.mock.calls[3]![0].executionEnvironment).not.toHaveProperty(
          'TEST_KEY'
        );
      } finally {
        await f.service.dispose();
      }
    }
  );
  it.each(['granted', 'denied', 'older pause'])(
    'respects arrival order when a post-stop webhook permit is delayed (%s)',
    async (scenario) => {
      const granted = scenario !== 'denied';
      const f = await watchFixture();
      const conversationId = await createConversation(f);
      const ops = f.service.operations();
      const target = { conversationId, __requestUserId: 7 };
      const send = (prompt: string, hook = false) => {
        const clientMessageId = randomUUID();
        return ops['conversation.runtime.message']!({
          ...target,
          prompt,
          clientMessageId,
          __marAgentModels: [model],
          __marAgentModel: model,
          ...(hook
            ? {
                __automation: {
                  executionId: clientMessageId,
                  source: 'webhook',
                  notifyOnTerminal: false
                }
              }
            : {})
        });
      };
      const gate = Promise.withResolvers<void>();
      try {
        await send('active');
        await send('old');
        await ops['conversation.runtime.interrupt']!(target);
        f.scheduling.beginConversation.mockImplementationOnce(async () => {
          await gate.promise;
          if (!granted) throw new Error('denied');
          return vi.fn();
        });
        const pending = send('hook', true);
        const result = granted
          ? expect(pending).resolves.toHaveProperty('queueItemId')
          : expect(pending).rejects.toThrow('denied');
        if (scenario === 'older pause') {
          f.completeRun({ status: 'INTERRUPTED', completedAt: 2300 });
          await vi.waitFor(() => expect(f.scheduling.wake).toHaveBeenCalled());
          const next = Promise.withResolvers<{ status: 'INTERRUPTED'; completedAt: number }>();
          f.runtime.startRun.mockImplementationOnce(async () => ({
            run: { id: 'next', status: 'RUNNING', startedAt: 2400, completedAt: null },
            completion: next.promise,
            cancel: vi.fn(() => true)
          }));
          await ops['conversation.runtime.message']!({
            ...target,
            clientMessageId: randomUUID(),
            prompt: 'priority',
            deliveryIntent: 'REPLACE_CURRENT',
            __marAgentModels: [model]
          });
          await ops['conversation.runtime.interrupt']!(target);
          await send('new');
          f.runtime.startRun.mockImplementation(async () => ({
            run: { id: randomUUID(), status: 'RUNNING', startedAt: 2600, completedAt: null },
            completion: Promise.resolve({ status: 'SUCCEEDED' as const, completedAt: 2700 }),
            cancel: vi.fn(() => true)
          }));
          next.resolve({ status: 'INTERRUPTED', completedAt: 2500 });
          try {
            await vi.waitFor(() =>
              expect(f.runtime.startRun.mock.calls[2]?.[0].prompt).toBe('new')
            );
          } finally {
            gate.resolve();
            await result;
          }
          await vi.waitFor(() => expect(f.runtime.startRun).toHaveBeenCalledTimes(5));
          expect(f.runtime.startRun.mock.calls[3]![0].prompt).toBe('old');
          expect(f.runtime.startRun.mock.calls[4]![0].prompt).toContain('hook');
          return;
        }
        await send('new');
        f.runtime.startRun.mockImplementation(async () => ({
          run: { id: randomUUID(), status: 'RUNNING', startedAt: 2400, completedAt: null },
          completion: Promise.resolve({ status: 'SUCCEEDED' as const, completedAt: 2500 }),
          cancel: vi.fn(() => true)
        }));
        f.completeRun({ status: 'INTERRUPTED', completedAt: 2300 });
        await vi.waitFor(() => expect(f.scheduling.wake).toHaveBeenCalled());
        const startsBeforePermit = f.runtime.startRun.mock.calls.length;
        gate.resolve();
        await result;
        expect(startsBeforePermit).toBe(1);
        await vi.waitFor(() => expect(f.runtime.startRun).toHaveBeenCalledTimes(granted ? 4 : 3));
        expect(f.runtime.startRun.mock.calls[1]![0].prompt).toContain(granted ? 'hook' : 'new');
        expect(f.runtime.startRun.mock.calls[2]![0].prompt).toBe('old');
      } finally {
        gate.resolve();
        await f.service.dispose();
      }
    }
  );
  it.each(['manual', 'webhook', 'both', 'failed then accepted'])(
    'keeps the backlog paused until a post-stop input starts (%s)',
    async (source) => {
      const f = await watchFixture();
      const conversationId = await createConversation(f);
      const ops = f.service.operations();
      const target = { conversationId, __requestUserId: 7, __marAgentModels: [model] };
      const send = (prompt: string, hook = false) => {
        const clientMessageId = randomUUID();
        return ops['conversation.runtime.message']!({
          ...target,
          prompt,
          clientMessageId,
          ...(hook
            ? {
                __automation: {
                  executionId: clientMessageId,
                  source: 'webhook',
                  notifyOnTerminal: false
                }
              }
            : {})
        });
      };
      const read = async () =>
        (
          (await ops['conversation.runtime.get']!(
            target
          )) as import('@myagentroam/protocol').ConversationRuntimeSnapshot
        ).queue!;
      const gate = Promise.withResolvers<never>();
      try {
        await send('active');
        await send('old');
        await ops['conversation.runtime.interrupt']!(target);
        if (source !== 'webhook') await send('correction');
        if (source !== 'manual') await send('hook', true);
        const before = await read();
        const allowSecond = Promise.withResolvers<void>();
        f.runtime.startRun.mockImplementationOnce(() => gate.promise);
        if (source === 'failed then accepted')
          f.runtime.startRun.mockImplementationOnce(async () => {
            await allowSecond.promise;
            return {
              run: { id: randomUUID(), status: 'RUNNING', startedAt: 2350, completedAt: null },
              completion: Promise.resolve({ status: 'SUCCEEDED' as const, completedAt: 2390 }),
              cancel: vi.fn(() => true)
            };
          });
        if (source === 'both') f.runtime.startRun.mockRejectedValueOnce(new Error('START_FAILED'));
        f.runtime.startRun.mockImplementation(async () => ({
          run: { id: randomUUID(), status: 'RUNNING', startedAt: 2400, completedAt: null },
          completion: Promise.resolve({ status: 'SUCCEEDED' as const, completedAt: 2500 }),
          cancel: vi.fn(() => true)
        }));
        f.completeRun({ status: 'INTERRUPTED', completedAt: 2300 });
        await vi.waitFor(() => expect(f.runtime.startRun).toHaveBeenCalledTimes(2));
        const during = await read();
        gate.reject(new Error('START_FAILED'));
        if (source === 'failed then accepted') {
          try {
            await vi.waitFor(() => expect(f.runtime.startRun).toHaveBeenCalledTimes(3));
            expect(f.runtime.startRun.mock.calls[2]![0].prompt).toContain('hook');
            expect(await read()).toMatchObject({
              paused: true,
              items: [{ content: 'old' }, { content: 'correction', failed: true }]
            });
          } finally {
            allowSecond.resolve();
          }
          await vi.waitFor(() => expect(f.runtime.startRun).toHaveBeenCalledTimes(4));
          expect(f.runtime.startRun.mock.calls[3]![0].prompt).toBe('old');
          expect(await read()).toMatchObject({
            paused: false,
            items: [{ ...before.items[1], failed: true }]
          });
          return;
        }
        const attempts = source === 'both' ? 2 : 1;
        await vi.waitFor(async () =>
          expect((await read()).version).toBeGreaterThanOrEqual(before.version + 2 * attempts)
        );
        expect(during.paused).toBe(true);
        expect(await read()).toMatchObject({
          paused: true,
          items: [
            { content: 'old' },
            ...(source === 'webhook' ? [] : [{ content: 'correction', failed: true }])
          ]
        });
        expect(f.runtime.startRun).toHaveBeenCalledTimes(1 + attempts);
        await send('resume');
        await vi.waitFor(() =>
          expect(
            f.runtime.startRun.mock.calls.slice(1 + attempts).map(([input]) => input.prompt)
          ).toEqual(['resume', 'old'])
        );
        expect((await read()).paused).toBe(false);
      } finally {
        await f.service.dispose();
      }
    }
  );
  it('accepts an external input during cancellation without racing the stopping Run', async () => {
    const f = await watchFixture();
    const conversationId = await createConversation(f);
    const ops = f.service.operations();
    const target = { conversationId, __requestUserId: 7 };
    const send = (prompt: string) =>
      ops['conversation.runtime.message']!({
        ...target,
        prompt,
        clientMessageId: prompt,
        __marAgentModels: [model],
        __marAgentModel: model
      });
    try {
      await send('active');
      await send('old');
      await ops['conversation.runtime.interrupt']!(target);
      const executionId = randomUUID();
      await ops['conversation.runtime.message']!({
        ...target,
        prompt: 'hook',
        clientMessageId: executionId,
        __marAgentModels: [model],
        __marAgentModel: model,
        __automation: { executionId, source: 'webhook', notifyOnTerminal: false }
      });
      expect(f.runtime.startRun).toHaveBeenCalledOnce();
      expect(
        await ops['conversation.runtime.get']!({ ...target, __marAgentModels: [model] })
      ).toMatchObject({
        queue: { paused: true, items: [{ content: 'old' }, { content: 'hook' }] }
      });
      f.runtime.startRun.mockImplementation(async () => ({
        run: { id: randomUUID(), status: 'RUNNING', startedAt: 2400, completedAt: null },
        completion: Promise.resolve({ status: 'SUCCEEDED' as const, completedAt: 2500 }),
        cancel: vi.fn(() => true)
      }));
      f.completeRun({ status: 'INTERRUPTED', completedAt: 2300 });
      await vi.waitFor(() => expect(f.runtime.startRun).toHaveBeenCalledTimes(3));
      expect(f.runtime.startRun.mock.calls[1]![0].prompt).toContain('hook');
      expect(f.runtime.startRun.mock.calls[2]![0].prompt).toBe('old');
    } finally {
      await f.service.dispose();
    }
  });
  it('retains failed input for explicit execution, advances later messages and bounds admission', async () => {
    const f = await watchFixture();
    const conversationId = await createConversation(f);
    const ops = f.service.operations();
    const target = { conversationId, __requestUserId: 7 };
    const send = (prompt: string) =>
      ops['conversation.runtime.message']!({
        ...target,
        prompt,
        clientMessageId: prompt,
        __marAgentModels: [model],
        __marAgentModel: model
      });
    const change = (command: object) => ops['conversation.runtime.queue']!({ ...target, command });
    try {
      await send('active');
      const { queueItemId } = (await send('retry')) as { queueItemId: string };
      await send('third');
      const extras = (await Promise.all(
        Array.from({ length: 30 }, (_, i) => send('extra-' + i))
      )) as { queueItemId: string }[];
      await expect(send('overflow')).rejects.toThrow('CONVERSATION_QUEUE_FULL');
      await expect(send('retry')).resolves.toMatchObject({ queueItemId });
      for (const item of extras) await change({ action: 'delete', queueItemId: item.queueItemId });
      f.runtime.startRun
        .mockRejectedValueOnce(new Error('START_FAILED'))
        .mockImplementation(async () => ({
          run: { id: randomUUID(), status: 'RUNNING', startedAt: 2400, completedAt: null },
          completion: Promise.resolve({ status: 'SUCCEEDED' as const, completedAt: 2500 }),
          cancel: vi.fn(() => true)
        }));
      f.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
      await vi.waitFor(() => expect(f.runtime.startRun).toHaveBeenCalledTimes(3));
      expect(f.runtime.startRun.mock.calls[2]![0].prompt).toBe('third');
      await vi.waitFor(async () =>
        expect(
          await ops['conversation.runtime.get']!({ ...target, __marAgentModels: [model] })
        ).toMatchObject({
          // A cleared Run can still be settling. IDLE confirms that the next start is admitted.
          conversation: { activity: { status: 'IDLE' } },
          run: null,
          queue: { items: [{ queueItemId, failed: true, content: 'retry' }] }
        })
      );
      await change({ action: 'edit', queueItemId, content: 'fixed' });
      await Promise.all([
        change({ action: 'execute', queueItemId }),
        change({ action: 'execute', queueItemId })
      ]);
      expect(f.runtime.startRun.mock.calls[3]![0].prompt).toBe('fixed');
      expect(f.runtime.startRun).toHaveBeenCalledTimes(4);
    } finally {
      await f.service.dispose();
    }
  });
  it('queues a webhook and normal input once in FIFO order behind an active chat', async () => {
    const f = await watchFixture();
    const conversationId = await createConversation(f);
    const send = f.service.operations()['conversation.runtime.message']!;
    const message = (prompt: string) => ({
      conversationId,
      clientMessageId: randomUUID(),
      prompt,
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });
    await send(message('First'));
    const hook = message('Webhook');
    const input = {
      ...hook,
      __automation: {
        executionId: hook.clientMessageId,
        notifyOnTerminal: false,
        webhookContext: {
          provider: 'github',
          target: { event: 'push', repository: 'owner/project', sha: 'a831bd2' + '0'.repeat(33) }
        },
        source: 'webhook'
      }
    };
    const [receipt, duplicate, last] = await Promise.all([
      send(input),
      send(input),
      send(message('Last'))
    ]);
    expect(receipt).toMatchObject({ queueItemId: expect.any(String) });
    expect(duplicate).toEqual(receipt);
    expect(last).toHaveProperty('queueItemId');
    const snapshot = (await f.service.operations()['conversation.runtime.get']!({
      conversationId,
      __requestUserId: 7,
      __marAgentModels: [model]
    })) as import('@myagentroam/protocol').ConversationRuntimeSnapshot;
    expect(snapshot.queue?.items.map(({ source }) => source)).toEqual([
      { kind: 'webhook', provider: 'github', sha: 'a831bd2' },
      { kind: 'user' }
    ]);
    expect(snapshot.queue?.items[0]?.createdAt).toEqual(expect.any(Number));
    expect(f.runtime.startRun).toHaveBeenCalledOnce();
    expect(f.scheduling.beginConversation).toHaveBeenCalledOnce();
    let i = 1;
    f.runtime.startRun.mockImplementation(async () => ({
      run: { id: 'queued-' + ++i, status: 'RUNNING', startedAt: 2400, completedAt: null },
      completion: Promise.resolve({ status: 'SUCCEEDED' as const, completedAt: 2500 }),
      cancel: vi.fn(() => true)
    }));
    f.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
    await vi.waitFor(() => expect(f.runtime.startRun).toHaveBeenCalledTimes(3));
    expect(f.runtime.startRun.mock.calls[1]![0].prompt).toContain('Webhook');
    expect(f.runtime.startRun.mock.calls[2]![0].prompt).toBe('Last');
    expect(f.scheduling.beginConversation).toHaveBeenCalledOnce();
    await f.service.dispose();
  });
  it.each(['timed', 'webhook'])(
    'runs one %s input without steering, recursive tools or duplicate notifications',
    async (source) => {
      const f = await watchFixture();
      try {
        const conversationId = await createConversation(f);
        const send = f.service.operations()['conversation.runtime.message']!;
        const message = (id: string) => ({
          conversationId,
          clientMessageId: id,
          prompt: 'News',
          attachmentIds: [],
          __requestUserId: 7,
          __marAgentModel: model,
          __marAgentModels: [model],
          __automation: {
            executionId: id,
            notifyOnTerminal: false,
            source,
            ...(source === 'webhook' ? { webhookContext: { provider: 'gitlab' } } : {})
          }
        });
        const id = randomUUID();
        await send(message(id));
        await send(message(id));
        if (source === 'timed')
          await expect(send(message(randomUUID()))).rejects.toThrow('CONVERSATION_RUN_ACTIVE');
        expect(f.scheduling.beginConversation).toHaveBeenCalledTimes(1);
        expect(f.runtime.startRun).toHaveBeenCalledTimes(1);
        expect(f.runtime.startRun.mock.calls[0]?.[0].reserveExecution).toBe(
          await f.scheduling.beginConversation.mock.results[0]!.value
        );
        expect(f.runtime.startRun.mock.calls[0]?.[0]).toMatchObject({
          prompt: expect.stringContaining('mar_automation'),
          userPrompt: expect.stringContaining('mar_automation')
        });
        expect(f.runtime.startRun.mock.calls[0]?.[0].prompt.includes('Provider: GitLab')).toBe(
          source === 'webhook'
        );
        expect(f.runtime.startRun.mock.calls[0]?.[0]).not.toHaveProperty('automationTool');
        f.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
        await vi.waitFor(() => expect(f.scheduling.wake).toHaveBeenCalledOnce());
        expect(f.scheduling.observeConversation).toHaveBeenCalledTimes(2);
        expect(f.events.some((e) => (e.payload as { kind: string }).kind === 'notification')).toBe(
          false
        );
      } finally {
        await f.service.dispose();
      }
    }
  );
  it('loads history outside the owner probe but leaves files to directory pages', async () => {
    const f = await watchFixture();
    try {
      const conversationId = await createConversation(f);
      const get = f.service.operations()['conversation.runtime.get']!;
      const read = (probe: boolean, userId = 7) =>
        get({
          ...projectPreparedExecution(
            'conversation.runtime.get',
            { conversationId, __conversationOwnerProbe: true },
            {
              model: { catalog: [] },
              ...(probe ? { dispatchHints: { conversationOwnerProbe: true } } : {})
            },
            undefined
          ),
          __requestUserId: userId
        });
      f.runtime.history.mockClear();
      const files = vi.spyOn(f.store, 'filePage');
      await expect(read(true, 8)).rejects.toThrow();
      await expect(read(true)).resolves.toMatchObject({
        conversation: { id: conversationId },
        turns: [],
        files: [],
        historyNextCursor: null
      });
      expect(f.runtime.history).not.toHaveBeenCalled();
      expect(files).not.toHaveBeenCalled();
      await read(false);
      expect(f.runtime.history).toHaveBeenCalledOnce();
      expect(files).not.toHaveBeenCalled();
    } finally {
      await f.service.dispose();
      f.database.close();
    }
  });
  it('uses the shared ordinary sequence without redispatching hosted Watch events', async () => {
    const f = await watchFixture();
    try {
      const conversationId = await createConversation(f);
      await f.service.operations()['conversation.runtime.watch']!({
        conversationId,
        mode: 'initial',
        workbenchConnectionId: 'shared-sequence-connection',
        watchId: 'shared-sequence-watch',
        __workspaceWatchSessionHash: 'session-hash',
        __requestUserId: 7,
        __marAgentModels: [model]
      });
      await vi.waitFor(() => expect(f.frames).toHaveLength(1));
      expect(f.runtime.history).toHaveBeenLastCalledWith(
        expect.objectContaining({ conversationId, limit: 6 })
      );
      const sequence = f.workbench.snapshotSequence();
      f.workbench.dispatch('session', { sessionId: 'ordinary-session' });
      expect(f.ordinaryDelivery).toHaveBeenCalledExactlyOnceWith('ordinary-session', {
        sequence: sequence + 1,
        category: 'session',
        payload: { sessionId: 'ordinary-session' }
      });
      f.service.publishRuntimeEvent(conversationId, {
        kind: 'DELTA',
        executionId: 'shared-execution',
        sequence: 1,
        createdAt: 123,
        payload: { text: 'hosted-only' }
      });
      expect(f.frames).toHaveLength(2);
      expect(f.frames[1]).toMatchObject({
        type: 'watch.conversation.event',
        watchId: 'shared-sequence-watch',
        workbenchConnectionId: 'shared-sequence-connection',
        event: {
          sequence: sequence + 2,
          category: 'conversation',
          payload: { conversationId }
        }
      });
      expect(f.workbench.snapshotSequence()).toBe(sequence + 2);
      expect(f.ordinaryDelivery).toHaveBeenCalledOnce();
      expect(f.events).toEqual([]);
    } finally {
      await f.service.dispose();
    }
  });
  it('rejects an old renewal without releasing the replacement lease', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    const watch = fixture.service.operations()['conversation.runtime.watch']!;
    const input = {
      conversationId,
      workbenchConnectionId: 'replacement-connection',
      __workspaceWatchSessionHash: 'session-hash',
      __requestUserId: 7,
      __marAgentModels: [model]
    };
    try {
      await watch({ ...input, mode: 'initial', watchId: 'old-watch' });
      await watch({ ...input, mode: 'initial', watchId: 'new-watch' });
      await expect(watch({ ...input, mode: 'renew', watchId: 'old-watch' })).rejects.toThrow(
        'SESSION_WATCH_NOT_FOUND'
      );
      await expect(watch({ ...input, mode: 'renew', watchId: 'new-watch' })).resolves.toMatchObject(
        { watchId: 'new-watch' }
      );
      await vi.waitFor(() =>
        expect(fixture.frames).toContainEqual(
          expect.objectContaining({
            type: 'watch.conversation.snapshot',
            watchId: 'new-watch'
          })
        )
      );
      fixture.service.publishRuntimeEvent(conversationId, {
        kind: 'DELTA',
        executionId: 'lease-execution',
        sequence: 1,
        createdAt: Date.now(),
        payload: { text: 'still live' }
      });
      expect(fixture.frames.at(-1)).toMatchObject({
        type: 'watch.conversation.event',
        watchId: 'new-watch'
      });
    } finally {
      await fixture.service.dispose();
    }
  });
  it('publishes exactly one hosted completion notification even when directory bookkeeping fails', async () => {
    const f = await watchFixture();
    try {
      const conversationId = await createConversation(f);
      await f.service.operations()['conversation.runtime.message']!({
        conversationId,
        clientMessageId: 'notify',
        prompt: 'Finish',
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModel: model,
        __marAgentModels: [model]
      });
      vi.spyOn(f.store, 'advanceLastActivity').mockRejectedValueOnce(
        new Error('directory unavailable')
      );
      f.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
      await vi.waitFor(() =>
        expect(
          f.events
            .map((e) => e.payload)
            .filter((p) => (p as { kind: string }).kind === 'notification')
        ).toEqual([
          {
            kind: 'notification',
            event: expect.objectContaining({
              payload: expect.objectContaining({
                targetType: 'CONVERSATION',
                conversationId,
                outcome: 'SUCCEEDED'
              })
            })
          }
        ])
      );
    } finally {
      await f.service.dispose();
    }
  });
  it('clears the Run for a Watch that joins during settlement bookkeeping', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    const operations = fixture.service.operations();
    const gate = Promise.withResolvers<void>();
    try {
      await operations['conversation.runtime.message']!({
        conversationId,
        clientMessageId: 'late-watch',
        prompt: 'Finish before subscribing',
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModel: model,
        __marAgentModels: [model]
      });
      const advance = fixture.store.advanceLastActivity.bind(fixture.store);
      const pending = vi
        .spyOn(fixture.store, 'advanceLastActivity')
        .mockImplementation(async (...args) => {
          await gate.promise;
          return advance(...args);
        });
      fixture.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
      await vi.waitFor(() => expect(pending).toHaveBeenCalledOnce());
      await operations['conversation.runtime.watch']!({
        conversationId,
        mode: 'initial',
        workbenchConnectionId: 'late-connection',
        watchId: 'late-watch',
        __workspaceWatchSessionHash: 'session-hash',
        __requestUserId: 7,
        __marAgentModels: [model]
      });
      await vi.waitFor(() => expect(fixture.frames).toHaveLength(1));
      gate.resolve();
      await vi.waitFor(() =>
        expect(fixture.frames.at(-1)).toMatchObject({
          type: 'watch.conversation.snapshot',
          payload: { run: null, conversation: { activity: { status: 'IDLE' } } }
        })
      );
    } finally {
      gate.resolve();
      await fixture.service.dispose();
    }
  });
  it('invalidates files before the terminal run and snapshot without reading any directory', async () => {
    const fixture = await watchFixture();
    const pages = vi.spyOn(fixture.store, 'filePage');
    const conversationId = await createConversation(fixture);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reconcile = fixture.store.invalidateFilePages.bind(fixture.store);
    const scan = vi
      .spyOn(fixture.store, 'invalidateFilePages')
      .mockImplementation(async (...args) => {
        await gate;
        return reconcile(...args);
      });
    try {
      await fixture.service.operations()['conversation.runtime.watch']!({
        conversationId,
        mode: 'initial',
        workbenchConnectionId: 'settlement-connection',
        watchId: 'settlement-watch',
        __workspaceWatchSessionHash: 'session-hash',
        __requestUserId: 7,
        __marAgentModels: [model]
      });
      await vi.waitFor(() => expect(fixture.frames).toHaveLength(1));
      await fixture.service.operations()['conversation.runtime.message']!({
        conversationId,
        clientMessageId: 'settlement-message',
        prompt: 'Generate a file',
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModel: model,
        __marAgentModels: [model]
      });
      fixture.frames.length = 0;
      fixture.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
      await vi.waitFor(() => expect(scan).toHaveBeenCalledOnce());
      expect(fixture.frames).toEqual([]);
      expect(fixture.service.prepareForDisable()).toBeUndefined();
      release();
      await vi.waitFor(() =>
        expect(fixture.frames).toContainEqual(
          expect.objectContaining({ type: 'watch.conversation.snapshot' })
        )
      );
      const payloads = fixture.frames
        .filter((frame) => frame.type === 'watch.conversation.event')
        .map((frame) => (frame.event as WorkbenchEvent).payload as { kind: string });
      expect(payloads.slice(0, 2).map((payload) => payload.kind)).toEqual(['files', 'run']);
      expect(pages).not.toHaveBeenCalled();
      expect(
        fixture.frames.findIndex((frame) => frame.type === 'watch.conversation.snapshot')
      ).toBeGreaterThan(1);
      const terminal = fixture.frames[1]!.event as WorkbenchEvent;
      const refreshed = fixture.frames.find(
        (frame) => frame.type === 'watch.conversation.snapshot'
      );
      expect(
        (refreshed?.payload as { snapshotSequence: number }).snapshotSequence
      ).toBeGreaterThanOrEqual(terminal.sequence);
    } finally {
      release();
      await fixture.service.dispose();
    }
  });
});
