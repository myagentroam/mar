import { mkdtemp, mkdir, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalAgentHost } from '../../src/host.js';
import {
  SecretValue,
  openAgentSessionCatalog,
  type AgentModelConfiguration
} from '../../src/index.js';
import { createAgentWithAdapter } from '../../src/sdk/agent.js';
import { SessionRuntime } from '../../src/sdk/session-runtime.js';
import type { AgentExtension } from '../../src/extensions/contracts.js';
import type { AgentEvent } from '../../src/runtime/events.js';
import type { ModelAdapter, ModelEvent, ModelRequest } from '../../src/model/contracts.js';
import { JsonlSessionStore } from '../../src/session/store/index.js';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type ModelScript = (
  request: ModelRequest,
  index: number,
  signal: AbortSignal,
  release: Promise<void>
) => AsyncIterable<ModelEvent>;

interface FixtureOptions {
  extensions?: readonly AgentExtension[];
  hostFactory?: (input: { homeDirectory: string; workspace: string }) => LocalAgentHost;
  script?: ModelScript;
}

async function waitForRelease(release: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  let abort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason ?? new Error('Execution aborted.'));
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    await Promise.race([release, aborted]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function* answerScript(
  _request: ModelRequest,
  index: number,
  signal: AbortSignal,
  release: Promise<void>
): AsyncIterable<ModelEvent> {
  if (index === 0) await waitForRelease(release, signal);
  yield {
    type: 'text.completed',
    itemId: 'answer-' + index,
    phase: 'final_answer',
    text: 'answer-' + index
  };
  yield { type: 'completed', reason: 'completed' };
}

async function fixture(options: FixtureOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mar-steer-boundaries-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const homeDirectory = join(root, 'home');
  const workspace = join(root, 'workspace');
  await mkdir(homeDirectory);
  await mkdir(workspace);
  const configuration: AgentModelConfiguration = {
    id: 'test',
    name: 'Test',
    protocol: 'ANTHROPIC_MESSAGES',
    baseUrl: 'https://example.test',
    apiKey: new SecretValue('test'),
    modelId: 'test',
    contextWindowTokens: 10_000,
    maxOutputTokens: 1000,
    inputCapabilities: ['TEXT'],
    outputCapabilities: ['TEXT'],
    reasoningEfforts: [],
    defaultReasoningEffort: 'medium',
    hostedWebSearch: false,
    enabled: true
  };
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const requests: ModelRequest[] = [];
  const host =
    options.hostFactory?.({ homeDirectory, workspace }) ??
    new LocalAgentHost({ homeDirectory, workspace });
  const script = options.script ?? answerScript;
  const create = () =>
    createAgentWithAdapter(
      {
        mode: 'normal',
        host,
        models: [configuration],
        ...(options.extensions ? { extensions: options.extensions } : {})
      },
      () =>
        ({
          configuration,
          async *start(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
            const index = requests.length;
            requests.push({ ...request, messages: structuredClone(request.messages) });
            if (index === 0) started.resolve();
            yield* script(request, index, signal, release.promise);
          },
          async close() {}
        }) satisfies ModelAdapter
    );
  const agent = await create();
  cleanups.push(() => agent.dispose());
  const session = await agent.createSession({ workspace });
  const catalog = await openAgentSessionCatalog({ homeDirectory });
  cleanups.push(() => catalog.close());
  return {
    agent,
    catalog,
    create,
    homeDirectory,
    host,
    release: () => release.resolve(),
    requests,
    session,
    started: started.promise,
    workspace
  };
}

async function waitForGate(
  handle: { result(): Promise<unknown> },
  gate: Promise<void>,
  label: string
) {
  await Promise.race([
    gate,
    handle.result().then((result) => {
      throw new Error(
        label + ' was not reached before execution settled: ' + JSON.stringify(result)
      );
    })
  ]);
}

it('persists trusted host artifacts in the live turn only before termination', async () => {
  const f = await fixture();
  const run = f.session.run({ prompt: 'report' });
  const live: AgentEvent[] = [];
  const reading = (async () => {
    for await (const event of run) live.push(event);
  })();
  await f.started;
  await run.publishArtifact!('report', { label: 'verified' });
  f.release();
  await reading;
  await run.result();
  const event = live.find((e) => e.type === 'host.artifact');
  expect(event).toMatchObject({ turnId: run.turnId, name: 'report', data: { label: 'verified' } });
  const page = await f.catalog.history(f.session.id, { limit: 100 });
  expect(page.entries).toContainEqual(expect.objectContaining({ event }));
  await expect(run.publishArtifact!('late', {})).rejects.toMatchObject({
    code: 'MAR_AGENT_CANCELLED'
  });
});

describe('initial input commit evidence on cancellation', () => {
  it('persists public text and restores the separate model text on a later execution', async () => {
    const f = await fixture();
    f.release();
    const handle = f.session.run({
      prompt: 'User text',
      modelText: 'Model text with attachment location',
      clientMessageId: 'with-model-text'
    });
    await expect(handle.initialInputCommit()).resolves.toBe(true);
    await expect(handle.result()).resolves.toMatchObject({ status: 'completed' });
    expect(userContents(f.requests[0]!)).toEqual(['Model text with attachment location']);
    const history = await userHistory(f);
    expect(history).toMatchObject([{ text: 'User text' }]);
    expect(handle.initialInputTimestamp).toBe(history[0]!.timestamp);
    const stamp = f.requests[0]!.messages.find((m) => m.metadata?.source === 'user')!.metadata!
      .receivedAt!;
    expect(Date.parse(stamp)).toBe(Math.floor(Date.parse(history[0]!.timestamp) / 1000) * 1000);
    await f.agent.dispose();
    const reopened = await f.create();
    cleanups.push(() => reopened.dispose());
    const session = await reopened.openSession(f.session.id);
    await expect(session.run({ prompt: 'next input' }).result()).resolves.toMatchObject({
      status: 'completed'
    });
    expect(userContents(f.requests[1]!)).toEqual([
      'Model text with attachment location',
      'next input'
    ]);
  });

  it('acknowledges while host preparation is blocked and keeps one message after Stop', async () => {
    const entered = Promise.withResolvers<void>();
    const f = await fixture({
      hostFactory: (options) => {
        const host = new LocalAgentHost(options);
        vi.spyOn(host, 'prepareExecution').mockImplementationOnce(async (_sessionId, signal) => {
          entered.resolve();
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        });
        return host;
      }
    });
    const handle = f.session.run({ prompt: 'accepted before MCP', clientMessageId: 'durable' });
    await waitForGate(handle, entered.promise, 'host preparation');
    await expect(handle.initialInputCommit()).resolves.toBe(true);
    handle.cancel();
    await expect(handle.result()).resolves.toMatchObject({
      status: 'cancelled',
      initialInputCommitted: true
    });
    expect(await userHistory(f)).toMatchObject([
      { text: 'accepted before MCP', clientMessageId: 'durable' }
    ]);
    expect(f.requests).toEqual([]);
    await f.agent.dispose();
    const reopened = await f.create();
    cleanups.push(() => reopened.dispose());
    const session = await reopened.openSession(f.session.id);
    f.release();
    await expect(session.run({ prompt: 'next authorized input' }).result()).resolves.toMatchObject({
      status: 'completed'
    });
    expect(userContents(f.requests[0]!)).toEqual(['next authorized input']);
  });

  it.each([false, true])('reports whether the initial input was saved (%s)', async (committed) => {
    const f = await fixture();
    const handle = f.session.run({ prompt: 'cancelled input', clientMessageId: 'input-to-stop' });
    if (committed) await waitForGate(handle, f.started, 'initial model request');
    handle.cancel();
    await expect(handle.result()).resolves.toMatchObject({
      status: 'cancelled',
      initialInputCommitted: committed
    });
    const history = await f.catalog.history(f.session.id);
    expect(history.entries.some((entry) => entry.kind === 'user')).toBe(committed);
  });

  it('acknowledges a complete write before sync and retains the input on Stop', async () => {
    const f = await fixture();
    const probe = await open(join(f.homeDirectory, 'sync-probe'), 'w');
    const prototype = Object.getPrototypeOf(probe);
    await probe.close();
    const prompt = 'stop after the complete write';
    const syncing = Promise.withResolvers<void>();
    const allowSync = Promise.withResolvers<void>();
    const write = prototype.write;
    const sync = prototype.sync;
    const inputFiles = new WeakSet<object>();
    const writeSpy = vi.spyOn(prototype, 'write').mockImplementation(function (
      this: object,
      ...args: unknown[]
    ) {
      if (Buffer.isBuffer(args[0]) && args[0].includes(prompt)) inputFiles.add(this);
      return write.apply(this, args);
    });
    const syncSpy = vi.spyOn(prototype, 'sync').mockImplementation(async function (this: object) {
      if (inputFiles.has(this)) {
        syncing.resolve();
        await allowSync.promise;
      }
      return sync.call(this);
    });
    const handle = f.session.run({ prompt, clientMessageId: 'complete-write' });
    const receipt = vi.fn();
    void handle.initialInputCommit().then(receipt);
    try {
      await waitForGate(handle, syncing.promise, 'input sync');
      expect(receipt).toHaveBeenCalledExactlyOnceWith(true);
      const timestamp = handle.initialInputTimestamp;
      expect(timestamp).toBeDefined();
      handle.cancel();
      allowSync.resolve();
      await expect(handle.result()).resolves.toMatchObject({
        status: 'cancelled',
        initialInputCommitted: true
      });
      expect(await userHistory(f)).toMatchObject([
        { text: prompt, clientMessageId: 'complete-write', timestamp }
      ]);
      expect(f.requests).toEqual([]);
    } finally {
      handle.cancel();
      allowSync.resolve();
      await handle.result();
      syncSpy.mockRestore();
      writeSpy.mockRestore();
    }
  });

  it('retains the receipt without starting the model after Stop during the input hook', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const f = await fixture({
      extensions: [
        {
          id: 'blocked-initial-prompt',
          apiVersion: '1.0',
          attachSession(context) {
            context.hooks.intercept('prompt.submit', async (input, _call, next) => {
              entered.resolve();
              await release.promise;
              return next(input);
            });
          }
        }
      ]
    });
    const handle = f.session.run({ prompt: 'stopped before the writer' });
    try {
      await waitForGate(handle, entered.promise, 'initial prompt admission');
      handle.cancel();
      release.resolve();
      await expect(handle.initialInputCommit()).resolves.toBe(true);
      await expect(handle.result()).resolves.toMatchObject({
        status: 'cancelled',
        initialInputCommitted: true
      });
      expect(await userHistory(f)).toMatchObject([{ text: 'stopped before the writer' }]);
      expect(f.requests).toEqual([]);
    } finally {
      handle.cancel();
      release.resolve();
      await handle.result();
    }
  });

  it.each([false, true])(
    'uses the writer outcome when cancellation races initial input admission (%s)',
    async (admitted) => {
      const f = await fixture();
      const writing = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const append = JsonlSessionStore.prototype.append;
      const spy = vi
        .spyOn(JsonlSessionStore.prototype, 'append')
        .mockImplementation(async function (this: JsonlSessionStore, sessionId, record, options) {
          if (record.type !== 'turn.user') return append.call(this, sessionId, record, options);
          writing.resolve();
          await release.promise;
          // After admission the actual writer finishes without checking the signal again.
          return append.call(
            this,
            sessionId,
            record,
            admitted
              ? { ...(options?.onWritten === undefined ? {} : { onWritten: options.onWritten }) }
              : options
          );
        });
      try {
        const handle = f.session.run({ prompt: 'input at the write boundary' });
        await waitForGate(handle, writing.promise, 'initial input writer');
        handle.cancel();
        release.resolve();
        await expect(handle.result()).resolves.toMatchObject({
          status: 'cancelled',
          initialInputCommitted: admitted
        });
        const history = await f.catalog.history(f.session.id);
        expect(history.entries.some((entry) => entry.kind === 'user')).toBe(admitted);
        expect(f.requests).toEqual([]);
      } finally {
        release.resolve();
        spy.mockRestore();
      }
    }
  );

  it.each(['turn.user', 'input.applied'])(
    'does not report an uncommitted input when cancellation races a failure writing %s',
    async (recordType) => {
      const f = await fixture();
      const admitted = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const append = JsonlSessionStore.prototype.append;
      const spy = vi
        .spyOn(JsonlSessionStore.prototype, 'append')
        .mockImplementation(async function (this: JsonlSessionStore, sessionId, record, options) {
          if (record.type === recordType) {
            admitted.resolve();
            await release.promise;
            throw new Error('Write outcome unavailable');
          }
          return append.call(this, sessionId, record, options);
        });
      try {
        const handle = f.session.run({
          prompt: 'uncertain input',
          clientMessageId: 'input-to-stop'
        });
        await waitForGate(handle, admitted.promise, 'initial input writer');
        // A subsequent record and the event stream may still be blocked.
        if (recordType === 'input.applied')
          await expect(handle.initialInputCommit()).resolves.toBe(true);
        handle.cancel();
        release.resolve();
        if (recordType === 'turn.user')
          await expect(handle.initialInputCommit()).resolves.toBeUndefined();
        const result = await handle.result();
        expect(result.status).toBe('cancelled');
        if (recordType === 'turn.user') expect(result).not.toHaveProperty('initialInputCommitted');
        else expect(result.initialInputCommitted).toBe(true);
      } finally {
        release.resolve();
        spy.mockRestore();
      }
    }
  );
});

