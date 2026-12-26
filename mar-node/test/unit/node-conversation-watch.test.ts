import { runtimeModelDefaults } from './support/runtime-model-defaults.js';
import { WorkbenchOperatorControl } from '../../src/service/workbench-operator.js';
import { ConversationTemplates } from '../../src/hosting/conversation-templates.js';
import * as bundledCommands from '../../src/bundled-commands.js';
import { serializeComposerTag } from '@myagentroam/protocol';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ConversationWatch } from '../../src/hosting/conversation-watch.js';
import { createTestSessionWatch } from './support/conversation-watch.js';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ConversationTemplateDraft,
  MarAgentRuntimeModelConfiguration,
  WorkbenchEvent
} from '../../../packages/protocol/src/index.js';
import { AutomationExecutionAdmission } from '../../src/application/automation-execution-admission.js';
import { NodeDatabase, type NodeAgentSession } from '../../src/database.js';
import { intelligentUiReplyGuidance } from '../../src/runner/intelligent-ui.js';
import { SessionWatchSlotCoordinator } from '../../src/service/session-watch-slot-coordinator.js';
import {
  ConversationNodeService,
  type ConversationRuntime
} from '../../src/hosting/conversation-node-service.js';
import { ConversationStore } from '../../src/hosting/conversation-store.js';
import { WorkbenchEventService } from '../../src/service/workbench-event-service.js';
import { projectPreparedExecution } from '../../src/service/node-prepared-execution.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map(async (path) => {
      await makeWritable(path).catch(() => undefined);
      await rm(path, { recursive: true, force: true });
    })
  );
});

