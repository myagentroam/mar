import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { openConnectorContext } from '../src/speech-tools/lib/connector-client.mjs';

const servers: Server[] = [];
const environment = new Map<string, string | undefined>();

afterEach(async () => {
  for (const server of servers.splice(0))
    await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const name of [
    'NODE_CONNECTOR_ENDPOINT',
    'NODE_CONNECTOR_MAR_VOICE_ASR_HANDLE',
    'NODE_CONNECTOR_OTHER_HANDLE'
  ]) {
    const value = environment.get(name);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  environment.clear();
});

describe('connector script credential client', () => {
  it('uses the packaged script handle and shares only returned non-secret config', async () => {
    const requests: { path: string; authorization: string | undefined }[] = [];
    await configureEndpoint((request) => {
      requests.push(request);
      return request.path === '/config'
        ? {
            status: 200,
            contentType: 'application/json',
            body: { asrModelId: 'gpt-transcribe', hasSocks5Url: true }
          }
        : { status: 200, contentType: 'text/plain', body: 'socks5://localhost:1080' };
    });
    process.env.NODE_CONNECTOR_MAR_VOICE_ASR_HANDLE = 'opaque-handle';

    const context = await openConnectorContext('mar-voice-asr');
    const proxy = await context.credentials.get('proxy');

    expect(context.config).toEqual({ asrModelId: 'gpt-transcribe', hasSocks5Url: true });
    expect(proxy).toEqual({ type: 'SOCKS5_URL', value: 'socks5://localhost:1080' });
    expect(requests).toHaveLength(2);
    expect(requests.every((request) => request.authorization === 'Bearer opaque-handle')).toBe(
      true
    );
    expect(requests.map((request) => request.path)).toEqual(['/config', '/credentials/proxy']);
  });

  it('uses only the handle named for the packaged script', async () => {
    const requests: string[] = [];
    await configureEndpoint((request) => {
      requests.push(request.authorization ?? '');
      return { status: 200, contentType: 'application/json', body: { ready: true } };
    });
    process.env.NODE_CONNECTOR_MAR_VOICE_ASR_HANDLE = 'asr-handle';
    process.env.NODE_CONNECTOR_OTHER_HANDLE = 'wrong-handle';
    expect((await openConnectorContext('mar-voice-asr')).config).toEqual({ ready: true });
    expect(requests).toEqual(['Bearer asr-handle']);
  });

  it('preserves only the stable credential-unavailable error code', async () => {
    await configureEndpoint((request) =>
      request.path === '/config'
        ? { status: 200, contentType: 'application/json', body: {} }
        : { status: 404, contentType: 'text/plain', body: '' }
    );
    process.env.NODE_CONNECTOR_MAR_VOICE_ASR_HANDLE = 'opaque-handle';
    const context = await openConnectorContext('mar-voice-asr');
    await expect(context.credentials.get('asrApiKey')).rejects.toMatchObject({
      code: 'CONNECTOR_CREDENTIAL_UNAVAILABLE'
    });
  });

  it('settles the request when the host closes the HTTP connection before replying', async () => {
    await configureEndpoint(() => undefined, true);
    process.env.NODE_CONNECTOR_MAR_VOICE_ASR_HANDLE = 'opaque-handle';
    await expect(openConnectorContext('mar-voice-asr')).rejects.toMatchObject({
      code: 'CONNECTOR_CONTEXT_UNAVAILABLE'
    });
  });
});

async function configureEndpoint(
  respond: (request: {
    path: string;
    authorization: string | undefined;
  }) => { status: number; contentType: string; body: unknown } | undefined,
  closeWithoutReply = false
) {
  for (const name of [
    'NODE_CONNECTOR_ENDPOINT',
    'NODE_CONNECTOR_MAR_VOICE_ASR_HANDLE',
    'NODE_CONNECTOR_OTHER_HANDLE'
  ])
    environment.set(name, process.env[name]);
  const server = createServer((request, response) => {
    const result = respond({
      path: request.url ?? '',
      authorization: request.headers.authorization
    });
    if (closeWithoutReply || result === undefined) {
      request.socket.destroy();
      return;
    }
    response.writeHead(result.status, { 'content-type': result.contentType });
    response.end(
      result.contentType === 'application/json' ? JSON.stringify(result.body) : result.body
    );
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  process.env.NODE_CONNECTOR_ENDPOINT = `http://127.0.0.1:${address.port}`;
}
