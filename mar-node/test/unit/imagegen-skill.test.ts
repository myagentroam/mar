import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { imagegenSkill } from '../../src/runner/mar-agent/imagegen-skill.js';
import { createImageGenerationExtensions } from '../../src/runner/mar-agent/image-generation-extensions.js';

function project(provider: string) {
  return createImageGenerationExtensions({
    configuration: {
      provider,
      config: {},
      imageModelId: 'fixture',
      generateEndpoint: 'https://example.test/images/generations',
      editEndpoint: 'https://example.test/images/edits',
      httpVersion: '1.1',
      credentialProvider: {
        acquire: async () => {
          throw new Error('Tool projection and Skill loading must not acquire credentials.');
        },
        invalidate: () => undefined,
        close: async () => undefined
      }
    },
    homeDirectory: join(tmpdir(), 'imagegen-skill-fixture'),
    host: () => {
      throw new Error('Tool projection and Skill loading must not invoke the Host.');
    }
  });
}

describe('imagegen built-in skill and tool projection', () => {
  it('keeps the common workflow independent of backend, tool name and optional controls', () => {
    const skill = imagegenSkill();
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
    ['CODEX', 'openai_imagegen', true],
    ['OPENAI_API', 'openai_imagegen', true],
    ['BYTED_ARK', 'ark_imagegen', false]
  ] as const)(
    'projects the common Skill and only available controls for %s',
    async (provider, name, transparency) => {
      const { tools, skills } = project(provider);
      expect(tools).toHaveLength(1);
      expect(skills).toHaveLength(1);
      const tool = tools![0]!;
      const skill = skills![0]!;
      expect(tool.name).toBe(name);
      expect(tool.description).toContain('skill_load({name:"imagegen"})');
      expect(tool.description).toContain('generation without references');
      expect(tool.inputSchema.properties).not.toHaveProperty('gif');
      expect(skill).toMatchObject({ name: 'imagegen', requiredTools: [name] });
      expect(await skill.load()).toBe(imagegenSkill());
      if (transparency) {
        expect(tool.inputSchema.properties).toHaveProperty('transparent_background', {
          type: 'boolean',
          description: expect.stringContaining('false requests an opaque background')
        });
        expect(tool.description).toContain('set transparent_background: true');
        expect(tool.description).toContain('verify real alpha, not a drawn checkerboard');
        expect(tool.description).not.toContain('2K');
      } else {
        expect(tool.inputSchema.properties).not.toHaveProperty('transparent_background');
        expect(tool.description).not.toContain('transparent_background');
        expect(tool.description).not.toContain('real alpha');
        expect(tool.description).toContain('one 2K PNG without a watermark');
      }
    }
  );

  it('shares selector definitions and parameter semantics across adapters', () => {
    const [codex] = project('CODEX').tools!;
    const [openAi] = project('OPENAI_API').tools!;
    const [ark] = project('BYTED_ARK').tools!;
    expect(codex!.inputSchema).toEqual(openAi!.inputSchema);
    expect(ark!.inputSchema.properties).toMatchObject({
      referenced_image_paths: (codex!.inputSchema.properties as Record<string, unknown>)
        .referenced_image_paths,
      num_last_images_to_include: (codex!.inputSchema.properties as Record<string, unknown>)
        .num_last_images_to_include
    });
  });
});