describe('Node hosted conversation watch', () => {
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
          .mountedCommands?.find(({ command }) => command.name === 'marpa');
        if (workWake)
          expect(f.runtime.startRun.mock.calls[0]?.[0]).toMatchObject({
            marpa: true,
            automationTool: expect.any(Function)
          });
        if (mode === 'ordinary') expect(profile).toBeUndefined();
        else {
          const call = (args: string[]) =>
            promisify(execFile)(profile!.command.source, args, {
              cwd: profile!.mount.source,
              env: { ...process.env, MARPA_SOCKET: 'relay.sock' }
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

  it('prunes hosted history after successful Run bookkeeping and before the refreshed snapshot', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    const idle = expect.objectContaining({
      payload: expect.objectContaining({
        kind: 'activity',
        activity: expect.objectContaining({ status: 'IDLE' })
      })
    });
    const order: string[] = [];
    const finishRunMessages = fixture.store.finishRunMessages.bind(fixture.store);
    vi.spyOn(fixture.store, 'finishRunMessages').mockImplementation((...args) => {
      order.push('finish');
      finishRunMessages(...args);
    });
    fixture.runtime.pruneSessionHistory.mockImplementation(async () => {
      fixture.runtime.history.mockResolvedValue({ turns: [], nextCursor: null, pruned: true });
      order.push('prune');
      expect(fixture.events).not.toContainEqual(idle);
      fixture.frames.push({ type: 'history-pruned' });
      return {
        pruned: true,
        previousBytes: 24 * 1024 * 1024,
        retainedBytes: 10 * 1024 * 1024,
        removedResourceCount: 1
      };
    });
    try {
      await fixture.service.operations()['conversation.runtime.watch']!({
        conversationId,
        mode: 'initial',
        workbenchConnectionId: 'prune-order-connection',
        watchId: 'prune-order-watch',
        __workspaceWatchSessionHash: 'session-hash',
        __requestUserId: 7,
        __marAgentModels: [model]
      });
      await vi.waitFor(() => expect(fixture.frames).toHaveLength(1));
      await fixture.service.operations()['conversation.runtime.message']!({
        conversationId,
        clientMessageId: 'prune-order-message',
        prompt: 'Complete then prune history.',
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModel: model,
        __marAgentModels: [model]
      });
      fixture.frames.length = 0;
      fixture.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
      await vi.waitFor(() =>
        expect(fixture.frames.some((frame) => frame.type === 'watch.conversation.snapshot')).toBe(
          true
        )
      );

      expect(order).toEqual(['finish', 'prune']);
      expect(fixture.events).toContainEqual(idle);
      expect(fixture.frames.at(-1)).toMatchObject({
        payload: { pruned: true, historyVersion: expect.stringMatching(/:1$/) }
      });
      expect(fixture.runtime.pruneSessionHistory).toHaveBeenCalledExactlyOnceWith({
        homeDirectory: fixture.store.pathsForConversation(7, conversationId).homeDirectory,
        sessionId: 'session-hosted-1'
      });
      expect(fixture.frames.findIndex((frame) => frame.type === 'history-pruned')).toBeLessThan(
        fixture.frames.findIndex((frame) => frame.type === 'watch.conversation.snapshot')
      );
    } finally {
      await fixture.service.dispose();
      fixture.database.close();
    }
  });

  it('protects prior memory when the next Run has no prepared snapshot', async () => {
    const f = await watchFixture();
    try {
      const conversationId = await createConversation(f);
      f.store.reportMemory(f.store.requireConversation(7, conversationId), {
        progressId: '38ac8b64-8a72-474e-95f3-de1e65d94629',
        recallId: 'e14557be-5891-4303-87ae-f23874631cfa',
        clientMessageId: 'previous'
      });
      await f.service.operations()['conversation.runtime.message']!({
        conversationId,
        clientMessageId: 'without-snapshot',
        prompt: 'Continue',
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModels: [model]
      });
      f.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
      await f.service.dispose();
      expect(f.store.memoryVersion(conversationId)).toBe(1);
      expect(f.runtime.pruneSessionHistory).not.toHaveBeenCalled();
    } finally {
      f.database.close();
    }
  });

  it('does not prune hosted history when Run bookkeeping fails', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    const advance = vi
      .spyOn(fixture.store, 'advanceLastActivity')
      .mockRejectedValueOnce(new Error('bookkeeping unavailable'));
    try {
      await fixture.service.operations()['conversation.runtime.message']!({
        conversationId,
        clientMessageId: 'prune-failed-settlement-message',
        prompt: 'Preserve history when bookkeeping fails.',
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModel: model,
        __marAgentModels: [model]
      });
      fixture.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
      await fixture.service.dispose();
      expect(advance).toHaveBeenCalledOnce();
      expect(fixture.runtime.pruneSessionHistory).not.toHaveBeenCalled();
    } finally {
      await fixture.service.dispose();
      fixture.database.close();
    }
  });

  it('logs a bounded diagnostic and still settles when SDK pruning fails', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    fixture.runtime.pruneSessionHistory.mockRejectedValue(new Error('private SDK details'));
    try {
      await fixture.service.operations()['conversation.runtime.message']!({
        conversationId,
        clientMessageId: 'prune-error-message',
        prompt: 'Complete even if history maintenance fails.',
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModel: model,
        __marAgentModels: [model]
      });
      fixture.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
      await fixture.service.dispose();

      expect(fixture.runtime.pruneSessionHistory).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        'HOSTED_CONVERSATION_HISTORY_PRUNE_FAILED',
        'HOSTED_CONVERSATION_HISTORY_PRUNE_FAILED'
      );
    } finally {
      warn.mockRestore();
      await fixture.service.dispose();
      fixture.database.close();
    }
  });

  it.each([
    [undefined, 3, undefined],
    [3, undefined, undefined],
    [3, 5, undefined],
    [3, 3, undefined],
    [3, 3, { kind: 'review', messageId: 'original' }]
  ] as const)(
    'keeps native steering inside the same assistant binding (%s to %s)',
    async (before, after, workWake) => {
      const f = await watchFixture();
      const completion = Promise.withResolvers<{ status: 'SUCCEEDED'; completedAt: number }>();
      try {
        const conversationId = await createConversation(f);
        const steer = vi.fn(async () => ({ status: 'handled' as const }));
        const cancel = vi.fn(() => false);
        f.runtime.startRun.mockImplementationOnce(async () => ({
          run: { id: 'native-run', status: 'RUNNING', startedAt: 2000, completedAt: null },
          completion: completion.promise,
          steer,
          cancel
        }));
        const send = f.service.operations()['conversation.runtime.message']!;
        const request = {
          conversationId,
          __requestUserId: 7,
          __marAgentModels: [model],
          attachmentIds: [],
          prompt: 'Guidance'
        };
        await send({
          ...request,
          clientMessageId: 'first',
          __personalAgentRevision: before,
          __workWake: workWake
        });
        const next = send({
          ...request,
          clientMessageId: 'second',
          __personalAgentRevision: after,
          deliveryIntent: 'REPLACE_CURRENT'
        });
        if (before === after) {
          await expect(next).resolves.toMatchObject({ run: { id: 'native-run' } });
          expect(steer).toHaveBeenCalledOnce();
        } else {
          await expect(next).rejects.toThrow('CONVERSATION_RUN_ACTIVE');
          expect(steer).not.toHaveBeenCalled();
          expect(f.store.findMessage(7, conversationId, 'second')).toBeUndefined();
        }
        expect(cancel).not.toHaveBeenCalled();
        expect(f.runtime.startRun).toHaveBeenCalledOnce();
      } finally {
        completion.resolve({ status: 'SUCCEEDED', completedAt: 2300 });
        await f.service.dispose();
        f.database.close();
      }
    }
  );
  it.each([undefined, 0, 2])(
    'keeps steering on one Run and protects outstanding memory at revision %s',
    async (consumed) => {
      const f = await watchFixture();
      try {
        const id = await createConversation(f);
        const completion = Promise.withResolvers<{ status: 'SUCCEEDED'; completedAt: number }>();
        const admission = Promise.withResolvers<import('@myagentroam/agent').SteerResult>();
        const cancel = vi.fn(() => true),
          steer = vi.fn(() => admission.promise);
        f.runtime.startRun.mockImplementationOnce(async () => ({
          run: { id: 'native-run', status: 'RUNNING', startedAt: 2000, completedAt: null },
          completion: completion.promise,
          cancel,
          steer
        }));
        const report = vi.spyOn(f.store, 'reportMemory');
        const send = (clientMessageId: string, deliveryIntent?: 'REPLACE_CURRENT') =>
          f.service.operations()['conversation.runtime.message']!({
            conversationId: id,
            clientMessageId,
            prompt: clientMessageId,
            attachmentIds: [],
            ...(deliveryIntent ? { deliveryIntent } : {}),
            __consumedMemoryVersion: consumed,
            __memory: {
              summary: '',
              progressId: '38ac8b64-8a72-474e-95f3-de1e65d94629',
              recallId: 'e14557be-5891-4303-87ae-f23874631cfa'
            },
            __requestUserId: 7,
            __marAgentModels: [model]
          });
        await send('original');
        const pending = send('guidance', 'REPLACE_CURRENT');
        await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce());
        expect(send('guidance', 'REPLACE_CURRENT')).toBe(pending);
        expect(f.runtime.startRun).toHaveBeenCalledOnce();
        expect(cancel).not.toHaveBeenCalled();
        completion.resolve({ status: 'SUCCEEDED', completedAt: 2200 });
        admission.resolve({
          status: 'accepted',
          entry: {
            kind: 'user',
            recordId: 'received',
            sequence: 3,
            timestamp: new Date(2100).toISOString(),
            sessionId: id,
            executionId: 'native-run',
            turnId: 'native-turn',
            text: 'guidance',
            clientMessageId: 'guidance'
          }
        });
        expect(await pending).toMatchObject({ run: { id: 'native-run' } });
        await vi.waitFor(() =>
          expect(f.store.findMessage(7, id, 'guidance')).toMatchObject({
            runId: 'native-run',
            status: 'SUCCEEDED'
          })
        );
        await vi.waitFor(() =>
          expect(report.mock.calls.map(([, event]) => event.clientMessageId)).toEqual([
            'original',
            'guidance'
          ])
        );
        if (consumed === 0)
          expect(f.runtime.pruneSessionHistory).toHaveBeenCalledWith(
            expect.objectContaining({ requiredClientMessageId: 'original' })
          );
        else expect(f.runtime.pruneSessionHistory).not.toHaveBeenCalled();
        expect(f.store.findMessage(7, id, 'original')).toMatchObject({
          runId: 'native-run',
          status: 'SUCCEEDED'
        });
        expect(f.runtime.startRun).toHaveBeenCalledOnce();
        expect(cancel).not.toHaveBeenCalled();
      } finally {
        f.service.dispose();
        f.database.close();
      }
    }
  );
  it.each(['before', 'during', 'queued'])(
    'blocks steer or restart after Stop (%s)',
    async (scenario) => {
      const steerSent = scenario !== 'before';
      const f = await watchFixture();
      const completion = Promise.withResolvers<{ status: 'INTERRUPTED'; completedAt: number }>();
      const admission = Promise.withResolvers<import('@myagentroam/agent').SteerResult>();
      try {
        const conversationId = await createConversation(f);
        const cancel = vi.fn(() => true);
        const steer = vi.fn(() => admission.promise);
        f.runtime.startRun
          .mockImplementationOnce(async () => ({
            run: { id: 'starting-run', status: 'RUNNING', startedAt: 2000, completedAt: null },
            completion: completion.promise,
            cancel,
            steer
          }))
          .mockImplementationOnce(async () => ({
            run: { id: 'restarted-run', status: 'RUNNING', startedAt: 2300, completedAt: null },
            completion: Promise.resolve({ status: 'SUCCEEDED', completedAt: 2400 }),
            cancel: vi.fn(() => false)
          }));
        const operations = f.service.operations();
        const request = { conversationId, __requestUserId: 7, __marAgentModels: [model] };
        await operations['conversation.runtime.message']!({
          ...request,
          clientMessageId: 'original',
          prompt: 'Original message',
          attachmentIds: []
        });
        const stop = () => operations['conversation.runtime.interrupt']!(request);
        if (!steerSent) expect(await stop()).toEqual({ interrupted: true });
        const guidance = {
          ...request,
          clientMessageId: 'guidance',
          prompt: 'Guidance',
          attachmentIds: []
        };
        const queued =
          scenario === 'queued'
            ? ((await operations['conversation.runtime.message']!(guidance)) as {
                queueItemId: string;
              })
            : undefined;
        const pending = Promise.resolve(
          queued
            ? operations['conversation.runtime.queue']!({
                ...request,
                command: { action: 'execute', queueItemId: queued.queueItemId }
              })
            : operations['conversation.runtime.message']!({
                ...guidance,
                deliveryIntent: 'REPLACE_CURRENT'
              })
        ).then(
          () => ({ status: 'sent' }),
          (error: Error) => ({ status: 'rejected', code: error.message })
        );
        if (steerSent) {
          await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce());
          expect(await stop()).toEqual({ interrupted: true });
        }
        admission.resolve({ status: 'notAccepted' });
        expect(await pending).toEqual({
          status: 'rejected',
          code: 'CONVERSATION_RUN_ACTIVE'
        });
        expect(steer).toHaveBeenCalledTimes(steerSent ? 1 : 0);
        if (queued) {
          const snapshot = (await operations['conversation.runtime.get']!(
            request
          )) as import('@myagentroam/protocol').ConversationRuntimeSnapshot;
          expect(snapshot.queue?.paused).toBe(true);
          expect(snapshot.queue?.items).toEqual([
            {
              queueItemId: queued.queueItemId,
              content: 'Guidance',
              source: { kind: 'user' },
              createdAt: expect.any(Number)
            }
          ]);
        }
        completion.resolve({ status: 'INTERRUPTED', completedAt: 2200 });
        expect(cancel).toHaveBeenCalledOnce();
        expect(f.runtime.startRun).toHaveBeenCalledOnce();
        expect(f.store.findMessage(7, conversationId, 'guidance')).toBeUndefined();
      } finally {
        admission.resolve({ status: 'notAccepted' });
        completion.resolve({ status: 'INTERRUPTED', completedAt: 2200 });
        await f.service.dispose();
        f.database.close();
      }
    }
  );
  it.runIf(process.platform === 'linux')(
    'keeps the native handle cancellable and retires hosted Git after interruption',
    async () => {
      const f = await watchFixture();
      const done = Promise.withResolvers<{ status: 'INTERRUPTED'; completedAt: number }>();
      class Handle {
        readonly run = {
          id: 'native',
          status: 'RUNNING' as const,
          startedAt: 2000,
          completedAt: null
        };
        readonly completion = done.promise;
        cancel() {
          done.resolve({ status: 'INTERRUPTED', completedAt: 2300 });
          return true;
        }
      }
      try {
        const conversationId = await createConversation(f);
        const temporary = f.store.pathsForConversation(7, conversationId).temporaryRootDirectory;
        // The directory stays bound for the sandbox lifetime, but no Run files or broker survive.
        const gitMount = join(temporary, 'git');
        f.runtime.startRun.mockResolvedValueOnce(new Handle());
        await f.service.operations()['conversation.runtime.message']!({
          conversationId,
          clientMessageId: 'git-message',
          prompt: 'hello',
          attachmentIds: [],
          __requestUserId: 7,
          __marAgentModels: [model],
          __hostedProcess: {
            gitConfiguration: {
              credentials: [
                {
                  id: 'fixture',
                  name: 'fixture',
                  protocol: 'HTTPS',
                  host: 'git.example.test',
                  port: 443,
                  pathPrefix: 'team/demo',
                  username: 'fixture',
                  commitName: '',
                  commitEmail: '',
                  secret: 'test-only'
                }
              ]
            }
          }
        });
        expect((await lstat(join(gitMount, 'broker.sock'))).isSocket()).toBe(true);
        const interrupted = await f.service.operations()['conversation.runtime.interrupt']!({
          conversationId,
          __requestUserId: 7
        });
        expect(interrupted).toEqual({ interrupted: true });
        await vi.waitFor(() =>
          expect(f.store.findMessage(7, conversationId, 'git-message')?.status).toBe('INTERRUPTED')
        );
        expect(await readdir(gitMount)).toEqual([]);
      } finally {
        done.resolve({ status: 'INTERRUPTED', completedAt: 2300 });
        await f.service.dispose();
        f.database.close();
      }
    }
  );

  it('releases the admission after a runtime start failure so a later message can start', async () => {
    const f = await watchFixture();
    try {
      const conversationId = await createConversation(f);
      f.runtime.startRun.mockRejectedValueOnce(new Error('START_FAILED'));
      const send = (clientMessageId: string) =>
        f.service.operations()['conversation.runtime.message']!({
          conversationId,
          clientMessageId,
          prompt: 'hello',
          attachmentIds: [],
          __requestUserId: 7,
          __marAgentModels: [model]
        });
      await expect(send('failed')).rejects.toThrow('START_FAILED');
      expect(f.store.findMessage(7, conversationId, 'failed')).toBeUndefined();
      await expect(send('retry')).resolves.toMatchObject({ run: { status: 'RUNNING' } });
      f.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
    } finally {
      await f.service.dispose();
      f.database.close();
    }
  });

  it.each(['interrupt', 'shutdown'] as const)(
    'distinguishes user stops from %s on the settled recent task',
    async (reason) => {
      const f = await watchFixture();
      try {
        const conversationId = await createConversation(f);
        const cancelled = Promise.withResolvers<void>();
        f.runtime.startRun.mockImplementationOnce(async () => ({
          run: { id: 'run', status: 'RUNNING', startedAt: 2000, completedAt: null },
          completion: cancelled.promise.then(() => ({
            status: 'INTERRUPTED' as const,
            completedAt: 2300
          })),
          cancel: () => {
            cancelled.resolve();
            return true;
          }
        }));
        await f.service.operations()['conversation.runtime.message']!({
          conversationId,
          clientMessageId: 'test',
          prompt: 'Hello',
          attachmentIds: [],
          __requestUserId: 7,
          __marAgentModels: [model]
        });
        if (reason === 'interrupt')
          await f.service.operations()['conversation.runtime.interrupt']!({
            conversationId,
            __requestUserId: 7
          });
        await f.service.dispose();
        expect(f.recentRuns.projectConversation).toHaveBeenLastCalledWith(
          expect.objectContaining({ status: 'INTERRUPTED', userStop: reason === 'interrupt' })
        );
      } finally {
        await f.service.dispose();
      }
    }
  );

  it.each(['interrupt', 'shutdown', 'late handoff', 'delete'] as const)(
    'cancels a Hosted Run during startup on %s',
    async (mode) => {
      const f = await watchFixture();
      const entered = Promise.withResolvers<void>();
      const cleanup = Promise.withResolvers<void>();
      const abandoned = new AbortController();
      const cancel = vi.fn(() => true);
      try {
        const conversationId = await createConversation(f);
        const createMessage = vi.spyOn(f.store, 'createMessage');
        f.runtime.startRun.mockImplementationOnce(async (input) => {
          const signal = input.signal
            ? AbortSignal.any([input.signal, abandoned.signal])
            : abandoned.signal;
          entered.resolve();
          if (!signal.aborted)
            await new Promise<void>((resolve) =>
              signal.addEventListener('abort', () => resolve(), { once: true })
            );
          cleanup.resolve();
          if (mode === 'late handoff' && !abandoned.signal.aborted)
            return {
              run: { id: 'late-run', status: 'RUNNING', startedAt: 2_000, completedAt: null },
              completion: Promise.resolve({ status: 'INTERRUPTED', completedAt: 2300 }),
              cancel
            };
          signal.throwIfAborted();
          throw new Error('UNREACHABLE');
        });
        const send = async (clientMessageId: string) =>
          f.service.operations()['conversation.runtime.message']!({
            conversationId,
            clientMessageId,
            prompt: 'hello',
            attachmentIds: [],
            __requestUserId: 7,
            __marAgentModels: [model]
          });
        const sent = send('cancelled').catch((error: unknown) => error);
        await entered.promise;
        if (mode === 'delete') {
          await expect(
            f.service.operations()['conversation.runtime.delete']!({
              conversationId,
              __requestUserId: 7
            })
          ).resolves.toEqual({ deletedConversationId: conversationId });
        } else if (mode !== 'shutdown') {
          const interrupt = () =>
            f.service.operations()['conversation.runtime.interrupt']!({
              conversationId,
              __requestUserId: 7
            });
          expect(await interrupt()).toEqual({ interrupted: true });
          expect(await interrupt()).toEqual({ interrupted: false });
        } else {
          void f.service.dispose();
        }
        if (mode === 'late handoff') {
          await expect(sent).resolves.toMatchObject({ run: { id: 'late-run' } });
          expect(cancel).toHaveBeenCalledExactlyOnceWith('interrupt');
          await vi.waitFor(() =>
            expect(f.store.findMessage(7, conversationId, 'cancelled')?.status).toBe('INTERRUPTED')
          );
          expect(f.events.map((event) => event.payload)).not.toContainEqual(
            expect.objectContaining({ kind: 'notification' })
          );
          return;
        }
        await expect(sent).resolves.toMatchObject({ code: 'CONVERSATION_START_CANCELLED' });
        await cleanup.promise;
        expect(createMessage).not.toHaveBeenCalled();
        expect(f.events.map((event) => event.payload)).not.toContainEqual(
          expect.objectContaining({ kind: 'notification' })
        );
        if (mode === 'interrupt') {
          await expect(send('retry')).resolves.toMatchObject({ run: { status: 'RUNNING' } });
          f.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
        }
      } finally {
        abandoned.abort();
        f.completeRun({ status: 'INTERRUPTED', completedAt: 2300 });
        await f.service.dispose();
        f.database.close();
      }
    }
  );

  it('does not start a Hosted Runtime when deletion acquires the lock during preparation', async () => {
    const f = await watchFixture();
    const preparing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    try {
      const conversationId = await createConversation(f);
      const prepare = f.store.prepareScratch.bind(f.store);
      vi.spyOn(f.store, 'prepareScratch').mockImplementationOnce(async (...args) => {
        const directory = await prepare(...args);
        preparing.resolve();
        await resume.promise;
        return directory;
      });
      const sent = Promise.resolve(
        f.service.operations()['conversation.runtime.message']!({
          conversationId,
          clientMessageId: 'preparing',
          prompt: 'hello',
          attachmentIds: [],
          __requestUserId: 7,
          __marAgentModels: [model]
        })
      ).catch((error: unknown) => error);
      await preparing.promise;
      const deleted = f.service.operations()['conversation.runtime.delete']!({
        conversationId,
        __requestUserId: 7
      });
      resume.resolve();
      f.completeRun({ status: 'INTERRUPTED', completedAt: 2300 });
      await expect(deleted).resolves.toEqual({ deletedConversationId: conversationId });
      expect(f.runtime.startRun.mock.calls).toHaveLength(0);
      await expect(sent).resolves.toMatchObject({ message: 'CONVERSATION_STATE_INVALID' });
    } finally {
      resume.resolve();
      f.completeRun({ status: 'INTERRUPTED', completedAt: 2300 });
      await f.service.dispose();
      f.database.close();
    }
  });

  it('cancels and joins the native handle when message acceptance persistence fails', async () => {
    const f = await watchFixture();
    try {
      const conversationId = await createConversation(f);
      const completion = Promise.withResolvers<{ status: 'INTERRUPTED'; completedAt: number }>();
      const cancel = vi.fn(() => true);
      f.runtime.startRun.mockResolvedValueOnce({
        run: { id: 'failed-acceptance', status: 'RUNNING', startedAt: 2000, completedAt: null },
        completion: completion.promise,
        cancel
      });
      vi.spyOn(f.store, 'saveMessageAcceptance').mockRejectedValueOnce(new Error('SAVE_FAILED'));
      const operation = f.service.operations()['conversation.runtime.message']!({
        conversationId,
        clientMessageId: 'failed',
        prompt: 'hello',
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModels: [model]
      });
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
      completion.resolve({ status: 'INTERRUPTED', completedAt: 2100 });
      await expect(operation).rejects.toThrow('SAVE_FAILED');
      expect(f.store.findMessage(7, conversationId, 'failed')).toMatchObject({
        status: 'INTERRUPTED'
      });
      await expect(
        f.service.operations()['conversation.runtime.message']!({
          conversationId,
          clientMessageId: 'retry',
          prompt: 'retry',
          attachmentIds: [],
          __requestUserId: 7,
          __marAgentModels: [model]
        })
      ).resolves.toMatchObject({ run: { status: 'RUNNING' } });
      f.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
    } finally {
      await f.service.dispose();
      f.database.close();
    }
  });

  it('does not advertise or expose Prompt Tab in hosted conversations', async () => {
    const fixture = await watchFixture();
    try {
      const conversationId = await createConversation(fixture);
      const snapshot = await fixture.service.operations()['conversation.runtime.get']!({
        conversationId,
        __requestUserId: 7,
        __marAgentModels: [model]
      });
      expect(snapshot).not.toHaveProperty('promptCompletion');
      expect(
        fixture.service.operations()['conversation.runtime.prompt-completion.generate']
      ).toBeUndefined();
      expect(fixture.runtime.startRun).not.toHaveBeenCalled();
    } finally {
      fixture.service.dispose();
      fixture.database.close();
    }
  });

  it('keeps account and conversation preferences out of prompts, history and Host instructions', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    const paths = fixture.store.pathsForConversation(7, conversationId);
    await writeFile(join(paths.filesDirectory, 'AGENTS.md'), 'Prefer short examples');
    const body = {
      conversationId,
      clientMessageId: 'prefs',
      prompt: 'Discuss.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModels: [model],
      personalInstructions: 'Forged'
    };
    const operation = 'conversation.runtime.message';
    expect(projectPreparedExecution(operation, body, undefined, undefined)).not.toHaveProperty(
      'personalInstructions'
    );
    expect(
      projectPreparedExecution(
        'conversation.runtime.watch',
        body,
        { personalInstructions: 'Private' },
        undefined
      )
    ).not.toHaveProperty('personalInstructions');
    await fixture.service.operations()[operation]!(
      projectPreparedExecution(
        operation,
        body,
        { personalInstructions: 'Account guidance', model: { catalog: [model] } },
        undefined
      )
    );
    const input = fixture.runtime.startRun.mock.calls[0]![0];
    expect(input).toMatchObject({
      personalInstructions: 'Account guidance',
      conversationPreferences: 'Prefer short examples',
      userPrompt: 'Discuss.',
      prompt: 'Discuss.'
    });
    expect(input.systemInstruction).not.toMatch(/Prefer short examples|Account guidance|Forged/);
    fixture.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
  });

  it('injects durable instruction maintenance and current-output lifecycle guidance', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    const createInstruction = fixture.runtime.createSession.mock.calls[0]![0].systemInstruction;
    const requiredGuidance = [
      'Use the injected snapshot instead of rereading the file',
      'Proactively maintain /workspace/files/AGENTS.md through ordinary conversation',
      'Do not wait for an explicit request to remember',
      'statements and corrections',
      'clear, lasting user preferences, terminology, conventions or workflows',
      'without routine confirmation or announcements',
      'Explain how preferences are stored or maintained only when asked or needed',
      'not to retain',
      'one-off or ambiguous requests',
      'only when rules change',
      'Never log messages',
      'current files',
      '[name](/workspace/files/path)',
      'meaningful filenames or descriptive link text',
      'Show raw storage paths in prose only when requested or needed',
      'Avoid exposing internal terminology, paths or implementation details in routine replies',
      'explain their practical implications',
      'Provide technical details when requested or necessary',
      'isolated OS sandbox',
      'The /workspace root and template files are read-only',
      '/workspace/scratch: temporary scripts',
      'edit the copy',
      '/workspace/files: persistent user files, projects',
      'In the shell, ~ and $HOME both refer to /home/mar',
      'writable home directory',
      'persist across sandbox restarts',
      '15-minute idle timer',
      'background output do not',
      '/tmp/attachments',
      '/workspace/files/AGENTS.md',
      'Revise in place unless variants are requested',
      '/workspace/files/bak',
      '/workspace/files/assets',
      'without moving referenced files',
      'Preserve uploads and unrelated files'
    ];
    for (const guidance of requiredGuidance) expect(createInstruction).toContain(guidance);

    await fixture.service.operations()['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'message-output-lifecycle',
      prompt: 'Revise the current document.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModels: [model]
    });

    const runInstruction = fixture.runtime.startRun.mock.calls[0]![0].systemInstruction;
    for (const guidance of requiredGuidance) expect(runInstruction).toContain(guidance);
    expect(runInstruction).toContain('/generated_images');
  });

  it.each([true, false])(
    'uses Intelligent UI only on the hosted Run with preference %s',
    async (enabled) => {
      const fixture = await watchFixture();
      try {
        const conversationId = await createConversation(fixture);
        expect(fixture.runtime.createSession.mock.calls[0]![0].systemInstruction).not.toContain(
          intelligentUiReplyGuidance
        );
        await fixture.service.operations()['conversation.runtime.message']!({
          conversationId,
          clientMessageId: 'intelligent-ui',
          prompt: 'Original user input.',
          attachmentIds: [],
          __requestUserId: 7,
          __marAgentModels: [model],
          __intelligentUi: enabled
        });
        const input = fixture.runtime.startRun.mock.calls[0]![0];
        fixture.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
        expect(input.userPrompt).toBe('Original user input.');
        expect(input.systemInstruction).toContain('/generated_images');
        expect(input.systemInstruction).not.toContain(intelligentUiReplyGuidance);
        expect(input.intelligentUi === true).toBe(enabled);
      } finally {
        await fixture.service.dispose();
        fixture.database.close();
      }
    }
  );

  it('keeps snapshots, Watch and deletion available when the current model catalog is empty', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    const operations = fixture.service.operations();

    await expect(
      operations['conversation.runtime.get']!({
        conversationId,
        __requestUserId: 7,
        __marAgentModels: []
      })
    ).resolves.toMatchObject({ models: [] });

    await expect(
      operations['conversation.runtime.watch']!({
        conversationId,
        mode: 'initial',
        workbenchConnectionId: 'connection-empty-models',
        watchId: 'watch-empty-models',
        __workspaceWatchSessionHash: 'session-hash',
        __requestUserId: 7,
        __marAgentModels: []
      })
    ).resolves.toMatchObject({ accepted: true });
    await vi.waitFor(() =>
      expect(
        fixture.frames.find(
          (frame) =>
            frame.type === 'watch.conversation.snapshot' && frame.watchId === 'watch-empty-models'
        )
      ).toMatchObject({
        templateId: 'template-1',
        payload: { models: [] }
      })
    );

    await expect(
      operations['conversation.runtime.message']!({
        conversationId,
        clientMessageId: 'message-empty-models',
        prompt: 'This must not start a new Run.',
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModels: []
      })
    ).rejects.toThrow('CONVERSATION_MODEL_NOT_AVAILABLE');

    await expect(
      operations['conversation.runtime.delete']!({
        conversationId,
        __requestUserId: 7
      })
    ).resolves.toEqual({ deletedConversationId: conversationId });
  });

  it('lists all granted chat models and honors a non-preferred choice when creating', async () => {
    const fixture = await watchFixture();
    await seedUpgradeVersion(fixture.database, fixture.store, {
      allowedModels: [
        { modelId: 'model-1', name: 'Model One' },
        { modelId: 'model-2', name: 'Model Two' }
      ],
      defaultModelId: 'model-1'
    });
    const template = {
      id: 'template-1',
      nodeId: 'node-1',
      name: 'Research',
      description: 'Research template',
      status: 'ACTIVE',
      currentVersionId: 'version-2',
      available: true,
      createdAt: 1_000,
      updatedAt: 1_500
    };
    const operations = fixture.service.operations();

    const personal = { ...modelTwo, id: 'own', hostedPersonal: true, unknownExtension: true };
    const catalog = [
      personal,
      model,
      { ...modelTwo, id: 'granted' },
      { ...modelTwo, id: 'excluded', enabled: false },
      { ...personal, id: 'aux', conversationModel: false }
    ];
    const options = await operations['conversation.runtime.model-options']!({
      templateId: template.id,
      __requestUserId: 7,
      __template: template,
      __marAgentModels: catalog
    });
    expect(options).toMatchObject({
      models: [{ id: 'own', hostedPersonal: true }, { id: 'model-1' }, { id: 'granted' }],
      defaultModelId: 'model-1'
    });
    expect(JSON.stringify(options)).not.toContain('unknownExtension');
    await expect(
      operations['conversation.runtime.create']!({
        templateId: template.id,
        clientRequestId: 'create-own',
        modelId: 'own',
        __requestUserId: 7,
        __template: template,
        __marAgentModels: [personal]
      })
    ).resolves.toMatchObject({ conversation: { modelId: 'own' } });
    await expect(
      operations['conversation.runtime.create']!({
        templateId: template.id,
        clientRequestId: 'create-excluded',
        modelId: 'excluded',
        __requestUserId: 7,
        __template: template,
        __marAgentModels: catalog
      })
    ).rejects.toThrow('CONVERSATION_MODEL_NOT_AVAILABLE');
    await expect(
      operations['conversation.runtime.model-options']!({
        templateId: template.id,
        __requestUserId: 7,
        __template: template,
        __marAgentModels: [{ ...model, serviceTier: 'priority' }, modelTwo]
      })
    ).resolves.toMatchObject({
      models: [{ id: 'model-1', serviceTier: 'priority' }, { id: 'model-2' }],
      defaultModelId: 'model-1'
    });
    await expect(
      operations['conversation.runtime.create']!({
        templateId: template.id,
        clientRequestId: 'create-selected-model',
        modelId: 'granted',
        __requestUserId: 7,
        __template: template,
        __marAgentModels: catalog
      })
    ).resolves.toMatchObject({ conversation: { modelId: 'granted' } });
    expect(fixture.runtime.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ defaultModelId: 'granted' })
    );
    await expect(
      operations['conversation.runtime.create']!({
        templateId: template.id,
        clientRequestId: 'create-disallowed-model',
        modelId: 'model-3',
        __requestUserId: 7,
        __template: template,
        __marAgentModels: [model, modelTwo]
      })
    ).rejects.toThrow('CONVERSATION_MODEL_NOT_AVAILABLE');
    expect(fixture.runtime.createSession).toHaveBeenCalledTimes(2);
  });

  it('uses the latest available template version for snapshot model range', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    await seedUpgradeVersion(fixture.database, fixture.store, {
      allowedModels: [
        { modelId: 'model-1', name: 'Model One' },
        { modelId: 'model-2', name: 'Model Two' }
      ],
      defaultModelId: 'model-1'
    });
    const operations = fixture.service.operations();

    await expect(
      operations['conversation.runtime.get']!({
        conversationId,
        __requestUserId: 7,
        __marAgentModels: [model, modelTwo]
      })
    ).resolves.toMatchObject({ models: [{ id: 'model-1' }, { id: 'model-2' }] });

    await expect(
      operations['conversation.runtime.config.update']!({
        conversationId,
        modelId: 'model-2',
        __requestUserId: 7,
        __marAgentModels: [model, modelTwo]
      })
    ).resolves.toMatchObject({ conversation: { modelId: 'model-2' } });
  });

  it('keeps the selected model on a scheduled first run after publication', async () => {
    const f = await watchFixture();
    const conversationId = await createConversation(f);
    await seedUpgradeVersion(f.database, f.store, {
      allowedModels: [
        { modelId: 'model-1', name: 'Model One' },
        { modelId: 'model-2', name: 'Model Two' }
      ],
      defaultModelId: 'model-2'
    });
    const id = randomUUID();
    await f.service.operations()['conversation.runtime.message']!({
      conversationId,
      clientMessageId: id,
      prompt: 'News',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModels: [model, modelTwo],
      __automation: { executionId: id, notifyOnTerminal: false }
    });
    expect(f.runtime.startRun).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: 'model-1' })
    );
    expect(f.store.requireConversation(7, conversationId)).toMatchObject({
      activeVersionId: 'version-2',
      modelId: 'model-1'
    });
    f.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
    await vi.waitFor(() => expect(f.scheduling.wake).toHaveBeenCalledOnce());
    await f.service.dispose();
  });

  it('falls back when the upgraded template default is no longer a conversation model', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    await seedUpgradeVersion(fixture.database, fixture.store, {
      allowedModels: [
        { modelId: 'model-1', name: 'Model One' },
        { modelId: 'model-2', name: 'Model Two' }
      ],
      defaultModelId: 'model-1'
    });

    await fixture.service.operations()['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'message-upgrade-fallback',
      prompt: 'Use the upgraded template.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModels: [{ ...model, conversationModel: false }, modelTwo]
    });
    expect(fixture.runtime.startRun).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: 'model-2' })
    );
  });

  it('keeps granted models across publication and rejects upgrades without grants', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    await seedUpgradeVersion(fixture.database, fixture.store, {
      allowedModels: [{ modelId: 'model-2', name: 'Model Two' }],
      defaultModelId: 'model-2'
    });
    const operations = fixture.service.operations();

    await expect(
      operations['conversation.runtime.get']!({
        conversationId,
        __requestUserId: 7,
        __marAgentModels: [model]
      })
    ).resolves.toMatchObject({ models: [{ id: model.id }] });
    await expect(
      operations['conversation.runtime.get']!({
        conversationId,
        __requestUserId: 7,
        __marAgentModels: []
      })
    ).resolves.toMatchObject({ models: [] });

    await expect(
      operations['conversation.runtime.message']!({
        conversationId,
        clientMessageId: 'message-no-model',
        prompt: 'This must not start a new Run.',
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModels: []
      })
    ).rejects.toThrow('CONVERSATION_UPGRADE_FAILED');
  });

  it('restores active performance only to the new hosted Watch, outside history', async () => {
    const f = await watchFixture();
    try {
      const conversationId = await createConversation(f);
      const operations = f.service.operations();
      const context = { conversationId, __requestUserId: 7, __marAgentModels: [model] };
      const watch = (id: string) =>
        operations['conversation.runtime.watch']!({
          ...context,
          mode: 'initial',
          workbenchConnectionId: id,
          watchId: id,
          __workspaceWatchSessionHash: 'session-hash'
        });
      await watch('watch-first');
      await vi.waitFor(() => expect(f.frames).toHaveLength(1));
      const performance = { runId: 'run-1', latencyMs: 420, tokensPerSecond: 42 };
      const start = f.runtime.startRun.getMockImplementation()!;
      f.runtime.startRun.mockImplementationOnce(async (input) => {
        input.onPerformance?.(performance);
        return { ...(await start(input)), performance };
      });
      await operations['conversation.runtime.message']!({
        ...context,
        clientMessageId: 'metrics',
        prompt: 'Measure',
        attachmentIds: [],
        __marAgentModel: model
      });
      const metrics = () =>
        f.frames.filter(
          (frame) =>
            frame.type === 'watch.conversation.event' &&
            (frame.event as { payload: { kind: string } }).payload.kind === 'performance'
        );
      expect(metrics()).toMatchObject([
        { watchId: 'watch-first', event: { payload: { performance } } }
      ]);
      await watch('watch-second');
      await vi.waitFor(() =>
        expect(metrics()).toMatchObject([
          { watchId: 'watch-first' },
          { watchId: 'watch-second', event: { payload: { performance } } }
        ])
      );
      expect(await operations['conversation.runtime.get']!(context)).not.toHaveProperty(
        'performance'
      );
    } finally {
      f.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
      await f.service.dispose();
      f.database.close();
    }
  });

  it('coalesces hosted text without crossing snapshot, phase, event or settlement boundaries', async () => {
    const f = await watchFixture();
    try {
      const conversationId = await createConversation(f);
      const operations = f.service.operations();
      const context = { conversationId, __requestUserId: 7, __marAgentModels: [model] };
      await operations['conversation.runtime.watch']!({
        ...context,
        mode: 'initial',
        workbenchConnectionId: 'snapshot-connection',
        watchId: 'snapshot-watch',
        __workspaceWatchSessionHash: 'session-hash'
      });
      await vi.waitFor(() => expect(f.frames).toHaveLength(1));
      await operations['conversation.runtime.message']!({
        ...context,
        clientMessageId: 'snapshot-message',
        prompt: 'Stream',
        attachmentIds: [],
        __marAgentModel: model
      });
      const emit = f.runtime.startRun.mock.calls[0]![0].onEvent!;
      const delta = (sequence: number, text: string, phase = 'commentary') =>
        emit({
          kind: 'DELTA',
          executionId: 'run-1',
          sequence,
          createdAt: 2_100 + sequence,
          payload: { itemId: 'answer', text, phase }
        });
      const events = () =>
        f.frames
          .filter((frame) => frame.type === 'watch.conversation.event')
          .map((frame) => frame.event as WorkbenchEvent);
      const runtimeEvents = () =>
        events().map((event) => (event.payload as { runtimeEvent: unknown }).runtimeEvent);
      f.frames.length = 0;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      delta(1, 'prefix');
      const snapshot = await operations['conversation.runtime.get']!(context);
      expect(runtimeEvents()).toMatchObject([{ payload: { text: 'prefix' } }]);
      expect(snapshot).toMatchObject({ snapshotSequence: events()[0]!.sequence });
      delta(2, 'suf');
      vi.advanceTimersByTime(199);
      delta(3, 'fix');
      expect(events()).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(runtimeEvents().slice(1)).toMatchObject([
        { sequence: 3, payload: { text: 'suffix', phase: 'commentary' } }
      ]);
      delta(4, 'next');
      delta(5, 'answer', 'final_answer');
      emit({
        kind: 'RUN',
        executionId: 'run-1',
        sequence: 6,
        createdAt: 2_106,
        payload: { status: 'RUNNING' }
      });
      expect(runtimeEvents().slice(2)).toMatchObject([
        { payload: { text: 'next' } },
        { payload: { text: 'answer', phase: 'final_answer' } },
        { kind: 'RUN' }
      ]);
      vi.advanceTimersByTime(200);
      expect(events()).toHaveLength(5);
      delta(7, 'tail');
      f.completeRun({ status: 'FAILED', completedAt: 2300 });
      await vi.waitFor(
        () =>
          expect(events().at(-1)?.payload).toMatchObject({
            kind: 'run',
            run: { status: 'FAILED' }
          }),
        { interval: 1 }
      );
      expect(runtimeEvents()[5]).toMatchObject({ kind: 'DELTA', payload: { text: 'tail' } });
    } finally {
      vi.useRealTimers();
      await f.service.dispose();
    }
  });

  it('keeps runtime snapshots title-free while first-message title candidates go to directory outbox', async () => {
    const fixture = await watchFixture(() => 2_000);
    const conversationId = await createConversation(fixture);
    const watch = fixture.service.operations()['conversation.runtime.watch']!;

    await expect(
      watch({
        conversationId,
        mode: 'initial',
        workbenchConnectionId: 'connection-hosted',
        watchId: 'watch-hosted-1',
        __workspaceWatchSessionHash: 'session-hash',
        __requestUserId: 7,
        __marAgentModels: [model]
      })
    ).resolves.toMatchObject({
      accepted: true,
      watchId: 'watch-hosted-1',
      nodeGeneration: 'generation-hosted'
    });
    await vi.waitFor(() =>
      expect(
        fixture.frames.filter((frame) => frame.type === 'watch.conversation.snapshot')
      ).toHaveLength(1)
    );
    expect(
      fixture.frames.filter((frame) => String(frame.type).startsWith('watch.conversation.'))
    ).toEqual([expect.objectContaining({ templateId: 'template-1' })]);

    const title = Promise.withResolvers<string>();
    const startRun = fixture.runtime.startRun.getMockImplementation()!;
    fixture.runtime.startRun.mockImplementationOnce(async (input) => {
      await input.onEvent?.({
        kind: 'ITEM',
        executionId: 'run-1',
        turnId: 'turn-1',
        sequence: 1,
        createdAt: 2_050,
        payload: {
          item: {
            itemId: 'assistant-1',
            kind: 'assistant_message',
            status: 'IN_PROGRESS',
            payload: { text: 'started', format: 'markdown', model: null }
          }
        }
      });
      return { ...(await startRun(input)), automaticTitle: title.promise };
    });
    await fixture.service.operations()['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'message-watch-1',
      prompt: 'Stream this run.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });
    const acceptedEvents = fixture.frames
      .filter((frame) => frame.type === 'watch.conversation.event')
      .map((frame) => (frame.event as WorkbenchEvent).payload as { kind?: string });
    expect(acceptedEvents.findIndex((payload) => payload.kind === 'runtime')).toBeGreaterThan(
      acceptedEvents.findIndex((payload) => payload.kind === 'run')
    );
    const runInput = fixture.runtime.startRun.mock.calls[0]![0];
    runInput.onEvent!({
      kind: 'DELTA',
      executionId: 'run-1',
      turnId: 'turn-1',
      sequence: 2,
      createdAt: 2_100,
      payload: {
        itemId: 'assistant-1',
        text: 'partial',
        phase: 'commentary'
      }
    });

    await vi.waitFor(() =>
      expect(fixture.frames.filter((frame) => frame.type === 'watch.conversation.event')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            conversationId,
            event: expect.objectContaining({
              category: 'conversation',
              payload: expect.objectContaining({
                kind: 'runtime',
                runtimeEvent: expect.objectContaining({ kind: 'DELTA' })
              })
            })
          })
        ])
      )
    );

    title.resolve('Generated streamed report');
    await vi.waitFor(() =>
      expect(
        directoryChanges(fixture, conversationId).some(
          (change) =>
            change.kind === 'title' && change.title === 'Generated streamed report' && change.final
        )
      ).toBe(true)
    );
    const runtimeConversation = fixture.store.requireConversation(7, conversationId);
    expect(runtimeConversation).not.toHaveProperty('title');
    expect(runtimeConversation).not.toHaveProperty('titleSource');
    expect(runtimeConversation).not.toHaveProperty('pinnedAt');

    const paths = fixture.store.pathsForConversation(7, conversationId);
    await writeFile(join(paths.filesDirectory, 'result.txt'), 'result');
    const completedTurn = rollbackTurn('turn-1', 'Stream this run.', null);
    const historyStarted = Promise.withResolvers<void>();
    const historyMayFinish = Promise.withResolvers<void>();
    fixture.runtime.history.mockImplementationOnce(async () => {
      historyStarted.resolve();
      await historyMayFinish.promise;
      return { turns: [completedTurn], nextCursor: null };
    });
    fixture.completeRun({
      status: 'SUCCEEDED',
      completedAt: 2_200
    });
    await historyStarted.promise;
    historyMayFinish.resolve();
    await vi.waitFor(() =>
      expect(fixture.frames.filter((frame) => frame.type === 'watch.conversation.event')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            conversationId,
            event: expect.objectContaining({
              category: 'conversation',
              payload: expect.objectContaining({
                kind: 'files',
                files: []
              })
            })
          })
        ])
      )
    );
    await vi.waitFor(() =>
      expect(
        fixture.frames.filter((frame) => frame.type === 'watch.conversation.snapshot')
      ).toHaveLength(2)
    );
    const terminalSnapshot = fixture.frames
      .filter((frame) => frame.type === 'watch.conversation.snapshot')
      .at(-1)?.payload as { conversation?: Record<string, unknown> };
    expect(terminalSnapshot).toMatchObject({
      conversation: { id: conversationId },
      run: null,
      turns: [expect.objectContaining({ id: completedTurn.id, status: 'SUCCEEDED' })]
    });
    expect(terminalSnapshot).toMatchObject({ fileListing: 'paged', files: [] });
    await expect(
      fixture.service.operations()['conversation.runtime.files.list']!({
        conversationId,
        path: '',
        __requestUserId: 7
      })
    ).resolves.toMatchObject({
      files: expect.arrayContaining([
        expect.objectContaining({
          category: 'FILE',
          relativePath: 'result.txt',
          displayName: 'result.txt'
        })
      ])
    });
    expect(terminalSnapshot.conversation).not.toHaveProperty('title');
    expect(terminalSnapshot.conversation).not.toHaveProperty('titleSource');
    expect(terminalSnapshot.conversation).not.toHaveProperty('pinnedAt');

    const snapshotsBeforeRenew = fixture.frames.filter(
      (frame) => frame.type === 'watch.conversation.snapshot'
    ).length;
    await expect(
      watch({
        conversationId,
        mode: 'renew',
        workbenchConnectionId: 'connection-hosted',
        watchId: 'watch-hosted-1',
        __workspaceWatchSessionHash: 'session-hash',
        __requestUserId: 7,
        __marAgentModels: [model]
      })
    ).resolves.toMatchObject({ accepted: true });
    expect(
      fixture.frames.filter((frame) => frame.type === 'watch.conversation.snapshot')
    ).toHaveLength(snapshotsBeforeRenew);
  });

  it('retries a failed early automatic-title directory candidate before terminal settlement', async () => {
    const fixture = await watchFixture(() => 2_000);
    const conversationId = await createConversation(fixture);
    const operations = fixture.service.operations();
    await operations['conversation.runtime.watch']!({
      conversationId,
      mode: 'initial',
      workbenchConnectionId: 'connection-title-recovery',
      watchId: 'watch-title-recovery',
      __workspaceWatchSessionHash: 'session-hash',
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    await vi.waitFor(() =>
      expect(fixture.frames.some((frame) => frame.type === 'watch.conversation.snapshot')).toBe(
        true
      )
    );
    const saveTitle = vi
      .spyOn(fixture.store, 'recordTitleCandidate')
      .mockRejectedValueOnce(new Error('write unavailable'));
    const startRun = fixture.runtime.startRun.getMockImplementation()!;
    fixture.runtime.startRun.mockImplementationOnce(async (input) => ({
      ...(await startRun(input)),
      automaticTitle: Promise.resolve('Recovered title')
    }));
    await operations['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'message-title-recovery',
      prompt: 'First message.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });
    await vi.waitFor(() => expect(saveTitle).toHaveBeenCalledOnce());
    expect(
      directoryChanges(fixture, conversationId).filter((change) => change.kind === 'title')
    ).toEqual([expect.objectContaining({ title: 'First message.', final: false })]);

    fixture.completeRun({ status: 'SUCCEEDED', completedAt: 2_200 });
    await vi.waitFor(() => expect(saveTitle).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(
        fixture.frames.filter((frame) => frame.type === 'watch.conversation.snapshot').at(-1)
          ?.payload
      ).toMatchObject({ conversation: { id: conversationId }, run: null })
    );
    expect(
      directoryChanges(fixture, conversationId).filter((change) => change.kind === 'title')
    ).toEqual([
      expect.objectContaining({ title: 'First message.', final: false }),
      expect.objectContaining({ title: 'Recovered title', final: true })
    ]);
    const terminalSnapshot = fixture.frames
      .filter((frame) => frame.type === 'watch.conversation.snapshot')
      .at(-1)?.payload as { conversation?: Record<string, unknown> };
    expect(terminalSnapshot.conversation).not.toHaveProperty('title');
  });

  it('lets only the latest settlement publish or fail an active Watch', async () => {
    const first = Promise.withResolvers<unknown>();
    const snapshot = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ turns: ['second'] })
      .mockRejectedValueOnce(new Error('Read failed'));
    const emit = vi.fn();
    const watch = new ConversationWatch({
      slots: new SessionWatchSlotCoordinator(),
      nodeId: () => 'node',
      nodeGeneration: undefined,
      initial: async () => ({ turns: [] }),
      snapshot,
      emit,
      nextEvent: () => undefined,
      mayRefresh: () => true
    });
    const input = {
      workbenchConnectionId: 'connection',
      watchId: 'watch',
      conversationId: 'conversation'
    };
    try {
      watch.watch(input, 'hash', 7, 'template', () => []);
      await vi.waitFor(() => expect(emit).toHaveBeenCalledOnce());
      const slow = watch.refreshReadySnapshots(input.conversationId, 'first');
      await watch.refreshReadySnapshots(input.conversationId, 'second');
      first.resolve({ turns: ['first'] });
      await slow;
      expect(emit).toHaveBeenCalledTimes(2);
      expect(emit.mock.lastCall?.[0]).toMatchObject({ payload: { turns: ['second'] } });
      await watch.refreshReadySnapshots(input.conversationId, 'third');
      expect(emit.mock.lastCall?.[0]).toMatchObject({
        type: 'watch.failed',
        watchId: input.watchId,
        code: 'CONVERSATION_WATCH_FAILED'
      });
      expect(() =>
        watch.watch({ ...input, mode: 'renew' }, 'hash', 7, 'template', () => [])
      ).toThrow('SESSION_WATCH_NOT_FOUND');
    } finally {
      watch.close();
    }
  });

  it('drops a completed Run snapshot callback after a newer Run becomes active', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    await fixture.service.operations()['conversation.runtime.watch']!({
      conversationId,
      mode: 'initial',
      workbenchConnectionId: 'connection-newer-run',
      watchId: 'watch-newer-run',
      __workspaceWatchSessionHash: 'session-hash',
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    await vi.waitFor(() =>
      expect(
        fixture.frames.filter((frame) => frame.type === 'watch.conversation.snapshot')
      ).toHaveLength(1)
    );
    const service = fixture.service as unknown as {
      readonly runs: {
        accept(
          conversation: { id: string; modelId: string },
          handle: {
            readonly run: {
              readonly id: string;
              readonly status: 'RUNNING';
              readonly startedAt: number;
              readonly completedAt: null;
            };
          }
        ): void;
      };
      conversationWatch: {
        refreshReadySnapshots(conversationId: string, completedRunId: string): Promise<void>;
      };
    };
    service.runs.accept(
      { id: conversationId, modelId: 'model' },
      {
        run: {
          id: 'run-newer',
          status: 'RUNNING',
          startedAt: 3_000,
          completedAt: null
        }
      }
    );

    await service.conversationWatch.refreshReadySnapshots(conversationId, 'run-completed');

    expect(
      fixture.frames.filter((frame) => frame.type === 'watch.conversation.snapshot')
    ).toHaveLength(1);
  });

  it('serially replaces an active Run while preserving its generated title without interruption notifications', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    const operations = fixture.service.operations();
    await operations['conversation.runtime.watch']!({
      conversationId,
      mode: 'initial',
      workbenchConnectionId: 'connection-title-interruption',
      watchId: 'watch-title-interruption',
      __workspaceWatchSessionHash: 'session-hash',
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    let finishFirst!: (completion: {
      status: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED';
      completedAt: number;
    }) => void;
    const firstCompletion = new Promise<{
      status: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED';
      completedAt: number;
    }>((resolve) => {
      finishFirst = resolve;
    });
    const firstCancel = vi.fn(() => true);
    const title = Promise.withResolvers<string>();
    fixture.runtime.startRun
      .mockImplementationOnce(async () => ({
        run: { id: 'run-replaced', status: 'RUNNING', startedAt: 2_000, completedAt: null },
        completion: firstCompletion,
        automaticTitle: title.promise,
        cancel: firstCancel
      }))
      .mockImplementationOnce(async () => ({
        run: { id: 'run-replacement', status: 'RUNNING', startedAt: 2_100, completedAt: null },
        completion: Promise.resolve({ status: 'SUCCEEDED', completedAt: 2_200 }),
        cancel: vi.fn(() => true)
      }));

    await operations['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'message-active',
      prompt: 'Initial Run.',
      attachmentIds: [],
      deliveryIntent: 'REPLACE_CURRENT',
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });

    await expect(
      operations['conversation.runtime.message']!({
        conversationId,
        clientMessageId: 'oversized-steer',
        prompt: '<'.repeat(90_000),
        attachmentIds: [],
        deliveryIntent: 'REPLACE_CURRENT',
        __requestUserId: 7,
        __marAgentModel: model,
        __marAgentModels: [model]
      })
    ).rejects.toThrow('COMPOSER_TAG_INVALID');
    expect(firstCancel).not.toHaveBeenCalled();

    const replacement = operations['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'message-replace',
      prompt: 'Replace the initial Run.',
      attachmentIds: [],
      deliveryIntent: 'REPLACE_CURRENT',
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });

    await vi.waitFor(() => expect(firstCancel).toHaveBeenCalledOnce());
    await expect(
      operations['conversation.runtime.message']!({
        conversationId,
        clientMessageId: 'message-normal-while-active',
        prompt: 'Wait behind the replacement.',
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModel: model,
        __marAgentModels: [model]
      })
    ).resolves.toHaveProperty('queueItemId');
    await expect(
      operations['conversation.runtime.message']!({
        conversationId,
        clientMessageId: 'message-second-replace',
        prompt: 'This must not replace concurrently.',
        attachmentIds: [],
        deliveryIntent: 'REPLACE_CURRENT',
        __requestUserId: 7,
        __marAgentModel: model,
        __marAgentModels: [model]
      })
    ).rejects.toThrow('CONVERSATION_RUN_ACTIVE');
    expect(fixture.runtime.startRun).toHaveBeenCalledTimes(1);
    expect(fixture.events).toContainEqual(
      expect.objectContaining({
        payload: expect.objectContaining({
          kind: 'activity',
          activity: expect.objectContaining({ status: 'CANCELLING' })
        })
      })
    );

    title.resolve('Generated initial task title');
    finishFirst({
      status: 'INTERRUPTED',
      completedAt: 2_050
    });

    await expect(replacement).resolves.toMatchObject({ run: { id: 'run-replacement' } });
    expect(fixture.recentRuns.projectConversation).toHaveBeenCalledWith(
      expect.objectContaining({ runId: 'run-replaced', status: 'INTERRUPTED', userStop: false })
    );
    expect(fixture.runtime.startRun).toHaveBeenCalledTimes(2);
    expect(fixture.runtime.startRun.mock.calls[0]?.[0]).toMatchObject({
      prompt: 'Initial Run.',
      userPrompt: 'Initial Run.'
    });
    expect(fixture.runtime.startRun.mock.calls[1]?.[0]).toMatchObject({
      prompt: expect.stringContaining('<mar_steer>'),
      userPrompt: 'Replace the initial Run.'
    });
    expect(fixture.store.requireConversation(7, conversationId)).not.toHaveProperty('title');
    expect(
      directoryChanges(fixture, conversationId).filter((change) => change.kind === 'title')
    ).toEqual([
      expect.objectContaining({ title: 'Initial Run.', final: false }),
      expect.objectContaining({ title: 'Generated initial task title', final: true })
    ]);
    expect(
      fixture.events.some(
        (event) =>
          (event.payload as { kind?: string; event?: { payload?: { runId?: string } } }).kind ===
            'notification' &&
          (event.payload as { event?: { payload?: { runId?: string } } }).event?.payload?.runId ===
            'run-replaced'
      )
    ).toBe(false);
  });

  it('releases the Run gate after an already-resolved completion settles', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    const operations = fixture.service.operations();
    fixture.runtime.startRun
      .mockImplementationOnce(async () => ({
        run: { id: 'run-immediate', status: 'RUNNING', startedAt: 2_000, completedAt: null },
        completion: Promise.resolve({ status: 'SUCCEEDED', completedAt: 2_100 }),
        cancel: vi.fn(() => true)
      }))
      .mockImplementationOnce(async () => ({
        run: { id: 'run-follow-up', status: 'RUNNING', startedAt: 2_200, completedAt: null },
        completion: Promise.resolve({ status: 'SUCCEEDED', completedAt: 2_300 }),
        cancel: vi.fn(() => true)
      }));

    await operations['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'message-immediate',
      prompt: 'Complete immediately.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });
    await vi.waitFor(async () =>
      expect(
        await operations['conversation.runtime.get']!({
          conversationId,
          __requestUserId: 7,
          __marAgentModels: [model]
        })
      ).toMatchObject({ run: null })
    );

    await expect(
      operations['conversation.runtime.message']!({
        conversationId,
        clientMessageId: 'message-follow-up',
        prompt: 'Start after settlement.',
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModel: model,
        __marAgentModels: [model]
      })
    ).resolves.toMatchObject({ run: { id: 'run-follow-up' } });
  });

  it('reconciles a settlement buffered during the initial history read', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    const gate = Promise.withResolvers<void>();
    fixture.runtime.history.mockImplementationOnce(async () => {
      await gate.promise;
      return { turns: [], nextCursor: null };
    });
    try {
      await fixture.service.operations()['conversation.runtime.watch']!({
        conversationId,
        mode: 'initial',
        workbenchConnectionId: 'initial-connection',
        watchId: 'initial-watch',
        __workspaceWatchSessionHash: 'session-hash',
        __requestUserId: 7,
        __marAgentModels: [model]
      });
      await vi.waitFor(() => expect(fixture.runtime.history).toHaveBeenCalledTimes(2));
      await fixture.service.operations()['conversation.runtime.message']!({
        conversationId,
        clientMessageId: 'short-message',
        prompt: 'Finish before the Watch is ready.',
        attachmentIds: [],
        __requestUserId: 7,
        __marAgentModel: model,
        __marAgentModels: [model]
      });
      fixture.completeRun({ status: 'SUCCEEDED', completedAt: 2200 });
      await vi.waitFor(() => {
        const resume = fixture.service.prepareForDisable();
        expect(resume).toBeDefined();
        resume?.();
      });
      expect(fixture.frames).toEqual([]);
      gate.resolve();
      await vi.waitFor(() =>
        expect(
          fixture.frames.filter((frame) => frame.type === 'watch.conversation.snapshot')
        ).toHaveLength(2)
      );
      expect(fixture.frames.at(-1)).toMatchObject({
        type: 'watch.conversation.snapshot',
        payload: { run: null }
      });
    } finally {
      gate.resolve();
      await fixture.service.dispose();
    }
  });

  it('emits the initial snapshot before buffered events and then publishes a fast terminal Run', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    let releaseHistory!: () => void;
    const historyReleased = new Promise<void>((resolve) => {
      releaseHistory = resolve;
    });
    fixture.runtime.history.mockImplementationOnce(async () => {
      await historyReleased;
      return { turns: [], nextCursor: null };
    });
    let reportReconcileStarted!: () => void;
    let releaseReconcile!: () => void;
    const reconcileStarted = new Promise<void>((resolve) => {
      reportReconcileStarted = resolve;
    });
    const reconcileReleased = new Promise<void>((resolve) => {
      releaseReconcile = resolve;
    });
    vi.spyOn(fixture.store, 'invalidateFilePages').mockImplementationOnce(async () => {
      reportReconcileStarted();
      await reconcileReleased;
    });

    await fixture.service.operations()['conversation.runtime.watch']!({
      conversationId,
      mode: 'initial',
      workbenchConnectionId: 'connection-fast-terminal',
      watchId: 'watch-fast-terminal',
      __workspaceWatchSessionHash: 'session-hash',
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    await vi.waitFor(() => expect(fixture.runtime.history).toHaveBeenCalledTimes(2));
    await fixture.service.operations()['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'message-fast-terminal',
      prompt: 'Finish while the initial snapshot is loading.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });
    fixture.completeRun({ status: 'SUCCEEDED', completedAt: 2_200 });
    await reconcileStarted;

    releaseHistory();
    await vi.waitFor(() =>
      expect(
        fixture.frames.filter((frame) => frame.type === 'watch.conversation.snapshot')
      ).toHaveLength(1)
    );
    const snapshotIndex = fixture.frames.findIndex(
      (frame) => frame.type === 'watch.conversation.snapshot'
    );
    expect(fixture.frames[snapshotIndex]?.payload).toMatchObject({
      run: { id: 'run-1', status: 'RUNNING' }
    });
    expect(
      fixture.frames
        .slice(snapshotIndex + 1)
        .filter((frame) => frame.type === 'watch.conversation.event')
        .map((frame) => (frame.event as WorkbenchEvent).payload)
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'run',
          run: expect.objectContaining({ id: 'run-1', status: 'RUNNING' })
        })
      ])
    );

    expect(
      fixture.frames.some(
        (frame) =>
          frame.type === 'watch.conversation.event' &&
          ((frame.event as WorkbenchEvent).payload as { run?: { status?: string } }).run?.status ===
            'SUCCEEDED'
      )
    ).toBe(false);
    releaseReconcile();
    await vi.waitFor(() =>
      expect(fixture.frames).toContainEqual(
        expect.objectContaining({
          type: 'watch.conversation.event',
          event: expect.objectContaining({
            payload: expect.objectContaining({
              kind: 'run',
              run: expect.objectContaining({ id: 'run-1', status: 'SUCCEEDED', completedAt: 2200 })
            })
          })
        })
      )
    );
    const terminalIndex = fixture.frames.findIndex(
      (frame) =>
        frame.type === 'watch.conversation.event' &&
        ((frame.event as WorkbenchEvent).payload as { run?: { status?: string } }).run?.status ===
          'SUCCEEDED'
    );
    const filesIndex = fixture.frames.findIndex(
      (frame) =>
        frame.type === 'watch.conversation.event' &&
        ((frame.event as WorkbenchEvent).payload as { kind?: string }).kind === 'files'
    );
    expect(filesIndex).toBeGreaterThan(snapshotIndex);
    expect(terminalIndex).toBeGreaterThan(filesIndex);
  });

  it('re-reads an initial Watch snapshot when rollback completes during its history read', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    const retained = rollbackTurn('turn-retained', 'Keep this message.', null);
    const removed = rollbackTurn('turn-removed', 'Remove this message.', 'turn-retained');
    let releaseInitialHistory!: () => void;
    const initialHistoryBlocked = new Promise<void>((resolve) => {
      releaseInitialHistory = resolve;
    });
    fixture.runtime.history
      .mockImplementationOnce(async () => {
        await initialHistoryBlocked;
        return { turns: [retained, removed], nextCursor: null };
      })
      .mockResolvedValueOnce({ turns: [retained, removed], nextCursor: null })
      .mockResolvedValue({ turns: [retained], nextCursor: null });

    await fixture.service.operations()['conversation.runtime.watch']!({
      conversationId,
      mode: 'initial',
      workbenchConnectionId: 'connection-rollback-during-initial',
      watchId: 'watch-rollback-during-initial',
      __workspaceWatchSessionHash: 'session-hash',
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    await vi.waitFor(() => expect(fixture.runtime.history).toHaveBeenCalledTimes(2));

    await fixture.service.operations()['conversation.runtime.rollback']!({
      conversationId,
      turnId: removed.id,
      boundary: removed.rewind.before,
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    expect(
      fixture.frames.filter(
        (frame) =>
          frame.type === 'watch.conversation.snapshot' &&
          frame.watchId === 'watch-rollback-during-initial'
      )
    ).toHaveLength(0);

    releaseInitialHistory();
    await vi.waitFor(() =>
      expect(
        fixture.frames.filter(
          (frame) =>
            frame.type === 'watch.conversation.snapshot' &&
            frame.watchId === 'watch-rollback-during-initial'
        )
      ).toHaveLength(1)
    );
    expect(
      fixture.frames.find(
        (frame) =>
          frame.type === 'watch.conversation.snapshot' &&
          frame.watchId === 'watch-rollback-during-initial'
      )?.payload
    ).toMatchObject({
      historyVersion: expect.stringMatching(/:1$/u),
      turns: [{ id: retained.id }]
    });
    expect(fixture.runtime.history).toHaveBeenCalledTimes(5);
  });

  it('publishes the authoritative file list after a projected upload or output is deleted', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    const paths = fixture.store.pathsForConversation(7, conversationId);
    await writeFile(join(paths.filesDirectory, 'remove.txt'), 'remove');
    const [file] = (await fixture.store.filePage(7, { conversationId, path: '' })).files;
    await fixture.service.operations()['conversation.runtime.watch']!({
      conversationId,
      mode: 'initial',
      workbenchConnectionId: 'connection-file-delete',
      watchId: 'watch-file-delete',
      __workspaceWatchSessionHash: 'session-hash',
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    await vi.waitFor(() =>
      expect(
        fixture.frames.filter((frame) => frame.type === 'watch.conversation.snapshot')
      ).toHaveLength(1)
    );

    await expect(
      fixture.service.operations()['conversation.runtime.file.delete']!({
        conversationId,
        fileId: file!.id,
        expectedRevision: file!.deleteRevision,
        __requestUserId: 7
      })
    ).resolves.toEqual({
      deletedFileId: file!.id,
      files: []
    });
    await vi.waitFor(() =>
      expect(fixture.frames.filter((frame) => frame.type === 'watch.conversation.event')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            conversationId,
            event: expect.objectContaining({
              payload: {
                conversationId,
                kind: 'files',
                files: [],
                error: null
              }
            })
          })
        ])
      )
    );
  });

  it('enforces smaller template limits before starting a Run and restores them on startup failure', async () => {
    const apply = vi.fn(async (_user: string, _key: string, _bytes: number) => {});
    const f = await watchFixture(undefined, { check: async () => {}, apply });
    try {
      const conversationId = await createConversation(f);
      expect(apply.mock.calls.map((c) => c[2])).toEqual([1_000_000]);
      await seedUpgradeVersion(f.database, f.store, {
        quotas: { maxStorageBytes: 500_000, maxUploadBytes: 100_000 }
      });
      const send = (clientMessageId: string) =>
        f.service.operations()['conversation.runtime.message']!({
          conversationId,
          clientMessageId,
          prompt: 'quota',
          attachmentIds: [],
          __requestUserId: 7,
          __marAgentModels: [model]
        });
      apply.mockRejectedValueOnce(new Error('CONVERSATION_QUOTA_EXCEEDED'));
      await expect(send('rejected')).rejects.toThrow('CONVERSATION_UPGRADE_FAILED');
      expect(f.runtime.startRun).not.toHaveBeenCalled();
      f.runtime.startRun.mockRejectedValueOnce(new Error('START_FAILED'));
      await expect(send('failed')).rejects.toThrow('CONVERSATION_UPGRADE_FAILED');
      expect(apply.mock.calls.slice(-2).map((c) => c[2])).toEqual([500_000, 1_000_000]);
      await send('accepted');
      expect(f.store.requireConversation(7, conversationId).quota.maxBytes).toBe(500_000);
      expect(apply.mock.calls.map((c) => c[2])).toEqual([
        1_000_000, 500_000, 500_000, 1_000_000, 500_000
      ]);
      f.completeRun({ status: 'SUCCEEDED', completedAt: 2300 });
    } finally {
      await f.service.dispose();
      f.database.close();
    }
  });

  it('rejects a browser policy read across an accepted network downgrade', async () => {
    const fixture = await watchFixture(undefined, undefined, undefined, 'UNRESTRICTED');
    const conversationId = await createConversation(fixture);
    const previous = fixture.store.requireConversation(7, conversationId).activeVersionId;
    await seedUpgradeVersion(fixture.database, fixture.store, { networkMode: 'NONE' });
    const operations = fixture.service.operations();
    const target = { conversationId, __requestUserId: 7, __marAgentModels: [model] };
    await expect(operations['conversation.runtime.get']!(target)).resolves.toMatchObject({
      browser: { apiVersion: 1 }
    });
    const original = ConversationTemplates.prototype.loadTemplateVersion;
    const load = vi
      .spyOn(ConversationTemplates.prototype, 'loadTemplateVersion')
      .mockImplementation(async function (this: ConversationTemplates, id, templateId) {
        const version = await original.call(this, id, templateId);
        if (id === previous) {
          load.mockRestore();
          await operations['conversation.runtime.message']!({
            ...target,
            clientMessageId: 'upgrade-during-read',
            prompt: 'Continue offline.',
            attachmentIds: []
          });
        }
        return version;
      });
    try {
      await expect(operations['conversation.runtime.get']!(target)).rejects.toThrow(
        'CONVERSATION_TEMPLATE_CONFLICT'
      );
      expect(fixture.store.requireConversation(7, conversationId).activeVersionId).toBe(
        'version-2'
      );
      const current = await operations['conversation.runtime.get']!(target);
      expect(current).not.toHaveProperty('browser');
    } finally {
      load.mockRestore();
      fixture.completeRun({ status: 'SUCCEEDED', completedAt: 4000 });
      await fixture.service.dispose();
    }
  });

  it('settles an accepted Run even if the offline upgrade cannot finish browser cleanup', async () => {
    const fixture = await watchFixture(undefined, undefined, undefined, 'UNRESTRICTED');
    const conversationId = await createConversation(fixture);
    await seedUpgradeVersion(fixture.database, fixture.store, { networkMode: 'NONE' });
    fixture.browserClose.mockRejectedValueOnce(new Error('BROWSER_CLOSE_FAILED'));
    await fixture.service.operations()['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'browser-close-failure',
      prompt: 'Continue offline.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    expect(fixture.browserClose).toHaveBeenCalledWith(conversationId);
    expect(fixture.store.requireConversation(7, conversationId).activeVersionId).toBe('version-2');
    fixture.completeRun({ status: 'SUCCEEDED', completedAt: 4000 });
    await vi.waitFor(() => expect(fixture.service.active).toBe(false));
  });

  it('publishes self-contained configuration and template upgrade events', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    await fixture.service.operations()['conversation.runtime.watch']!({
      conversationId,
      mode: 'initial',
      workbenchConnectionId: 'connection-state',
      watchId: 'watch-state-1',
      __workspaceWatchSessionHash: 'session-hash',
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    await vi.waitFor(() =>
      expect(
        fixture.frames.filter((frame) => frame.type === 'watch.conversation.snapshot')
      ).toHaveLength(1)
    );

    await fixture.service.operations()['conversation.runtime.config.update']!({
      conversationId,
      modelId: 'model-1',
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    await seedUpgradeVersion(fixture.database, fixture.store);
    await fixture.service.operations()['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'message-upgrade-event',
      prompt: 'Use the upgraded template.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });

    await vi.waitFor(() =>
      expect(fixture.frames.filter((frame) => frame.type === 'watch.conversation.event')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event: expect.objectContaining({
              payload: expect.objectContaining({
                kind: 'configuration',
                conversation: expect.objectContaining({ id: conversationId, modelId: 'model-1' })
              })
            })
          }),
          expect.objectContaining({
            event: expect.objectContaining({
              payload: expect.objectContaining({
                kind: 'upgrade',
                upgrade: expect.objectContaining({
                  status: 'SUCCEEDED',
                  previousVersionId: 'version-1',
                  activeVersionId: 'version-2'
                })
              })
            })
          })
        ])
      )
    );
  });

  it('still publishes a terminal Run when file reconciliation fails safely', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    await fixture.service.operations()['conversation.runtime.watch']!({
      conversationId,
      mode: 'initial',
      workbenchConnectionId: 'connection-failed-files',
      watchId: 'watch-failed-files',
      __workspaceWatchSessionHash: 'session-hash',
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    await vi.waitFor(() =>
      expect(
        fixture.frames.filter((frame) => frame.type === 'watch.conversation.snapshot')
      ).toHaveLength(1)
    );
    await fixture.service.operations()['conversation.runtime.message']!({
      conversationId,
      clientMessageId: 'message-failed-files',
      prompt: 'Finish despite an invalid file.',
      attachmentIds: [],
      __requestUserId: 7,
      __marAgentModel: model,
      __marAgentModels: [model]
    });
    const paths = fixture.store.pathsForConversation(7, conversationId);
    const outside = join(fixture.store.rootDirectory, '..', 'outside-file.txt');
    await writeFile(outside, 'outside');
    await symlink(outside, join(paths.filesDirectory, 'invalid.txt'));
    fixture.completeRun({ status: 'SUCCEEDED', completedAt: 2_300 });

    await vi.waitFor(() =>
      expect(fixture.frames.filter((frame) => frame.type === 'watch.conversation.event')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event: expect.objectContaining({
              payload: expect.objectContaining({
                kind: 'run',
                run: expect.objectContaining({ status: 'SUCCEEDED', completedAt: 2_300 })
              })
            })
          })
        ])
      )
    );
  });

  it('releases the active Hosted Watch when the conversation is permanently deleted', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    const watch = fixture.service.operations()['conversation.runtime.watch']!;
    await watch({
      conversationId,
      mode: 'initial',
      workbenchConnectionId: 'connection-delete',
      watchId: 'watch-delete-1',
      __workspaceWatchSessionHash: 'session-hash',
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    await vi.waitFor(() =>
      expect(
        fixture.frames.filter((frame) => frame.type === 'watch.conversation.snapshot')
      ).toHaveLength(1)
    );

    await fixture.service.operations()['conversation.runtime.delete']!({
      conversationId,
      __requestUserId: 7
    });
    expect(
      fixture.service.publishRuntimeEvent(conversationId, {
        kind: 'RUN',
        executionId: 'after-delete',
        sequence: 10,
        createdAt: 3_000,
        payload: { status: 'RUNNING' }
      })
    ).toBe(false);
    await expect(
      watch({
        conversationId,
        mode: 'renew',
        workbenchConnectionId: 'connection-delete',
        watchId: 'watch-delete-1',
        __workspaceWatchSessionHash: 'session-hash',
        __requestUserId: 7,
        __marAgentModels: [model]
      })
    ).rejects.toThrow('CONVERSATION_NOT_AUTHORIZED');
  });

  it('shares one Session Watch slot with native sessions and replaces leases in both directions', async () => {
    const fixture = await watchFixture();
    const conversationId = await createConversation(fixture);
    const nativeFrames: unknown[] = [];
    const session = {
      id: 'session-native-1',
      workspaceId: 'workspace-1',
      externalSessionId: 'external-native-1'
    } as NodeAgentSession;
    const native = createTestSessionWatch({
      resolve: async () => session,
      hasActiveRun: () => false,
      refreshActivity: async () => undefined,
      present: () => ({ activity: 'IDLE' }),
      readPage: async () => ({ turns: [] }),
      emitSession: vi.fn(),
      emitPage: vi.fn(),
      emitWatchEvent: (event) => nativeFrames.push(event),
      nodeId: () => 'node-1',
      nodeGeneration: () => 'generation-hosted',
      sessionWatchSlots: fixture.slots
    });
    const nativeWatch = native.operations()['session.watch']!;

    await nativeWatch({
      sessionId: session.id,
      workspaceId: session.workspaceId,
      workbenchConnectionId: 'connection-shared',
      watchId: 'watch-native-1',
      mode: 'initial',
      __workspaceWatchSessionHash: 'session-hash'
    });
    await vi.waitFor(() => expect(nativeFrames).toHaveLength(1));

    await fixture.service.operations()['conversation.runtime.watch']!({
      conversationId,
      mode: 'initial',
      workbenchConnectionId: 'connection-shared',
      watchId: 'watch-hosted-2',
      __workspaceWatchSessionHash: 'session-hash',
      __requestUserId: 7,
      __marAgentModels: [model]
    });
    await vi.waitFor(() =>
      expect(
        fixture.frames.filter(
          (frame) =>
            frame.type === 'watch.conversation.snapshot' &&
            frame.workbenchConnectionId === 'connection-shared'
        )
      ).toHaveLength(1)
    );
    expect(
      native.emitRealtime(session.id, {
        sequence: 1,
        category: 'run',
        payload: { run: { id: 'run-native' } }
      })
    ).toBe(false);

    await nativeWatch({
      sessionId: session.id,
      workspaceId: session.workspaceId,
      workbenchConnectionId: 'connection-shared',
      watchId: 'watch-native-2',
      mode: 'initial',
      __workspaceWatchSessionHash: 'session-hash'
    });
    const conversationEventCount = fixture.frames.filter(
      (frame) => frame.type === 'watch.conversation.event'
    ).length;
    fixture.service.publishRuntimeEvent(conversationId, {
      kind: 'RUN',
      executionId: 'run-2',
      sequence: 3,
      createdAt: 2_200,
      payload: { status: 'RUNNING' }
    });
    expect(
      fixture.frames.filter((frame) => frame.type === 'watch.conversation.event')
    ).toHaveLength(conversationEventCount);
    await expect(
      fixture.service.operations()['conversation.runtime.watch']!({
        conversationId,
        mode: 'renew',
        workbenchConnectionId: 'connection-shared',
        watchId: 'watch-hosted-2',
        __workspaceWatchSessionHash: 'session-hash',
        __requestUserId: 7,
        __marAgentModels: [model]
      })
    ).rejects.toThrow('SESSION_WATCH_NOT_FOUND');
    native.clear();
  });
});

