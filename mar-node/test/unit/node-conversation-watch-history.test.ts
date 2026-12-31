import {
  model,
  watchFixture,
  createConversation,
  seedUpgradeVersion
} from './support/node-conversation-watch-fixture.js';
import { randomUUID } from 'node:crypto';
import { lstat, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type {
  MarAgentRuntimeModelConfiguration,
  WorkbenchEvent
} from '../../../packages/protocol/src/index.js';
import { intelligentUiReplyGuidance } from '../../src/runner/intelligent-ui.js';
import { projectPreparedExecution } from '../../src/service/node-prepared-execution.js';
const modelTwo: MarAgentRuntimeModelConfiguration = {
  ...model,
  id: 'model-2',
  name: 'Model Two',
  credential: { type: 'INLINE_API_KEY', value: 'secret-2' },
  modelId: 'model-two'
};

describe('Node hosted conversation watch', () => {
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
      __projectContext: { name: 'Forgery' },
      personalInstructions: 'Forged'
    };
    const operation = 'conversation.runtime.message';
    expect(projectPreparedExecution(operation, body, undefined, undefined)).not.toHaveProperty(
      '__projectContext'
    );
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
        {
          projectContext: { name: 'Pine', summary: 'Private decision' },
          personalInstructions: 'Account guidance',
          model: { catalog: [model] }
        },
        undefined
      )
    );
    const input = fixture.runtime.startRun.mock.calls[0]![0];
    expect(input).toMatchObject({
      projectContext: { name: 'Pine', summary: 'Private decision' },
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
});
