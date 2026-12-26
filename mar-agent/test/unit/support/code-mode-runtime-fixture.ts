import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import { SecretValue, type AgentModelConfiguration } from '../../../src/index.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

export async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'mar-code-mode-sdk-'));
  roots.push(home);
  const workspace = join(home, 'workspace');
  await mkdir(workspace);
  await mkdir(join(workspace, '.git'));
  await writeFile(join(workspace, 'input.txt'), 'hello\n');
  return { home, workspace };
}

export const code = `
  const input = await tools.read({ reads: [{ path: "input.txt" }] });
  if (!input.data.results[0].text.includes("hello")) throw new Error("Wrong input");
  const patch = await tools.apply_patch("*** Begin Patch\\n*** Add File: output.txt\\n+done\\n*** Update File: input.txt\\n@@\\n hello\\n*** End Patch");
  observe.text({ read: true, files: patch.data.files.length });
`;

export function observedJSON(content: string) {
  const envelope = JSON.parse(content);
  const observation = envelope.observations?.at(-1);
  return observation
    ? JSON.parse(observation.type === 'tool_result' ? observation.content : observation.value)
    : envelope;
}

export const model: AgentModelConfiguration = {
  id: 'coding',
  name: 'Coding',
  modelId: 'test',
  protocol: 'OPENAI_RESPONSES',
  baseUrl: 'https://example.test',
  apiKey: new SecretValue('test-key'),
  contextWindowTokens: 200_000,
  maxOutputTokens: 4096,
  inputCapabilities: ['TEXT'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: ['high'],
  defaultReasoningEffort: 'high',
  titleGeneration: false,
  codeMode: true,
  responsesPreviousResponseId: true,
  hostedWebSearch: false,
  enabled: true
};

export const answer = {
  type: 'message',
  id: 'answer',
  role: 'assistant',
  phase: 'final_answer',
  content: [{ type: 'output_text', text: 'done' }]
};
