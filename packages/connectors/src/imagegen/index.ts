import type {
  LocalAgentExecutionExtensions,
  ToolCall,
  ToolExecutionContext
} from '@myagentroam/agent/host';
import type { ModelCredentialProvider } from '@myagentroam/agent';
import { executeImageGeneration } from './lib/image-generation.js';
import { imageProviderAdapter } from './lib/image-generation-providers.js';
import { ConnectorError } from './lib/connector-error.js';
import { validateImageGenerationConfiguration } from './lib/image-generation-validation.js';

interface ConnectorRuntimeContext {
  readonly config: Readonly<Record<string, string | boolean>>;
  readonly credentials: {
    get(name: string): Promise<{
      readonly type: 'API_KEY' | 'SOCKS5_URL' | 'CODEX_OAUTH';
      readonly value: string | ModelCredentialProvider;
    }>;
  };
  readonly host: {
    readonly network: {
      requestHttp: typeof import('@myagentroam/agent/host/network').requestHttp;
      acquireCredential: typeof import('@myagentroam/agent/host/network').acquireCredential;
      appendCredentialHeaders: typeof import('@myagentroam/agent/host/network').appendCredentialHeaders;
    };
    readonly image: {
      readonly sessionDirectory: string;
      readonly displayDirectory?: string;
      readImage(
        path: string,
        execution: ToolExecutionContext
      ): Promise<{ readonly mimeType: string; readonly data: Buffer }>;
    };
  };
}

/** Default entry activated by the trusted Node Loader for one prepared ImageGen instance. */
export function activate(context: ConnectorRuntimeContext): LocalAgentExecutionExtensions {
  const providerName = context.config.provider;
  const authType = context.config.authType;
  const modelId = context.config.modelId;
  if (typeof providerName !== 'string' || typeof modelId !== 'string' || modelId.length === 0)
    throw new ConnectorError(
      'MAR_AGENT_MODEL_CONFIG_INVALID',
      'ImageGen configuration is invalid.'
    );

  let provider: string;
  let generateEndpoint: string;
  let editEndpoint: string;

  if (providerName === 'OPENAI' && authType === 'API_KEY') {
    provider = 'OPENAI_API';
    generateEndpoint = 'https://api.openai.com/v1/images/generations';
    editEndpoint = 'https://api.openai.com/v1/images/edits';
  } else if (providerName === 'OPENAI' && authType === 'CODEX_OAUTH') {
    provider = 'CODEX';
    generateEndpoint = 'https://chatgpt.com/backend-api/codex/images/generations';
    editEndpoint = 'https://chatgpt.com/backend-api/codex/images/edits';
  } else if (providerName === 'BYTED_ARK' && typeof context.config.url === 'string') {
    provider = 'BYTED_ARK';
    generateEndpoint = context.config.url;
    editEndpoint = context.config.url;
  } else {
    throw new ConnectorError(
      'MAR_AGENT_MODEL_CONFIG_INVALID',
      'ImageGen configuration branch is invalid.'
    );
  }

  const adapter = imageProviderAdapter(provider);

  return {
    tools: [adapter.tool],
    executeTool: async (call: ToolCall, execution: ToolExecutionContext) => {
      if (call.name !== adapter.tool.name)
        throw new ConnectorError('MAR_AGENT_TOOL_INPUT_INVALID', 'Image tool is unavailable.');
      execution.signal.throwIfAborted();
      if (call.callId === undefined)
        throw new ConnectorError(
          'MAR_AGENT_TOOL_INPUT_INVALID',
          'Image execution identity is invalid.'
        );
      let apiKey: string | undefined;
      let credentialProvider: ModelCredentialProvider | undefined;
      let socks5Url: string | undefined;
      if (provider === 'CODEX') {
        const credential = await context.credentials.get('codex');
        if (credential.type !== 'CODEX_OAUTH' || typeof credential.value === 'string')
          throw new ConnectorError(
            'CONNECTOR_CREDENTIAL_UNAVAILABLE',
            'ImageGen Codex credential is unavailable.'
          );
        credentialProvider = credential.value;
      } else {
        const credential = await context.credentials.get('apiKey');
        if (credential.type !== 'API_KEY' || typeof credential.value !== 'string')
          throw new ConnectorError(
            'CONNECTOR_CREDENTIAL_UNAVAILABLE',
            'ImageGen API key is unavailable.'
          );
        apiKey = credential.value;
        if (context.config.hasSocks5Url === true) {
          const proxy = await context.credentials.get('proxy');
          if (proxy.type !== 'SOCKS5_URL' || typeof proxy.value !== 'string')
            throw new ConnectorError(
              'CONNECTOR_CREDENTIAL_UNAVAILABLE',
              'ImageGen proxy is unavailable.'
            );
          socks5Url = proxy.value;
        }
      }
      const imageGeneration = {
        provider,
        config: Object.freeze({ modelId }),
        generateEndpoint,
        editEndpoint,
        imageModelId: modelId,
        httpVersion: '1.1' as const,
        ...(apiKey === undefined ? {} : { apiKey }),
        ...(credentialProvider === undefined ? {} : { credentialProvider }),
        ...(socks5Url === undefined ? {} : { socks5Url })
      };
      validateImageGenerationConfiguration({ imageGeneration });
      return await executeImageGeneration(call.arguments, {
        configuration: { imageGeneration },
        sessionDirectory: context.host.image.sessionDirectory,
        ...(context.host.image.displayDirectory === undefined
          ? {}
          : { displayDirectory: context.host.image.displayDirectory }),
        callId: call.callId,
        signal: execution.signal,
        recentImages: execution.recentImages ?? [],
        readImage: (path) => context.host.image.readImage(path, execution),
        toolContext: execution,
        network: context.host.network
      });
    }
  };
}

export { activate as default };
