import { randomUUID } from 'node:crypto';
import { imageGenerationTool, type ImageGenerationInput } from './image-generation-tool.js';
import { ConnectorError as AgentError } from './connector-error.js';

const OPENAI_MAX_REFERENCE_URL_LENGTH = 20_971_520;

type ImageProviderAdapter = ReturnType<typeof imageGenerationTool> & {
  readonly createRequestHeaders?: () => Record<string, string>;
  readonly refreshOnUnauthorized?: true;
  readonly omitUpstreamErrorBody?: true;
  readonly referenceUrlLimit?: number;
  readonly buildBody: (input: ProviderRequest) => Record<string, unknown>;
};

interface ProviderRequest {
  readonly modelId: string;
  readonly request: ImageGenerationInput;
  readonly imageUrls: readonly string[];
}

const openAiTool = imageGenerationTool({
  name: 'openai_imagegen',
  promptLimit: 32_000,
  controls: ['transparent_background']
});
const arkTool = imageGenerationTool({
  name: 'ark_imagegen',
  promptLimit: 32_768,
  controls: [],
  outputNote: 'Output is one 2K PNG without a watermark; group generation is unavailable.'
});

// Adapters select MAR controls and translate normalized input. They do not own network or artifacts.
const providers: Readonly<Record<string, ImageProviderAdapter>> = {
  CODEX: {
    ...openAiTool,
    createRequestHeaders: () => ({ 'x-codex-image-turn-id': randomUUID() }),
    refreshOnUnauthorized: true,
    buildBody: (input) => ({
      ...openAiBody(input),
      background: input.request.transparentBackground ? 'transparent' : 'opaque'
    })
  },
  OPENAI_API: {
    ...openAiTool,
    omitUpstreamErrorBody: true,
    referenceUrlLimit: OPENAI_MAX_REFERENCE_URL_LENGTH,
    buildBody: (input) => ({
      ...openAiBody(input),
      // Preserve the official API default only when the caller made no background choice.
      ...(input.request.transparentBackground === undefined
        ? {}
        : { background: input.request.transparentBackground ? 'transparent' : 'opaque' }),
      output_format: 'png'
    })
  },
  BYTED_ARK: {
    ...arkTool,
    buildBody: ({ modelId, request, imageUrls }) => ({
      model: modelId,
      prompt: request.prompt,
      ...(imageUrls.length === 0
        ? {}
        : { image: imageUrls.length === 1 ? imageUrls[0] : imageUrls }),
      size: '2K',
      output_format: 'png',
      response_format: 'b64_json',
      watermark: false,
      stream: false,
      sequential_image_generation: 'disabled'
    })
  }
};

export function imageProviderAdapter(provider: string): ImageProviderAdapter {
  const adapter = Object.hasOwn(providers, provider) ? providers[provider] : undefined;
  if (adapter === undefined)
    throw new AgentError('MAR_AGENT_MODEL_CONFIG_INVALID', 'Unsupported image provider.');
  return adapter;
}

function openAiBody({ modelId, request, imageUrls }: ProviderRequest) {
  return {
    ...(imageUrls.length === 0 ? {} : { images: imageUrls.map((image_url) => ({ image_url })) }),
    prompt: request.prompt,
    model: modelId,
    quality: 'auto',
    size: 'auto'
  };
}
