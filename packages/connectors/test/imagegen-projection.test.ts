import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SecretValue } from '@myagentroam/agent';
import { LocalAgentHost } from '@myagentroam/agent/host';
import { createAgentWithAdapter as createMarAgent } from '../../../mar-agent/dist/sdk/agent.js';
import type { ModelRequest, ModelEvent } from '../../../mar-agent/dist/model/contracts.js';
import { createImageGenerationExtensions } from './support/image-generation-extensions.js';
import { skillCatalog } from './support/skill-catalog.js';
function configuration() {
  return {
    provider: 'OPENAI_API',
    config: { modelId: 'gpt-image-2' },
    generateEndpoint: 'https://api.openai.com/v1/images/generations',
    editEndpoint: 'https://api.openai.com/v1/images/edits',
    imageModelId: 'gpt-image-2',
    httpVersion: '1.1' as const,
    credentialProvider: {
      acquire: vi.fn(async () => ({
        bearer: new SecretValue('image-test-key'),
        revision: 0,
        expiresAt: Number.MAX_SAFE_INTEGER,
        headers: {}
      })),
      invalidate: vi.fn(),
      close: vi.fn(async () => undefined)
    }
  };
}
describe('OPENAI_API image generation', () => {
  it.each(
    ['CODEX', 'OPENAI_API'].flatMap((provider) =>
      [false, true].map((codeMode) => ({ provider, codeMode }))
    )
  )(
    'only exposes selected $provider tool and skill to a text-only model with Code Mode=$codeMode',
    async ({ provider, codeMode }) => {
      const home = await mkdtemp(join(tmpdir(), 'image-skills-'));
      try {
        const image = { ...configuration(), provider };
        let codeCatalog = '';
        let imageDescription: string | undefined;
        let system = '';
        let catalog: string | undefined;
        let toolNames: string[] = [];
        const model = {
          id: 'coding',
          name: 'Coding',
          protocol: 'ANTHROPIC_MESSAGES' as const,
          baseUrl: 'https://example.test',
          modelId: 'coding',
          apiKey: new SecretValue('text-key'),
          contextWindowTokens: 200000,
          maxOutputTokens: 4096,
          inputCapabilities: ['TEXT'] as ('TEXT' | 'IMAGE')[],
          outputCapabilities: ['TEXT'] as ['TEXT'],
          reasoningEfforts: [],
          titleGeneration: false,
          codeMode,
          hostedWebSearch: false,
          enabled: true
        };
        const host = new LocalAgentHost({ homeDirectory: home, workspace: home });
        const extensions = createImageGenerationExtensions({
          configuration: image,
          homeDirectory: home,
          host: () => host
        });
        host.bindExecutionExtensions({
          ...extensions,
          skills: [],
          skillCatalogs: [
            {
              source: 'imagegen',
              revision: 'test-image',
              files: [
                {
                  name: 'cr-imagegen-imagegen',
                  boundary: join(import.meta.dirname, '../src/imagegen'),
                  path: join(import.meta.dirname, '../src/imagegen/skills/imagegen/SKILL.md')
                }
              ],
              describe: ({ skills, tools }) => {
                imageDescription = tools.get('openai_imagegen');
                return Array.from(skills, ([name, text]) => 'Skill ' + name + ': ' + text).join(
                  '\n'
                );
              }
            }
          ]
        });
        const agent = await createMarAgent(
          {
            mode: 'normal',
            host,
            models: [model]
          },
          () => ({
            configuration: model,
            async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
              system = request.system;
              catalog = skillCatalog(request);
              codeCatalog = request.tools.find((t) => t.name === 'code_exec')?.description ?? '';
              toolNames = request.tools.map((t) => t.name);
              yield { type: 'text.completed', itemId: 'answer', text: 'Ready' };
              yield { type: 'completed', reason: 'completed' };
            }
          })
        );
        try {
          const session = await agent.createSession({ workspace: home });
          await session.run({ prompt: 'List image tools' }).result();
          expect(toolNames.filter((name) => name.endsWith('_imagegen'))).toEqual(
            codeMode ? [] : ['openai_imagegen']
          );
          expect(codeCatalog.includes('"name":"openai_imagegen"')).toBe(codeMode);
          expect(imageDescription).toBeTruthy();
          expect(catalog).not.toContain(imageDescription);
          expect(catalog).not.toContain('openai_imagegen');
          expect(catalog).toContain('Skill cr-imagegen-imagegen:');
          expect(system).not.toContain('Guidance for generating or editing one still PNG');
          expect(catalog).toContain('imagegen');
          expect(catalog).not.toMatch(/openai-imagegen/u);
        } finally {
          await agent.dispose();
        }
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    }
  );
});
