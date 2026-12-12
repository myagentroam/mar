import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';
import { startSocks5Proxy } from './image-generation-servers.js';

/** Local TLS endpoints for the unmodified ASR/TTS commands. No external dial is allowed. */
export async function startVoiceUpstream(directory: string) {
  const key = join(directory, 'voice.key');
  const cert = join(directory, 'voice.crt');
  await promisify(execFile)('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=api.openai.com',
    '-addext',
    'subjectAltName=DNS:api.openai.com',
    '-keyout',
    key,
    '-out',
    cert
  ]);
  await writeFile(
    join(directory, 'loopback.cjs'),
    `const net=require('node:net');
    const connect=net.Socket.prototype.connect;
    net.Socket.prototype.connect=function(...args) {
      const opts=Array.isArray(args[0]) ? args[0][0] : net._normalizeArgs(args)[0];
      if (!['localhost','127.0.0.1','::1'].includes(opts.host ?? opts.hostname)) throw Error('NONLOCAL_TEST_CONNECTION');
      return connect.apply(this,args);
    };`
  );
  const calls: string[] = [];
  const server = createServer(
    { key: await readFile(key), cert: await readFile(cert), ALPNProtocols: ['http/1.1'] },
    async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      if (
        req.url !== '/v1/audio/transcriptions' ||
        req.headers.authorization !== 'Bearer test-asr' ||
        !body.includes('gpt-transcribe') ||
        !body.includes('audio-fixture')
      ) {
        res.writeHead(400).end();
        return;
      }
      calls.push('asr');
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ text: 'Hello fixture' }));
    }
  );
  const wss = new WebSocketServer({ server });
  wss.on('connection', (socket, request) => {
    if (
      request.url !== '/v1/realtime?model=gpt-realtime-2.1-mini' ||
      request.headers.authorization !== 'Bearer test-tts'
    ) {
      socket.close();
      return;
    }
    let received = false;
    let voice: string | undefined;
    socket.on('message', (raw) => {
      const event = JSON.parse(raw.toString());
      if (event.type === 'session.update') {
        voice = event.session.audio.output.voice;
        socket.send(JSON.stringify({ type: 'session.updated' }));
      }
      if (event.type === 'conversation.item.create')
        received = event.item.content[0].text === 'Hello fixture';
      if (event.type === 'response.create') {
        if (!received) {
          socket.close();
          return;
        }
        calls.push(`tts:${voice}`);
        for (const part of [
          { type: 'response.created', response: { id: 'r' } },
          { type: 'response.output_audio.delta', response_id: 'r', delta: 'AQI=' },
          { type: 'response.output_audio.delta', response_id: 'r', delta: 'AwQ=' },
          { type: 'response.done', response: { id: 'r', status: 'completed' } }
        ])
          socket.send(JSON.stringify(part));
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('TEST_TLS_ADDRESS_INVALID');
  const proxy = await startSocks5Proxy({
    targetPort: address.port,
    username: 'speech',
    password: 'fixture'
  });
  const sockets = new Set<Socket>();
  for (const endpoint of [server, proxy.server])
    endpoint.on('connection', (socket: Socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
  return {
    proxy,
    calls,
    async close() {
      for (const client of wss.clients) client.terminate();
      wss.close();
      for (const socket of sockets) socket.destroy();
      await Promise.all(
        [server, proxy.server].map((s) => new Promise<void>((resolve) => s.close(() => resolve())))
      );
    }
  };
}
