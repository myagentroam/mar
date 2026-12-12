import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { connectorArchiveSchema } from '@myagentroam/protocol';
import { startSocks5Proxy, type CloseableServer } from './support/image-generation-servers.js';
import { getBuiltInConnectorPackage, listBuiltInConnectorPackages } from '../dist/index.js';

const servers: CloseableServer[] = [];
const sockets: WebSocketServer[] = [];
const bundleDirectory = await mkdtemp(join(tmpdir(), 'mar-voice-tts-bundle-'));
const descriptor = listBuiltInConnectorPackages().find(({ id }) => id === 'speech-tools')!;
const package_ = getBuiltInConnectorPackage(descriptor.id, descriptor.version);
if (package_ === undefined)
  throw new Error('Speech Tools TTS package artifact is missing; build connectors first.');
const archive = connectorArchiveSchema.parse(
  JSON.parse(Buffer.from(package_.archive).toString('utf8'))
);
const command = package_.manifest.scripts?.find((entry) => entry.name === 'mar-voice-tts');
const script = archive.files.find(({ path }) => path === command?.file);
if (script === undefined) throw new Error('Speech Tools TTS script artifact is missing.');
const bundlePath = join(bundleDirectory, 'mar-voice-tts.mjs');
await writeFile(bundlePath, Buffer.from(script.content, 'base64'));
const { makeWav, synthesize, parseArguments, selectVoice } = await import(
  pathToFileURL(bundlePath).href
);
afterEach(async () => {
  for (const socket of sockets.splice(0))
    await new Promise<void>((resolve) => socket.close(() => resolve()));
  for (const server of servers.splice(0))
    await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterAll(() => rm(bundleDirectory, { recursive: true, force: true }));

describe('Speech Tools TTS bundled Realtime script', () => {
  it('uses the instance default unless a supported voice is requested for this recording', () => {
    const args = ['--input', 'in.txt', '--output', 'out.wav'];
    expect(selectVoice('coral', parseArguments(args).voice)).toBe('coral');
    for (const voice of ['cedar', 'marin']) {
      expect(selectVoice('coral', parseArguments([...args, '--voice', voice]).voice)).toBe(voice);
    }
    expect(() => parseArguments([...args, '--voice', 'missing'])).toThrow(
      'VOICE_TTS_ARGUMENT_INVALID'
    );
    expect(() => parseArguments([...args, '--voice', 'ash', '--voice', 'echo'])).toThrow(
      'VOICE_TTS_ARGUMENT_INVALID'
    );
    expect(() => parseArguments(['--list-voices', ...args])).toThrow('VOICE_TTS_ARGUMENT_INVALID');
    expect(() => selectVoice('missing')).toThrow('VOICE_TTS_CONFIG_INVALID');
  });

  it('lists the saved default and all manifest voices without requesting credentials', async () => {
    const paths: string[] = [];
    const endpoint = createServer((request, response) => {
      paths.push(request.url ?? '');
      response.writeHead(request.url === '/config' ? 200 : 403, {
        'content-type': 'application/json'
      });
      response.end(JSON.stringify({ voice: 'sage', hasSocks5Url: true }));
    });
    servers.push(endpoint);
    endpoint.listen(0, '127.0.0.1');
    await once(endpoint, 'listening');
    const address = endpoint.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture port');
    const { stdout } = await promisify(execFile)(process.execPath, [bundlePath, '--list-voices'], {
      env: {
        NODE_CONNECTOR_ENDPOINT: `http://127.0.0.1:${address.port}`,
        NODE_CONNECTOR_MAR_VOICE_TTS_HANDLE: 'test-handle'
      }
    });
    expect(paths).toEqual(['/config']);
    expect(JSON.parse(stdout)).toEqual({
      defaultVoice: 'sage',
      voices: package_!.manifest.configSchema?.properties?.voice?.enum
    });
  });

  it('synthesizes one response and writes a valid PCM WAV header', async () => {
    let responseCreates = 0;
    const websocket = await startWebSocketServer((event, client) => {
      if (event.type === 'session.update') {
        const session = event.session as {
          instructions: string;
          audio: { output: { voice: string } };
        };
        expect(session.instructions).toContain('Read the provided text aloud exactly once');
        expect(session.audio.output.voice).toBe('coral');
        client.send(JSON.stringify({ type: 'session.updated' }));
        client.send(JSON.stringify({ type: 'session.updated' }));
      } else if (event.type === 'response.create') {
        responseCreates++;
        client.send(JSON.stringify({ type: 'response.created', response: { id: 'response-1' } }));
        client.send(
          JSON.stringify({
            type: 'response.output_audio.delta',
            response_id: 'response-1',
            delta: Buffer.from([1, 2, 3, 4]).toString('base64')
          })
        );
        client.send(
          JSON.stringify({
            type: 'response.done',
            response: { id: 'response-1', status: 'completed' }
          })
        );
      }
    });
    const pcm = await synthesize({
      apiKey: 'fixture-key',
      voice: 'coral',
      text: 'Hello world',
      signal: new AbortController().signal,
      endpoint: websocket.url
    });
    const wav = makeWav(pcm);
    expect(responseCreates).toBe(1);
    expect(pcm).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE');
    expect(wav.readUInt32LE(24)).toBe(24_000);
    expect(wav.readUInt32LE(40)).toBe(4);
  });

  it('rejects service errors and mismatched response identities', async () => {
    const rejected = await startWebSocketServer((event, client) => {
      if (event.type === 'session.update') client.send(JSON.stringify({ type: 'session.updated' }));
      if (event.type === 'response.create')
        client.send(
          JSON.stringify({ type: 'error', error: { message: 'secret upstream details' } })
        );
    });
    await expect(
      synthesize({
        apiKey: 'fixture-key',
        voice: 'alloy',
        text: 'Hello',
        signal: new AbortController().signal,
        endpoint: rejected.url
      })
    ).rejects.toMatchObject({ code: 'VOICE_TTS_REQUEST_FAILED' });

    const mismatched = await startWebSocketServer((event, client) => {
      if (event.type === 'session.update') client.send(JSON.stringify({ type: 'session.updated' }));
      if (event.type === 'response.create') {
        client.send(JSON.stringify({ type: 'response.created', response: { id: 'response-1' } }));
        client.send(
          JSON.stringify({
            type: 'response.output_audio.delta',
            response_id: 'different-response',
            delta: Buffer.from([1, 2]).toString('base64')
          })
        );
      }
    });
    await expect(
      synthesize({
        apiKey: 'fixture-key',
        voice: 'alloy',
        text: 'Hello',
        signal: new AbortController().signal,
        endpoint: mismatched.url
      })
    ).rejects.toMatchObject({ code: 'VOICE_TTS_RESPONSE_INVALID' });
  });

  it('settles cancellation before a WebSocket opens without an unhandled close error', async () => {
    const websocket = await startWebSocketServer(() => undefined);
    const controller = new AbortController();
    const pending = synthesize({
      apiKey: 'fixture-key',
      voice: 'coral',
      text: 'Hello',
      signal: controller.signal,
      endpoint: websocket.url
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'VOICE_TTS_TIMEOUT' });
  });

  it('finishes after response.done even when the peer never acknowledges close', async () => {
    const closed = Promise.withResolvers<void>();
    const ws = await startWebSocketServer((event, client) => {
      if (event.type === 'session.update') client.send(JSON.stringify({ type: 'session.updated' }));
      if (event.type !== 'response.create') return;
      client.once('close', () => closed.resolve());
      client.close = () => {};
      for (const message of [
        { type: 'response.created', response: { id: 'r' } },
        { type: 'response.output_audio.delta', response_id: 'r', delta: 'AQI=' },
        { type: 'response.done', response: { id: 'r', status: 'completed' } }
      ])
        client.send(JSON.stringify(message));
    });
    try {
      const pcm = await synthesize({
        apiKey: 'fixture-key',
        voice: 'alloy',
        text: 'Hello',
        signal: new AbortController().signal,
        endpoint: ws.url
      });
      expect(pcm).toEqual(Buffer.from([1, 2]));
      await closed.promise;
    } finally {
      for (const client of ws.socket.clients) client.terminate();
    }
  }, 4000);

  it('connects through a SOCKS5 proxy to the fixed WebSocket host without provider access', async () => {
    const websocket = await startWebSocketServer((event, client) => {
      if (event.type === 'session.update') client.send(JSON.stringify({ type: 'session.updated' }));
      if (event.type === 'response.create') {
        client.send(JSON.stringify({ type: 'response.created', response: { id: 'via-proxy' } }));
        client.send(
          JSON.stringify({
            type: 'response.output_audio.delta',
            response_id: 'via-proxy',
            delta: Buffer.from([7, 8]).toString('base64')
          })
        );
        client.send(
          JSON.stringify({
            type: 'response.done',
            response: { id: 'via-proxy', status: 'completed' }
          })
        );
      }
    });
    const proxy = await startSocks5Proxy({ targetPort: websocket.port });
    servers.push(proxy.server);
    const audio = await synthesize({
      apiKey: 'fixture-key',
      proxyUrl: proxy.url,
      voice: 'alloy',
      text: 'Through proxy',
      signal: new AbortController().signal,
      endpoint: websocket.url
    });
    expect(audio).toEqual(Buffer.from([7, 8]));
    expect(proxy.destinations).toEqual([{ host: '127.0.0.1', port: websocket.port }]);
  });
});

async function startWebSocketServer(
  onEvent: (event: Record<string, unknown>, client: WebSocket) => void
) {
  const httpServer = createServer();
  const websocket = new WebSocketServer({ server: httpServer });
  sockets.push(websocket);
  websocket.on('connection', (client, request) => {
    expect(request.headers.authorization).toBe('Bearer fixture-key');
    expect(request.headers['openai-beta']).toBeUndefined();
    client.on('message', (data) =>
      onEvent(JSON.parse(data.toString()) as Record<string, unknown>, client)
    );
  });
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const address = httpServer.address();
  if (address === null || typeof address === 'string') throw new Error('test server unavailable');
  const server = httpServer as CloseableServer;
  servers.push(server);
  return { url: `ws://127.0.0.1:${address.port}/realtime`, port: address.port, socket: websocket };
}
