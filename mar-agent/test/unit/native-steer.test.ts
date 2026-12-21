import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalAgentHost, type AgentHost } from '../../src/host.js';
import {
  SecretValue,
  openAgentSessionCatalog,
  type AgentModelConfiguration
} from '../../src/index.js';
import { createAgentWithAdapter } from '../../src/sdk/agent.js';
import type { ModelAdapter, ModelEvent, ModelRequest } from '../../src/model/contracts.js';
import { JsonlSessionStore } from '../../src/session/store/index.js';

const pixelImage = {
  name: 'pixel.png',
  mimeType: 'image/png',
  dataBase64:
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII='
};

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(
  protocol: AgentModelConfiguration['protocol'],
  publishModelResource?: AgentHost['publishModelResource'],
  pauseAfterApply = false
) {
  const root = await mkdtemp(join(tmpdir(), 'mar-steer-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home'),
    workspace = join(root, 'workspace');
  await mkdir(workspace);
  await mkdir(home);
  const configuration: AgentModelConfiguration = {
    id: 'test',
    name: 'Test',
    protocol,
    baseUrl: 'https://example.test',
    apiKey: new SecretValue('test'),
    modelId: 'test',
    contextWindowTokens: 10_000,
    maxOutputTokens: 1000,
    inputCapabilities: ['TEXT', 'IMAGE'],
    outputCapabilities: ['TEXT'],
    reasoningEfforts: ['low'],
    defaultReasoningEffort: 'low',
    hostedWebSearch: false,
    useResourceUrl: publishModelResource !== undefined,
    enabled: true
  };
  const started = Promise.withResolvers<void>(),
    afterApply = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const requests: ModelRequest[] = [];
  let aborted = 0;
  const create = () =>
    createAgentWithAdapter(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace, publishModelResource }),
        models: [configuration]
      },
      () =>
        ({
          configuration,
          async *start(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
            requests.push({ ...request, messages: structuredClone(request.messages) });
            if (requests.length === 1) {
              yield {
                type: 'text.completed',
                itemId: 'prior-work',
                phase: 'commentary',
                text: 'Work completed before guidance'
              };
              signal.addEventListener(
                'abort',
                () => {
                  aborted++;
                },
                { once: true }
              );
              started.resolve();
              await Promise.race([
                release.promise,
                new Promise<void>((_, reject) =>
                  signal.addEventListener('abort', () => reject(signal.reason), { once: true })
                )
              ]);
            }
            if (requests.length === 2 && pauseAfterApply) {
              afterApply.resolve();
              await new Promise<void>((_, reject) =>
                signal.addEventListener('abort', () => reject(signal.reason), { once: true })
              );
            }
            yield {
              type: 'text.completed',
              itemId: 'text',
              phase: 'final_answer',
              text: 'answer-' + requests.length
            };
            yield { type: 'completed', reason: 'completed' };
          },
          async close() {}
        }) satisfies ModelAdapter
    );
  const agent = await create();
  cleanups.push(() => agent.dispose());
  const session = await agent.createSession({ workspace });
  const catalog = await openAgentSessionCatalog({ homeDirectory: home });
  cleanups.push(() => catalog.close());
  return {
    agent,
    session,
    catalog,
    home,
    started: started.promise,
    afterApply: afterApply.promise,
    release: () => release.resolve(),
    requests,
    create,
    aborted: () => aborted
  };
}

