import { createServer } from 'node:http';
import { rm } from 'node:fs/promises';
import { afterEach } from 'vitest';
import { SecretValue, type AgentModelConfiguration } from '../../../src/index.js';
import { type ModelEvent } from '../../../src/model/contracts.js';
import { type CloseableServer } from './responses-transport-servers.js';

export const servers: CloseableServer[] = [];

export const homes: string[] = [];
const originalTlsRejection = process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
afterEach(async () => {
  if (originalTlsRejection === undefined) delete process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
  else process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = originalTlsRejection;
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve()))
          )
      )
  );
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

export function responseEvents(answer = 'Completed') {
  return [
    {
      type: 'response.created',
      response: { id: 'response-1' }
    },
    {
      type: 'response.output_text.done',
      item_id: 'message-1',
      phase: 'final_answer',
      text: answer
    },
    {
      type: 'response.completed',
      response: {
        usage: {
          input_tokens: 10,
          output_tokens: 2,
          input_tokens_details: {}
        }
      }
    }
  ];
}

export async function startServer(
  handler: Parameters<typeof createServer>[0]
): Promise<{ baseUrl: string }> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('server unavailable');
  return { baseUrl: `http://127.0.0.1:${address.port}` };
}

export function dynamicConfiguration(
  baseUrl: string,
  provider: {
    acquire(reason: 'REQUEST' | 'UNAUTHORIZED' | 'RECONNECT'): Promise<{
      readonly revision: number;
      readonly expiresAt: number;
      readonly bearer: SecretValue;
      readonly headers: Readonly<Record<string, SecretValue | string>>;
      readonly socks5Url?: SecretValue;
    }>;
    invalidate(revision: number): void;
    close(): Promise<void>;
  },
  responsesTransport: AgentModelConfiguration['responsesTransport'] = {
    transport: 'HTTP',
    httpVersion: '1.1'
  }
): AgentModelConfiguration {
  return {
    id: 'codex',
    name: 'Codex',
    protocol: 'OPENAI_RESPONSES',
    baseUrl,
    credentialProvider: provider,
    modelId: 'gpt-codex',
    contextWindowTokens: 200_000,
    maxOutputTokens: 4096,
    inputCapabilities: ['TEXT'],
    outputCapabilities: ['TEXT'],
    reasoningEfforts: ['high'],
    hostedWebSearch: false,
    responsesTransport,
    responsesPreviousResponseId: true,
    enabled: true
  } as unknown as AgentModelConfiguration;
}

export async function collect(source: AsyncIterable<ModelEvent>) {
  const events: ModelEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
}
