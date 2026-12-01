import { dirname } from 'node:path';
import { AgentError } from '@myagentroam/agent';
import type { LocalAgentExecutionExtensions, AgentHost } from '@myagentroam/agent/host';
import { executeImageGeneration, type ImageGenerationConfiguration } from './image-generation.js';
import { imageProviderAdapter } from './image-generation-providers.js';
import { IMAGEGEN_SKILL_NAME } from './image-generation-tool.js';
import { marAgentGeneratedImagesDirectory } from './generated-images.js';
import {
  normalizeGeneratedImageDisplayDirectory,
  validateImageGenerationConfiguration
} from './image-generation-validation.js';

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
  const { tool } = imageProviderAdapter(imageGeneration.provider);
  return {
    tools: [tool],
    skills: [
      {
        name: IMAGEGEN_SKILL_NAME,
        description:
          'Guidance for generating or editing one still PNG with the current image tool.',
        requiredTools: [tool.name],
        load: async () => (await import('./imagegen-skill.js')).imagegenSkill()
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
