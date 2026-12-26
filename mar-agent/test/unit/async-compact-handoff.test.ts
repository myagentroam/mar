import {
  configuration,
  homes,
  agents,
  barrier,
  response,
  readCall,
  fixture
} from './support/async-compact-fixture.js';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LocalAgentHost } from '../../src/host.js';
import { createAgentWithAdapter } from '../../src/sdk/agent.js';
import type { ExecutionHandle, Agent } from '../../src/sdk/types.js';
import type { AgentExtension } from '../../src/extensions/contracts.js';
import {
  createSubagentExtension,
  SUBAGENT_NATIVE_SERVICE
} from '../../extensions/subagent/src/index.js';
import type { ModelAdapter, ModelEvent, ModelRequest } from '../../src/model/contracts.js';
import { JsonlSessionStore } from '../../src/session/store/index.js';
import { restoreMessages } from '../../src/runtime/context/restore.js';
import { CompactRequests } from '../../src/runtime/compaction/requests.js';
import { compactSnapshotAnchor } from '../../src/runtime/compaction/retained-context.js';
import { ContextGcRuntime } from '../../src/runtime/context/gc-runtime.js';

describe('asynchronous Compact', () => {
  it('keeps sidecar instructions in the native request prefix but out of its durable checkpoint', async () => {
    const marker = 'PRIVATE_COMPACT_EVIDENCE_MARKER';
    const f = await fixture(
      (request, index) => {
        if (request.toolChoice === 'none') return response('SAFE_HANDOFF', 100);
        return index === 2 ? response('answer', 8500, 'pause') : response('answer', 100);
      },
      async () => undefined
    );
    await writeFile(join(f.home, 'workspace', 'AGENTS.md'), marker);
    await f.session.run({ prompt: 'Seed' }).result();
    await f.closeRecentRollouts();
    expect((await f.session.run({ prompt: 'Finish' }).result()).status).toBe('completed');
    expect(f.requests[0]!.messages.some((message) => message.content.includes(marker))).toBe(true);
    const compact = f.requests.find((request) => request.toolChoice === 'none');
    expect(compact).toBeDefined();
    expect(compact!.messages.slice(0, f.requests[0]!.messages.length)).toEqual(
      f.requests[0]!.messages
    );
    expect(compact!.messages.some((message) => message.content.includes(marker))).toBe(true);
    const store = await JsonlSessionStore.open(f.home);
    try {
      expect(JSON.stringify(await store.read(f.session.id))).not.toContain(marker);
    } finally {
      await store.close();
    }
    await writeFile(join(f.home, 'workspace', 'AGENTS.md'), 'RELOADED_COMPACT_RULE');
    expect((await f.session.run({ prompt: 'After checkpoint' }).result()).status).toBe('completed');
    const followup = f.requests.at(-1)!.messages;
    expect(
      followup.findLast((message) => message.contextualBlock?.id === 'runtime:instructions')
        ?.content
    ).toContain('RELOADED_COMPACT_RULE');
    expect(
      JSON.stringify(followup.filter((message) => message.contextKind === 'summary'))
    ).not.toContain(marker);
  });
  it('anchors a closed tool prefix by its public identity, never contextual text', () => {
    expect(
      compactSnapshotAnchor(
        [
          { role: 'tool', callId: 'completed-read', content: 'result' },
          { role: 'user', contextKind: 'private', content: 'private instructions' }
        ],
        new WeakMap()
      )
    ).toEqual({ kind: 'tool', id: 'completed-read' });
    expect(
      compactSnapshotAnchor(
        [{ role: 'user', contextKind: 'private', content: 'private instructions' }],
        new WeakMap()
      )
    ).toBeUndefined();
  });
  it.each([7999, 8000])(
    'starts automatically at the small-window preparation watermark when tools continue: %i',
    async (tokens) => {
      const f = await fixture(
        async (_request, index) => {
          if (index === 1) return readCall('read-before-continuing', tokens);
          if (tokens === 8000)
            await vi.waitFor(() =>
              expect(
                f.host.events.some((e) => e.type === 'context.compacting' && e.stage === 'READY')
              ).toBe(true)
            );
          return response('answer', 100);
        },
        async () => ({ summary: 'HANDOFF' })
      );
      await f.closeRecentRollouts(9);
      expect((await f.session.run({ prompt: 'Task' }).result()).status).toBe('completed');
      expect(f.generations()).toBe(tokens < 8000 ? 0 : 1);
      expect(f.host.events.some((e) => e.type === 'context.compacted')).toBe(false);
    }
  );
  it('stops after a committed background checkpoint cannot be projected and restores it next execution', async () => {
    const generated = barrier();
    const release = barrier();
    const third = barrier();
    const f = await fixture(
      (_request, index) => {
        if (index === 1) return response('seed', 100);
        if (index === 2) return readCall('first-read', 8500);
        if (index === 3) {
          third.release();
          return readCall('second-read', 9000);
        }
        return response('recovered', 100);
      },
      async () => {
        generated.release();
        await release.promise;
        return { summary: 'DURABLE_BACKGROUND_CHECKPOINT' };
      }
    );
    await f.session.run({ prompt: 'seed' }).result();
    await f.closeRecentRollouts();
    let failReset = true;
    f.adapter.createTurnSession = () => ({
      start: (request) => f.adapter.start(request),
      close: async () => {},
      resetContinuation: () => {
        if (failReset) throw new Error('injected post-commit reset failure');
      }
    });
    const result = f.session.run({ prompt: 'read and continue' }).result();
    try {
      await generated.promise;
      await third.promise;
      await vi.waitFor(() =>
        expect(
          f.host.events.some(
            (event) => event.type === 'context.compacting' && event.stage === 'WAITING'
          )
        ).toBe(true)
      );
      release.release();
      expect(await result).toMatchObject({ status: 'failed' });
      expect(f.requests).toHaveLength(3);
      const store = await JsonlSessionStore.open(f.home);
      try {
        const checkpoints = (await store.read(f.session.id)).filter(
          (record) => record.type === 'compact.completed'
        );
        expect(checkpoints).toHaveLength(1);
        expect(checkpoints[0]).toMatchObject({
          payload: { summary: expect.stringContaining('DURABLE_BACKGROUND_CHECKPOINT') }
        });
      } finally {
        await store.close();
      }
      failReset = false;
      expect(await f.session.run({ prompt: 'recover' }).result()).toMatchObject({
        status: 'completed',
        finalAnswer: 'recovered'
      });
      expect(f.requests).toHaveLength(4);
      expect(
        f.requests[3]!.messages.some((message) =>
          message.content.includes('DURABLE_BACKGROUND_CHECKPOINT')
        )
      ).toBe(true);
    } finally {
      release.release();
      await result;
    }
  });
  it('continues above preparation, awaits the same generation at 90, and restores the complete tool suffix once', async () => {
    const generated = barrier();
    const release = barrier();
    const third = barrier();
    const f = await fixture(
      (_request, index) => {
        if (index === 1) return response('seed-answer', 100);
        if (index === 2)
          return [
            {
              type: 'response.item',
              provider: 'ANTHROPIC_MESSAGES',
              contextKind: 'private',
              item: {
                type: 'thinking',
                thinking: 'fixture-native-state',
                signature: 'fixture-signature'
              }
            },
            ...readCall('first-read', 8500)
          ];
        if (index === 3) {
          third.release();
          return readCall('second-read', 9000);
        }
        return response('finished', 100);
      },
      async () => {
        generated.release();
        await release.promise;
        return { summary: 'PREFIX_HANDOFF' };
      }
    );
    await writeFile(join(f.home, 'workspace', 'AGENTS.md'), 'PRIVATE_CONTEXT_MARKER');
    await f.session.run({ prompt: 'Seed objective' }).result();
    await f.closeRecentRollouts();
    const gcRun = vi.spyOn(ContextGcRuntime.prototype, 'run');
    const snapshotEnd = f.host.events.find(
      (event) => event.type === 'message.completed' && event.text === 'Warm history 0'
    );
    const retainedStart = f.host.events.find(
      (event) => event.type === 'message.completed' && event.text === 'seed-answer'
    );
    if (snapshotEnd?.type !== 'message.completed' || retainedStart?.type !== 'message.completed')
      throw new Error('Missing closed rollout.');
    const handle = f.session.run({ prompt: 'Read twice and finish' });
    const result = handle.result();
    await generated.promise;
    await third.promise;
    await vi.waitFor(() =>
      expect(
        f.host.events.some(
          (event) => event.type === 'context.compacting' && event.stage === 'WAITING'
        )
      ).toBe(true)
    );
    expect(f.requests).toHaveLength(3);
    expect(f.generations()).toBe(1);
    expect(gcRun).not.toHaveBeenCalled();
    expect(
      f.host.events.find(
        (event) => event.type === 'context.compacting' && event.stage === 'GENERATING'
      )
    ).toMatchObject({
      anchor: { kind: 'message', id: snapshotEnd.itemId }
    });
    release.release();
    expect(await result).toMatchObject({ status: 'completed', finalAnswer: 'finished' });
    expect(f.requests).toHaveLength(4);
    expect(
      f.requests[3]!.messages.filter(
        (message) => message.role === 'provider' && message.provider === 'ANTHROPIC_MESSAGES'
      )
    ).toHaveLength(1);
    expect(f.host.events.find((event) => event.type === 'context.compacted')).toMatchObject({
      anchor: { kind: 'message', id: retainedStart.itemId }
    });
    for (const id of ['first-read', 'second-read']) {
      expect(
        f.requests[3]!.messages.filter(
          (message) => message.role === 'tool_call' && message.callId === id
        )
      ).toHaveLength(1);
      expect(
        f.requests[3]!.messages.filter(
          (message) => message.role === 'tool' && message.callId === id
        )
      ).toHaveLength(1);
    }
    const store = await JsonlSessionStore.open(f.home);
    try {
      const records = (await store.readExecutionState(f.session.id)).contextRecords;
      const restored = await restoreMessages(store, f.session.id, records, {
        includeImages: false
      });
      expect(
        restored.messages.filter(
          (message) => message.role === 'tool' && message.callId === 'first-read'
        )
      ).toHaveLength(1);
      expect(
        restored.messages.filter(
          (message) => message.role === 'provider' && message.provider === 'ANTHROPIC_MESSAGES'
        )
      ).toEqual([
        expect.objectContaining({
          item: {
            type: 'thinking',
            thinking: 'fixture-native-state',
            signature: 'fixture-signature'
          }
        })
      ]);
      expect(
        restored.messages.filter((message) => message.content === 'Read twice and finish')
      ).toHaveLength(1);
      expect(records.filter((record) => record.type === 'compact.completed')).toHaveLength(1);
      const checkpoint = records.find((record) => record.type === 'compact.completed')!;
      expect(checkpoint.payload).toHaveProperty('snapshotMessageCount');
      expect(checkpoint.payload).toHaveProperty('snapshotRecordId');
      expect(JSON.stringify(await store.read(f.session.id))).not.toContain(
        'PRIVATE_CONTEXT_MARKER'
      );
    } finally {
      await store.close();
    }
  });
  it('does not carry old thinking into an asynchronous suffix with one native item', async () => {
    const release = barrier();
    const native = (group: string, count: number): ModelEvent[] =>
      Array.from({ length: count }, (_, index) => ({
        type: 'response.item',
        provider: 'ANTHROPIC_MESSAGES',
        contextKind: 'private',
        item: { type: 'thinking', thinking: '', signature: `${group}-${index}` }
      }));
    const f = await fixture(
      (_request, index) => {
        if (index === 1) return [...native('old', 4), ...response('seed', 100)];
        if (index === 2) return readCall('before-snapshot', 8500);
        if (index === 3) return [...native('new', 1), ...readCall('after-snapshot', 8500)];
        if (index === 4) {
          release.release();
          return readCall('after-release', 9000);
        }
        return response('finished', 100);
      },
      async () => {
        await release.promise;
        return { summary: 'HANDOFF' };
      }
    );
    await f.session.run({ prompt: 'Seed' }).result();
    await f.closeRecentRollouts();
    expect(await f.session.run({ prompt: 'Read three times' }).result()).toMatchObject({
      status: 'completed'
    });
    expect(f.generations()).toBe(1);
    const latest = f.requests.at(-1)!.messages;
    const expected = native('new', 1).map((event) =>
      event.type === 'response.item' ? event.item : undefined
    );
    expect(
      latest.filter((message) => message.role === 'provider').map((message) => message.item)
    ).toEqual(expected);
    for (const callId of ['after-snapshot', 'after-release']) {
      expect(
        latest.filter((message) => message.role === 'tool_call' && message.callId === callId)
      ).toHaveLength(1);
      expect(
        latest.filter((message) => message.role === 'tool' && message.callId === callId)
      ).toHaveLength(1);
    }
    const store = await JsonlSessionStore.open(f.home);
    try {
      const state = await store.readExecutionState(f.session.id);
      const restored = await restoreMessages(store, f.session.id, state.contextRecords, {
        includeImages: false
      });
      expect(
        restored.messages
          .filter((message) => message.role === 'provider')
          .map((message) => message.item)
      ).toEqual(expected);
    } finally {
      await store.close();
    }
  });
  it('preserves an automatic child update committed after the Compact snapshot exactly once', async () => {
    const generated = barrier();
    const release = barrier();
    let parentRounds = 0;
    let childId = '';
    const isChild = (request: ModelRequest) =>
      request.messages.some(
        (message) =>
          message.role === 'user' && message.content.includes('Report CHILD_COMPACT_TAIL.')
      );
    const f = await fixture(
      (request) => {
        if (isChild(request)) return response('CHILD_COMPACT_TAIL', 100);
        switch (++parentRounds) {
          case 1:
            return response('seed', 100);
          case 2:
            return readCall('first-read', 8500);
          case 3:
            return readCall('second-read', 9000);
          default:
            return response('finished', 100);
        }
      },
      async () => {
        generated.release();
        await release.promise;
        return { summary: 'PREFIX_HANDOFF' };
      },
      (context) => {
        context.hooks.intercept('model.request', async (request, _call, next) => {
          if (!isChild(request) && parentRounds === 2 && !childId) {
            await generated.promise;
            const client = context.services.consume(SUBAGENT_NATIVE_SERVICE)!.open();
            const child = await client.spawn({
              description: 'Compact tail child',
              prompt: 'Report CHILD_COMPACT_TAIL.',
              role: 'explore',
              background: false
            });
            childId = child.agentId;
          }
          return next(request);
        });
      },
      true
    );
    await f.session.run({ prompt: 'Seed objective' }).result();
    await f.closeRecentRollouts();
    const result = f.session.run({ prompt: 'Read twice and finish' }).result();
    try {
      await vi.waitFor(() =>
        expect(
          f.host.events.some(
            (event) => event.type === 'context.compacting' && event.stage === 'WAITING'
          )
        ).toBe(true)
      );
      expect(childId).not.toBe('');
      release.release();
      expect(await result).toMatchObject({ status: 'completed', finalAnswer: 'finished' });
      expect(parentRounds).toBe(4);
      const finalRequest = f.requests.at(-1)!;
      const update = finalRequest.messages.filter((message) =>
        message.content.includes('<mar_subagent_update')
      );
      expect(update).toHaveLength(1);
      expect(update[0]).toMatchObject({ role: 'user', contextKind: 'contextual' });
      expect(update[0]!.content).toContain(childId);
      expect(update[0]!.content).toContain('CHILD_COMPACT_TAIL');
      const store = await JsonlSessionStore.open(f.home);
      try {
        const records = (await store.readExecutionState(f.session.id)).contextRecords;
        expect(records.filter((record) => record.type === 'compact.completed')).toHaveLength(1);
        const restored = await restoreMessages(store, f.session.id, records, {
          includeImages: false
        });
        expect(
          restored.messages.filter((message) => message.content.includes('<mar_subagent_update'))
        ).toEqual(update);
        expect(
          restored.messages.find(({ contextKind }) => contextKind === 'summary')?.content
        ).not.toContain('<mar_subagent_update');
      } finally {
        await store.close();
      }
    } finally {
      release.release();
      await result;
    }
  });
  it('keeps a committed Compact successful if its recoverable sidecar refresh fails', async () => {
    const f = await fixture(
      (_request, index) =>
        index === 1 ? readCall('read-before-compact', 9000) : response('answer', 100),
      async () => ({ summary: 'COMMITTED_HANDOFF' })
    );
    const compact = JsonlSessionStore.prototype.compact;
    const write = JsonlSessionStore.prototype.writeContextualWorldState;
    let committed = false;
    let failedRefresh = false;
    const compactSpy = vi
      .spyOn(JsonlSessionStore.prototype, 'compact')
      .mockImplementation(async function (this: JsonlSessionStore, ...args) {
        const record = await compact.apply(this, args);
        committed = true;
        return record;
      });
    const writeSpy = vi
      .spyOn(JsonlSessionStore.prototype, 'writeContextualWorldState')
      .mockImplementation(async function (this: JsonlSessionStore, ...args) {
        if (committed && !failedRefresh) {
          failedRefresh = true;
          throw new Error('Injected sidecar failure.');
        }
        return write.apply(this, args);
      });
    try {
      expect((await f.session.run({ prompt: 'Finish' }).result()).status).toBe('completed');
      expect(committed).toBe(true);
      expect(failedRefresh).toBe(true);
      expect(f.host.events.filter((event) => event.type === 'context.compacted')).toHaveLength(1);
      expect(f.host.events.filter((event) => event.type === 'context.compact_failed')).toHaveLength(
        0
      );
      expect(f.agent.extensionDiagnostics()).toContainEqual(
        expect.objectContaining({ code: 'MAR_AGENT_COMPACT_SIDECAR_PERSIST_FAILED' })
      );
    } finally {
      compactSpy.mockRestore();
      writeSpy.mockRestore();
    }
    await f.agent.dispose();
    const requests: ModelRequest[] = [];
    const restarted = await createAgentWithAdapter(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: f.home, workspace: join(f.home, 'workspace') }),
        models: [configuration]
      },
      () => ({
        configuration,
        async *start(request) {
          requests.push(request);
          yield* response('resumed', 100);
        }
      })
    );
    agents.push(restarted);
    const resumed = await restarted.openSession(f.session.id);
    expect((await resumed.run({ prompt: 'Continue' }).result()).status).toBe('completed');
    expect(
      requests[0]!.messages.some((message) => message.content.includes('COMMITTED_HANDOFF'))
    ).toBe(true);
  });
  it('cancels unfinished speculative generation on normal completion without installing it', async () => {
    const generated = barrier();
    const cancelled = barrier();
    const f = await fixture(
      async (_request, index) => {
        if (index === 1) return readCall('read-before-final', 8500);
        await generated.promise;
        return response('final-answer', 100);
      },
      async (signal) => {
        generated.release();
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true })
        );
        cancelled.release();
        return { summary: 'MUST_NOT_PERSIST' };
      }
    );
    await f.closeRecentRollouts(9);
    expect(await f.session.run({ prompt: 'Finish the task' }).result()).toMatchObject({
      status: 'completed',
      finalAnswer: 'final-answer'
    });
    await cancelled.promise;
    expect(f.host.events.some((event) => event.type === 'context.compacted')).toBe(false);
    expect(f.host.events.filter((event) => event.type === 'context.compact_failed')).toEqual([
      expect.objectContaining({ async: true, cancelled: true })
    ]);
    const store = await JsonlSessionStore.open(f.home);
    try {
      expect((await store.read(f.session.id)).some((r) => r.type === 'compact.prepared')).toBe(
        false
      );
    } finally {
      await store.close();
    }
  });
  it('routes external true/false requests into one operation without another main loop', async () => {
    const sampling = barrier();
    const resume = barrier();
    const generated = barrier();
    const release = barrier();
    const f = await fixture(
      async function* () {
        sampling.release();
        await resume.promise;
        yield* response('final-answer', 100);
      },
      async () => {
        generated.release();
        await release.promise;
        return { summary: 'EXTERNAL_HANDOFF' };
      }
    );
    const main = f.session.run({ prompt: 'Task' });
    const result = main.result();
    await sampling.promise;
    const background = f.session.compact({ async: true });
    const blocking = f.session.compact({ async: false });
    const cancelled = f.session.compact({ async: true });
    cancelled.cancel();
    expect((await cancelled.result()).status).toBe('cancelled');
    expect(background.executionId).toBe(main.executionId);
    resume.release();
    await generated.promise;
    expect(f.generations()).toBe(1);
    release.release();
    expect((await background.result()).status).toBe('completed');
    expect((await blocking.result()).status).toBe('completed');
    expect((await result).status).toBe('completed');
    expect(f.requests).toHaveLength(1);
  });
  it('joins active subagent Compact while model reconfiguration drains an idle parent Adapter', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-compact-reconfiguration-'));
    homes.push(home);
    await writeFile(join(home, 'evidence.txt'), 'CHILD_EVIDENCE');
    const resumeChild = barrier();
    const finishChild = barrier();
    const releaseCompact = barrier();
    const releaseReconfiguration = barrier();
    let childStarted = false;
    let closingParent = false;
    let generations = 0;
    let childRounds = 0;
    let parentContext!: Parameters<NonNullable<AgentExtension['attachSession']>>[0];
    const host = new LocalAgentHost({ homeDirectory: home, workspace: home });
    const agent: Agent = await createAgentWithAdapter(
      {
        mode: 'normal',
        host,
        models: [{ ...configuration, subagentModel: true }],
        extensions: [
          createSubagentExtension({ agent: () => agent }),
          {
            id: 'reconfiguration-compact',
            apiVersion: '1.0',
            serviceDependencies: [{ key: SUBAGENT_NATIVE_SERVICE }],
            attachSession(context) {
              parentContext = context;
              context.hooks.intercept('compact.generate', async () => {
                generations++;
                await releaseCompact.promise;
                return { summary: 'CHILD_HANDOFF' };
              });
            }
          }
        ]
      },
      (selected) => {
        const adapter: ModelAdapter = {
          configuration: selected,
          async *start(request) {
            if (
              request.messages.some(
                (message) =>
                  message.role === 'user' && message.content.includes('read evidence and finish')
              )
            ) {
              if (++childRounds === 1) {
                childStarted = true;
                await resumeChild.promise;
                yield* readCall('child-read', 100);
              } else {
                await finishChild.promise;
                yield* response('child done', 100);
              }
            } else yield* response('parent done', 100);
          },
          createTurnSession: () => ({ start: adapter.start.bind(adapter), close: async () => {} }),
          async close() {
            closingParent = true;
            await releaseReconfiguration.promise;
          }
        };
        return adapter;
      }
    );
    agents.push(agent);
    const parent = await agent.createSession({ workspace: home });
    const compacts: ExecutionHandle[] = [];
    let reconfiguration: Promise<void> | undefined;
    try {
      expect(await parent.run({ prompt: 'initialize parent' }).result()).toHaveProperty(
        'status',
        'completed'
      );
      const client = parentContext.services.consume(SUBAGENT_NATIVE_SERVICE)!.open();
      const task = await client.spawn({
        prompt: 'read evidence and finish',
        background: true
      });
      await vi.waitFor(() => expect(childStarted).toBe(true));
      expect(await agent.getSession(task.agentId)).toHaveProperty('source.type', 'subagent');
      const child = await agent.openSession(task.agentId);
      const background = child.compact({ async: true });
      compacts.push(background);
      resumeChild.release();
      await vi.waitFor(() => expect(generations).toBe(1));
      reconfiguration = agent.reconfigureModels({
        models: [{ ...configuration, name: 'Reconfigured' }]
      });
      void reconfiguration.catch(() => undefined);
      await vi.waitFor(() => expect(closingParent).toBe(true));
      expect(() => parent.run({ prompt: 'new execution during reconfiguration' })).toThrowError(
        expect.objectContaining({ code: 'MAR_AGENT_EXECUTION_ACTIVE' })
      );
      const joined = child.compact({ async: false });
      compacts.push(joined);
      expect(joined.executionId).toBe(background.executionId);
      expect(generations).toBe(1);
      releaseCompact.release();
      finishChild.release();
      expect(await background.result()).toMatchObject({ status: 'completed' });
      expect(await joined.result()).toMatchObject({ status: 'completed' });
      releaseReconfiguration.release();
      await reconfiguration;
      expect(await client.wait({ agentId: task.agentId, waitMs: 1000 })).toHaveProperty(
        'status',
        'completed'
      );
      const store = await JsonlSessionStore.open(home);
      try {
        expect(
          (await store.read(task.agentId)).filter((record) => record.type === 'compact.completed')
        ).toHaveLength(1);
      } finally {
        await store.close();
      }
      expect(generations).toBe(1);
    } finally {
      resumeChild.release();
      finishChild.release();
      releaseCompact.release();
      releaseReconfiguration.release();
      await reconfiguration;
      await Promise.all(compacts.map((handle) => handle.result()));
    }
  });
  it.each([
    ['sdk', false, false],
    ['sdk', true, false],
    ['sdk', true, true],
    ['core', false, false],
    ['core', true, false],
    ['core', true, true]
  ] as const)(
    'honors a %s manual Compact admitted by request middleware (candidate ready: %s, custom focus: %s)',
    async (api, ready, focused) => {
      const release = barrier();
      const hookEntered = barrier();
      const continueHook = barrier();
      const focus = 'Preserve the evidence read in this turn.';
      const summary = focused ? 'FOCUSED_HANDOFF' : 'LATE_BLOCKING_HANDOFF';
      const reuse = ready && !focused;
      const f = await fixture(
        (_request, index) => (index === 2 ? readCall('read', 8500) : response('answer', 100)),
        async (_signal, input) => {
          await release.promise;
          if (focused && input.reason === 'manual') {
            expect(input.focus).toBe(focus);
            return { summary };
          }
          return { summary: 'LATE_BLOCKING_HANDOFF' };
        }
      );
      await f.session.run({ prompt: 'Seed' }).result();
      await f.closeRecentRollouts();
      let blocking: ReturnType<typeof f.session.compact> | undefined;
      let requested = false;
      f.context().hooks.intercept('model.request', async (request, _call, next) => {
        if (f.generations() > 0 && !requested) {
          requested = true;
          hookEntered.release();
          await continueHook.promise;
          if (ready) {
            release.release();
            await vi.waitFor(() =>
              expect(f.host.events).toContainEqual(
                expect.objectContaining({ type: 'context.compacting', stage: 'READY' })
              )
            );
          }
          if (api === 'sdk')
            blocking = f.session.compact({ async: false, ...(focused ? { prompt: focus } : {}) });
          else await f.context().session!.compact({ async: false, ...(focused ? { focus } : {}) });
          release.release();
        }
        return next(request);
      });
      const handle = f.session.run({ prompt: 'Read and finish' });
      try {
        await Promise.race([
          hookEntered.promise,
          handle.result().then(() => {
            throw new Error('Execution ended before request Hook.');
          })
        ]);
        expect(f.requests).toHaveLength(2);
        const before = await f.context().session.captureRequest();
        expect(JSON.stringify(before!.request)).not.toContain('LATE_BLOCKING_HANDOFF');
        continueHook.release();
        expect((await handle.result()).status).toBe('completed');
        if (blocking) expect((await blocking.result()).status).toBe('completed');
        else
          expect(
            (await f.context().session!.inspect()).operations
              .filter((entry) => entry.kind === 'compact')
              .some((entry) => entry.status === 'completed' && entry.changed === true)
          ).toBe(true);
        expect(f.requests).toHaveLength(3);
        expect(f.requests[2]!.messages.some((message) => message.content.includes(summary))).toBe(
          true
        );
        expect(f.generations()).toBe(reuse ? 1 : 2);
        if (reuse) {
          const installed = f.host.events.findLast((event) => event.type === 'context.compacted');
          expect(installed).toMatchObject({ async: false, retainedContext: true });
          expect(f.host.events).not.toContainEqual(
            expect.objectContaining({
              type: 'context.compacting',
              compactionId: installed?.compactionId
            })
          );
        }
        const dispatched = await f.context().session.captureRequest();
        expect(dispatched).not.toEqual(before);
        expect(JSON.stringify(dispatched!.request)).toContain(summary);
        const store = await JsonlSessionStore.open(f.home);
        try {
          const records = await store.read(f.session.id);
          expect(records.filter((record) => record.type === 'compact.completed')).toHaveLength(1);
          const restored = await restoreMessages(store, f.session.id, records, {
            includeImages: false
          });
          if (reuse)
            expect(
              restored.messages.filter((message) => message.callId === 'read').map((m) => m.role)
            ).toEqual(['tool_call', 'tool']);
          expect(
            restored.messages.filter((message) => message.content.includes(summary))
          ).toHaveLength(1);
        } finally {
          await store.close();
        }
      } finally {
        continueHook.release();
        release.release();
        await handle.result();
      }
    }
  );
  it('drains a request admitted after the final regular checkpoint before finishing', async () => {
    const f = await fixture(
      () => response('answer', 100),
      async () => ({ summary: 'FINAL_HANDOFF' })
    );
    let compact: ReturnType<typeof f.session.compact> | undefined;
    const drain = CompactRequests.prototype.drain;
    const spy = vi.spyOn(CompactRequests.prototype, 'drain').mockImplementation(function (
      this: CompactRequests,
      start
    ) {
      const blocking = drain.call(this, start);
      if (f.requests.length === 1 && !compact) compact = f.session.compact({ async: true });
      return blocking;
    });
    try {
      expect((await f.session.run({ prompt: 'Finish' }).result()).status).toBe('completed');
      expect((await compact!.result()).status).toBe('completed');
      expect(f.generations()).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
  it('does not install manual Compact after its middleware fails and cancels the operation', async () => {
    const started = barrier();
    const release = barrier();
    const cancelled = barrier();
    const f = await fixture(
      () => response('seed', 100),
      async () => {
        started.release();
        await release.promise;
        return { summary: 'MUST_NOT_INSTALL' };
      }
    );
    await f.session.run({ prompt: 'Seed' }).result();
    f.context().hooks.intercept('session.compact', async (input, call, next) => {
      call.signal.addEventListener('abort', cancelled.release, { once: true });
      void next(input).catch(() => undefined);
      await started.promise;
      throw new Error('Compact middleware failed');
    });
    const handle = f.session.compact();
    const result = handle.result();
    try {
      await started.promise;
      await cancelled.promise;
      release.release();
      expect((await result).status).toBe('failed');
      const store = await JsonlSessionStore.open(f.home);
      try {
        expect(
          (await store.read(f.session.id)).some((record) => record.type === 'compact.completed')
        ).toBe(false);
      } finally {
        await store.close();
      }
    } finally {
      release.release();
      handle.cancel();
      await result;
    }
  });
  it('cancels and drains generation before publishing Execution cancellation', async () => {
    const generated = barrier();
    const f = await fixture(
      async (_request, index) => {
        if (index === 1) return readCall('read-before-cancellation', 8500);
        await generated.promise;
        return response('final-answer', 100);
      },
      async (signal) => {
        generated.release();
        await new Promise<void>((_resolve, reject) => {
          if (signal.aborted) reject(signal.reason);
          else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
        return { summary: 'NOT_COMMITTED' };
      }
    );
    await f.closeRecentRollouts(9);
    const handle = f.session.run({ prompt: 'Task' });
    const result = handle.result();
    await generated.promise;
    handle.cancel();
    expect((await result).status).toBe('cancelled');
    expect(f.host.events.some((event) => event.type === 'context.compacted')).toBe(false);
    const failed = f.host.events.findIndex((event) => event.type === 'context.compact_failed');
    expect(failed).toBeGreaterThan(-1);
    expect(
      f.host.events.findIndex((event) => event.type === 'execution.cancelled')
    ).toBeGreaterThan(failed);
  });
  it('keeps a Core async receipt in progress until safe installation', async () => {
    const sampling = barrier();
    const resume = barrier();
    const generated = barrier();
    const release = barrier();
    const f = await fixture(
      async function* () {
        sampling.release();
        await resume.promise;
        yield* response('finished', 100);
      },
      async () => {
        generated.release();
        await release.promise;
        return { summary: 'CORE_HANDOFF' };
      }
    );
    const result = f.session.run({ prompt: 'Task' }).result();
    await sampling.promise;
    const receipt = await f.context().session!.compact({ async: true });
    expect(receipt.status).toBe('queued');
    resume.release();
    await generated.promise;
    expect(receipt.operationId).toEqual(expect.any(String));
    expect(
      (await f.context().session!.inspect()).operations.find(
        (entry) => entry.operationId === receipt.operationId
      )?.status
    ).toBe('in-progress');
    release.release();
    expect((await result).status).toBe('completed');
    expect(
      (await f.context().session!.inspect()).operations.find(
        (entry) => entry.operationId === receipt.operationId
      )?.status
    ).toBe('completed');
    expect(f.generations()).toBe(1);
  });
  it('never releases the hard gate when speculative and foreground compaction both fail', async () => {
    const release = barrier();
    const f = await fixture(
      (request, index) => {
        if (request.toolChoice === 'none') return [{ type: 'completed', reason: 'max_output' }];
        if (index === 1) return response('seed', 100);
        return index === 2 ? readCall('prepare-read', 8500) : readCall('blocked-read', 9000);
      },
      async () => {
        await release.promise;
        throw new Error('Generator unavailable');
      }
    );
    await f.session.run({ prompt: 'Seed' }).result();
    await f.closeRecentRollouts();
    const result = f.session.run({ prompt: 'Read and continue' }).result();
    let waitingId: string | undefined;
    try {
      await vi.waitFor(() => {
        const waiting = f.host.events.find(
          (event) => event.type === 'context.compacting' && event.stage === 'WAITING'
        );
        expect(waiting).toMatchObject({ async: false, compactionId: expect.any(String) });
        if (waiting?.type === 'context.compacting') waitingId = waiting.compactionId;
      });
    } finally {
      release.release();
      await result;
    }
    expect((await result).status).toBe('failed');
    expect(f.generations()).toBe(2);
    expect(f.requests.filter((request) => request.toolChoice !== 'none')).toHaveLength(3);
    expect(f.host.events.some((event) => event.type === 'context.compacted')).toBe(false);
    expect(f.host.events.filter((event) => event.type === 'context.compact_failed')).toEqual([
      expect.objectContaining({ compactionId: waitingId, async: false }),
      expect.objectContaining({ async: false })
    ]);
  });
});
