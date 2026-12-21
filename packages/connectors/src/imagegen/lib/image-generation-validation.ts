import { ConnectorError as AgentError } from './connector-error.js';

export function validateImageGenerationConfiguration(configuration: {
  readonly imageGeneration?: {
    readonly provider: string;
    readonly config: Readonly<Record<string, string>>;
    readonly generateEndpoint: string;
    readonly editEndpoint: string;
    readonly imageModelId: string;
    readonly httpVersion: string;
    readonly credentialProvider?: unknown;
    readonly apiKey?: string;
  };
}): void {
  const imageGeneration = configuration.imageGeneration;
  if (imageGeneration === undefined) return;
  let generateEndpoint: URL;
  let editEndpoint: URL;
  try {
    generateEndpoint = new URL(imageGeneration.generateEndpoint);
    editEndpoint = new URL(imageGeneration.editEndpoint);
  } catch {
    return invalidImageGenerationConfiguration();
  }
  if (
    (imageGeneration.provider !== undefined &&
      (imageGeneration.provider.trim().length === 0 || imageGeneration.provider.length > 64)) ||
    (imageGeneration.credentialProvider === undefined &&
      (typeof imageGeneration.apiKey !== 'string' || imageGeneration.apiKey.length === 0)) ||
    imageGeneration.imageModelId.trim().length === 0 ||
    imageGeneration.imageModelId.length > 256 ||
    (imageGeneration.httpVersion !== '1.1' && imageGeneration.httpVersion !== '2') ||
    generateEndpoint.origin !== editEndpoint.origin ||
    !isAllowedImageGenerationEndpoint(generateEndpoint) ||
    !isAllowedImageGenerationEndpoint(editEndpoint)
  )
    invalidImageGenerationConfiguration();
}

function isAllowedImageGenerationEndpoint(endpoint: URL): boolean {
  const loopback =
    endpoint.hostname === '127.0.0.1' ||
    endpoint.hostname === 'localhost' ||
    endpoint.hostname === '::1';
  return (
    endpoint.username.length === 0 &&
    endpoint.password.length === 0 &&
    endpoint.search.length === 0 &&
    endpoint.hash.length === 0 &&
    (endpoint.protocol === 'https:' || (endpoint.protocol === 'http:' && loopback))
  );
}

function invalidImageGenerationConfiguration(): never {
  throw new AgentError(
    'MAR_AGENT_MODEL_CONFIG_INVALID',
    'Model image generation configuration is invalid.'
  );
}