async function collectEvents(
  handle: AsyncIterable<AgentEvent>,
  onEvent?: (event: AgentEvent) => void
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of handle) {
    events.push(event);
    onEvent?.(event);
  }
  return events;
}

function userContents(request: ModelRequest): unknown[] {
  return request.messages
    .filter((message) => message.role === 'user' && !message.contextKind)
    .map((message) => message.content);
}

async function userHistory(f: Awaited<ReturnType<typeof fixture>>) {
  const history = await f.catalog.history(f.session.id, { limit: 100 });
  return history.entries.filter((entry) => entry.kind === 'user');
}

async function deferredUserRecords(f: Awaited<ReturnType<typeof fixture>>) {
  const store = await JsonlSessionStore.open(f.homeDirectory);
  try {
    return (await store.read(f.session.id)).filter(
      (record) =>
        record.type === 'turn.user' && (record.payload as Record<string, unknown>).deferred === true
    );
  } finally {
    await store.close();
  }
}

describe('native steer acceptance boundaries', () => {
  it.each(['before failure', 'during cleanup'] as const)(
    'releases a startup steer before cleanup finishes and preserves the outcome with cancellation %s',
    async (cancelAt) => {
      const submitting = Promise.withResolvers<void>();
      const failSubmission = Promise.withResolvers<void>();
      const cleaning = Promise.withResolvers<void>();
      const releaseCleanup = Promise.withResolvers<void>();
      const f = await fixture({
        extensions: [
          {
            id: 'native-steer-failed-startup',
            apiVersion: '1.0',
            attachSession(context) {
              context.hooks.intercept('prompt.submit', async () => {
                submitting.resolve();
                await failSubmission.promise;
                throw new Error('Initial input failed');
              });
            }
          }
        ]
      });
      const projection = vi
        .spyOn(SessionRuntime.prototype, 'joinRecordProjection')
        .mockImplementation(async () => {
          cleaning.resolve();
          await releaseCleanup.promise;
        });
      const handle = f.session.run({ prompt: 'initial' });
      const events = collectEvents(handle);
      const received = vi.fn();
      try {
        await waitForGate(handle, submitting.promise, 'first prompt admission');
        const steer = f.session.steer({
          expectedExecutionId: handle.executionId,
          prompt: 'follow-up',
          clientMessageId: 'failed-startup'
        });
        void steer.then(received);
        if (cancelAt === 'before failure') handle.cancel();
        failSubmission.resolve();
        await waitForGate(handle, cleaning.promise, 'failed execution cleanup');
        await vi.waitFor(() =>
          expect(received).toHaveBeenCalledExactlyOnceWith({ status: 'notAccepted' })
        );
        if (cancelAt === 'during cleanup') handle.cancel();
      } finally {
        failSubmission.resolve();
        releaseCleanup.resolve();
        try {
          await handle.result();
        } finally {
          projection.mockRestore();
        }
      }
      const cancelled = cancelAt === 'before failure';
      expect(await handle.result()).toMatchObject(
        cancelled ? { status: 'cancelled' } : { status: 'failed', errorCode: expect.any(String) }
      );
      expect((await events).at(-1)?.type).toBe(
        cancelled ? 'execution.cancelled' : 'execution.failed'
      );
      expect(f.requests).toHaveLength(0);
      expect(await userHistory(f)).toMatchObject([{ text: 'initial' }]);
    }
  );

  it('withdraws the pending approval, then applies steer after the tool batch settles', async () => {
    const approvalStarted = Promise.withResolvers<AbortSignal>();
    const releaseApproval = Promise.withResolvers<void>();
    let approvalCount = 0;
    const firstToolCompleted = Promise.withResolvers<void>();
    const f = await fixture({
      hostFactory: ({ homeDirectory, workspace }) =>
        new LocalAgentHost({
          homeDirectory,
          workspace,
          approval: async (_request, signal) => {
            approvalCount++;
            approvalStarted.resolve(signal);
            await waitForRelease(releaseApproval.promise, signal);
            return 'APPROVED';
          }
        }),
      script: async function* (_request, index) {
        if (index === 0) {
          yield {
            type: 'client_tool.call',
            callId: 'read-first',
            name: 'read',
            arguments: { reads: [{ path: 'first.txt' }] }
          };
          yield {
            type: 'client_tool.call',
            callId: 'read-gated',
            name: 'read',
            arguments: {
              reads: [{ path: 'second.txt' }],
              permission: { action: 'ask', reason: 'Test approval gate.' }
            }
          };
          yield { type: 'completed', reason: 'tool_use' };
          return;
        }
        yield {
          type: 'text.completed',
          itemId: 'answer-' + index,
          phase: 'final_answer',
          text: 'done'
        };
        yield { type: 'completed', reason: 'completed' };
      }
    });
    await writeFile(join(f.workspace, 'first.txt'), 'first');
    await writeFile(join(f.workspace, 'second.txt'), 'second');
    const handle = f.session.run({ prompt: 'initial', permissionMode: 'auto' });
    const eventsPromise = collectEvents(handle, (event) => {
      if (event.type === 'tool.completed' && event.callId === 'read-first')
        firstToolCompleted.resolve();
    });
    await waitForGate(handle, f.started, 'initial model request');
    await waitForGate(
      handle,
      approvalStarted.promise.then(() => {}),
      'tool approval'
    );
    await waitForGate(handle, firstToolCompleted.promise, 'first tool completion');
    const approvalSignal = await approvalStarted.promise;
    const receipt = await f.session.steer({
      expectedExecutionId: handle.executionId,
      prompt: 'guidance after tools',
      modelText: 'model guidance after tools',
      clientMessageId: 'tool-batch-steer'
    });
    expect(receipt.status).toBe('accepted');
    expect(approvalCount).toBe(1);
    try {
      await vi.waitFor(() =>
        expect(approvalSignal.reason).toMatchObject({
          code: 'MAR_AGENT_APPROVAL_INTERRUPTED'
        })
      );
      expect(await handle.result()).toMatchObject({ status: 'completed', finalAnswer: 'done' });
    } finally {
      releaseApproval.resolve();
    }
    const events = await eventsPromise;
    expect(
      events.filter((event) => event.type === 'tool.completed').map((event) => event.callId)
    ).toEqual(['read-first']);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'tool.failed',
        callId: 'read-gated',
        code: 'MAR_AGENT_APPROVAL_INTERRUPTED'
      })
    );
    expect(f.requests).toHaveLength(2);
    expect(userContents(f.requests[1]!)).toContain('model guidance after tools');

    // The receipt can bisect a tool batch. Rollback keeps earlier completed work,
    // while recovery must not re-execute calls whose results were truncated.
    if (receipt.status !== 'accepted') throw new Error('Steer was not accepted.');
    await f.agent.dispose();
    await f.catalog.rollback(f.session.id, {
      beforeInput: { turnId: receipt.entry.turnId, clientMessageId: 'tool-batch-steer' }
    });
    const history = await f.catalog.history(f.session.id, { limit: 1000 });
    expect(
      history.entries.filter((entry) => entry.kind === 'user').map((entry) => entry.text)
    ).toEqual(['initial']);
    expect(
      history.entries.some(
        (entry) =>
          entry.kind === 'event' &&
          entry.event.type === 'tool.completed' &&
          entry.event.callId === 'read-first'
      )
    ).toBe(true);
    expect(
      history.entries.some(
        (entry) =>
          entry.kind === 'event' &&
          entry.event.type === 'tool.completed' &&
          entry.event.callId === 'read-gated'
      )
    ).toBe(false);
    const reopened = await f.create();
    cleanups.push(() => reopened.dispose());
    const resumed = await reopened.openSession(f.session.id);
    const continued = resumed.run({ prompt: 'continue after rollback', permissionMode: 'auto' });
    const continuedEvents = collectEvents(continued);
    expect(await continued.result()).toMatchObject({ status: 'completed' });
    expect((await continuedEvents).filter((event) => event.type === 'tool.started')).toEqual([]);
    expect(userContents(f.requests.at(-1)!)).not.toContain('model guidance after tools');
  });

  it('runs prompt.submit once at admission and does not rerun it when cancellation recovery applies the input', async () => {
    const text = 'accepted once';
    let hookCalls = 0;
    const extension: AgentExtension = {
      id: 'native-steer-hook-count',
      apiVersion: '1.0',
      attachSession(context) {
        context.hooks.intercept('prompt.submit', (input, _call, next) => {
          if (input.text === text) hookCalls++;
          return next(input);
        });
      }
    };
    const f = await fixture({ extensions: [extension] });
    const handle = f.session.run({ prompt: 'initial', permissionMode: 'full-access' });
    await waitForGate(handle, f.started, 'initial model request');
    const input = {
      expectedExecutionId: handle.executionId,
      prompt: text,
      clientMessageId: 'hook-once'
    };
    expect((await f.session.steer(input)).status).toBe('accepted');
    expect(hookCalls).toBe(1);
    handle.cancel();
    expect(await handle.result()).toMatchObject({ status: 'cancelled' });
    expect(
      await f.session.run({ prompt: 'follow-up', permissionMode: 'full-access' }).result()
    ).toMatchObject({ status: 'completed' });
    expect(hookCalls).toBe(1);
    expect(userContents(f.requests[1]!)).toEqual(['initial', text, 'follow-up']);
  });

  it('restores pending input before an idle barrier created by the new Session ready Hook', async () => {
    let restoring = false;
    const queueSignal = new AbortController();
    const extension: AgentExtension = {
      id: 'native-steer-recovery-order',
      apiVersion: '1.0',
      attachSession(context) {
        context.hooks.observe('session.ready', async () => {
          if (restoring)
            await context.session!.submit({
              text: 'later idle input',
              delivery: 'idle',
              waitFor: 'admission',
              queueSignal: queueSignal.signal
            });
        });
      }
    };
    const f = await fixture({ extensions: [extension] });
    const handle = f.session.run({ prompt: 'initial' });
    await waitForGate(handle, f.started, 'initial model request');
    await f.session.steer({
      expectedExecutionId: handle.executionId,
      prompt: 'earlier pending input',
      clientMessageId: 'recovery-order'
    });
    handle.cancel();
    await handle.result();
    await f.agent.dispose();
    restoring = true;
    const reopened = await f.create();
    cleanups.push(() => reopened.dispose());
    try {
      const session = await reopened.openSession(f.session.id);
      expect(await session.run({ prompt: 'new request' }).result()).toMatchObject({
        status: 'completed'
      });
      expect(userContents(f.requests[1]!)).toEqual([
        'initial',
        'earlier pending input',
        'new request'
      ]);
    } finally {
      queueSignal.abort();
    }
  });

  it('applies cancelled pending input before the next authorized SDK idle input', async () => {
    let context!: Parameters<NonNullable<AgentExtension['attachSession']>>[0];
    const extension: AgentExtension = {
      id: 'native-steer-idle-recovery',
      apiVersion: '1.0',
      attachSession(value) {
        context = value;
      }
    };
    const f = await fixture({ extensions: [extension] });
    const handle = f.session.run({ prompt: 'initial' });
    await waitForGate(handle, f.started, 'initial model request');
    await f.session.steer({
      expectedExecutionId: handle.executionId,
      prompt: 'earlier pending input',
      clientMessageId: 'idle-recovery'
    });
    expect(
      await f.agent.sessionInputReceipt(f.session.id, {
        clientMessageId: 'idle-recovery',
        executionId: handle.executionId
      })
    ).toMatchObject({
      status: 'accepted',
      clientMessageId: 'idle-recovery',
      executionId: handle.executionId
    });
    const queued = await context.session!.submit({
      text: 'authorized idle input',
      delivery: 'idle',
      waitFor: 'admission'
    });
    handle.cancel();
    await handle.result();
    await vi.waitFor(async () =>
      expect(
        (await context.session!.inspect()).operations.find(
          (entry) => entry.operationId === queued.operationId
        )?.status
      ).toBe('completed')
    );
    expect(userContents(f.requests[1]!)).toEqual([
      'initial',
      'earlier pending input',
      'authorized idle input'
    ]);
    const receipt = await f.agent.sessionInputReceipt(f.session.id, {
      clientMessageId: 'idle-recovery',
      executionId: handle.executionId
    });
    expect(receipt).toMatchObject({
      status: 'applied',
      clientMessageId: 'idle-recovery',
      executionId: handle.executionId,
      appliedExecutionId: expect.any(String),
      appliedTurnId: expect.any(String)
    });
    expect(receipt?.appliedExecutionId).not.toBe(receipt?.executionId);
    expect(receipt?.appliedTurnId).not.toBe(receipt?.turnId);
    expect(
      await f.agent.sessionInputReceipt(f.session.id, {
        clientMessageId: 'idle-recovery',
        executionId: 'wrong-execution'
      })
    ).toBeUndefined();
  });

  it('does not turn accepted guidance into a new idle execution after a model failure', async () => {
    let context!: Parameters<NonNullable<AgentExtension['attachSession']>>[0];
    const f = await fixture({
      extensions: [
        {
          id: 'native-steer-failed-target',
          apiVersion: '1.0',
          attachSession(value) {
            context = value;
          }
        }
      ],
      script: async function* (_request, index, signal, gate) {
        if (index === 0) {
          await waitForRelease(gate, signal);
          throw new Error('model failed');
        }
        yield {
          type: 'text.completed',
          itemId: 'retry-answer',
          phase: 'final_answer',
          text: 'done'
        };
        yield { type: 'completed', reason: 'completed' };
      }
    });
    const handle = f.session.run({ prompt: 'initial' });
    await waitForGate(handle, f.started, 'initial model request');
    expect(
      await f.session.steer({
        expectedExecutionId: handle.executionId,
        prompt: 'pending after failure',
        clientMessageId: 'failed-target'
      })
    ).toMatchObject({ status: 'accepted' });
    f.release();
    expect(await handle.result()).toMatchObject({ status: 'failed' });
    await vi.waitFor(async () =>
      expect(
        (await context.session!.inspect()).operations.some((entry) => entry.status === 'cancelled')
      ).toBe(true)
    );
    expect(f.requests).toHaveLength(1);
    expect(await f.session.run({ prompt: 'retry' }).result()).toMatchObject({
      status: 'completed'
    });
    expect(userContents(f.requests[1]!)).toEqual(['initial', 'pending after failure', 'retry']);
    expect(
      (await userHistory(f)).filter(
        (entry) => entry.kind === 'user' && entry.text === 'pending after failure'
      )
    ).toHaveLength(1);
  });

  it('returns nonacceptance when the target fails before a blocked admission reaches the writer', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const f = await fixture({
      extensions: [
        {
          id: 'native-steer-closed-admission',
          apiVersion: '1.0',
          attachSession(context) {
            context.hooks.intercept('prompt.submit', async (input, _call, next) => {
              if (input.text === 'late input') {
                entered.resolve();
                await release.promise;
              }
              return next(input);
            });
          }
        }
      ],
      script: async function* (_request, _index, signal, gate) {
        yield { type: 'response.started', responseId: 'failed-admission-response' };
        await waitForRelease(gate, signal);
        throw new Error('model failed');
      }
    });
    const handle = f.session.run({ prompt: 'initial' });
    await waitForGate(handle, f.started, 'initial model request');
    const steer = f.session.steer({
      expectedExecutionId: handle.executionId,
      prompt: 'late input',
      clientMessageId: 'closed-admission'
    });
    try {
      await entered.promise;
      f.release();
      expect(await handle.result()).toMatchObject({ status: 'failed' });
      release.resolve();
      expect(await steer).toEqual({ status: 'notAccepted' });
      expect(
        (await userHistory(f)).filter(
          (entry) => entry.kind === 'user' && entry.text === 'late input'
        )
      ).toEqual([]);
    } finally {
      release.resolve();
    }
  });

  it.each([
    { ending: 'completed', observesAbort: true },
    { ending: 'completed', observesAbort: false },
    { ending: 'failed', observesAbort: true },
    { ending: 'permission stop', observesAbort: true },
    { ending: 'cancelled', observesAbort: true },
    { ending: 'failed', observesAbort: false }
  ] as const)(
    'releases pending steer and runs the next input after $ending (Hook observes abort: $observesAbort)',
    async ({ ending, observesAbort }) => {
      const entered = Promise.withResolvers<AbortSignal>();
      const cleanup = Promise.withResolvers<void>();
      const hookExited = vi.fn();
      const received = vi.fn();
      const rejected = vi.fn();
      const f = await fixture({
        extensions: [
          {
            id: 'native-steer-admission-lifetime',
            apiVersion: '1.0',
            attachSession(context) {
              context.hooks.intercept('prompt.submit', async (input, call, next) => {
                if (input.text !== 'blocked steer') return next(input);
                entered.resolve(call.signal);
                try {
                  await (observesAbort
                    ? waitForRelease(cleanup.promise, call.signal)
                    : cleanup.promise);
                  return await next(input);
                } finally {
                  hookExited();
                }
              });
            }
          }
        ],
        script: async function* (request, index, signal, gate) {
          if (index !== 0 || ending === 'completed') {
            yield* answerScript(request, index, signal, gate);
            return;
          }
          await waitForRelease(gate, signal);
          if (ending === 'failed') throw new Error('model failed');
          yield {
            type: 'client_tool.call',
            callId: 'permission-stop',
            name: 'read',
            arguments: {
              reads: [{ path: 'not-opened.txt' }],
              permission: { action: 'ask', reason: 'Stop without an approval handler.' }
            }
          };
          yield { type: 'completed', reason: 'tool_use' };
        }
      });
      const handle = f.session.run({ prompt: 'initial', permissionMode: 'auto' });
      try {
        await waitForGate(handle, f.started, 'initial model request');
        void f.session
          .steer({
            expectedExecutionId: handle.executionId,
            prompt: 'blocked steer',
            clientMessageId: 'pending-admission'
          })
          .then(received, rejected);
        await waitForGate(
          handle,
          entered.promise.then(() => {}),
          'steer prompt Hook'
        );
        if (ending === 'cancelled') handle.cancel();
        const outcome = vi.fn();
        void handle.result().then(outcome, outcome);
        f.release();
        await vi.waitFor(() =>
          expect(outcome).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining(
              ending === 'permission stop'
                ? {
                    status: 'completed',
                    permissionStop: expect.objectContaining({ action: 'ask' })
                  }
                : { status: ending }
            )
          )
        );
        expect((await entered.promise).aborted).toBe(true);
        await vi.waitFor(() =>
          expect(received).toHaveBeenCalledExactlyOnceWith({ status: 'notAccepted' })
        );
        expect(rejected).not.toHaveBeenCalled();
        expect(hookExited).toHaveBeenCalledTimes(observesAbort ? 1 : 0);
        const retry = f.session.run({ prompt: 'next input' });
        expect(await retry.result()).toMatchObject({ status: 'completed' });
        expect(userContents(f.requests[1]!)).not.toContain('blocked steer');
        expect(await deferredUserRecords(f)).toHaveLength(0);
      } finally {
        cleanup.resolve();
        f.release();
        await handle.result();
      }
    }
  );

  it('applies a committed FIFO prefix without letting a pending steer stall the follow-up round', async () => {
    const entered = Promise.withResolvers<AbortSignal>();
    const cleanup = Promise.withResolvers<void>();
    const laterHook = vi.fn();
    const f = await fixture({
      extensions: [
        {
          id: 'native-steer-pending-prefix',
          apiVersion: '1.0',
          attachSession(context) {
            context.hooks.intercept('prompt.submit', async (input, call, next) => {
              if (input.text === 'later') laterHook();
              if (input.text === 'blocked') {
                entered.resolve(call.signal);
                await waitForRelease(cleanup.promise, call.signal);
              }
              return next(input);
            });
          }
        }
      ]
    });
    const handle = f.session.run({ prompt: 'initial' });
    const steer = (prompt: string) =>
      f.session.steer({ expectedExecutionId: handle.executionId, prompt, clientMessageId: prompt });
    try {
      await waitForGate(handle, f.started, 'initial model request');
      expect(await steer('accepted')).toMatchObject({ status: 'accepted' });
      const blocked = steer('blocked');
      await waitForGate(
        handle,
        entered.promise.then(() => {}),
        'steer prompt Hook'
      );
      const later = steer('later');
      f.release();
      const outcome = vi.fn();
      void handle.result().then(outcome, outcome);
      await vi.waitFor(() =>
        expect(outcome).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ status: 'completed', finalAnswer: 'answer-1' })
        )
      );
      await expect(Promise.all([blocked, later])).resolves.toEqual([
        { status: 'notAccepted' },
        { status: 'notAccepted' }
      ]);
      expect((await entered.promise).aborted).toBe(true);
      expect(laterHook).not.toHaveBeenCalled();
      expect(f.requests).toHaveLength(2);
      expect(userContents(f.requests[1]!)).toEqual(['initial', 'accepted']);
      expect(await deferredUserRecords(f)).toHaveLength(1);
    } finally {
      cleanup.resolve();
      f.release();
      await handle.result();
    }
  });

  it.each(['before commit', 'after commit', 'with an uncertain commit'] as const)(
    'preserves the writer outcome when closing steer %s',
    async (closeAt) => {
      const writerPaused = Promise.withResolvers<AbortSignal>();
      const releaseWriter = Promise.withResolvers<void>();
      const writerError = new Error('Writer could not confirm the durable outcome.');
      const append = JsonlSessionStore.prototype.append;
      const f = await fixture({
        script: async function* (request, index, signal, gate) {
          if (index === 0) {
            await waitForRelease(gate, signal);
            throw new Error('model failed');
          }
          yield* answerScript(request, index, signal, gate);
        }
      });
      const writer = vi
        .spyOn(JsonlSessionStore.prototype, 'append')
        .mockImplementation(async function (this: JsonlSessionStore, sessionId, input, options) {
          if (
            input.type !== 'turn.user' ||
            (input.payload as { clientMessageId?: string }).clientMessageId !== 'paused-steer'
          )
            return append.call(this, sessionId, input, options);
          const record =
            closeAt !== 'before commit'
              ? await append.call(this, sessionId, input, options)
              : undefined;
          if (!options?.signal) throw new Error('Expected an abortable write');
          writerPaused.resolve(options.signal);
          await releaseWriter.promise;
          if (closeAt === 'with an uncertain commit') throw writerError;
          return record ?? append.call(this, sessionId, input, options);
        });
      const handle = f.session.run({ prompt: 'initial' });
      try {
        await waitForGate(handle, f.started, 'initial model request');
        const steer = f.session.steer({
          expectedExecutionId: handle.executionId,
          prompt: 'writer input',
          clientMessageId: 'paused-steer'
        });
        const settled = vi.fn();
        void steer.then(settled, settled);
        await waitForGate(
          handle,
          writerPaused.promise.then(() => {}),
          'steer writer'
        );
        const writerSignal = await writerPaused.promise;
        f.release();
        await vi.waitFor(() => expect(writerSignal.aborted).toBe(true));
        expect(settled).not.toHaveBeenCalled();
        releaseWriter.resolve();
        const persisted = closeAt !== 'before commit';
        if (closeAt === 'with an uncertain commit') {
          await expect(steer).rejects.toBe(writerError);
        } else if (closeAt === 'after commit') {
          expect(await steer).toMatchObject({
            status: 'accepted',
            entry: { text: 'writer input', clientMessageId: 'paused-steer' }
          });
        } else {
          expect(await steer).toEqual({ status: 'notAccepted' });
        }
        expect(await handle.result()).toMatchObject({ status: 'failed' });
        expect(await f.session.run({ prompt: 'next input' }).result()).toMatchObject({
          status: 'completed'
        });
        expect(userContents(f.requests[1]!)).toEqual(
          persisted ? ['initial', 'writer input', 'next input'] : ['initial', 'next input']
        );
        expect(await deferredUserRecords(f)).toHaveLength(persisted ? 1 : 0);
      } finally {
        f.release();
        releaseWriter.resolve();
        try {
          await handle.result();
        } finally {
          writer.mockRestore();
        }
      }
    }
  );

  it('returns handled without history, a live received event, or a follow-up model request', async () => {
    const text = 'extension handles this';
    const extension: AgentExtension = {
      id: 'native-steer-handled',
      apiVersion: '1.0',
      attachSession(context) {
        context.hooks.intercept('prompt.submit', (input, _call, next) =>
          input.text === text ? { value: { drop: 'handled' } } : next(input)
        );
      }
    };
    const f = await fixture({ extensions: [extension] });
    const handle = f.session.run({ prompt: 'initial', permissionMode: 'full-access' });
    const eventsPromise = collectEvents(handle);
    await waitForGate(handle, f.started, 'initial model request');
    expect(
      await f.session.steer({
        expectedExecutionId: handle.executionId,
        prompt: text,
        clientMessageId: 'handled-input'
      })
    ).toEqual({ status: 'handled' });
    expect((await userHistory(f)).map((entry) => entry.kind === 'user' && entry.text)).toEqual([
      'initial'
    ]);
    expect(f.requests).toHaveLength(1);
    f.release();
    expect(await handle.result()).toMatchObject({ status: 'completed' });
    expect((await eventsPromise).some((event) => event.type === 'input.received')).toBe(false);
    expect(f.requests).toHaveLength(1);
  });

  it('rejects a prompt.submit failure before the writer commits and leaves no deferred record', async () => {
    const text = 'fails before writer';
    const extension: AgentExtension = {
      id: 'native-steer-pre-leaf-failure',
      apiVersion: '1.0',
      attachSession(context) {
        context.hooks.intercept('prompt.submit', (input, _call, next) => {
          if (input.text === text) throw new Error('pre-leaf failure');
          return next(input);
        });
      }
    };
    const f = await fixture({ extensions: [extension] });
    const handle = f.session.run({ prompt: 'initial', permissionMode: 'full-access' });
    await waitForGate(handle, f.started, 'initial model request');
    await expect(
      f.session.steer({
        expectedExecutionId: handle.executionId,
        prompt: text,
        clientMessageId: 'pre-leaf'
      })
    ).rejects.toThrow('pre-leaf failure');
    expect(await deferredUserRecords(f)).toHaveLength(0);
    f.release();
    expect(await handle.result()).toMatchObject({ status: 'completed' });
    expect(f.requests).toHaveLength(1);
    expect((await userHistory(f)).map((entry) => entry.kind === 'user' && entry.text)).toEqual([
      'initial'
    ]);
  });

  it('keeps concurrent next calls and a post-commit failure accepted with exactly one durable input', async () => {
    const text = 'committed before hook throws';
    let hookCalls = 0;
    const extension: AgentExtension = {
      id: 'native-steer-post-commit-failure',
      apiVersion: '1.0',
      attachSession(context) {
        context.hooks.intercept('prompt.submit', async (input, _call, next) => {
          if (input.text !== text) return next(input);
          hookCalls++;
          await Promise.all([next(input), next(input)]);
          throw new Error('post-commit failure');
        });
      }
    };
    const f = await fixture({ extensions: [extension] });
    const handle = f.session.run({ prompt: 'initial', permissionMode: 'full-access' });
    await waitForGate(handle, f.started, 'initial model request');
    const input = {
      expectedExecutionId: handle.executionId,
      prompt: text,
      clientMessageId: 'post-commit'
    };
    const receipt = await f.session.steer(input);
    expect(receipt.status).toBe('accepted');
    expect(await f.session.steer(input)).toEqual(receipt);
    expect(hookCalls).toBe(1);
    const records = await deferredUserRecords(f);
    expect(records).toHaveLength(1);
    expect(
      (await userHistory(f)).filter((entry) => entry.kind === 'user' && entry.text === text)
    ).toHaveLength(1);
    f.release();
    expect(await handle.result()).toMatchObject({ status: 'completed' });
    expect(userContents(f.requests[1]!).filter((content) => content === text)).toHaveLength(1);
  });

  it('keeps the committed receipt when the live observer fails and shares the durable history identity', async () => {
    let observerFailures = 0;
    class FailingObserverHost extends LocalAgentHost {
      override async emit(event: AgentEvent): Promise<void> {
        if (event.type === 'input.received') {
          observerFailures++;
          throw new Error('observer failed');
        }
        super.emit(event);
      }
    }
    const f = await fixture({
      hostFactory: (input) => new FailingObserverHost(input)
    });
    const handle = f.session.run({ prompt: 'initial', permissionMode: 'full-access' });
    const eventsPromise = collectEvents(handle);
    await waitForGate(handle, f.started, 'initial model request');
    const receipt = await f.session.steer({
      expectedExecutionId: handle.executionId,
      prompt: 'live and durable',
      clientMessageId: 'observer-fails'
    });
    expect(receipt.status).toBe('accepted');
    f.release();
    expect(await handle.result()).toMatchObject({ status: 'completed' });
    const events = await eventsPromise;
    const live = events.find((event) => event.type === 'input.received');
    const historyEntry = (await userHistory(f)).find(
      (entry) => entry.kind === 'user' && entry.text === 'live and durable'
    );
    const records = await deferredUserRecords(f);
    expect(observerFailures).toBe(1);
    expect(live?.type === 'input.received' && live.entry.recordId).toBe(
      receipt.status === 'accepted' ? receipt.entry.recordId : undefined
    );
    expect(historyEntry?.recordId).toBe(
      live?.type === 'input.received' ? live.entry.recordId : undefined
    );
    expect(records).toHaveLength(1);
    expect(records[0]!.recordId).toBe(
      live?.type === 'input.received' ? live.entry.recordId : undefined
    );
  });

  it('rejects native steer while an SDK idle input forms the FIFO barrier', async () => {
    let sessionContext!: Parameters<NonNullable<AgentExtension['attachSession']>>[0];
    const extension: AgentExtension = {
      id: 'native-steer-idle-barrier',
      apiVersion: '1.0',
      attachSession(context) {
        sessionContext = context;
      }
    };
    const f = await fixture({ extensions: [extension] });
    const handle = f.session.run({ prompt: 'initial', permissionMode: 'full-access' });
    await waitForGate(handle, f.started, 'initial model request');
    const queueSignal = new AbortController();
    const queued = await sessionContext.session!.submit({
      text: 'idle barrier',
      delivery: 'idle',
      waitFor: 'admission',
      queueSignal: queueSignal.signal
    });
    expect(queued.kind).toBe('submit');
    expect(
      await f.session.steer({
        expectedExecutionId: handle.executionId,
        prompt: 'must not pass idle',
        clientMessageId: 'idle-barrier'
      })
    ).toEqual({ status: 'notAccepted' });
    queueSignal.abort();
    f.release();
    expect(await handle.result()).toMatchObject({ status: 'completed' });
    expect(f.requests).toHaveLength(1);
    expect((await userHistory(f)).map((entry) => entry.kind === 'user' && entry.text)).toEqual([
      'initial'
    ]);
  });

  it.each(['committed', 'handled'] as const)(
    'rejects new steer before publishing completion without losing accepted receipts: %s input',
    async (inputKind) => {
      const submitting = Promise.withResolvers<void>();
      const handleInput = Promise.withResolvers<void>();
      const completionEntered = Promise.withResolvers<void>();
      const releaseCompletion = Promise.withResolvers<void>();
      class BlockingCompletionHost extends LocalAgentHost {
        override async emit(event: AgentEvent): Promise<void> {
          if (event.type === 'execution.completed') {
            completionEntered.resolve();
            await releaseCompletion.promise;
          }
          super.emit(event);
        }
      }
      const handled = inputKind === 'handled';
      const f = await fixture({
        hostFactory: (input) => new BlockingCompletionHost(input),
        ...(handled
          ? {
              extensions: [
                {
                  id: 'native-steer-handled-startup',
                  apiVersion: '1.0',
                  attachSession(context) {
                    context.hooks.intercept('prompt.submit', async () => {
                      submitting.resolve();
                      await handleInput.promise;
                      return { value: { drop: 'handled' } };
                    });
                  }
                }
              ]
            }
          : {})
      });
      const handle = f.session.run({ prompt: 'initial', permissionMode: 'full-access' });
      const received = vi.fn();
      const steer = (prompt: string, clientMessageId: string) =>
        f.session.steer({
          expectedExecutionId: handle.executionId,
          prompt,
          clientMessageId
        });
      const retrySteer = () => steer('accepted guidance', 'accepted-before-completion');
      const lateSteer = () => steer('too late', 'final-race');
      try {
        let accepted: Awaited<ReturnType<typeof retrySteer>> | undefined;
        if (handled) {
          await waitForGate(handle, submitting.promise, 'initial prompt admission');
          void lateSteer().then(received);
          handleInput.resolve();
        } else {
          await waitForGate(handle, f.started, 'initial model request');
          accepted = await retrySteer();
          expect(accepted.status).toBe('accepted');
          f.release();
        }
        await waitForGate(handle, completionEntered.promise, 'execution completion publication');
        if (!handled) {
          expect(await retrySteer()).toEqual(accepted);
          void lateSteer().then(received);
        }
        await vi.waitFor(() =>
          expect(received).toHaveBeenCalledExactlyOnceWith({ status: 'notAccepted' })
        );
        handle.cancel();
      } finally {
        handleInput.resolve();
        f.release();
        releaseCompletion.resolve();
        await handle.result();
      }
      expect(await handle.result()).toMatchObject(
        handled ? { status: 'completed', inputHandled: true } : { status: 'completed' }
      );
      expect(f.requests).toHaveLength(handled ? 0 : 2);
      expect((await userHistory(f)).map((entry) => entry.kind === 'user' && entry.text)).toEqual(
        handled ? ['initial'] : ['initial', 'accepted guidance']
      );
    }
  );
});
