import {
  acquireCredential,
  appendCredentialHeaders,
  requestHttp
} from '@myagentroam/agent/host/network';

export const imageGenerationNetwork = {
  acquireCredential,
  appendCredentialHeaders,
  requestHttp
};

/** Redirects only the package-owned provider URLs into the migrated local fake Server. */
export function imageGenerationNetworkFor(configuration: {
  readonly generateEndpoint: string;
  readonly editEndpoint: string;
}) {
  const routes = new Map([
    ['https://api.openai.com/v1/images/generations', configuration.generateEndpoint],
    ['https://api.openai.com/v1/images/edits', configuration.editEndpoint],
    ['https://chatgpt.com/backend-api/codex/images/generations', configuration.generateEndpoint],
    ['https://chatgpt.com/backend-api/codex/images/edits', configuration.editEndpoint]
  ]);
  return {
    ...imageGenerationNetwork,
    requestHttp: (
      url: string,
      init: Parameters<typeof requestHttp>[1],
      signal: AbortSignal,
      timeout: number
    ) => requestHttp(routes.get(url) ?? url, init, signal, timeout)
  };
}
