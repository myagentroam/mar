import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildContextProjection } from '../../src/runtime/context/projection.js';
import { restoreMessages } from '../../src/runtime/context/restore.js';
import { planContextGc } from '../../src/runtime/context/gc.js';
import {
  renderObservations,
  type CodeObservation
} from '../../src/session/code-observation-projection.js';
import { reclaimedFragments } from '../../src/session/context-gc-tail.js';
import { JsonlSessionStore } from '../../src/session/store/index.js';

const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});
async function appendSuccessfulRollout(
  store: JsonlSessionStore,
  sessionId: string,
  contextInputTokens: number
) {
  await store.append(sessionId, {
    type: 'model.attempt',
    executionId: 'execution',
    payload: {
      purpose: 'EXECUTION',
      protocol: 'ANTHROPIC_MESSAGES',
      transport: 'HTTP',
      state: 'STARTED',
      attempt: 1,
      maxAttempts: 5,
      continuation: false,
      credentialReason: 'REQUEST'
    }
  });
  await store.append(sessionId, {
    type: 'model.context',
    executionId: 'execution',
    payload: {
      role: 'provider',
      content: '',
      provider: 'OPENAI_RESPONSES',
      providerModelId: 'coding',
      item: {
        type: 'reasoning',
        id: 'complete-native-item',
        encrypted_content: 'opaque',
        summary: []
      }
    }
  });
  const usage = await store.append(sessionId, {
    type: 'usage.updated',
    payload: {
      type: 'usage.updated',
      inputTokens: contextInputTokens,
      contextInputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0
    }
  });
  const completed = await store.append(sessionId, {
    type: 'model.attempt',
    executionId: 'execution',
    payload: {
      purpose: 'EXECUTION',
      protocol: 'ANTHROPIC_MESSAGES',
      transport: 'HTTP',
      state: 'SUCCEEDED',
      attempt: 1,
      maxAttempts: 5,
      continuation: false,
      credentialReason: 'REQUEST'
    }
  });
  return { usage, completed };
}
describe('GC after rolling Compact', () => {
  it('does not restore a filtered call when a later execution reuses its ID', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-gc-reused-tail-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    try {
      const { id } = await store.createSession({
        workspace: '/workspace',
        title: 'Interrupted call'
      });
      const call = {
        role: 'tool_call' as const,
        name: 'example',
        callId: 'reused',
        content: '',
        arguments: { text: 'interrupted' }
      };
      const alias = {
        role: 'provider' as const,
        provider: 'OPENAI_RESPONSES' as const,
        content: '',
        item: {
          type: 'function_call',
          id: 'old',
          name: call.name,
          call_id: call.callId,
          arguments: '{}'
        }
      };
      const append = (executionId: string, payload: unknown) =>
        store.append(id, { type: 'model.context', executionId, payload });
      const native = await append('old', alias);
      const original = await append('old', call);
      await store.compact(id, {
        summary: 'Continue',
        retainedModelContext: [alias, call, { role: 'assistant', content: 'Unaffected' }],
        retainedGcSources: [native.sequence, original.sequence, null]
      });
      const current = { ...call, arguments: { text: 'current' } };
      await append('new', current);
      await append('new', { role: 'tool', name: call.name, callId: call.callId, content: 'done' });
      const records = (await store.readExecutionState(id)).contextRecords;
      const projection = buildContextProjection(records);
      expect(projection.entries.map((e) => e.message.role)).toEqual(['tool_call', 'tool']);
      const restored = await restoreMessages(store, id, records, {
        includeImages: false,
        projection
      });
      expect(
        restored.messages.filter((m) => m.role === 'tool_call' || m.role === 'provider')
      ).toEqual([current]);
      expect(restored.messages.some((m) => m.content === 'Unaffected')).toBe(true);
    } finally {
      await store.close();
    }
  });

  it('ages retained observations from installation and restores the selected occurrence only', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-gc-retained-'));
    homes.push(home);
    let store = await JsonlSessionStore.open(home);
    try {
      const { id } = await store.createSession({
        workspace: '/workspace',
        title: 'Retained cells'
      });
      const pair = (body: string) => {
        const observations: CodeObservation[] = [
          { type: 'value', id: 'shared', format: 'text', value: body }
        ];
        return [
          {
            role: 'tool_call' as const,
            name: 'run_code',
            callId: 'reused',
            content: '',
            arguments: 'observe.text(1)'
          },
          {
            role: 'tool' as const,
            name: 'run_code',
            callId: 'reused',
            content: renderObservations(observations),
            observations
          }
        ];
      };
      const head = '🌱'.repeat(384);
      const end = 'z'.repeat(384);
      const large = head + '😀'.repeat(256) + end;

      const direct = [
        {
          role: 'tool_call' as const,
          callId: 'external',
          name: 'example',
          arguments: {},
          content: ''
        },
        {
          role: 'tool' as const,
          callId: 'external',
          name: 'example',
          content: 'direct '.repeat(2500)
        }
      ];

      const append = async (type: string, payload: unknown) =>
        store.append(id, { type, payload, executionId: 'original' });
      const first = pair(large);
      const cellCall = await append('model.context', first[0]);
      await append('tool.completed', {
        type: 'tool.completed',
        toolName: 'run_code',
        callId: 'reused',
        truncated: false,
        data: { cellId: 'cell', status: 'completed' }
      });
      const cellResult = await append('model.context', first[1]);
      const call = await append('model.context', direct[0]);
      await append('tool.completed', {
        type: 'tool.completed',
        toolName: 'example',
        callId: 'external',
        truncated: false
      });
      const result = await append('model.context', direct[1]);
      const tail = [
        ...first,
        ...pair('😀'.repeat(769)),
        ...direct,
        ...pair('legacy '.repeat(2000))
      ];
      for (let n = 0; n < 8; n++) await appendSuccessfulRollout(store, id, 6000);
      const compact = await store.compact(id, {
        summary: 'Keep this summary',
        modelId: 'coding',
        contextWindowTokens: 10000,
        retainedGcSources: [
          cellCall.sequence,
          cellResult.sequence,
          null,
          null,
          call.sequence,
          result.sequence,
          null,
          null
        ],
        retainedModelContext: tail,
        retainedRolloutBoundaries: [0, 2, 4, 6]
      });
      const history = async () => (await store.readExecutionState(id)).contextRecords;
      const plan = async () => {
        const records = await history();
        const { entries } = buildContextProjection(records);
        return planContextGc({
          records,
          messages: entries.map((e) => e.message),
          messageSources: entries.map((e) => e.record),
          system: '',
          tools: [],
          modelId: 'coding',
          contextWindowTokens: 10000,
          usage: {
            inputTokens: 6000,
            contextInputTokens: 6000,
            outputTokens: 10,
            totalTokens: 6010
          },
          workspace: '/workspace',
          platform: 'linux',
          activeProcessIds: new Set()
        });
      };
      for (let n = 0; n < 7; n++) await appendSuccessfulRollout(store, id, 6000);
      expect(await plan()).toBeUndefined();
      await appendSuccessfulRollout(store, id, 6000);
      const draft = (await plan())?.draft;
      expect(draft?.replacements).toHaveLength(3);
      const preview = draft!.replacements.find(
        (r) => r.kind === 'CODE_MODE_OUTPUT' && r.replacementContent.includes(head)
      );
      expect(
        preview?.kind === 'CODE_MODE_OUTPUT' && JSON.parse(preview.replacementContent).preview
      ).toBe(head + '\n...[middle omitted]...\n' + end);
      const forged = structuredClone(draft!);
      Object.assign(forged.replacements[0]!.target, { recordId: 'wrong-slot' });
      await expect(store.commitContextGc(id, forged)).rejects.toMatchObject({
        code: 'MAR_AGENT_SESSION_CORRUPT'
      });
      await store.commitContextGc(id, draft!);
      // A later unreadable generation must not strip the valid projection's receipts.
      await store.append(id, { type: 'context.gc.completed', payload: { version: 0 } });
      expect(await plan()).toBeUndefined();
      await store.close();
      store = await JsonlSessionStore.open(home);
      const restored = await restoreMessages(store, id, await history(), { includeImages: false });
      const results = restored.messages.filter((m) => m.role === 'tool');
      expect(results).toHaveLength(4);
      expect(results[3]!.content).toContain('Cell output preview only');
      expect(results[2]!.content).toContain('Tool output preview only');
      expect(results[0]!.content).toContain('Cell output preview only');
      expect(results[1]!.observations).toEqual(tail[3]!.observations);
      expect(restored.messages.some((m) => m.content.includes('Keep this summary'))).toBe(true);
      expect(
        restored.rolloutBoundaries.slice(0, 4).map((n) => n - restored.rolloutBoundaries[0]!)
      ).toEqual([0, 2, 4, 6]);
      const retained = restored.messages.filter((m) => m.role === 'tool_call' || m.role === 'tool');
      await store.compact(id, {
        summary: 'Next summary',
        modelId: 'coding',
        contextWindowTokens: 10000,
        retainedModelContext: retained,
        retainedGcSources: retained.map(() => compact.sequence)
      });
      for (let n = 0; n < 8; n++) await appendSuccessfulRollout(store, id, 6000);
      expect(await plan()).toBeUndefined();
      const repeated = buildContextProjection(await history()).entries.filter(
        (e) => e.message.role === 'tool'
      );
      expect(repeated.map((e) => reclaimedFragments(e.record))).toEqual([
        ['shared'],
        [],
        [''],
        ['shared']
      ]);
      const next = await restoreMessages(store, id, await history(), { includeImages: false });
      expect(next.messages.filter((m) => m.role === 'tool')).toEqual(results);
      await store.append(id, {
        type: 'message.completed',
        payload: {
          type: 'message.completed',
          itemId: 'answer',
          phase: 'final_answer',
          text: 'Done.'
        },
        executionId: 'execution',
        turnId: 'turn-1'
      });
      const fork = await store.forkSession(id, { boundaryTurnId: 'turn-1', title: 'Fork' });
      const forkRecords = (await store.readExecutionState(fork.id)).contextRecords;
      const copied = await restoreMessages(store, fork.id, forkRecords, { includeImages: false });
      expect(copied.messages.filter((m) => m.role === 'tool')).toEqual(results);
    } finally {
      await store.close();
    }
  });
});
