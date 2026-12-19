import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalAgentHost } from '../../src/host.js';
import { SecretValue, type AgentModelConfiguration } from '../../src/index.js';
import { createAgentWithAdapter } from '../../src/sdk/agent.js';
import type { ExecutionHandle, Agent } from '../../src/sdk/types.js';
import type { AgentExtension } from '../../src/extensions/contracts.js';
import type { ExtensionCompactContext } from '../../src/extensions/compaction.js';
import { SESSION_CONTEXT_PROVIDER } from '../../src/extensions/session-context.js';
import {
  createSubagentExtension,
  SUBAGENT_NATIVE_SERVICE
} from '../../extensions/subagent/src/index.js';
import type { ModelAdapter, ModelEvent, ModelRequest } from '../../src/model/contracts.js';
import { JsonlSessionStore } from '../../src/session/store/index.js';
import { restoreMessages } from '../../src/runtime/context/restore.js';
import { CompactRequests } from '../../src/runtime/compaction/requests.js';
import { compactSnapshotAnchor } from '../../src/runtime/compaction/retained-context.js';
import { captureExecutionContext } from './support/checkpoint-context.js';
import * as worldState from '../../src/runtime/context/world-state.js';
import { ContextGcRuntime } from '../../src/runtime/context/gc-runtime.js';

const configuration: AgentModelConfiguration = {
  id: 'test',
  name: 'Test',
  modelId: 'test',
  protocol: 'ANTHROPIC_MESSAGES',
  baseUrl: 'https://example.test',
  apiKey: new SecretValue('fixture'),
  contextWindowTokens: 10_000,
  maxOutputTokens: 1000,
  enabled: true,
  inputCapabilities: ['TEXT'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: ['medium'],
  defaultReasoningEffort: 'medium',
  titleGeneration: false,
  hostedWebSearch: false,
  codeMode: false
};
const homes: string[] = [];
const agents: Agent[] = [];
afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.dispose()));
  vi.restoreAllMocks();
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});
function barrier() {
  let resolve!: () => void;
  return {
    promise: new Promise<void>((done) => {
      resolve = done;
    }),
    release: () => resolve()
  };
}
function response(
  text: string,
  tokens: number,
  reason: 'completed' | 'pause' = 'completed'
): ModelEvent[] {
  return [
    { type: 'text.completed', itemId: text, text },
    { type: 'usage', usage: { inputTokens: tokens, contextInputTokens: tokens, outputTokens: 10 } },
    { type: 'completed', reason }
  ];
}
function readCall(id: string, tokens: number): ModelEvent[] {
  return [
    {
      type: 'client_tool.call',
      callId: id,
      name: 'read',
      arguments: { reads: [{ path: 'evidence.txt' }] }
    },
    { type: 'usage', usage: { inputTokens: tokens, contextInputTokens: tokens, outputTokens: 10 } },
    { type: 'completed', reason: 'tool_use' }
  ];
}
async function fixture(
  script: (
    request: ModelRequest,
    index: number
  ) => AsyncIterable<ModelEvent> | readonly ModelEvent[] | Promise<readonly ModelEvent[]>,
  generate: (
    signal: AbortSignal,
    input: ExtensionCompactContext
  ) => Promise<{ summary: string } | undefined>,
  attach?: (context: Parameters<NonNullable<AgentExtension['attachSession']>>[0]) => void,
  withSubagents = false,
  model = configuration
) {
  const home = await mkdtemp(join(tmpdir(), 'mar-async-compact-'));
  homes.push(home);
  const workspace = join(home, 'workspace');
  await mkdir(workspace);
  await writeFile(join(workspace, 'evidence.txt'), 'TAIL_TOOL_EVIDENCE');
  const requests: ModelRequest[] = [];
  let generations = 0;
  let priming = 0;
  let context!: Parameters<NonNullable<AgentExtension['attachSession']>>[0];
  const extension: AgentExtension = {
    id: 'compact-test',
    apiVersion: '1.0',
    ...(withSubagents ? { serviceDependencies: [{ key: SUBAGENT_NATIVE_SERVICE }] } : {}),
    attachSession(value) {
      context = value;
      value.hooks.intercept('compact.generate', async (input, call) => {
        generations++;
        return generate(call.signal, input);
      });
      attach?.(value);
    }
  };
  const host = new LocalAgentHost({ homeDirectory: home, workspace });
  const adapter: ModelAdapter = {
    configuration: model,
    async *start(request) {
      if (priming > 0) {
        const reason = --priming ? 'pause' : 'completed';
        yield* response(`Warm history ${priming}`, 100, reason);
        return;
      }
      const index = requests.push(request);
      yield* await script(request, index);
    }
  };
  const agent: Agent = await createAgentWithAdapter(
    {
      mode: 'normal',
      host,
      models: [withSubagents ? { ...model, subagentModel: true } : model],
      extensions: withSubagents
        ? [createSubagentExtension({ agent: () => agent }), extension]
        : [extension]
    },
    () => adapter
  );
  agents.push(agent);
  const session = await agent.createSession({ workspace, title: 'Async compact' });
  return {
    home,
    host,
    agent,
    session,
    adapter,
    requests,
    async closeRecentRollouts(count = 8) {
      priming = count;
      expect(await session.run({ prompt: 'Warm recent history' }).result()).toMatchObject({
        status: 'completed'
      });
      expect(priming).toBe(0);
    },
    async reopen(reopenModel = model) {
      await agent.dispose();
      const reopened = await createAgentWithAdapter(
        {
          mode: 'normal',
          host: new LocalAgentHost({ homeDirectory: home, workspace }),
          models: [reopenModel],
          extensions: [extension]
        },
        () => ({ ...adapter, configuration: reopenModel })
      );
      agents.push(reopened);
      return reopened.openSession(session.id);
    },
    generations: () => generations,
    context: () => context
  };
}

