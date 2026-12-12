import { ConnectorError } from '../../src/imagegen/lib/connector-error.js';
import { activate } from '../../src/imagegen/index.js';
import type { ImageGenerationConfiguration } from '../../src/imagegen/lib/image-generation.js';
import type { AgentHost, LocalAgentExecutionExtensions } from '@myagentroam/agent/host';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { imageGenerationNetworkFor } from './image-generation-network.js';
import { activeSessionDirectory } from '../../../../mar-agent/test/support/jsonl-session-path.js';

const imagegenSkill = readFileSync(
  fileURLToPath(new URL('../../src/imagegen/skills/imagegen/SKILL.md', import.meta.url)),
  'utf8'
);

/** Adapts the retired Node fixture shape to the portable package entry; product code does not use this. */
export function createImageGenerationExtensions(input: {
  readonly configuration?: ImageGenerationConfiguration;
  readonly homeDirectory: string;
  readonly displayDirectory?: string;
  readonly host: () => AgentHost;
}): LocalAgentExecutionExtensions {
  const imageGeneration = input.configuration;
  if (imageGeneration === undefined) return {};
  const modelId = imageGeneration.imageModelId;
  const provider = imageGeneration.provider;
  const config =
    provider === 'CODEX'
      ? {
          provider: 'OPENAI',
          authType: 'CODEX_OAUTH',
          modelId,
          credentialId: imageGeneration.config.credentialId ?? 'test-credential'
        }
      : provider === 'BYTED_ARK'
        ? { provider: 'BYTED_ARK', modelId, url: imageGeneration.generateEndpoint }
        : { provider: 'OPENAI', authType: 'API_KEY', modelId };
  const credentialProvider = imageGeneration.credentialProvider;
  const get = async (name: string) => {
    if (name === 'codex' && provider === 'CODEX' && credentialProvider !== undefined)
      return { type: 'CODEX_OAUTH' as const, value: credentialProvider };
    if (name === 'apiKey' && provider !== 'CODEX') {
      if (imageGeneration.apiKey !== undefined)
        return { type: 'API_KEY' as const, value: imageGeneration.apiKey };
      if (credentialProvider !== undefined) {
        const credential = await credentialProvider.acquire('REQUEST');
        return { type: 'API_KEY' as const, value: credential.bearer.reveal() };
      }
    }
    if (name === 'proxy' && provider !== 'CODEX') {
      if (imageGeneration.socks5Url !== undefined)
        return { type: 'SOCKS5_URL' as const, value: imageGeneration.socks5Url };
      if (credentialProvider !== undefined) {
        const credential = await credentialProvider.acquire('REQUEST');
        if (credential.socks5Url !== undefined)
          return { type: 'SOCKS5_URL' as const, value: credential.socks5Url.reveal() };
      }
    }
    throw new ConnectorError('CONNECTOR_CREDENTIAL_UNAVAILABLE', 'Fixture credential unavailable.');
  };

  const activateForSession = (sessionDirectory: string) =>
    activate({
      config,
      credentials: { get },
      host: {
        image: {
          sessionDirectory,
          ...(input.displayDirectory === undefined
            ? {}
            : { displayDirectory: input.displayDirectory }),
          async readImage(path, execution) {
            const output = await input
              .host()
              .executeTool({ name: 'view_image', arguments: { path } }, execution);
            const image = output.images?.length === 1 ? output.images[0] : undefined;
            if (image?.dataBase64 === undefined)
              throw new ConnectorError(
                'MAR_AGENT_TOOL_OUTPUT_INVALID',
                'Referenced image result is invalid.'
              );
            const data = Buffer.from(image.dataBase64, 'base64');
            if (data.byteLength === 0)
              throw new ConnectorError(
                'MAR_AGENT_TOOL_OUTPUT_INVALID',
                'Referenced image result is invalid.'
              );
            return { mimeType: image.mimeType, data };
          }
        },
        network: imageGenerationNetworkFor(imageGeneration)
      }
    });
  const extensions = activateForSession(input.homeDirectory);
  return {
    ...extensions,
    async executeTool(call, execution) {
      const sessionDirectory =
        typeof execution.sessionId === 'string'
          ? await activeSessionDirectory(input.homeDirectory, execution.sessionId)
          : input.homeDirectory;
      const sessionExtensions = activateForSession(sessionDirectory);
      if (sessionExtensions.executeTool === undefined)
        throw new ConnectorError('MAR_AGENT_TOOL_INPUT_INVALID', 'Image tool is unavailable.');
      return sessionExtensions.executeTool(call, execution);
    },
    skills: [
      {
        name: 'imagegen',
        description:
          'Guidance for generating or editing one still PNG with the current image tool.',
        requiredTools: extensions.tools?.map(({ name }) => name) ?? [],
        async load() {
          return imagegenSkill;
        }
      }
    ]
  };
}
