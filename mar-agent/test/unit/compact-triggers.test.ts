import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalAgentHost } from '../../src/host.js';
import { SecretValue, type AgentModelConfiguration } from '../../src/index.js';
import { createAgentWithAdapter } from '../../src/sdk/agent.js';
import type { Agent } from '../../src/sdk/types.js';
import type { ModelEvent, ModelRequest } from '../../src/model/contracts.js';
import { AgentError } from '../../src/error.js';
import type { AgentExtension } from '../../src/extensions/contracts.js';
import { compactPrepareWatermark, compactWatermark } from '../../src/runtime/execution-policy.js';

it.each([
  [10_000, 0, 9_000, 8_000],
  [10_000, 2_000, 9_000, 7_000],
  [10_000, 4_000, 9_000, 5_000],
  [200_000, 10_000, 180_000, 160_000],
  [272_000, 10_000, 244_800, 217_600],
  [272_000, 40_000, 244_800, 204_800],
  [300_000, 30_000, 270_000, 240_000],
  [384_000, 10_000, 354_000, 324_000],
  [384_000, 72_000, 354_000, 282_000]
])(
  'calculates Compact watermarks for %i window tokens and %i recent tokens',
  (window, recent, install, prepare) => {
    expect(compactWatermark(window)).toBe(install);
    expect(compactPrepareWatermark(window, recent)).toBe(prepare);
  }
);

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
const agents: Agent[] = [];
const homes: string[] = [];
afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.dispose()));
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});
function response(text: string, tokens: number): ModelEvent[] {
  return [
    { type: 'text.completed', itemId: text, text },
    { type: 'usage', usage: { inputTokens: tokens, contextInputTokens: tokens, outputTokens: 10 } },
    { type: 'completed', reason: 'completed' }
  ];
}
async function fixture(
  script: (
    request: ModelRequest,
    index: number
  ) => readonly ModelEvent[] | Promise<readonly ModelEvent[]>,
  model: AgentModelConfiguration,
  attach?: AgentExtension['attachSession']
) {
  const home = await mkdtemp(join(tmpdir(), 'mar-compact-triggers-'));
  homes.push(home);
  const workspace = join(home, 'workspace');
  await mkdir(workspace);
  const requests: ModelRequest[] = [];
  let generations = 0;
  const makeAgent = () =>
    createAgentWithAdapter(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model],
        extensions: [
          {
            id: 'compact-trigger-fixture',
            apiVersion: '1.0',
            attachSession(context) {
              context.hooks.intercept('compact.generate', () => {
                generations++;
                return { summary: 'HANDOFF' };
              });
              attach?.(context);
            }
          }
        ]
      },
      () => ({
        configuration: model,
        async *start(request) {
          yield* await script(request, requests.push(request));
        }
      })
    );
  const agent = await makeAgent();
  agents.push(agent);
  const session = await agent.createSession({ workspace, title: 'Compact triggers' });
  return {
    session,
    requests,
    generations: () => generations
  };
}

describe('Compact triggers', () => {
  it.each([false, true])(
    'skips the watermark with no reclaimable raw history (provider overflow: %s)',
    async (overflow) => {
      const f = await fixture((_request, index) => {
        if (index === 1) return response('old answer', 100);
        if (index === 2)
          return [
            { type: 'usage', usage: { inputTokens: 9000, contextInputTokens: 9000 } },
            { type: 'completed', reason: 'pause' }
          ];
        if (index === 3 && overflow)
          throw new AgentError(
            'context_length_exceeded',
            'The request exceeds the context window.'
          );
        return response('continued', 100);
      }, configuration);
      expect((await f.session.run({ prompt: 'Old task' }).result()).status).toBe('completed');
      expect((await f.session.compact().result()).status).toBe('completed');
      expect(await f.session.run({ prompt: 'New task' }).result()).toMatchObject({
        status: 'completed',
        finalAnswer: 'continued'
      });
      expect(f.generations()).toBe(overflow ? 2 : 1);
      expect(f.requests).toHaveLength(overflow ? 4 : 3);
    }
  );

  it.each(['watermark', 'overflow'] as const)(
    'reclaims old history without summarizing pending input and its context after %s',
    async (trigger) => {
      const current = 'New instructions';
      const supplemental = 'CURRENT_MODEL_CONTEXT';
      const f = await fixture(
        (_request, index) => {
          if (index === 1) return response('old answer', trigger === 'watermark' ? 9000 : 100);
          if (trigger === 'overflow' && index === 2)
            throw new AgentError(
              'context_length_exceeded',
              'The request exceeds the context window.'
            );
          return response('continued', 100);
        },
        configuration,
        (context) =>
          context.hooks.intercept('prompt.submit', (input, _call, next) =>
            next(input.text === current ? { ...input, modelContext: [supplemental] } : input)
          )
      );
      expect(await f.session.run({ prompt: 'Old task' }).result()).toMatchObject({
        status: 'completed'
      });
      expect(await f.session.run({ prompt: current }).result()).toMatchObject({
        status: 'completed',
        finalAnswer: 'continued'
      });
      expect(f.generations()).toBe(1);
      const messages = f.requests.at(-1)!.messages;
      const summaryIndex = messages.findIndex(({ contextKind }) => contextKind === 'summary');
      expect(summaryIndex).toBeGreaterThan(-1);
      expect(messages.some(({ content }) => content === 'old answer')).toBe(false);
      expect(
        messages
          .slice(summaryIndex + 1)
          .filter(({ content }) => content === current || content === supplemental)
          .map(({ content }) => content)
      ).toEqual([current, supplemental]);
    }
  );

  it.each(['direct', 'code'] as const)(
    'keeps automatic protection after a %s attempt to use the removed tool',
    async (mode) => {
      const f = await fixture(
        (request, index) => {
          if (index === 1) return response('seed', 5999);
          expect(request.tools.map((tool) => tool.name)).not.toContain('smart_compact');
          if (index === 2) {
            expect(request.messages.find((message) => message.content === 'New phase')?.role).toBe(
              'user'
            );
            expect(request.messages.map((message) => message.content).join(' ')).not.toContain(
              '<smart_compaction>'
            );
            return [
              {
                type: 'client_tool.call',
                callId: 'code',
                name: mode === 'direct' ? 'smart_compact' : 'code_exec',
                arguments:
                  mode === 'direct'
                    ? {}
                    : { code: 'observe.result(await tools.smart_compact({}));' }
              },
              { type: 'completed', reason: 'tool_use' }
            ];
          }
          if (index === 3) {
            expect(
              request.messages.find((m) => m.callId === 'code' && m.role === 'tool')?.content
            ).toContain('MAR_AGENT_TOOL_NOT_AVAILABLE');
            return response('done', 9000);
          }
          return response('after protection', 100);
        },
        { ...configuration, codeMode: mode === 'code' }
      );
      await f.session.run({ prompt: 'Seed' }).result();
      expect(await f.session.run({ prompt: 'New phase' }).result()).toMatchObject({
        status: 'completed'
      });
      expect(f.generations()).toBe(0);
      expect(await f.session.run({ prompt: 'Continue' }).result()).toMatchObject({
        status: 'completed'
      });
      expect(f.generations()).toBe(1);
      expect(f.requests.at(-1)!.messages.some((m) => m.content.includes('HANDOFF'))).toBe(true);
    }
  );
});