describe('asynchronous Compact', () => {
  it('replays only contextual revisions inside the earlier closed cut while a tool batch is open', async () => {
    const releaseTool = barrier();
    let ordinaryRounds = 0;
    const f = await fixture(
      (request) => {
        if (request.toolChoice === 'none') return response('Compact handoff', 100);
        return ++ordinaryRounds === 2
          ? readCall('open-tool-batch', 8000)
          : response(`ordinary-${ordinaryRounds}`, 100);
      },
      async () => undefined,
      (context) => context.prompts.register({ id: 'dynamic', text: 'REVISION_INSIDE_CUT' }),
      false,
      { ...configuration, contextGcMode: 'off' }
    );
    await expect(f.session.run({ prompt: 'Old task' }).result()).resolves.toMatchObject({
      status: 'completed'
    });
    const previous = f.requests[0]!;
    expect(previous.messages.some(({ content }) => content.includes('REVISION_INSIDE_CUT'))).toBe(
      true
    );
    f.context().prompts.register({ id: 'later', text: 'REVISION_AFTER_CUT' });
    const read = vi.spyOn(f.host, 'executeTool');
    const execute = read.getMockImplementation()!;
    read.mockImplementation(async (...args) => {
      await releaseTool.promise;
      return execute.apply(f.host, args);
    });
    const run = f.session.run({ prompt: 'New task' }).result();
    try {
      await vi.waitFor(() =>
        expect(f.requests.some(({ toolChoice }) => toolChoice === 'none')).toBe(true)
      );
    } finally {
      releaseTool.release();
      await expect(run).resolves.toMatchObject({ status: 'completed' });
    }
    const native = f.requests.find(({ toolChoice }) => toolChoice === 'none')!;
    expect(
      f.requests[1]!.messages.some(({ content }) => content.includes('REVISION_AFTER_CUT'))
    ).toBe(true);
    expect(native.messages).toEqual([
      ...previous.messages,
      { role: 'assistant', content: 'ordinary-1' },
      expect.objectContaining({ contextKind: 'compact_control' })
    ]);
  });

  it.each([
    { count: 7, largeTail: true, backfill: true },
    { count: 8, largeTail: true, backfill: false },
    { count: 10, largeTail: true, backfill: false },
    { count: 10, largeTail: false, backfill: true }
  ])(
    'combines rollout and token backfill at install ($count closed, large tail: $largeTail)',
    async ({ count, largeTail, backfill }) => {
      const snapshotText = `Snapshot end ${'x'.repeat(4_000)}`;
      const f = await fixture(
        async (_request, index) => {
          if (index === 1) return response(snapshotText, 8000, 'pause');
          if (index <= count + 1) {
            const reads = readCall(`suffix-${index - 1}`, index === count + 1 ? 9000 : 8100);
            if (largeTail && index === 2)
              return [
                { type: 'text.completed', itemId: 'large-tail', text: 'y'.repeat(4_000) },
                ...reads
              ];
            return reads;
          }
          return response('Finished.', 100);
        },
        async (_signal, snapshot) => {
          expect(snapshot.messages.some(({ content }) => content === snapshotText)).toBe(true);
          expect(snapshot.messages.some(({ content }) => content === 'New work')).toBe(true);
          expect(snapshot.messages.some(({ callId }) => callId?.startsWith('suffix-'))).toBe(false);
          return { summary: 'FIXED_HANDOFF' };
        }
      );
      await f.closeRecentRollouts(8);
      expect((await f.session.run({ prompt: 'New work' }).result()).status).toBe('completed');
      expect(f.generations()).toBe(1);
      const assertTail = (messages: ModelRequest['messages']) => {
        const summaries = messages.filter(({ contextKind }) => contextKind === 'summary');
        expect(summaries).toHaveLength(1);
        expect(summaries[0]!.content.endsWith('\n\nFIXED_HANDOFF')).toBe(true);
        const [dialogue, summary] = summaries[0]!.content.split('## History summary');
        expect(summary).not.toContain('New work');
        expect(/<user received_at="[^"\n]+">New work<\/user>/.test(dialogue!)).toBe(!backfill);
        expect(dialogue!.includes('<assistant>' + snapshotText)).toBe(!backfill);
        expect(messages.filter(({ content }) => content === snapshotText)).toHaveLength(
          backfill ? 1 : 0
        );
        // A rollout is backfilled as original context, not as a user-only excerpt.
        expect(messages.filter(({ content }) => content === 'New work')).toHaveLength(
          backfill ? 1 : 0
        );
        expect(messages.some(({ content }) => content.startsWith('Warm history '))).toBe(false);
        for (let i = 1; i <= count; i++)
          expect(
            messages.filter(({ callId }) => callId === `suffix-${i}`).map(({ role }) => role)
          ).toEqual(['tool_call', 'tool']);
      };
      assertTail(f.requests.at(-1)!.messages);
      const store = await JsonlSessionStore.open(f.home);
      try {
        const records = (await store.readExecutionState(f.session.id)).contextRecords;
        const prepared = (await store.read(f.session.id)).find(
          ({ type }) => type === 'compact.prepared'
        )!;
        const installed = records.find(({ type }) => type === 'compact.completed')!;
        expect(installed.payload).toHaveProperty(
          'summary',
          (prepared.payload as { summary: string }).summary
        );
        expect(installed.payload).not.toHaveProperty('replacementHistory');
        const restored = await restoreMessages(store, f.session.id, records, {
          includeImages: false
        });
        assertTail(restored.messages);
      } finally {
        await store.close();
      }
    }
  );

  it('backfills multiple short rollouts beyond the eight most recent and restores their boundaries', async () => {
    const older = [
      'Older history.',
      ...Array.from({ length: 5 }, (_, i) => `older-${i}:${'x'.repeat(1_396)}`)
    ];
    const suffixCount = 9;
    const f = await fixture(
      (_request, index) => {
        if (index <= older.length)
          return response(older[index - 1]!, index === older.length ? 8000 : 100, 'pause');
        if (index <= older.length + suffixCount)
          return response(
            'short suffix',
            index === older.length + suffixCount ? 9000 : 8100,
            'pause'
          );
        return response('Finished.', 100);
      },
      async () => ({ summary: 'SHORT_ROLLOUT_HANDOFF' })
    );
    expect((await f.session.run({ prompt: 'Continue development' }).result()).status).toBe(
      'completed'
    );
    expect(f.generations()).toBe(1);
    const assertTail = (messages: ModelRequest['messages']) => {
      expect(
        messages.filter(({ content }) => older.includes(content)).map(({ content }) => content)
      ).toEqual(older.slice(-3));
      expect(messages.filter(({ content }) => content === 'short suffix')).toHaveLength(
        suffixCount
      );
    };
    assertTail(f.requests.at(-1)!.messages);
    const store = await JsonlSessionStore.open(f.home);
    try {
      const state = await store.readExecutionState(f.session.id);
      const restored = await restoreMessages(store, f.session.id, state.contextRecords, {
        includeImages: false
      });
      assertTail(restored.messages);
      // Three backfilled rollouts, nine original suffix rollouts, and the final answer.
      expect(restored.rolloutBoundaries).toHaveLength(14);
    } finally {
      await store.close();
    }
  });

  it('reuses a prepared handoff on manual Compact without adding it to an unchanged history', async () => {
    const ready = barrier();
    const f = await fixture(
      async (_request, index) => {
        if (index === 1) return response('Closed snapshot answer', 8000, 'pause');
        if (index === 2) {
          await ready.promise;
          return response('Post-snapshot answer', 100);
        }
        return response('Continued.', 100);
      },
      async () => ({ summary: 'MANUALLY_ADOPTED_HANDOFF' })
    );
    const append = JsonlSessionStore.prototype.append;
    vi.spyOn(JsonlSessionStore.prototype, 'append').mockImplementation(async function (
      this: JsonlSessionStore,
      ...args
    ) {
      const record = await append.apply(this, args);
      if (record.type === 'compact.prepared') ready.release();
      return record;
    });
    expect((await f.session.run({ prompt: 'Task' }).result()).status).toBe('completed');
    expect((await f.session.compact().result()).status).toBe('completed');
    expect((await f.session.run({ prompt: 'Continue' }).result()).status).toBe('completed');
    const messages = f.requests.at(-1)!.messages;
    expect(f.generations()).toBe(1);
    expect(messages.some(({ content }) => content.includes('MANUALLY_ADOPTED_HANDOFF'))).toBe(true);
    expect(messages.some(({ content }) => content === 'Post-snapshot answer')).toBe(true);
    expect(messages.some(({ content }) => content === 'Closed snapshot answer')).toBe(false);
    const store = await JsonlSessionStore.open(f.home);
    try {
      const records = await store.read(f.session.id);
      const prepared = records.find(({ type }) => type === 'compact.prepared')!;
      const installed = records.find(({ type }) => type === 'compact.completed')!;
      const progress = records.find(({ type }) => type === 'context.compacted')!;
      const preparedId = (prepared.payload as { id: string }).id;
      const installId = (progress.payload as { compactionId: string }).compactionId;
      expect(installId).not.toBe(preparedId);
      expect(installed.payload).toMatchObject({
        compactionId: installId,
        preparedCompactId: preparedId
      });
    } finally {
      await store.close();
    }
  });

  it.each([0, 1, 7, 8])(
    'keeps all available raw history before the hard gate (%i already closed)',
    async (count) => {
      const f = await fixture(
        (request, index) => {
          if (index === 1) return readCall('first-new-read', 8000);
          expect(
            request.messages.filter(({ content }) => content.startsWith('Warm history '))
          ).toHaveLength(count);
          return response('finished', 100);
        },
        async () => ({ summary: 'UNNEEDED_HANDOFF' })
      );
      if (count > 0) await f.closeRecentRollouts(count);
      expect((await f.session.run({ prompt: 'Read once' }).result()).status).toBe('completed');
      expect(f.host.events.some(({ type }) => type === 'context.compacted')).toBe(false);
    }
  );

  it.each([false, true])(
    'protects eight large complete rollouts without a 60K cap (direct hard gate: %s)',
    async (hard) => {
      const window = 384_000;
      const install = 354_000;
      const pairIds = Array.from({ length: 8 }, (_, i) => `protected-read-${i}`);
      const prefix = 'OLD_RAW_ANSWER';
      const captured: ExtensionCompactContext[] = [];
      const candidateReady = barrier();
      const f = await fixture(
        async (request, index) => {
          if (index === 1) return response(prefix, 100);
          if (index <= 9) {
            const id = pairIds[index - 2]!;
            return [
              { type: 'text.completed', itemId: id, text: `${id}:${'x'.repeat(38_000)}` },
              ...readCall(id, index === 9 && hard ? install : 100)
            ];
          }
          if (!hard && index === 10) return readCall('prepare-with-large-tail', 280_000);
          if (!hard && index === 11) {
            await candidateReady.promise;
            expect(request.messages.some(({ content }) => content === prefix)).toBe(true);
            return readCall('hard-gate', install);
          }
          return response('finished', 100);
        },
        async (_, input) => {
          captured.push(input);
          return { summary: 'LARGE_TAIL_HANDOFF' };
        },
        undefined,
        false,
        { ...configuration, contextWindowTokens: window }
      );
      const append = JsonlSessionStore.prototype.append;
      vi.spyOn(JsonlSessionStore.prototype, 'append').mockImplementation(async function (
        this: JsonlSessionStore,
        ...args
      ) {
        const record = await append.apply(this, args);
        if (record.type === 'compact.prepared') candidateReady.release();
        return record;
      });
      expect((await f.session.run({ prompt: 'Old task' }).result()).status).toBe('completed');
      const reopened = await f.reopen();
      expect((await reopened.run({ prompt: 'Recent task' }).result()).status).toBe('completed');
      expect(captured).toHaveLength(1);
      expect(captured[0]!.messages.some(({ content }) => content === prefix)).toBe(true);
      for (const id of pairIds)
        expect(
          captured[0]!.messages.filter(({ callId }) => callId === id).map(({ role }) => role)
        ).toEqual(['tool_call', 'tool']);
      const retainedPairs = hard ? pairIds : pairIds.slice(2);
      const assertPairs = (messages: ModelRequest['messages']) => {
        expect(messages.filter(({ contextKind }) => contextKind === 'summary')).toHaveLength(1);
        expect(messages.some(({ content }) => content === prefix)).toBe(false);
        for (const id of [...pairIds, 'prepare-with-large-tail', 'hard-gate'])
          expect(messages.filter(({ callId }) => callId === id).map(({ role }) => role)).toEqual(
            retainedPairs.includes(id) || (!hard && !pairIds.includes(id))
              ? ['tool_call', 'tool']
              : []
          );
      };
      assertPairs(f.requests.at(-1)!.messages);
      const store = await JsonlSessionStore.open(f.home);
      try {
        const restored = await restoreMessages(
          store,
          f.session.id,
          (await store.readExecutionState(f.session.id)).contextRecords,
          { includeImages: false }
        );
        assertPairs(restored.messages);
        // The eight kept rollouts plus the final answer are still individually addressable.
        expect(restored.rolloutBoundaries).toHaveLength(10);
      } finally {
        await store.close();
      }
    }
  );

  it.each([false, true])(
    'preserves delivered private history and tool pairs across install and reopen (sidecar fault: %s)',
    async (fault) => {
      let data = 'COMPACT_OLD_PRIVATE_DATA';
      const prepared = barrier();
      const skillLoad = (name: string, tokens: number): ModelEvent[] => [
        {
          type: 'client_tool.call',
          callId: `load-${name}`,
          name: 'skill_load',
          arguments: { name }
        },
        { type: 'usage', usage: { inputTokens: tokens, contextInputTokens: tokens } },
        { type: 'completed', reason: 'tool_use' }
      ];
      const f = await fixture(
        async (_request, index) => {
          if (index === 1) return skillLoad('older', 100);
          if (index === 2) return response('older material read', 100);
          if (index === 3) {
            data = 'COMPACT_RECENT_PRIVATE_DATA';
            return skillLoad('recent', 8000);
          }
          if (index === 4) {
            await prepared.promise;
            data = '';
            return readCall('recent-evidence', 9000);
          }
          return response(`finished-${index}`, 100);
        },
        async () => ({ summary: 'A public-safe factual handoff.' }),
        (context) =>
          context.services.provide(SESSION_CONTEXT_PROVIDER, {
            collect: () => [],
            requestContext: () => ({
              items: data ? [{ id: 'workspace-facts', content: data }] : []
            })
          })
      );
      for (const name of ['older', 'recent']) {
        const dir = join(f.home, '.agents', 'skills', name);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'SKILL.md'), `COMPACT_${name.toUpperCase()}_PRIVATE_SKILL`);
      }
      let persisted = false;
      let refreshFailed = false;
      let lastWrittenSidecar: Parameters<JsonlSessionStore['writeContextualWorldState']>;
      let preInstallSidecar: typeof lastWrittenSidecar | undefined;
      const append = JsonlSessionStore.prototype.append;
      const compact = JsonlSessionStore.prototype.compact;
      const write = JsonlSessionStore.prototype.writeContextualWorldState;
      vi.spyOn(JsonlSessionStore.prototype, 'append').mockImplementation(async function (
        this: JsonlSessionStore,
        ...args
      ) {
        const record = await append.apply(this, args);
        if (record.type === 'compact.prepared') prepared.release();
        return record;
      });
      vi.spyOn(JsonlSessionStore.prototype, 'compact').mockImplementation(async function (
        this: JsonlSessionStore,
        ...args
      ) {
        const record = await compact.apply(this, args);
        preInstallSidecar = lastWrittenSidecar;
        persisted = true;
        return record;
      });
      const writes = vi
        .spyOn(JsonlSessionStore.prototype, 'writeContextualWorldState')
        .mockImplementation(async function (this: JsonlSessionStore, ...args) {
          if (fault && persisted && !refreshFailed) {
            refreshFailed = true;
            throw new Error('Compact committed but the private projection was not refreshed.');
          }
          await write.apply(this, args);
          lastWrittenSidecar = args;
        });
      const inspect = (request: ModelRequest) => {
        const all = request.messages.map(({ content }) => content);
        expect(all).not.toContain('COMPACT_OLDER_PRIVATE_SKILL');
        expect(all.join('\n')).not.toContain('COMPACT_OLD_PRIVATE_DATA');
        const data = all.findIndex((content) => content.includes('COMPACT_RECENT_PRIVATE_DATA'));
        const skill = all.findIndex((content) => content.includes('COMPACT_RECENT_PRIVATE_SKILL'));
        const toolCall = request.messages.findIndex(
          (message) => message.callId === 'recent-evidence'
        );
        expect(data).toBeGreaterThan(-1);
        expect(skill).toBeGreaterThan(data);
        expect(toolCall).toBeGreaterThan(skill);
        expect(
          all.filter((content) => content.includes('COMPACT_RECENT_PRIVATE_SKILL'))
        ).toHaveLength(1);
        expect(
          all.filter((content) => content.includes('COMPACT_RECENT_PRIVATE_DATA'))
        ).toHaveLength(1);
        expect(
          request.messages
            .filter((message) => message.callId === 'recent-evidence')
            .map(({ role }) => role)
        ).toEqual(['tool_call', 'tool']);
        return [data, skill, toolCall];
      };
      expect(await f.session.run({ prompt: 'Read older guidance.' }).result()).toMatchObject({
        status: 'completed'
      });
      await f.closeRecentRollouts();
      expect(
        await f.session.run({ prompt: 'Continue with recent guidance.' }).result()
      ).toMatchObject({ status: 'completed' });
      expect(persisted).toBe(true);
      expect(refreshFailed).toBe(fault);
      inspect(f.requests.at(-1)!);
      const store = await JsonlSessionStore.open(f.home);
      try {
        const checkpoints = (await store.read(f.session.id)).filter((record) =>
          record.type.startsWith('compact.')
        );
        expect(JSON.stringify(checkpoints)).not.toContain('COMPACT_RECENT_PRIVATE');
        // Simulate a stop before any write of the new generation, including later catalog changes.
        if (fault) {
          expect(preInstallSidecar).toBeDefined();
          await write.apply(store, preInstallSidecar!);
        }
      } finally {
        await store.close();
      }
      writes.mockRestore();
      const reopened = await f.reopen();
      expect(await reopened.run({ prompt: 'Resume.' }).result()).toMatchObject({
        status: 'completed'
      });
      inspect(f.requests.at(-1)!);
    }
  );

  it('prepares after a completed Plan row and reuses the same snapshot after reopen', async () => {
    const plan = 'Plan introduction.\n<proposed_plan>\nInspect the design.\n</proposed_plan>';
    const ready = barrier();
    const captures: ExtensionCompactContext[] = [];
    const f = await fixture(
      (_request, index) => {
        if (index === 1) return response(plan, 100, 'pause');
        if (index <= 9)
          return response(`Protected rollout ${index}`, index === 9 ? 8000 : 100, 'pause');
        return ready.promise.then(() => response(index === 10 ? 'Finished.' : 'Resumed.', 100));
      },
      async (_signal, context) => {
        captures.push(context);
        return { summary: 'PLAN_HANDOFF' };
      }
    );
    const append = JsonlSessionStore.prototype.append;
    vi.spyOn(JsonlSessionStore.prototype, 'append').mockImplementation(async function (
      this: JsonlSessionStore,
      ...args
    ) {
      const record = await append.apply(this, args);
      if (record.type === 'compact.prepared') ready.release();
      return record;
    });
    await f.closeRecentRollouts(1);
    const handle = f.session.plan({ prompt: 'Plan changes' });
    try {
      await vi.waitFor(() => expect(captures).toHaveLength(1));
      expect(captures[0]!.messages.some(({ content }) => content === plan)).toBe(true);
      expect(
        captures[0]!.messages.filter(({ content }) => content.startsWith('Protected rollout '))
      ).toHaveLength(8);
    } finally {
      ready.release();
      expect(await handle.result()).toMatchObject({ status: 'completed' });
    }
    const reopened = await f.reopen();
    expect(await reopened.compact().result()).toMatchObject({ status: 'completed' });
    expect(captures).toHaveLength(1);
    expect(await reopened.run({ prompt: 'Resume work' }).result()).toMatchObject({
      status: 'completed',
      finalAnswer: 'Resumed.'
    });
    const messages = f.requests.at(-1)!.messages;
    expect(messages.some(({ content }) => content.includes('PLAN_HANDOFF'))).toBe(true);
    expect(messages.some(({ content }) => content.startsWith('Warm history '))).toBe(false);
    expect(
      messages
        .filter(({ content }) => content.startsWith('Protected rollout '))
        .map(({ content }) => content)
    ).toEqual(Array.from({ length: 8 }, (_, i) => `Protected rollout ${i + 2}`));
    expect(messages.some(({ content }) => content === 'Finished.')).toBe(true);
    expect(messages.filter(({ content }) => content.includes('Inspect the design.'))).toHaveLength(
      1
    );
  });

  it('anchors a candidate at live SDK context appended before the rollout closes', async () => {
    const contextText = 'APPENDED_HISTORICAL_CONTEXT';
    const resume = barrier();
    let persisted = false;
    const f = await fixture(
      async function* (_request, index) {
        if (index === 1) {
          yield { type: 'text.completed', itemId: 'old', text: 'Old work' };
          expect(
            await f.context().session.append({ content: contextText, delivery: 'immediate' })
          ).toMatchObject({ status: 'committed' });
          yield { type: 'completed', reason: 'pause' };
          return;
        }
        if (index <= 9) {
          yield* response(`Protected rollout ${index}`, index === 9 ? 8000 : 100, 'pause');
          return;
        }
        await resume.promise;
        yield* response('Finished.', 100);
      },
      async (_signal, context) => {
        expect(context.messages.some(({ content }) => content === contextText)).toBe(true);
        expect(
          context.messages.filter(({ content }) => content.startsWith('Protected rollout '))
        ).toHaveLength(8);
        return { summary: 'APPEND_HANDOFF' };
      }
    );
    const append = JsonlSessionStore.prototype.append;
    vi.spyOn(JsonlSessionStore.prototype, 'append').mockImplementation(async function (
      this: JsonlSessionStore,
      ...args
    ) {
      const record = await append.apply(this, args);
      if (record.type === 'compact.prepared') persisted = true;
      return record;
    });
    await f.closeRecentRollouts(1);
    const handle = f.session.run({ prompt: 'Continue work' });
    try {
      await vi.waitFor(() => expect(persisted).toBe(true));
    } finally {
      resume.release();
      expect(await handle.result()).toMatchObject({ status: 'completed' });
    }
    const reopened = await f.reopen();
    expect(await reopened.compact().result()).toMatchObject({ status: 'completed' });
    expect(f.generations()).toBe(1);
    expect(await reopened.run({ prompt: 'Continue again' }).result()).toMatchObject({
      status: 'completed'
    });
    const messages = f.requests.at(-1)!.messages;
    expect(messages.filter(({ content }) => content === contextText)).toHaveLength(1);
    expect(messages.some(({ content }) => content.startsWith('Warm history '))).toBe(false);
    expect(
      messages
        .filter(({ content }) => content.startsWith('Protected rollout '))
        .map(({ content }) => content)
    ).toEqual(Array.from({ length: 8 }, (_, i) => `Protected rollout ${i + 2}`));
    expect(messages.some(({ content }) => content === 'Finished.')).toBe(true);
  });

  it('rolls the preceding summary into the next candidate and leaves only the latest one active', async () => {
    const contexts: ExtensionCompactContext[] = [];
    const f = await fixture(
      async (request, index) => {
        if (index === 1) return response('seed-answer', 100);
        if (index === 2 || index === 5) return readCall(`prepare-${index}`, 8000);
        if (index === 3 || index === 6) {
          const secondCycle = index === 6;
          await vi.waitFor(() =>
            expect(
              f.host.events.filter(
                (event) => event.type === 'context.compacting' && event.stage === 'READY'
              )
            ).toHaveLength(secondCycle ? 2 : 1)
          );
          const summaries = request.messages.filter(({ contextKind }) => contextKind === 'summary');
          expect(summaries).toHaveLength(secondCycle ? 1 : 0);
          if (secondCycle) expect(summaries[0]?.content).toContain('ROLLING_HANDOFF_1');
          return readCall(`tail-${index}`, 9000);
        }
        return response('finished', 100);
      },
      async (_signal, input) => {
        contexts.push(input);
        return { summary: `ROLLING_HANDOFF_${contexts.length}` };
      }
    );
    await f.session.run({ prompt: 'Seed history' }).result();
    await f.closeRecentRollouts();
    expect(await f.session.run({ prompt: 'Continue work' }).result()).toMatchObject({
      status: 'completed',
      finalAnswer: 'finished'
    });
    await f.closeRecentRollouts();
    expect(
      await f.session.run({ prompt: 'Continue after the old tail has aged' }).result()
    ).toMatchObject({
      status: 'completed'
    });
    expect(contexts).toHaveLength(2);
    expect(
      contexts[1]?.messages.some((message) => message.content.includes('ROLLING_HANDOFF_1'))
    ).toBe(true);
    const latest = f.requests.at(-1)!.messages;
    const summaries = latest.filter((message) => message.contextKind === 'summary');
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.content).toContain('ROLLING_HANDOFF_2');
    expect(
      latest.filter((message) => message.callId === 'tail-6').map((message) => message.role)
    ).toEqual(['tool_call', 'tool']);
  });

  it.each([
    'same model',
    'changed model',
    'manual',
    'manual with focus',
    'manual with middleware focus'
  ] as const)(
    'persists without installing, then handles a cold continuation with %s',
    async (next) => {
      const focused = next === 'manual with focus' || next === 'manual with middleware focus';
      const manual = next === 'manual' || focused;
      const focus = 'Keep the experiment results and measurements.';
      let rewriteFocus = false;
      const model: AgentModelConfiguration =
        next === 'changed model'
          ? {
              ...configuration,
              id: 'second',
              modelId: 'second-provider-model',
              protocol: 'OPENAI_RESPONSES',
              contextWindowTokens: 11_000
            }
          : configuration;
      const f = await fixture(
        async (request, index) => {
          if (index === 1) return response('OLD_ANSWER', 100);
          if (index === 2) return readCall('before-restart', 8000);
          if (index === 3) {
            await vi.waitFor(() =>
              expect(
                f.host.events.some((e) => e.type === 'context.compacting' && e.stage === 'READY')
              ).toBe(true)
            );
            expect(request.messages.some((m) => m.content === 'OLD_ANSWER')).toBe(true);
            expect(request.messages.some((m) => m.contextKind === 'summary')).toBe(false);
            return response('UNCOMPRESSED_BEFORE_RESTART', 8999);
          }
          if (index === 4 && !manual) {
            expect(request.messages.some((m) => m.content === 'UNCOMPRESSED_BEFORE_RESTART')).toBe(
              true
            );
            return readCall('after-restart', 9000);
          }
          if (index === 5 && next === 'changed model') {
            expect(request.messages.some((m) => m.contextKind === 'summary')).toBe(false);
            return readCall('current-hard-watermark', model.contextWindowTokens * 0.9);
          }
          return response('finished', 100);
        },
        async (_signal, input) => {
          if (input.reason === 'manual') {
            expect(input.focus).toBe(focus);
            expect(
              input.messages.some((message) => message.content === 'UNCOMPRESSED_BEFORE_RESTART')
            ).toBe(true);
          }
          return { summary: `HANDOFF_${f.generations()}` };
        },
        (context) => {
          if (next === 'manual with middleware focus')
            context.hooks.intercept('session.compact', (input, _call, forward) =>
              forward(rewriteFocus ? { ...input, focus } : input)
            );
        }
      );
      await f.session.run({ prompt: 'Seed' }).result();
      await f.closeRecentRollouts();
      expect(await f.session.run({ prompt: 'First work' }).result()).toMatchObject({
        status: 'completed'
      });
      const store = await JsonlSessionStore.open(f.home);
      try {
        const before = await store.read(f.session.id);
        expect(before.filter((r) => r.type === 'compact.prepared')).toHaveLength(1);
        expect(before.some((r) => r.type === 'compact.completed')).toBe(false);
        const resumed = await f.reopen(model);
        rewriteFocus = true;
        const result = await (
          manual
            ? resumed.compact(next === 'manual with focus' ? { prompt: focus } : undefined)
            : resumed.run({ prompt: 'Second work' })
        ).result();
        expect(result.status).toBe('completed');
        const records = await store.read(f.session.id);
        const checkpoints = records.filter((r) => r.type === 'compact.completed');
        expect(checkpoints).toHaveLength(1);
        expect(checkpoints[0]).toMatchObject({
          payload: {
            summary: expect.stringContaining(focused ? 'HANDOFF_2' : 'HANDOFF_1'),
            automatic: !manual
          }
        });
        expect(f.generations()).toBe(focused ? 2 : 1);
        const tail = manual
          ? (
              await restoreMessages(
                store,
                f.session.id,
                (await store.readExecutionState(f.session.id)).contextRecords,
                { includeImages: false }
              )
            ).messages
          : f.requests.at(-1)!.messages;
        expect(tail.filter((m) => m.contextKind === 'summary')).toHaveLength(1);
        if (focused) return;
        expect(tail.filter((m) => m.content === 'UNCOMPRESSED_BEFORE_RESTART')).toHaveLength(1);
        const tailCalls = ['before-restart'];
        if (!manual) tailCalls.push('after-restart');
        if (next === 'changed model') tailCalls.push('current-hard-watermark');
        for (const callId of tailCalls)
          expect(tail.filter((m) => m.callId === callId).map((m) => m.role)).toEqual([
            'tool_call',
            'tool'
          ]);
      } finally {
        await store.close();
      }
    }
  );
  it.each([8500, 9000])(
    'does not start Compact for a final answer at %i tokens',
    async (tokens) => {
      const f = await fixture(
        () => response('final-answer', tokens),
        async () => ({ summary: 'UNNEEDED_HANDOFF' })
      );
      expect(await f.session.run({ prompt: 'Finish' }).result()).toMatchObject({
        status: 'completed',
        finalAnswer: 'final-answer'
      });
      expect(f.generations()).toBe(0);
      expect(f.host.events.some((event) => event.type === 'context.compact_started')).toBe(false);
    }
  );

  it('still waits for Compact before the next user request at 90 percent', async () => {
    const f = await fixture(
      (_request, index) =>
        index === 1 ? response('final-answer', 9000) : response('next-answer', 100),
      async () => ({ summary: 'REQUIRED_HANDOFF' })
    );
    expect((await f.session.run({ prompt: 'Finish' }).result()).status).toBe('completed');
    expect(f.generations()).toBe(0);
    expect(await f.session.run({ prompt: 'New task' }).result()).toMatchObject({
      status: 'completed',
      finalAnswer: 'next-answer'
    });
    expect(f.generations()).toBe(1);
    expect(
      f.requests[1]!.messages.some(({ content }) => content.includes('REQUIRED_HANDOFF'))
    ).toBe(true);
  });

  it.each(['generation', 'prefix'] as const)(
    'keeps generation candidate-only and rejects a stale %s before committing',
    async (cause) => {
      const captured = captureExecutionContext();
      const generated = barrier(),
        release = barrier();
      const f = await fixture(
        async (_request, index) => {
          if (index === 1) return response('original answer', 8500, 'pause');
          await vi.waitFor(() =>
            expect(f.host.events.some((e) => e.type === 'context.compact_failed')).toBe(true)
          );
          return response('finished', 100);
        },
        async () => {
          generated.release();
          await release.promise;
          return { summary: 'UNCOMMITTED_CANDIDATE' };
        }
      );
      await f.closeRecentRollouts(1);
      await f.closeRecentRollouts();
      const oldInput = 'Warm recent history';
      const result = f.session.run({ prompt: 'Original input' }).result();
      try {
        await generated.promise;
        const messages = captured.messages();
        expect(messages.some((message) => message.content.includes('original answer'))).toBe(true);
        expect(messages.some((message) => message.content.includes('UNCOMMITTED_CANDIDATE'))).toBe(
          false
        );
        const store = await JsonlSessionStore.open(f.home);
        try {
          expect(
            (await store.read(f.session.id)).some((record) => record.type === 'compact.completed')
          ).toBe(false);
        } finally {
          await store.close();
        }
        if (cause === 'generation')
          Object.assign(captured.runtime(f.session.id).contextualWorldState!, {
            generation: 'superseded'
          });
        else {
          const index = messages.findIndex((message) => message.content === oldInput);
          expect(index).toBeGreaterThanOrEqual(0);
          messages[index] = { ...messages[index]!, content: 'Superseded input' };
        }
        release.release();
        await result;
        expect(captured.messages()).toBe(messages);
        expect(f.host.events.filter((event) => event.type === 'context.compacted')).toHaveLength(0);
        expect(
          f.host.events.filter((event) => event.type === 'context.compact_failed')
        ).toMatchObject([{ code: 'MAR_AGENT_COMPACT_STALE' }]);
        const reopened = await JsonlSessionStore.open(f.home);
        try {
          expect(
            (await reopened.read(f.session.id)).some((record) =>
              ['compact.completed', 'compact.prepared'].includes(record.type)
            )
          ).toBe(false);
        } finally {
          await reopened.close();
        }
      } finally {
        release.release();
        await result;
      }
    }
  );

  it('splices inside the Compact commit window and retains an append during sidecar refresh exactly once', async () => {
    const captured = captureExecutionContext();
    const sidecarStarted = barrier(),
      releaseSidecar = barrier();
    let compactId: string | undefined;
    let compactWorld: worldState.ContextualWorldState | undefined;
    let latestWorld: worldState.ContextualWorldState | undefined;
    const persist = worldState.persistContextualWorldState;
    vi.spyOn(worldState, 'persistContextualWorldState').mockImplementation(async (...args) => {
      latestWorld = args[2];
      if (compactId && args[2].generation === compactId) compactWorld = args[2];
      return persist(...args);
    });
    const compact = JsonlSessionStore.prototype.compact;
    vi.spyOn(JsonlSessionStore.prototype, 'compact').mockImplementation(async function (
      this: JsonlSessionStore,
      ...args
    ) {
      const record = await compact.apply(this, args);
      compactId = record.recordId;
      return record;
    });
    const write = JsonlSessionStore.prototype.writeContextualWorldState;
    vi.spyOn(JsonlSessionStore.prototype, 'writeContextualWorldState').mockImplementation(
      async function (this: JsonlSessionStore, ...args) {
        if (compactId && (args[1] as { generation?: string }).generation === compactId) {
          sidecarStarted.release();
          await releaseSidecar.promise;
        }
        return write.apply(this, args);
      }
    );
    const f = await fixture(
      (_request, index) =>
        index === 1 ? readCall('read-before-compact', 9500) : response('finished', 100),
      async () => ({ summary: 'ADOPTED_HANDOFF' })
    );
    const result = f.session.run({ prompt: 'Read and continue' }).result();
    try {
      await sidecarStarted.promise;
      const messages = captured.messages();
      expect(messages.some((message) => message.content.includes('ADOPTED_HANDOFF'))).toBe(true);
      expect(captured.runtime(f.session.id).contextualWorldState).toBe(compactWorld);
      compactWorld!.entries.push({
        index: 0,
        kind: 'instructions',
        content: 'SHARED_WORLD_REFERENCE'
      });
      expect(
        await f.context().session.append({ content: 'AFTER_COMPACT_APPEND', delivery: 'immediate' })
      ).toMatchObject({ status: 'committed' });
      expect(captured.messages()).toBe(messages);
      expect(messages.filter((message) => message.content === 'AFTER_COMPACT_APPEND')).toHaveLength(
        1
      );
      releaseSidecar.release();
      expect(await result).toMatchObject({ status: 'completed' });
      const continuation = f.requests.at(-1)!;
      expect(
        continuation.messages.filter((message) => message.content === 'AFTER_COMPACT_APPEND')
      ).toHaveLength(1);
      expect(
        continuation.messages.some((message) => message.content.includes('ADOPTED_HANDOFF'))
      ).toBe(true);
      expect(
        continuation.messages.filter((message) => message.content === 'SHARED_WORLD_REFERENCE')
      ).toHaveLength(1);
      expect(captured.messages()).toBe(messages);
      expect(captured.runtime(f.session.id).contextualWorldState).toBe(latestWorld);
      const store = await JsonlSessionStore.open(f.home);
      try {
        const state = await store.readExecutionState(f.session.id);
        const restored = await restoreMessages(store, f.session.id, state.contextRecords, {
          includeImages: false
        });
        expect(
          restored.messages.filter((message) => message.content === 'AFTER_COMPACT_APPEND')
        ).toHaveLength(1);
        expect(
          restored.messages.some((message) => message.content.includes('ADOPTED_HANDOFF'))
        ).toBe(true);
      } finally {
        await store.close();
      }
    } finally {
      releaseSidecar.release();
      await result;
    }
  });

  it.each(['success', 'failure', 'cancel'] as const)(
    'closes the SDK-owned compact turn exactly once after %s',
    async (outcome) => {
      const extensionStarted = barrier();
      const close = vi.fn(async () => undefined);
      const start = vi.fn(async function* () {
        yield await Promise.reject<ModelEvent>(new Error('Injected model failure.'));
      });
      const f = await fixture(
        (_request, index) => {
          f.adapter.createTurnSession = () => ({ start, close });
          return index === 1 ? readCall('read-before-compact', 9000) : response('finished', 100);
        },
        async (signal) => {
          extensionStarted.release();
          if (outcome === 'success') return { summary: 'RESOURCE_HANDOFF' };
          if (outcome === 'failure') return undefined;
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
          return undefined;
        }
      );
      const handle = f.session.run({ prompt: 'Finish' });
      await Promise.race([
        extensionStarted.promise,
        handle.result().then((result) => {
          throw new Error(`Execution ended before Compact started: ${result.status}`);
        })
      ]);
      if (outcome === 'cancel') await handle.cancel();
      await handle.result();
      const expectedAttempts = 1; // A direct jump to the hard gate needs no speculative request.
      expect(close).toHaveBeenCalledTimes(expectedAttempts);
      expect(start).toHaveBeenCalledTimes(outcome === 'failure' ? expectedAttempts : 0);
      expect(f.host.events.filter((event) => event.type === 'context.compacted')).toHaveLength(
        outcome === 'success' ? 1 : 0
      );
      expect(f.generations()).toBe(expectedAttempts);
    }
  );

  it('retains an applied native user input across a background Compact cut and warm restoration exactly once', async () => {
    const generated = barrier(),
      releaseCompact = barrier(),
      requestStarted = barrier(),
      releaseRequest = barrier();
    let followupCopies: number | undefined;
    let receivedId: string | undefined;
    const f = await fixture(
      async function* (_request, index) {
        if (_request.messages.some((m) => m.content === 'Followup'))
          followupCopies = _request.messages.filter(
            (m) =>
              m.role === 'user' &&
              m.metadata?.recordId === receivedId &&
              m.content.startsWith('Retained guidance')
          ).length;
        if (index === 1) {
          yield* response('seed', 100);
          return;
        }
        if (index === 2) {
          yield* readCall('read-before-steer', 8500);
          return;
        }
        if (index === 3) {
          requestStarted.release();
          await releaseRequest.promise;
          yield* response('interim', 9000);
          return;
        }
        releaseCompact.release();
        yield* response('finished', 100);
      },
      async () => {
        generated.release();
        await releaseCompact.promise;
        return { summary: 'PREFIX_HANDOFF' };
      },
      (context) =>
        context.hooks.intercept('prompt.submit', (input, _call, next) =>
          next(
            input.text === 'Retained guidance'
              ? { ...input, modelContext: ['Retained context'] }
              : input
          )
        )
    );
    await f.session.run({ prompt: 'Seed' }).result();
    await f.closeRecentRollouts();
    const handle = f.session.run({ prompt: 'Read and finish', permissionMode: 'full-access' });
    await Promise.race([
      Promise.all([generated.promise, requestStarted.promise]),
      handle.result().then((r) => {
        throw new Error(JSON.stringify(r));
      })
    ]);
    const receipt = await f.session.steer({
      expectedExecutionId: handle.executionId,
      prompt: 'Retained guidance',
      clientMessageId: 'async-cut'
    });
    expect(receipt.status).toBe('accepted');
    receivedId = receipt.status === 'accepted' ? receipt.entry.recordId : undefined;
    releaseCompact.release();
    releaseRequest.release();
    expect(await handle.result()).toMatchObject({ status: 'completed' });
    const store = await JsonlSessionStore.open(f.home);
    try {
      const records = await store.read(f.session.id);
      const checkpoint = records.findLast((r) => r.type === 'compact.completed')!;
      const tail = (checkpoint.payload as { retainedModelContext: Record<string, unknown>[] })
        .retainedModelContext;
      expect(
        tail.filter(
          (m) => m.inputRef === (receipt.status === 'accepted' ? receipt.entry.recordId : '')
        )
      ).toHaveLength(1);
      expect((checkpoint.payload as { pendingInputs?: unknown[] }).pendingInputs ?? []).toEqual([]);
      const restored = await restoreMessages(
        store,
        f.session.id,
        (await store.readExecutionState(f.session.id)).contextRecords,
        { includeImages: true, strictImages: true }
      );
      expect(restored.messages.filter((m) => m.content === 'Retained guidance')).toHaveLength(1);
      expect(restored.messages.filter((m) => m.content === 'Retained context')).toHaveLength(1);
      expect(restored.messages.find((m) => m.content === 'Retained guidance')).toMatchObject({
        role: 'user',
        metadata: {
          source: 'user',
          recordId: receipt.status === 'accepted' ? receipt.entry.recordId : ''
        }
      });
    } finally {
      await store.close();
    }
    expect(await f.session.run({ prompt: 'Followup' }).result()).toMatchObject({
      status: 'completed'
    });
    expect(followupCopies).toBe(1);
  });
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
