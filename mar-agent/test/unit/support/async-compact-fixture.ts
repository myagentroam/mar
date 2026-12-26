import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, vi } from 'vitest';
import { LocalAgentHost } from '../../../src/host.js';
import { SecretValue, type AgentModelConfiguration } from '../../../src/index.js';
import { createAgentWithAdapter } from '../../../src/sdk/agent.js';
import type { Agent } from '../../../src/sdk/types.js';
import type { AgentExtension } from '../../../src/extensions/contracts.js';
import type { ExtensionCompactContext } from '../../../src/extensions/compaction.js';
import {
  createSubagentExtension,
  SUBAGENT_NATIVE_SERVICE
} from '../../../extensions/subagent/src/index.js';
import type { ModelAdapter, ModelEvent, ModelRequest } from '../../../src/model/contracts.js';

export const configuration: AgentModelConfiguration = {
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

export const homes: string[] = [];

export const agents: Agent[] = [];
afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.dispose()));
  vi.restoreAllMocks();
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

export function barrier() {
  let resolve!: () => void;
  return {
    promise: new Promise<void>((done) => {
      resolve = done;
    }),
    release: () => resolve()
  };
}

export function response(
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

export function readCall(id: string, tokens: number): ModelEvent[] {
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

export async function fixture(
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
