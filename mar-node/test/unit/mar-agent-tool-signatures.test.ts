import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { LocalAgentHost } from '@myagentroam/agent/host';
import { SecretValue, type AgentModelConfiguration } from '@myagentroam/agent';
import { createAgentWithAdapter } from '../../../mar-agent/dist/sdk/agent.js';
import type { ModelEvent, ModelRequest } from '../../../mar-agent/dist/model/contracts.js';
import { orchestrationExtension } from '../../src/orchestration/orchestration-extension.js';
import {
  conversationBrowserExtensions,
  createBrowserUseExtensions
} from '../../src/runner/mar-agent/browser-use-extensions.js';
import { memoryTools } from '../../src/runner/mar-agent/memory-tools.js';
import {
  webSearchToolDefinition,
  webFetchToolDefinition
} from '../../src/runner/mar-agent/web-tools-extensions.js';

const configuration: AgentModelConfiguration = {
  id: 'fixture',
  name: 'Fixture',
  protocol: 'OPENAI_RESPONSES',
  baseUrl: 'https://example.test',
  apiKey: new SecretValue('fixture'),
  modelId: 'fixture',
  contextWindowTokens: 200000,
  maxOutputTokens: 4096,
  inputCapabilities: ['TEXT'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: [],
  titleGeneration: false,
  codeMode: true,
  hostedWebSearch: false,
  responsesPreviousResponseId: false,
  enabled: true
};

it('projects resident Node tools into Code Mode API signatures without raw schema fragments', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mar-tool-signatures-'));
  const unused = (): never => {
    throw new Error('No tool should execute during catalog projection');
  };
  const requests: ModelRequest[] = [];
  try {
    const agent = await createAgentWithAdapter(
      {
        mode: 'node',
        host: new LocalAgentHost({
          mode: 'node',
          homeDirectory: directory,
          workspace: directory,
          extensions: {
            tools: [
              ...conversationBrowserExtensions(unused).tools!,
              ...memoryTools('fixture', 'fixture', unused).tools!,
              webSearchToolDefinition,
              webFetchToolDefinition
            ],
            executeTool: unused
          }
        }),
        models: [configuration],
        extensions: [orchestrationExtension(unused, () => 'fixture', unused)]
      },
      () => ({
        configuration,
        async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
          requests.push(request);
          yield { type: 'text.completed', itemId: 'answer', text: 'Done.' };
          yield { type: 'completed', reason: 'completed' };
        }
      })
    );
    try {
      const session = await agent.createSession({ workspace: directory });
      expect(
        await session.run({ prompt: 'Describe the catalog.', permissionMode: 'auto' }).result()
      ).toMatchObject({ status: 'completed' });
      const outer = requests[0]!.tools.find((tool) => tool.name === 'run_code')!;
      const catalog = outer.description.split('\nProgrammatic tools:\n')[1]!;
      const entries = Array.from(
        catalog.matchAll(/^tools\.(\w+)\((.+)\)$/gm),
        ([, name, signature]) => ({ name, signature })
      );
      expect(catalog).not.toContain('JSON Schema:');
      expect(entries.map((entry) => entry.name)).toEqual(
        expect.arrayContaining([
          'agent_start',
          'agent_send',
          'agent_wait',
          'agent_list',
          'agent_view',
          'agent_stop',
          'whiteboard',
          'mar_browser',
          'memory_recall',
          'web_search',
          'web_fetch'
        ])
      );
      const browser = entries.find((entry) => entry.name === 'mar_browser')!.signature;
      expect(browser).toContain('action: "describe"');
      expect(browser).toContain('action: "select"');
      expect(browser).toContain('tabId: string(uuid)');
      expect(browser).toContain('mode: "desktop"|"mobile"');
    } finally {
      await agent.dispose();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('refreshes Work browser guidance without changing discovery or hiding custom skills', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mar-work-guide-'));
  const host = new LocalAgentHost({ mode: 'node', homeDirectory: root, workspace: root });
  const requests: ModelRequest[] = [];
  const agent = await createAgentWithAdapter(
    { mode: 'node', host, models: [{ ...configuration, codeMode: false }] },
    (model) => ({
      configuration: model,
      async *start(request): AsyncIterable<ModelEvent> {
        requests.push(request);
        if (requests.length === 1) {
          yield {
            type: 'client_tool.call',
            callId: 'guide',
            name: 'skill_load',
            arguments: { name: 'mar-browser-use' }
          };
          yield { type: 'completed', reason: 'tool_use' };
          return;
        }
        yield { type: 'text.completed', itemId: 'reply', text: 'Done.' };
        yield { type: 'completed', reason: 'completed' };
      }
    })
  );
  try {
    const custom = join(root, '.agents', 'skills', 'playwright-cli');
    await mkdir(custom, { recursive: true });
    await writeFile(
      join(custom, 'SKILL.md'),
      '---\ndescription: Custom workflow\n---\nUser guidance'
    );
    const session = await agent.createSession({ workspace: root });
    for (const shared of [true, false]) {
      requests.length = 0;
      const binding = host.bindExecutionExtensions(
        createBrowserUseExtensions({
          runId: 'work',
          cliScope: 'c'.repeat(32),
          commandPath: undefined,
          ...(shared && { execute: async () => ({ content: 'unused' }) })
        })
      );
      try {
        expect(
          await session.run({ prompt: 'Inspect the page.', permissionMode: 'auto' }).result()
        ).toMatchObject({ status: 'completed' });
        const before = JSON.stringify(requests[0]!.messages);
        expect(before.match(/- mar-browser-use:/g)).toHaveLength(1);
        expect(before).toContain('playwright-cli: Custom workflow');
        const latestGuide = (request: ModelRequest) =>
          request.messages.findLast(
            (message) => message.contextualBlock?.id === 'runtime:loaded-skill:mar-browser-use'
          );
        if (shared) expect(before).not.toContain('endpointFile');
        else {
          // Delivered snapshots stay in history until explicit reload, but never grant a tool.
          expect(requests[0]!.tools.some((tool) => tool.name === 'mar_browser')).toBe(false);
          const prior = latestGuide(requests[0]!)!;
          expect(prior.content).toContain('endpointFile');
          expect(JSON.stringify(requests[0]!.messages.filter((m) => m !== prior))).not.toContain(
            'endpointFile'
          );
        }
        const after = latestGuide(requests[1]!)!.content;
        expect(after).toContain('MAR_PLAYWRIGHT_CLI');
        expect(after.includes('endpointFile')).toBe(shared);
        expect(after.includes('--mar-resource')).toBe(shared);
      } finally {
        host.unbindExecutionMcp(binding);
      }
    }
  } finally {
    await agent.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
