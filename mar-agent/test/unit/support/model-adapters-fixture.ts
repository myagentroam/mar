import { createServer } from 'node:http';
import { afterEach, vi } from 'vitest';
import { SecretValue, type AgentModelConfiguration } from '../../../src/index.js';
import { type ModelEvent } from '../../../src/model/contracts.js';

export const servers: Array<ReturnType<typeof createServer>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve())))
  );
});

export async function sseServer(
  events: unknown[],
  inspect: (body: unknown, headers: Record<string, string | string[] | undefined>) => void
) {
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      try {
        inspect(JSON.parse(body), request.headers);
      } catch (error) {
        response.writeHead(500, { 'content-type': 'text/plain' });
        response.end(error instanceof Error ? error.message : String(error));
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const encoded = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
      for (let index = 0; index < encoded.length; index += 7)
        response.write(encoded.slice(index, index + 7));
      response.end();
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('server address unavailable');
  return `http://127.0.0.1:${address.port}`;
}

export function configuration(
  protocol: AgentModelConfiguration['protocol'],
  baseUrl: string
): AgentModelConfiguration {
  return {
    id: 'coding',
    name: 'Coding',
    protocol,
    baseUrl,
    apiKey: new SecretValue('test-key'),
    modelId: 'coding',
    contextWindowTokens: 200_000,
    maxOutputTokens: 4096,
    inputCapabilities: ['TEXT'],
    outputCapabilities: ['TEXT'],
    reasoningEfforts: [],
    hostedWebSearch: true,
    responsesPreviousResponseId: false,
    enabled: true
  };
}

export async function collect(source: AsyncIterable<ModelEvent>) {
  const result: ModelEvent[] = [];
  for await (const event of source) result.push(event);
  return result;
}