describe.each(['OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'] as const)(
  'native steer %s',
  (protocol) => {
    it.each(['continue', 'cancel', 'fail'] as const)(
      'waits for the first image input to commit or close before admission (%s)',
      async (outcome) => {
        const publishing = Promise.withResolvers<void>();
        const finishPublication = Promise.withResolvers<void>();
        const url = 'https://images.example.test/session/first.png';
        const f = await fixture(protocol, async () => {
          publishing.resolve();
          await finishPublication.promise;
          if (outcome === 'fail') throw new Error('Image publication failed');
          return { url, urlExpiresAt: Date.now() + 60_000 };
        });
        const handle = f.session.run({
          prompt: 'First input',
          clientMessageId: 'first',
          images: [pixelImage]
        });
        const request = {
          expectedExecutionId: handle.executionId,
          prompt: 'Correction',
          clientMessageId: 'second'
        };
        let receipt: ReturnType<typeof f.session.steer>;
        try {
          await Promise.race([
            publishing.promise,
            handle.result().then((result) => {
              throw new Error(result.status);
            })
          ]);
          const settled = vi.fn();
          receipt = f.session.steer(request).then((result) => {
            settled(result);
            return result;
          });
          expect(
            await f.session.steer({ ...request, expectedExecutionId: 'another-execution' })
          ).toEqual({ status: 'notAccepted' });
          expect(settled).not.toHaveBeenCalled();
          expect(f.requests).toHaveLength(0);
          if (outcome === 'cancel') {
            handle.cancel();
            expect(await receipt).toEqual({ status: 'notAccepted' });
          }
        } finally {
          finishPublication.resolve();
          f.release();
        }
        if (outcome !== 'continue') {
          expect(await receipt).toEqual({ status: 'notAccepted' });
          expect(await handle.result()).toMatchObject({
            status: outcome === 'cancel' ? 'cancelled' : 'failed'
          });
          expect(f.requests).toHaveLength(0);
        } else {
          expect(await receipt).toMatchObject({ status: 'accepted' });
          expect(await handle.result()).toMatchObject({ status: 'completed' });
          const users = f.requests[0]!.messages.filter((m) => m.role === 'user' && !m.contextKind);
          expect(users.map((m) => m.content)).toEqual(['First input', 'Correction']);
          for (const message of users) expect(message.metadata?.receivedAt).toBeDefined();
          expect(users[0]!.images).toMatchObject([{ url }]);
          expect(users[1]!.images).toBeUndefined();
          const history = await f.catalog.history(f.session.id, { limit: 100 });
          expect(
            history.entries
              .filter((entry) => entry.kind === 'user')
              .map((entry) => entry.clientMessageId)
          ).toEqual(['first', 'second']);
        }
      }
    );

    it.each([false, true])(
      'rolls back only the selected steer and preserves earlier work and pending input (applied=%s)',
      async (applied) => {
        const f = await fixture(protocol, undefined, applied);
        const handle = f.session.run({ prompt: 'initial' });
        await f.started;
        await f.session.steer({
          expectedExecutionId: handle.executionId,
          prompt: 'keep guidance',
          clientMessageId: 'keep-guidance'
        });
        const store = await JsonlSessionStore.open(f.home);
        cleanups.push(() => store.close());
        const prefix = await store.read(f.session.id);
        const receipt = await f.session.steer({
          expectedExecutionId: handle.executionId,
          prompt: 'remove guidance',
          clientMessageId: 'remove-guidance'
        });
        if (receipt.status !== 'accepted') throw new Error('Missing receipt');
        if (applied) {
          f.release();
          await Promise.race([
            f.afterApply,
            handle.result().then(() => {
              throw new Error('Execution ended before applying steer');
            })
          ]);
        }
        handle.cancel();
        expect(await handle.result()).toMatchObject({ status: 'cancelled' });
        await f.agent.dispose();
        await f.catalog.rollback(f.session.id, {
          beforeInput: { turnId: receipt.entry.turnId, clientMessageId: 'remove-guidance' }
        });
        expect(await store.read(f.session.id)).toEqual(
          prefix.filter((record) => record.type !== 'responses.continuation')
        );
        const history = await f.catalog.history(f.session.id, { limit: 100 });
        expect(
          history.entries.filter((entry) => entry.kind === 'user').map((entry) => entry.text)
        ).toEqual(['initial', 'keep guidance']);
        expect(
          history.entries.some(
            (entry) =>
              entry.kind === 'event' &&
              entry.event.type === 'message.completed' &&
              entry.event.text === 'Work completed before guidance'
          )
        ).toBe(true);
        const reopened = await f.create();
        cleanups.push(() => reopened.dispose());
        const session = await reopened.openSession(f.session.id);
        expect(await session.run({ prompt: 'continue' }).result()).toMatchObject({
          status: 'completed'
        });
        expect(
          f.requests
            .at(-1)!
            .messages.filter((message) => message.role === 'user' && !message.contextKind)
            .map((message) => message.content)
        ).toEqual(['initial', 'keep guidance', 'continue']);
        await session.run({ prompt: 'continue again' }).result();
        expect(
          f.requests.at(-1)!.messages.filter((message) => message.content === 'keep guidance')
        ).toHaveLength(1);
        expect(
          f.requests.at(-1)!.messages.some((message) => message.content === 'remove guidance')
        ).toBe(false);
      }
    );
    it('runs a branch independently while the source is still streaming', async () => {
      const f = await fixture(protocol);
      const source = f.session.run({ prompt: 'still working' });
      try {
        await f.started;
        const branch = await f.catalog.fork(f.session.id, {
          boundaryTurnId: source.turnId!,
          beforeTurn: true,
          title: 'Discussion'
        });
        const session = await f.agent.openSession(branch.id);
        expect(await session.run({ prompt: 'side question' }).result()).toMatchObject({
          status: 'completed'
        });
        expect(JSON.stringify(f.requests.at(-1)?.messages)).not.toContain('still working');
        expect(f.aborted()).toBe(0);
        const message = (await f.catalog.history(f.session.id)).entries.find(
          (entry) => entry.kind === 'event' && entry.event.type === 'message.completed'
        );
        if (message?.kind !== 'event') throw new Error('Missing commentary');
        const steer = await f.session.steer({
          expectedExecutionId: source.executionId,
          prompt: 'later guidance',
          clientMessageId: 'later'
        });
        if (steer.status !== 'accepted' || !steer.entry.recordId) throw new Error('Missing input');
        await expect(
          f.catalog.fork(f.session.id, {
            boundaryTurnId: source.turnId!,
            title: 'Invalid',
            messageBoundary: { kind: 'afterMessage', id: steer.entry.recordId }
          })
        ).rejects.toMatchObject({ code: 'MAR_AGENT_REWIND_TARGET_INVALID' });
        for (const point of [
          { kind: 'afterMessage', id: message.event.eventId },
          { kind: 'beforeInput', id: steer.entry.recordId }
        ] as const) {
          const copy = await f.catalog.fork(f.session.id, {
            boundaryTurnId: source.turnId!,
            title: 'Partial',
            messageBoundary: point
          });
          const discussion = await f.agent.openSession(copy.id);
          expect((await discussion.run({ prompt: 'discuss' }).result()).status).toBe('completed');
          const contents = f.requests.at(-1)!.messages.map((m) => m.content);
          expect(contents).toContain('Work completed before guidance');
          expect(contents).not.toContain('later guidance');
        }
        expect(f.aborted()).toBe(0);
      } finally {
        f.release();
      }
      expect(await source.result()).toMatchObject({ status: 'completed' });
      expect(JSON.stringify(await f.catalog.history(f.session.id))).not.toContain('side question');
    });
    it('forks a receive/apply difference without duplicating or losing its input', async () => {
      const f = await fixture(protocol);
      const handle = f.session.run({ prompt: 'initial' });
      await Promise.race([
        f.started,
        handle.result().then((r) => {
          throw new Error(JSON.stringify(r));
        })
      ]);
      const receipt = await f.session.steer({
        expectedExecutionId: handle.executionId,
        prompt: 'fork guidance',
        clientMessageId: 'fork'
      });
      if (receipt.status !== 'accepted') throw new Error('Missing receipt');
      handle.cancel();
      await handle.result();
      const pendingFork = await f.catalog.fork(f.session.id, {
        title: 'Pending fork',
        boundaryTurnId: receipt.entry.turnId
      });
      const pendingSession = await f.agent.openSession(pendingFork.id);
      expect(await pendingSession.run({ prompt: 'branch one' }).result()).toMatchObject({
        status: 'completed'
      });
      expect(f.requests.at(-1)!.messages.filter((m) => m.content === 'fork guidance')).toHaveLength(
        1
      );
      const branchHistory = await f.catalog.history(pendingFork.id, { limit: 100 });
      const lastUser = branchHistory.entries.findLast((e) => e.kind === 'user')!;
      const appliedFork = await f.catalog.fork(pendingFork.id, {
        title: 'Applied fork',
        boundaryTurnId: lastUser.turnId!
      });
      const appliedSession = await f.agent.openSession(appliedFork.id);
      expect(await appliedSession.run({ prompt: 'branch two' }).result()).toMatchObject({
        status: 'completed'
      });
      expect(f.requests.at(-1)!.messages.filter((m) => m.content === 'fork guidance')).toHaveLength(
        1
      );
    });
    it('keeps pending input and private image references through an independent Compact and restart', async () => {
      const published = {
        url: 'https://images.example.test/session/steer.png?signature=stable',
        urlExpiresAt: Date.now() + 60_000
      };
      const publishModelResource = vi.fn(async () => published);
      const f = await fixture(protocol, publishModelResource);
      const handle = f.session.run({ prompt: 'initial' });
      await Promise.race([
        f.started,
        handle.result().then((r) => {
          throw new Error(JSON.stringify(r));
        })
      ]);
      await f.session.steer({
        expectedExecutionId: handle.executionId,
        prompt: 'pending image',
        clientMessageId: 'image',
        images: [pixelImage]
      });
      expect(publishModelResource).toHaveBeenCalledTimes(1);
      handle.cancel();
      await handle.result();
      expect(await f.session.compact().result()).toMatchObject({ status: 'completed' });
      const store = await JsonlSessionStore.open(f.home);
      cleanups.push(() => store.close());
      const records = await store.read(f.session.id);
      const checkpoint = records.findLast((r) => r.type === 'compact.completed')!;
      expect((checkpoint.payload as Record<string, unknown>).pendingInputs).toHaveLength(1);
      expect(JSON.stringify(checkpoint.payload)).not.toContain(pixelImage.dataBase64);
      await f.agent.dispose();
      const agent = await f.create();
      cleanups.push(() => agent.dispose());
      const session = await agent.openSession(f.session.id);
      await session.run({ prompt: 'fresh' }).result();
      const users = f.requests.at(-1)!.messages.filter((m) => m.role === 'user' && !m.contextKind);
      expect(users.map((m) => m.content).slice(-2)).toEqual(['pending image', 'fresh']);
      const restored = users.find((m) => m.content === 'pending image')!.images!;
      expect(restored).toMatchObject([{ mimeType: pixelImage.mimeType, ...published }]);
      expect(restored[0]).not.toHaveProperty('dataBase64');
      expect(publishModelResource).toHaveBeenCalledTimes(1);
    });

    it('stops a failed application before another model request and retains the input for retry', async () => {
      const f = await fixture(protocol);
      const handle = f.session.run({ prompt: 'initial' });
      await Promise.race([
        f.started,
        handle.result().then((r) => {
          throw new Error(JSON.stringify(r));
        })
      ]);
      await f.session.steer({
        expectedExecutionId: handle.executionId,
        prompt: 'persist me',
        clientMessageId: 'failure'
      });
      const append = JsonlSessionStore.prototype.append;
      const fault = vi.spyOn(JsonlSessionStore.prototype, 'append').mockImplementation(function (
        this: JsonlSessionStore,
        ...args
      ) {
        if (
          args[1].type === 'model.context' &&
          (args[1].payload as Record<string, unknown>).inputRef
        )
          return Promise.reject(new Error('application write failed'));
        return append.apply(this, args);
      });
      try {
        f.release();
        expect(await handle.result()).toMatchObject({ status: 'failed' });
        expect(f.requests).toHaveLength(1);
      } finally {
        fault.mockRestore();
      }
      await f.session.run({ prompt: 'retry' }).result();
      expect(f.requests.at(-1)!.messages.filter((m) => m.content === 'persist me')).toHaveLength(1);
    });
    it('echoes one durable input immediately and only applies after the complete response', async () => {
      const f = await fixture(protocol);
      const handle = f.session.run({ prompt: 'initial', permissionMode: 'full-access' });
      await Promise.race([
        f.started,
        handle.result().then((r) => {
          throw new Error(JSON.stringify(r));
        })
      ]);
      const input = {
        expectedExecutionId: handle.executionId,
        prompt: 'visible guidance',
        modelText: 'model guidance',
        clientMessageId: 'steer-1'
      };
      const receipt = await f.session.steer(input);
      expect(receipt).toMatchObject({
        status: 'accepted',
        entry: { text: 'visible guidance', executionId: handle.executionId }
      });
      expect(await f.session.steer(input)).toEqual(receipt);
      const history = await f.catalog.history(f.session.id, { limit: 100 });
      expect(
        history.entries.filter((e) => e.kind === 'user').map((e) => e.kind === 'user' && e.text)
      ).toEqual(['initial', 'visible guidance']);
      expect(f.requests).toHaveLength(1);
      expect(f.aborted()).toBe(0);
      f.release();
      expect(await handle.result()).toMatchObject({ status: 'completed', finalAnswer: 'answer-2' });
      expect(
        f.requests[1]!.messages.filter((m) => m.role === 'user' && !m.contextKind).map(
          (m) => m.content
        )
      ).toEqual(['initial', 'model guidance']);
      const answers = (await f.catalog.history(f.session.id, { limit: 100 })).entries.flatMap(
        (entry) =>
          entry.kind === 'event' &&
          entry.event.type === 'message.completed' &&
          entry.event.phase === 'final_answer'
            ? [entry.event]
            : []
      );
      expect(answers.map((answer) => answer.text)).toEqual(['answer-1', 'answer-2']);
      expect(new Set(answers.map((answer) => answer.itemId)).size).toBe(2);
      const store = await JsonlSessionStore.open(f.home);
      cleanups.push(() => store.close());
      const records = await store.read(f.session.id);
      const received = records.filter(
        (r) => r.type === 'turn.user' && (r.payload as Record<string, unknown>).deferred === true
      );
      const applied = records.filter(
        (r) => r.type === 'model.context' && (r.payload as Record<string, unknown>).inputRef
      );
      expect(received).toHaveLength(1);
      expect(applied).toHaveLength(2);
      expect(applied.at(-1)!.payload).toMatchObject({ inputRef: received[0]!.recordId });
      expect(records.some((r) => r.type === 'input.received')).toBe(false);
    });

    it('recovers received-only input before the next RunInput and never reapplies it on warm reopen', async () => {
      const f = await fixture(protocol);
      const handle = f.session.run({ prompt: 'initial' });
      await Promise.race([
        f.started,
        handle.result().then((r) => {
          throw new Error(JSON.stringify(r));
        })
      ]);
      await f.session.steer({
        expectedExecutionId: handle.executionId,
        prompt: 'pending',
        clientMessageId: 'pending-1'
      });
      handle.cancel();
      expect(await handle.result()).toMatchObject({ status: 'cancelled' });
      await f.agent.dispose();
      const reopened = await f.create();
      cleanups.push(() => reopened.dispose());
      const session = await reopened.openSession(f.session.id);
      expect(await session.run({ prompt: 'new request' }).result()).toMatchObject({
        status: 'completed'
      });
      expect(
        f.requests
          .at(-1)!
          .messages.filter((m) => m.role === 'user' && !m.contextKind)
          .map((m) => m.content)
      ).toEqual(['initial', 'pending', 'new request']);
      const warm = await reopened.openSession(f.session.id);
      await warm.run({ prompt: 'again' }).result();
      expect(f.requests.at(-1)!.messages.filter((m) => m.content === 'pending')).toHaveLength(1);
    });
  }
);
