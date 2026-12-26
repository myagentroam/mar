import {
  configuration,
  barrier,
  response,
  readCall,
  fixture
} from './support/async-compact-fixture.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { type AgentModelConfiguration } from '../../src/index.js';
import type { ExtensionCompactContext } from '../../src/extensions/compaction.js';
import { SESSION_CONTEXT_PROVIDER } from '../../src/extensions/session-context.js';
import type { ModelEvent, ModelRequest } from '../../src/model/contracts.js';
import { JsonlSessionStore } from '../../src/session/store/index.js';
import { restoreMessages } from '../../src/runtime/context/restore.js';
import { captureExecutionContext } from './support/checkpoint-context.js';
import * as worldState from '../../src/runtime/context/world-state.js';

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
});
