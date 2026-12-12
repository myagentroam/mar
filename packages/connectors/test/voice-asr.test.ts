import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { connectorArchiveSchema } from '@myagentroam/protocol';
import { startSocks5Proxy, type CloseableServer } from './support/image-generation-servers.js';
import { getBuiltInConnectorPackage, listBuiltInConnectorPackages } from '../dist/index.js';

const servers: CloseableServer[] = [];
const proxyServers: CloseableServer[] = [];
const directory = await mkdtemp(join(tmpdir(), 'mar-voice-asr-bundle-'));
const descriptor = listBuiltInConnectorPackages().find(({ id }) => id === 'speech-tools')!;
const package_ = getBuiltInConnectorPackage(descriptor.id, descriptor.version);
if (package_ === undefined)
  throw new Error('Speech Tools ASR package artifact is missing; build connectors first.');
const archive = connectorArchiveSchema.parse(
  JSON.parse(Buffer.from(package_.archive).toString('utf8'))
);
const command = package_.manifest.scripts?.find((entry) => entry.name === 'mar-voice-asr');
const script = archive.files.find(({ path }) => path === command?.file);
if (script === undefined) throw new Error('Speech Tools ASR script artifact is missing.');
const bundlePath = join(directory, 'mar-voice-asr.mjs');
await writeFile(bundlePath, Buffer.from(script.content, 'base64'));
const { transcribe } = await import(pathToFileURL(bundlePath).href);

afterEach(async () => {
  for (const server of proxyServers.splice(0))
    await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const server of servers.splice(0))
    await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(directory, { recursive: true, force: true });
});

describe('Speech Tools ASR bundled script', () => {
  it('posts the expected transcription form through SOCKS5 and returns bounded text', async () => {
    let count = 0;
    let capturedHeaders: Record<string, string | string[] | undefined> = {};
    let capturedBody = Buffer.alloc(0);
    const server = createServer((request, response) => {
      count++;
      capturedHeaders = request.headers;
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        capturedBody = Buffer.concat(chunks);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ text: 'A safe transcript.' }));
      });
    });
    servers.push(server);
    await listen(server);
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test API unavailable');
    const proxy = await startSocks5Proxy({ targetPort: address.port });
    proxyServers.push(proxy.server);

    const text = await transcribe({
      audio: Buffer.from('fixture audio bytes'),
      filename: 'sample.wav',
      mimeType: 'audio/wav',
      apiKey: 'fixture-key',
      proxyUrl: proxy.url,
      signal: new AbortController().signal,
      endpoint: `http://127.0.0.1:${address.port}/v1/audio/transcriptions`
    });

    expect(text).toBe('A safe transcript.');
    expect(count).toBe(1);
    expect(capturedHeaders.authorization).toBe('Bearer fixture-key');
    expect(capturedHeaders['content-type']).toMatch(/^multipart\/form-data; boundary=/u);
    expect(capturedBody.toString('utf8')).toContain('name="model"\r\n\r\ngpt-transcribe');
    expect(capturedBody.toString('utf8')).toContain('filename="sample.wav"');
    expect(capturedBody.toString('utf8')).toContain('fixture audio bytes');
    expect(proxy.destinations).toEqual([{ host: '127.0.0.1', port: address.port }]);
  });

  it('does not retry a rejected request or surface upstream response content', async () => {
    let count = 0;
    const server = createServer((_request, response) => {
      count++;
      response.writeHead(429, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'secret upstream response' }));
    });
    servers.push(server);
    await listen(server);
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test API unavailable');
    await expect(
      transcribe({
        audio: Buffer.from('fixture audio bytes'),
        filename: 'sample.wav',
        mimeType: 'audio/wav',
        apiKey: 'fixture-key',
        signal: new AbortController().signal,
        endpoint: `http://127.0.0.1:${address.port}/v1/audio/transcriptions`
      })
    ).rejects.toMatchObject({ code: 'VOICE_ASR_REQUEST_FAILED' });
    expect(count).toBe(1);
  });

  it('cancels an in-progress bounded response body when the execution signal aborts', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{"text":"partial');
    });
    servers.push(server);
    await listen(server);
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test API unavailable');
    const controller = new AbortController();
    const pending = transcribe({
      audio: Buffer.from('fixture audio bytes'),
      filename: 'sample.wav',
      mimeType: 'audio/wav',
      apiKey: 'fixture-key',
      signal: controller.signal,
      endpoint: `http://127.0.0.1:${address.port}/v1/audio/transcriptions`
    });
    await once(server, 'request');
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'VOICE_ASR_REQUEST_FAILED' });
  });
});

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
}
