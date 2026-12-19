import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { LocalAgentHost } from '../../src/host.js';
import { SecretValue, type AgentModelConfiguration } from '../../src/index.js';
import type { AgentExtension } from '../../src/extensions/contracts.js';
import type { ModelEvent, ModelRequest } from '../../src/model/contracts.js';
import { createAgentWithAdapter } from '../../src/sdk/agent.js';
import type { Agent } from '../../src/sdk/types.js';
import { JsonlSessionStore } from '../../src/session/store/index.js';
import { selectRecentDialogue } from '../../src/runtime/compaction/recent-dialogue.js';
import type { SessionModelMessage } from '../../src/session/model-request.js';
import type { SessionRecord } from '../../src/session/record-contract.js';
import { restoreMessages } from '../../src/runtime/context/restore.js';

const homes: string[] = [];
const agents = new Set<Agent>();
afterEach(async () => {
  await Promise.all([...agents].map((agent) => agent.dispose()));
  agents.clear();
  vi.restoreAllMocks();
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

function nativeItem(protocol: AgentModelConfiguration['protocol'], index: number) {
  return protocol === 'OPENAI_RESPONSES'
    ? {
        type: 'reasoning',
        id: `reason-${index}`,
        encrypted_content: `encrypted-${index}`,
        summary: []
      }
    : index % 2 === 0
      ? { type: 'thinking', thinking: '', signature: `signature-${index}` }
      : { type: 'redacted_thinking', data: `opaque-${index}` };
}

const archiveCases = [
  ['tool', 'standalone'],
  ['input', 'standalone'],
  ['image-only', 'standalone'],
  ['tool', 'native']
] as const;

describe('Compact snapshot boundary through SDK and JSONL', () => {
  it.each(archiveCases)(
    'keeps archived %s images readable after %s Compact without storing pixels in the checkpoint',
    async (source, mode) => {
      const home = await mkdtemp(join(tmpdir(), 'mar-thinking-media-retention-'));
      homes.push(home);
      const workspace = join(home, 'workspace');
      await mkdir(workspace);
      const pixels = await sharp({
        create: { width: 2, height: 2, channels: 3, background: '#268' }
      })
        .png()
        .toBuffer();
      await writeFile(join(workspace, 'fixture.png'), pixels);
      const configuration: AgentModelConfiguration = {
        id: 'test',
        name: 'Test',
        modelId: 'test',
        protocol: 'ANTHROPIC_MESSAGES',
        baseUrl: 'https://example.test',
        apiKey: new SecretValue('fixture'),
        contextWindowTokens: 50_000,
        maxOutputTokens: 1000,
        enabled: true,
        inputCapabilities: ['TEXT', 'IMAGE'],
        outputCapabilities: ['TEXT'],
        reasoningEfforts: ['medium'],
        defaultReasoningEffort: 'medium',
        titleGeneration: false,
        hostedWebSearch: false,
        codeMode: false
      };
      const requests: ModelRequest[] = [];
      const create = async () => {
        const agent = await createAgentWithAdapter(
          {
            mode: 'normal',
            host: new LocalAgentHost({ homeDirectory: home, workspace }),
            models: [configuration],
            extensions: [
              {
                id: 'media-retention',
                apiVersion: '1.0',
                attachSession(context) {
                  context.hooks.intercept('compact.generate', (input) => {
                    expect(input.messages.every((message) => !('images' in message))).toBe(true);
                    return mode === 'standalone' ? { summary: 'HANDOFF' } : undefined;
                  });
                }
              }
            ]
          },
          () => ({
            configuration,
            async *start(request): AsyncGenerator<ModelEvent> {
              const index = requests.push(request);
              if (index === 1) {
                for (let item = 0; item < 3; item++)
                  yield {
                    type: 'response.item',
                    provider: 'ANTHROPIC_MESSAGES',
                    contextKind: 'private',
                    item: nativeItem('ANTHROPIC_MESSAGES', item)
                  };
                if (source === 'tool') {
                  yield {
                    type: 'client_tool.call',
                    callId: 'image',
                    name: 'view_image',
                    arguments: { path: 'fixture.png' }
                  };
                  yield { type: 'completed', reason: 'tool_use' };
                  return;
                }
              }
              yield { type: 'text.completed', itemId: `answer-${index}`, text: 'done' };
              yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 10 } };
              yield { type: 'completed', reason: 'completed' };
            }
          })
        );
        agents.add(agent);
        return agent;
      };
      let agent = await create();
      const session = await agent.createSession({ workspace, title: 'Retained media' });
      expect((await session.run({ prompt: 'View the image.' }).result()).status).toBe('completed');
      if (source !== 'tool')
        expect(
          (
            await session
              .run({
                prompt: source === 'image-only' ? '' : 'Retained image input.',
                images: [
                  {
                    name: 'fixture.png',
                    mimeType: 'image/png',
                    dataBase64: pixels.toString('base64')
                  }
                ]
              })
              .result()
          ).status
        ).toBe('completed');
      const ordinary = requests.at(-1)!;
      const images = ordinary.messages.flatMap((message) => message.images ?? []);
      expect(images).toHaveLength(1);
      const observed = images[0]!;
      expect(observed.dataBase64).toBeTypeOf('string');
      expect(observed.resourceId).toBeTypeOf('string');
      const resourceReads = vi.spyOn(JsonlSessionStore.prototype, 'readResource');
      expect((await session.compact().result()).status).toBe('completed');
      if (mode === 'standalone') expect(resourceReads).not.toHaveBeenCalled();
      else {
        expect(resourceReads).toHaveBeenCalledExactlyOnceWith(session.id, observed.resourceId);
        const native = requests.at(-1)!;
        expect(native.toolChoice).toBe('none');
        expect(ordinary.messages.some(({ role }) => role === 'provider')).toBe(true);
        expect(native.messages.slice(0, ordinary.messages.length)).toEqual(ordinary.messages);
      }
      const store = await JsonlSessionStore.open(home);
      try {
        const state = await store.readExecutionState(session.id);
        const checkpoint = state.contextRecords.findLast(
          (record) => record.type === 'compact.completed'
        )!;
        const retained =
          (checkpoint.payload as { retainedModelContext?: ModelRequest['messages'] })
            .retainedModelContext ?? [];
        expect(retained.flatMap((message) => message.images ?? [])).toEqual([]);
        expect(JSON.stringify(checkpoint.payload)).not.toContain('dataBase64');
        if (source === 'image-only') {
          const restored = await restoreMessages(store, session.id, state.contextRecords, {
            includeImages: false
          });
          const handoff = restored.messages.find(
            (message) => message.contextKind === 'summary'
          )!.content;
          const stamp = ordinary.messages.findLast((m) => m.metadata?.source === 'user')!.metadata!
            .receivedAt;
          expect(stamp).toBeDefined();
          expect(handoff).toContain(
            `<turn>\n<user received_at="${stamp}" />\n<assistant>done</assistant>\n</turn>`
          );
          expect(handoff).not.toContain(observed.dataBase64);
        }
        expect(await store.readResource(session.id, observed.resourceId!)).toEqual({
          mimeType: 'image/png',
          dataBase64: observed.dataBase64
        });
      } finally {
        await store.close();
      }
      expect((await session.run({ prompt: 'Continue without restart.' }).result()).status).toBe(
        'completed'
      );
      expect(requests.at(-1)!.messages.flatMap((message) => message.images ?? [])).toEqual([]);
      await agent.dispose();
      agents.delete(agent);
      agent = await create();
      const reopened = await agent.openSession(session.id);
      expect((await reopened.run({ prompt: 'Continue.' }).result()).status).toBe('completed');
      expect(requests.at(-1)!.messages.flatMap((message) => message.images ?? [])).toEqual([]);
    }
  );

  for (const protocol of ['OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'] as const) {
    it.each(['manual', 'automatic'] as const)(
      `does not pull native items back across the %s Compact boundary (${protocol})`,
      async (trigger) => {
        const home = await mkdtemp(join(tmpdir(), 'mar-thinking-retention-'));
        homes.push(home);
        const workspace = join(home, 'workspace');
        await mkdir(workspace);
        const configuration: AgentModelConfiguration = {
          id: 'test',
          name: 'Test',
          modelId: 'test',
          protocol,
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
        const requests: ModelRequest[] = [];
        const generatedInputs: string[][] = [];
        const extension: AgentExtension = {
          id: 'thinking-retention',
          apiVersion: '1.0',
          attachSession(context) {
            context.hooks.intercept('compact.generate', (input) => {
              generatedInputs.push(input.messages.map((message) => message.content));
              return { summary: `HANDOFF-${generatedInputs.length}` };
            });
          }
        };
        const create = async (extended = false) => {
          const agent = await createAgentWithAdapter(
            {
              mode: 'normal',
              ...(extended ? { recentDialogueLimits: { maxTurns: 10, maxTokens: 20000 } } : {}),
              host: new LocalAgentHost({ homeDirectory: home, workspace }),
              models: [configuration],
              extensions: [extension]
            },
            () => ({
              configuration,
              async *start(request): AsyncGenerator<ModelEvent> {
                const index = requests.push({ ...request, messages: [...request.messages] });
                if (index === 1 || index === 3)
                  yield {
                    type: 'text.completed',
                    phase: 'commentary',
                    itemId: `progress-${index}`,
                    text: 'progress-only'
                  };
                if (index <= 4) {
                  yield {
                    type: 'response.item',
                    provider: protocol,
                    item: nativeItem(protocol, index - 1),
                    ...(protocol === 'ANTHROPIC_MESSAGES'
                      ? { contextKind: 'private' as const }
                      : {})
                  };
                }
                yield {
                  type: 'text.completed',
                  itemId: `answer-${index}`,
                  text: `answer-${index}`
                };
                const tokens = index === 4 && trigger === 'automatic' ? 9500 : 100;
                yield {
                  type: 'usage',
                  usage: { inputTokens: tokens, contextInputTokens: tokens, outputTokens: 10 }
                };
                yield { type: 'completed', reason: 'completed' };
              }
            })
          );
          agents.add(agent);
          return agent;
        };
        let agent = await create();
        const session = await agent.createSession({ workspace, title: 'Thinking retention' });
        for (let index = 0; index < 4; index++)
          expect((await session.run({ prompt: `seed-${index}` }).result()).status).toBe(
            'completed'
          );
        const stamps = requests
          .at(-1)!
          .messages.filter((m) => m.metadata?.source === 'user')
          .map((m) => m.metadata?.receivedAt);
        expect(stamps).toHaveLength(4);
        for (const stamp of stamps)
          expect(stamp).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
        const seed = (index: number) => `<user received_at="${stamps[index]}">seed-${index}</user>`;
        const handle =
          trigger === 'manual' ? session.compact() : session.run({ prompt: 'Next phase' });
        const events = await Array.fromAsync(handle);
        expect((await handle.result()).status).toBe('completed');
        expect(events.find((event) => event.type === 'context.compacted')).toMatchObject({
          retainedContext: true
        });
        expect(generatedInputs).toHaveLength(1);
        expect(generatedInputs[0]).toEqual(expect.arrayContaining(['seed-0', 'seed-3']));

        // A second Compact must not bring archived native items back into active history.
        const keptNative =
          trigger === 'automatic' ? [1, 2, 3].map((i) => nativeItem(protocol, i)) : [];
        if (trigger === 'manual') {
          expect((await session.compact().result()).status).toBe('completed');
          expect(generatedInputs).toHaveLength(2);
        }
        let installedHandoff: string;
        const store = await JsonlSessionStore.open(home);
        try {
          const state = await store.readExecutionState(session.id);
          const checkpoint = state.contextRecords.findLast(
            (record) => record.type === 'compact.completed'
          )!;
          const payload = checkpoint.payload as { retainedModelContext?: ModelRequest['messages'] };
          expect(
            (payload.retainedModelContext ?? [])
              .filter((message) => message.role === 'provider')
              .map((message) => message.item)
          ).toEqual(keptNative);
          const restored = await restoreMessages(store, session.id, state.contextRecords, {
            includeImages: false
          });
          expect(
            restored.messages
              .filter((message) => message.role === 'provider')
              .map((message) => message.item)
          ).toEqual(keptNative);
          const summary = restored.messages.filter(({ contextKind }) => contextKind === 'summary');
          expect(summary).toHaveLength(1);
          expect(summary[0]!.content.endsWith(`\n\nHANDOFF-${generatedInputs.length}`)).toBe(true);
          installedHandoff = summary[0]!.content;
          const [dialogue, handoff] = installedHandoff.split('## History summary');
          expect(dialogue).toMatch(/^## Recent dialogue/);
          expect(handoff).not.toContain('seed-');
          expect(dialogue!.match(/seed-0/g)).toHaveLength(1);
          expect(dialogue).toContain(`${seed(0)}\n<assistant>answer-1</assistant>`);
          expect(dialogue).not.toContain('progress-only');
          expect(dialogue!.match(/seed-/g)).toHaveLength(trigger === 'automatic' ? 1 : 4);
          expect(checkpoint.payload).toMatchObject({
            summary: `HANDOFF-${generatedInputs.length}`
          });
          expect(restored.messages.some((message) => message.content === 'seed-0')).toBe(false);
          for (const content of ['seed-2', 'seed-3'])
            expect(restored.messages.filter((message) => message.content === content)).toHaveLength(
              trigger === 'automatic' ? 1 : 0
            );
        } finally {
          await store.close();
        }
        await agent.dispose();
        agents.delete(agent);
        agent = await create(trigger === 'manual');
        const reopened = await agent.openSession(session.id);
        expect((await reopened.run({ prompt: 'Continue after restart' }).result()).status).toBe(
          'completed'
        );
        expect(
          requests
            .at(-1)!
            .messages.filter((message) => message.contextKind === 'summary')
            .map((message) => message.content)
        ).toEqual([installedHandoff]);
        expect(
          requests
            .at(-1)!
            .messages.filter((message) => message.role === 'provider')
            .map((message) => message.item)
        ).toEqual(keptNative);
        if (trigger === 'manual') {
          expect((await reopened.run({ prompt: 'Sixth turn' }).result()).status).toBe('completed');
          expect((await reopened.compact().result()).status).toBe('completed');
          expect((await reopened.run({ prompt: 'Verify expanded dialogue' }).result()).status).toBe(
            'completed'
          );
          const next = requests
            .at(-1)!
            .messages.find((message) => message.contextKind === 'summary')!.content;
          expect(next.match(/<turn>/g)).toHaveLength(6);
          expect(next).toContain(seed(0));
        } else {
          // Roll the native suffix into the next checkpoint, including a retained commentary row.
          expect((await reopened.compact().result()).status).toBe('completed');
          expect((await reopened.run({ prompt: 'Check handoff' }).result()).status).toBe(
            'completed'
          );
          const next = requests
            .at(-1)!
            .messages.find((message) => message.contextKind === 'summary')!.content;
          expect(next.match(/<turn>/g)).toHaveLength(5);
          expect(next).not.toContain('seed-0');
          expect(next).not.toContain('progress-only');
          expect(next).not.toContain('HANDOFF-1');
          for (const index of [1, 2, 3]) {
            expect(next).toContain(
              `<turn>\n${seed(index)}\n<assistant>answer-${index + 1}</assistant>\n</turn>`
            );
          }
        }
      }
    );
  }
});

it('never revives a discarded turn from later steers across cold Compact checkpoints', async () => {
  const home = await mkdtemp(join(tmpdir(), 'mar-dialogue-'));
  homes.push(home);
  let store = await JsonlSessionStore.open(home);
  const sources = new WeakMap<SessionModelMessage, SessionRecord>();
  const user = (content: string, dialogueExecutionId = 'large'): SessionModelMessage => ({
    role: 'user',
    metadata: { source: 'user' },
    content,
    dialogueExecutionId
  });
  const initial = user('x'.repeat(41000));
  const suffix: SessionModelMessage[] = [
    user('steer'),
    { role: 'assistant', content: 'answer', dialogueExecutionId: 'large' }
  ];
  const select = (messages: SessionModelMessage[]) => selectRecentDialogue(messages, sources);
  try {
    const { id } = await store.createSession({ workspace: home });
    const once = select([initial, ...suffix]);
    expect(once.recentDialogue).toEqual([]);
    let selection = select([initial]);
    for (const tail of [[], suffix, [user('more')]]) {
      await store.compact(id, { summary: 'summary', ...selection });
      await store.close();
      store = await JsonlSessionStore.open(home);
      const state = await store.readExecutionState(id);
      const { messages } = await restoreMessages(store, id, state.contextRecords, {
        includeImages: false,
        messageSources: sources
      });
      expect(messages.find((m) => m.contextKind === 'summary')!.content).toMatch(
        /^## History summary/
      );
      selection = select([...messages, ...tail]);
      expect(selection).toEqual(once);
      expect(select([...messages, ...tail, user('new', 'next')])).toEqual(
        select([user('new', 'next')])
      );
    }
  } finally {
    await store.close();
  }
});

it.each([
  { maxTurns: 0, maxTokens: 10000 },
  { maxTurns: 10, maxTokens: 1.5 }
])(
  'rejects invalid recent dialogue limits before acquiring resources: %o',
  async (recentDialogueLimits) => {
    const home = await mkdtemp(join(tmpdir(), 'mar-dialogue-limits-'));
    homes.push(home);
    await expect(
      createAgentWithAdapter({
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace: home }),
        models: [],
        recentDialogueLimits
      })
    ).rejects.toMatchObject({ code: 'MAR_AGENT_DIALOGUE_LIMITS_INVALID' });
  }
);