const model: MarAgentRuntimeModelConfiguration = {
  ...runtimeModelDefaults,
  id: 'model-1',
  name: 'Model One',
  protocol: 'OPENAI_RESPONSES',
  baseUrl: 'https://models.example.test/v1',
  credential: { type: 'INLINE_API_KEY', value: 'secret' },
  modelId: 'model-one',
  contextWindowTokens: 100_000,
  maxOutputTokens: 4096,
  inputCapabilities: ['TEXT'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: ['high'],
  hostedWebSearch: false,
  responsesPreviousResponseId: false,
  enabled: true
};

const modelTwo: MarAgentRuntimeModelConfiguration = {
  ...model,
  id: 'model-2',
  name: 'Model Two',
  credential: { type: 'INLINE_API_KEY', value: 'secret-2' },
  modelId: 'model-two'
};

const draft: ConversationTemplateDraft = {
  templateId: 'template-1',
  nodeId: 'node-1',
  workspaceId: 'workspace-1',
  revision: 1,
  name: 'Research',
  description: 'Research template',
  allowedModels: [{ modelId: 'model-1', name: 'Model One' }],
  defaultModelId: 'model-1',
  connectorIds: [],
  networkMode: 'NONE',
  quotas: {
    maxStorageBytes: 1_000_000,
    maxUploadBytes: 100_000
  },
  updatedAt: 1_000
};

async function watchFixture(
  now?: () => number,
  projectQuota?: import('../../src/hosting/conversation-quota.js').ConversationQuota,
  temporaryEnvironment?: import('../../src/mcp/secret-environment.js').TemporaryEnvironmentReader,
  networkMode: ConversationTemplateDraft['networkMode'] = draft.networkMode
) {
  const directory = await mkdtemp(join(tmpdir(), 'mar-node-hosted-watch-'));
  directories.push(directory);
  const dataDirectory = join(directory, 'data');
  const database = new NodeDatabase(join(directory, 'node.sqlite'), 'node-1');
  const store = new ConversationStore({
    ...(projectQuota ? { projectQuota } : {}),
    dataDirectory,
    rootDirectory: join(dataDirectory, 'hosted'),
    nodeId: 'node-1',
    database
  });
  await store.initialize();
  await seedVersion(database, store, networkMode);
  let completeRun!: (completion: {
    status: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED';
    completedAt: number;
  }) => void;
  const completion = new Promise<{
    status: 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED';
    completedAt: number;
  }>((resolve) => {
    completeRun = resolve;
  });
  const runtime = {
    createSession: vi.fn<ConversationRuntime['createSession']>(async () => ({
      sessionId: 'session-hosted-1'
    })),
    history: vi.fn<ConversationRuntime['history']>(async () => ({
      turns: [],
      nextCursor: null
    })),
    pruneSessionHistory: vi.fn<ConversationRuntime['pruneSessionHistory']>(async () => ({
      pruned: false,
      previousBytes: 0,
      retainedBytes: 0,
      removedResourceCount: 0,
      reason: 'below_threshold'
    })),
    rollback: vi.fn<ConversationRuntime['rollback']>(async () => ({
      lastActivityAt: 2_000
    })),
    startRun: vi.fn<ConversationRuntime['startRun']>(async () => ({
      run: { id: 'run-1', status: 'RUNNING', startedAt: 2_000, completedAt: null },
      completion,
      cancel: vi.fn(() => true)
    })),
    releaseSession: vi.fn<ConversationRuntime['releaseSession']>(async () => undefined)
  } satisfies ConversationRuntime;
  const frames: Array<Record<string, unknown>> = [];
  const events: WorkbenchEvent[] = [];
  const slots = new SessionWatchSlotCoordinator();
  const ordinaryDelivery = vi.fn(() => true);
  const workbench = new WorkbenchEventService({
    send: (envelope) => events.push(envelope.payload as WorkbenchEvent),
    accepts: () => true,
    projection: {
      getRun: () => undefined,
      conversationTurnForRun: () => undefined,
      progress: () => {
        throw new Error('unexpected ordinary progress query');
      }
    },
    emitRealtime: ordinaryDelivery
  });
  let id = 0;
  const recentRuns = { projectConversation: vi.fn(), forgetConversation: vi.fn() };
  const publishFact = vi.fn();
  const admission = new AutomationExecutionAdmission({
    database: () => database.raw,
    execution: { prepare: vi.fn(), submit: vi.fn() },
    prepare: vi.fn(),
    permit: vi.fn(),
    checkAvailability: vi.fn(),
    publishFact
  });
  const scheduling = {
    publishFact,
    supportsAutomation: () => true,
    supportsNotification: () => true,
    beginConversation: vi.fn(async () => vi.fn()),
    removeConversationQueueItem: vi.fn(admission.removeConversationQueueItem.bind(admission)),
    observeConversation: vi.fn(admission.observeConversation.bind(admission)),
    wake: vi.fn()
  };
  const processExecutorFactory = vi.fn(
    (
      _input: import('../../src/hosting/conversation-templates.js').ConversationProcessExecutorInput
    ) => ({ spawn: vi.fn() }) as never
  );
  const automationTool = vi.fn();
  const browserClose = vi.fn(async (_id?: string): Promise<void> => {});
  const operator = new WorkbenchOperatorControl(vi.fn());
  const hosted = vi.spyOn(operator, 'hosted');
  const service = new ConversationNodeService({
    operator,
    browser: {
      capability: () => ({ apiVersion: 1, nodeGeneration: 'generation-hosted', ice: false }),
      close: browserClose,
      allowed: async () => false,
      execute: vi.fn()
    },
    ...(temporaryEnvironment ? { temporaryEnvironment } : {}),
    scheduling,
    personalAgentTool: async (request) => request,
    automationTool,
    recentRuns,
    database,
    store,
    runtime,
    nodeId: () => 'node-1',
    nodeGeneration: () => 'generation-hosted',
    sessionWatchSlots: slots,
    emitWatchEvent: (frame) => frames.push(frame as Record<string, unknown>),
    nextWorkbenchEvent: (payload) => workbench.next('conversation', payload),
    emitWorkbenchEvent: (event) => workbench.publish(event),
    processExecutorFactory,
    id: () => `conversation-${++id}`,
    ...(now === undefined ? {} : { now }),
    readImage: vi.fn(async () => undefined)
  });
  return {
    hosted,
    browserClose,
    automationTool,
    processExecutorFactory,
    database,
    store,
    runtime,
    frames,
    events,
    slots,
    recentRuns,
    service,
    scheduling,
    completeRun,
    workbench,
    ordinaryDelivery
  };
}

function rollbackTurn(id: string, text: string, before: string | null) {
  const userItemId = `${id}:user`;
  return {
    id,
    sessionId: 'session-hosted-1',
    runId: `run-${id}`,
    userItemId,
    status: 'SUCCEEDED' as const,
    model: 'model-1',
    effort: null,
    access: 'auto' as const,
    rewind: { before, after: id },
    items: [
      {
        id: userItemId,
        sessionId: 'session-hosted-1',
        turnId: id,
        runId: `run-${id}`,
        parentItemId: null,
        sourceSequence: null,
        revision: 0,
        kind: 'user_message' as const,
        status: 'COMPLETED' as const,
        payload: {
          clientMessageId: `message-${id}`,
          text,
          contexts: [],
          delivery: 'ACCEPTED'
        },
        startedAt: 1,
        completedAt: 2
      }
    ],
    startedAt: 1,
    completedAt: 2
  };
}

async function createConversation(fixture: Awaited<ReturnType<typeof watchFixture>>) {
  const result = (await fixture.service.operations()['conversation.runtime.create']!({
    templateId: 'template-1',
    clientRequestId: 'create-watch-1',
    __requestUserId: 7,
    __template: {
      id: 'template-1',
      nodeId: 'node-1',
      name: 'Research',
      description: 'Research template',
      status: 'ACTIVE',
      currentVersionId: 'version-1',
      available: true,
      createdAt: 1_000,
      updatedAt: 1_000
    },
    __marAgentModels: [model]
  })) as { conversation: { id: string } };
  return result.conversation.id;
}

function directoryChanges(
  fixture: Awaited<ReturnType<typeof watchFixture>>,
  conversationId: string
) {
  return fixture.database.raw
    .prepare(
      'SELECT change_json FROM conversation_directory_changes WHERE conversation_id=? ORDER BY id'
    )
    .all(conversationId)
    .map(
      ({ change_json }) =>
        JSON.parse(String(change_json)) as {
          readonly kind: string;
          readonly title?: string;
          readonly final?: boolean;
          readonly version: number;
        }
    );
}

async function seedUpgradeVersion(
  database: NodeDatabase,
  store: ConversationStore,
  draftOverride: Partial<ConversationTemplateDraft> = {}
) {
  const storageKey = 'template_version_2';
  const directory = store.templateVersionDirectory(storageKey);
  await Promise.all(
    ['content', 'content/files', 'content/scratch'].map((relativePath) =>
      mkdir(join(directory, relativePath), { recursive: true })
    )
  );
  const upgradedDraft = {
    ...draft,
    revision: 2,
    updatedAt: 1_500,
    ...draftOverride
  };
  const directories: string[] = [];
  const entries: Record<string, unknown>[] = [];
  const contentHash = createHash('sha256').update('').digest('hex');
  const manifest = {
    schemaVersion: 3,
    sourceWorkspacePath: '/projects/watch-template',
    templateId: 'template-1',
    versionId: 'version-2',
    versionNumber: 2,
    draftRevision: 2,
    hostPolicyVersion: 1,
    publishedByUserId: 1,
    publishedAt: 1_500,
    draft: upgradedDraft,
    directories,
    entries,
    contentHash
  };
  const manifestJson = JSON.stringify(manifest);
  const manifestHash = createHash('sha256').update(manifestJson).digest('hex');
  await writeFile(join(directory, 'manifest.json'), manifestJson);
  await sealTemplateFixture(directory);
  database.raw
    .prepare(
      `INSERT INTO conversation_template_versions
       (id,template_id,version_number,draft_revision,status,storage_key,manifest,content_hash,
        mcp_config_hash,manifest_hash,file_count,total_bytes,host_policy_version,published_by_user_id,
        published_at,reference_count)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)`
    )
    .run(
      'version-2',
      'template-1',
      2,
      2,
      'AVAILABLE',
      storageKey,
      manifestJson,
      contentHash,
      EMPTY_MCP_CONFIG_HASH,
      manifestHash,
      0,
      0,
      1,
      1,
      1_500
    );
}

async function seedVersion(
  database: NodeDatabase,
  store: ConversationStore,
  networkMode: ConversationTemplateDraft['networkMode']
) {
  const storageKey = 'template_version_1';
  const directory = store.templateVersionDirectory(storageKey);
  await Promise.all(
    ['content', 'content/files', 'content/scratch'].map((relativePath) =>
      mkdir(join(directory, relativePath), { recursive: true })
    )
  );
  const content = Buffer.from('hosted');
  const sha256 = createHash('sha256').update(content).digest('hex');
  await writeFile(join(directory, 'content', 'instructions.md'), content);
  const files = [
    {
      relativePath: 'instructions.md',
      size: content.byteLength,
      executable: false,
      sha256
    }
  ];
  const directories: string[] = [];
  const entries = files.map((file) => ({ kind: 'FILE' as const, ...file }));
  const contentHash = createHash('sha256')
    .update(
      entries
        .map(
          (entry) =>
            `FILE\0${entry.relativePath}\0${entry.size}\0${entry.executable ? 1 : 0}\0${entry.sha256}`
        )
        .join('\n')
    )
    .digest('hex');
  const manifest = {
    schemaVersion: 3,
    sourceWorkspacePath: '/projects/watch-template',
    templateId: 'template-1',
    versionId: 'version-1',
    versionNumber: 1,
    draftRevision: 1,
    hostPolicyVersion: 1,
    publishedByUserId: 1,
    publishedAt: 1_001,
    draft: { ...draft, networkMode },
    directories,
    entries,
    contentHash
  };
  const manifestJson = JSON.stringify(manifest);
  const manifestHash = createHash('sha256').update(manifestJson).digest('hex');
  await writeFile(join(directory, 'manifest.json'), manifestJson);
  await sealTemplateFixture(directory);
  database.raw
    .prepare(
      `INSERT INTO conversation_template_versions
       (id,template_id,version_number,draft_revision,status,storage_key,manifest,content_hash,
        mcp_config_hash,manifest_hash,file_count,total_bytes,host_policy_version,published_by_user_id,
        published_at,reference_count)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)`
    )
    .run(
      'version-1',
      'template-1',
      1,
      1,
      'AVAILABLE',
      storageKey,
      manifestJson,
      contentHash,
      EMPTY_MCP_CONFIG_HASH,
      manifestHash,
      files.length,
      content.byteLength,
      1,
      1,
      1_001
    );
}

const EMPTY_MCP_CONFIG_HASH = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';

async function sealTemplateFixture(path: string): Promise<void> {
  const metadata = await lstat(path);
  if (metadata.isDirectory()) {
    for (const entry of await readdir(path)) await sealTemplateFixture(join(path, entry));
    await chmod(path, 0o555);
    return;
  }
  await chmod(path, 0o444);
}

async function makeWritable(path: string): Promise<void> {
  const metadata = await lstat(path);
  if (metadata.isSymbolicLink()) return;
  if (metadata.isDirectory()) {
    await chmod(path, 0o700);
    for (const entry of await readdir(path)) await makeWritable(join(path, entry));
    return;
  }
  await chmod(path, 0o600);
}
