import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { connectorManifestSchema } from '@myagentroam/protocol';
import { activate } from '../src/imagegen/index.js';
import { imageGenerationNetwork } from './support/image-generation-network.js';

const manifest = connectorManifestSchema.parse(
  JSON.parse(await readFile(new URL('../src/imagegen/connector.json', import.meta.url), 'utf8'))
);
const skillPath = fileURLToPath(
  new URL('../src/imagegen/skills/imagegen/SKILL.md', import.meta.url)
);

async function project(provider: 'CODEX' | 'OPENAI_API' | 'BYTED_ARK') {
  const config =
    provider === 'CODEX'
      ? {
          provider: 'OPENAI',
          authType: 'CODEX_OAUTH',
          credentialId: 'codex-ref',
          modelId: 'gpt-image-1'
        }
      : provider === 'BYTED_ARK'
        ? { provider: 'BYTED_ARK', modelId: 'seedream-model', url: 'https://ark.example/v1/images' }
        : { provider: 'OPENAI', authType: 'API_KEY', modelId: 'gpt-image-1' };
  const getCredential = vi.fn(async () => {
    throw new Error('Tool projection and Skill loading must not acquire credentials.');
  });
  const extensions = activate({
    config,
    credentials: { get: getCredential },
    host: {
      network: imageGenerationNetwork,
      image: {
        sessionDirectory: '/tmp/connector-images',
        readImage: async () => ({ mimeType: 'image/png', data: Buffer.from('png') })
      }
    }
  });
  return { extensions, getCredential, skill: await readFile(skillPath, 'utf8') };
}

describe('ImageGen package entry and Skill', () => {
  it('keeps common workflow guidance independent of provider-specific tool names', async () => {
    const { skill } = await project('CODEX');
    expect(skill).toContain('Omit both selectors for generation without references');
    expect(skill).toContain('Prefer paths when all inputs have them');
    expect(skill).toContain('Do not silently omit required references');
    expect(skill).toContain('specify what changes and what stays unchanged');
    expect(skill).toContain('Use only the controls exposed by the current image tool');
    expect(skill).toContain('Verify the actual format and any requested output properties');
    expect(skill).toContain('Do not overwrite existing assets unless replacement was requested');
    expect(skill).toContain('Report failures rather than claiming an artifact exists');
    expect(skill).toContain('do not blindly replay an interrupted or timed-out request');
    expect(skill).toContain('explain the limitation rather than silently generating a still');
    expect(skill).not.toMatch(
      /openai_imagegen|ark_imagegen|transparen|image_gen\.imagegen|OPENAI_API_KEY|scripts\/image_gen\.py|\$CODEX_HOME|generatedImage\(|frame_count|frame_duration_ms/u
    );
  });

  it.each([
    ['CODEX', 'openai_imagegen'],
    ['OPENAI_API', 'openai_imagegen'],
    ['BYTED_ARK', 'ark_imagegen']
  ] as const)(
    'activates the selected %s tool without resolving credentials eagerly',
    async (provider, name) => {
      const { extensions, getCredential } = await project(provider);
      expect(extensions.tools).toHaveLength(1);
      expect(extensions.tools?.[0]?.name).toBe(name);
      expect(manifest.tools).toContain(name);
      expect(getCredential).not.toHaveBeenCalled();
      expect(extensions.skills).toBeUndefined();
      expect(extensions.environment).toBeUndefined();
    }
  );

  it('uses the package-owned Skill declaration and forbids model-authored Tool dependencies', () => {
    expect(manifest.skills).toEqual([{ name: 'imagegen', requiredTools: [] }]);
    expect(manifest.tools).toEqual(['openai_imagegen', 'ark_imagegen']);
  });
});
