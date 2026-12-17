import { expect, it } from 'vitest';
import { initializeExecutionToolCatalog } from '../../src/sdk/execution-tool-catalog.js';

it('rejects colliding host tool names before exposing Execution bindings', async () => {
  const tool = { name: 'duplicate', description: 'test', inputSchema: { type: 'object' } };
  await expect(
    initializeExecutionToolCatalog({
      host: { listExecutionExtensions: async () => ({ tools: [tool, tool] }) },
      context: { sessionId: 's', executionId: 'e', modelId: 'm' },
      model: { protocol: 'OPENAI_RESPONSES', inputCapabilities: ['TEXT'] },
      messages: [],
      supplemental: () => []
    } as never)
  ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' });
});

it('excludes builtins and extension tools on a tool-free execution', async () => {
  const { ExecutionToolCatalog } = await import('../../src/sdk/execution-tool-catalog.js');
  const catalog = new ExecutionToolCatalog({ toolsDisabled: true } as never);
  for (const name of ['run_command', 'run_code', 'skill_load', 'mcp__custom', 'custom'])
    expect(catalog.eligible({ name, description: 'test', inputSchema: { type: 'object' } })).toBe(
      false
    );
});
