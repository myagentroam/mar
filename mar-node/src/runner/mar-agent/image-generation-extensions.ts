import { dirname } from 'node:path';
import { AgentError } from '@myagentroam/agent';
import type { LocalAgentExecutionExtensions, AgentHost } from '@myagentroam/agent/host';
import {
  bytedArkImageGenToolDefinition,
  openAiImageGenToolDefinition,
  executeImageGeneration,
  type ImageGenerationConfiguration
} from './image-generation.js';
import { marAgentGeneratedImagesDirectory } from './generated-images.js';
import {
  normalizeGeneratedImageDisplayDirectory,
  validateImageGenerationConfiguration
} from './image-generation-validation.js';

// Every Run exposes a single provider's tool and instructions; storage and transport are shared.
const openAiImages = {
  tool: openAiImageGenToolDefinition,
  skillName: 'openai-imagegen',
  description:
    'Guidance for generating or editing PNG images and supported looping GIFs with openai_imagegen.',
  load: async () => (await import('./openai-imagegen-skill.js')).openAiImagegenSkill()
};
const imageProviders = {
  CODEX: openAiImages,
  OPENAI_API: openAiImages,
  BYTED_ARK: {
    tool: bytedArkImageGenToolDefinition,
    skillName: 'ark-imagegen',
    description:
      'Generate or edit one image with ark_imagegen only when explicitly requested. Load before calling the image tool.',
    load: async () => (await import('./ark-imagegen-skill.js')).bytedArkImagegenSkill()
  }
} as const;

export function createImageGenerationExtensions(input: {
  readonly configuration?: ImageGenerationConfiguration | undefined;
  readonly homeDirectory: string;
  readonly displayDirectory?: string;
  readonly host: () => AgentHost;
}): LocalAgentExecutionExtensions {
  const imageGeneration = input.configuration;
  if (imageGeneration === undefined) return {};
  validateImageGenerationConfiguration({ imageGeneration });
  const displayDirectory = normalizeGeneratedImageDisplayDirectory(input.displayDirectory);
  if (!Object.hasOwn(imageProviders, imageGeneration.provider))
    throw new AgentError('MAR_AGENT_MODEL_CONFIG_INVALID', 'Unsupported image provider.');
  const { tool, skillName, description, load } =
    imageProviders[imageGeneration.provider as keyof typeof imageProviders];
  return {
    tools: [tool],
    skills: [
      {
        name: skillName,
        description,
        requiredTools: [tool.name],
        load
      }
    ],
    executeTool: async (call, context) => {
      if (call.name !== tool.name)
        throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', 'Image tool is unavailable.');
      context.signal.throwIfAborted();
      const directory = marAgentGeneratedImagesDirectory(input.homeDirectory, context.sessionId);
      if (directory === undefined || call.callId === undefined)
        throw new AgentError(
          'MAR_AGENT_TOOL_INPUT_INVALID',
          'Image execution identity is invalid.'
        );
      return executeImageGeneration(call.arguments, {
        configuration: { imageGeneration },
        sessionDirectory: dirname(directory),
        ...(displayDirectory === undefined ? {} : { displayDirectory }),
        callId: call.callId,
        signal: context.signal,
        recentImages: context.recentImages ?? [],
        readImage: async (path) => {
          const output = await input
            .host()
            .executeTool({ name: 'view_image', arguments: { path } }, context);
          const image = output.images?.length === 1 ? output.images[0] : undefined;
          if (image === undefined || image.dataBase64 === undefined)
            throw new AgentError(
              'MAR_AGENT_TOOL_OUTPUT_INVALID',
              'Referenced image result is invalid.'
            );
          const data = Buffer.from(image.dataBase64, 'base64');
          if (data.byteLength === 0)
            throw new AgentError(
              'MAR_AGENT_TOOL_OUTPUT_INVALID',
              'Referenced image result is invalid.'
            );
          return { mimeType: image.mimeType, data };
        }
      });
    }
  };
}
