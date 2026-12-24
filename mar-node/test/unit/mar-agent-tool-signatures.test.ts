import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { LocalAgentHost } from '@myagentroam/agent/host';
import { SecretValue, type AgentModelConfiguration } from '@myagentroam/agent';
import { createAgentWithAdapter } from '../../../mar-agent/dist/sdk/agent.js';
import type { ModelEvent, ModelRequest } from '../../../mar-agent/dist/model/contracts.js';
import { orchestrationExtension } from '../../src/orchestration/orchestration-extension.js';
import { conversationBrowserExtensions } from '../../src/runner/mar-agent/browser-use-extensions.js';
import { memoryTools } from '../../src/runner/mar-agent/memory-tools.js';
import {
  webSearchToolDefinition,
  webFetchToolDefinition
} from '../../src/runner/mar-agent/web-tools-extensions.js';

it('projects resident Node tools into Code Mode API signatures without raw schema fragments', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mar-tool-signatures-'));
  const unused = (): never => {
    throw new Error('No tool should execute during catalog projection');
  };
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
      const entries: { name: string; signature: string }[] = JSON.parse(
        outer.description.split('\nProgrammatic tools: ')[1]!
      );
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
      for (const entry of entries) {
        expect(entry.signature, entry.name).toBeTruthy();
        expect(entry.signature, entry.name).not.toContain('JSON Schema:');
      }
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
