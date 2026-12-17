import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readFile, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { connectSocks5Target } from '@myagentroam/agent/host/network';
import { openConnectorContext } from '../../../lib/connector-client.mjs';
import manifest from '../../../connector.json' with { type: 'json' };

// Bundle the same voice choices used by the management form, not a second allowlist.
const voices = manifest.configSchema.properties.voice.enum;
const MODEL = 'gpt-realtime-2.1-mini';
const MAX_TEXT_CODE_POINTS = 2_000;
const MAX_AUDIO_BYTES = 64 * 1024 * 1024;
const TOTAL_TIMEOUT_MS = 2 * 60 * 1000;
const IDLE_TIMEOUT_MS = 30 * 1000;

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--list-voices') {
    const { config } = await openConnectorContext('mar-voice-tts');
    console.log(JSON.stringify({ defaultVoice: selectVoice(config.voice), voices }));
    return;
  }
  const { inputPath, outputPath, voice: requested } = parseArguments(args);
  const source = await lstat(inputPath).catch(() => undefined);
  if (source === undefined || !source.isFile() || source.size < 1 || source.size > 128 * 1024)
    fail(
      'VOICE_TTS_INPUT_INVALID',
      'Input must be a non-empty regular UTF-8 text file no larger than 128 KB.'
    );
  const text = (await readFile(inputPath, 'utf8')).trim();
  if ([...text].length === 0 || [...text].length > MAX_TEXT_CODE_POINTS)
    fail('VOICE_TTS_INPUT_INVALID', 'Text must contain 1–2,000 Unicode code points.');

  const context = await openConnectorContext('mar-voice-tts');
  const voice = selectVoice(context.config.voice, requested);
  const apiKey = await context.credentials.get('ttsApiKey');
  if (apiKey.type !== 'API_KEY')
    fail('CONNECTOR_CREDENTIAL_UNAVAILABLE', 'API key is unavailable.');
  const proxy = context.config.hasSocks5Url ? await context.credentials.get('proxy') : undefined;
  if (proxy !== undefined && proxy.type !== 'SOCKS5_URL')
    fail('CONNECTOR_CREDENTIAL_UNAVAILABLE', 'Proxy credential is unavailable.');
  const pcm = await synthesize({
    apiKey: apiKey.value,
    proxyUrl: proxy?.value,
    voice,
    text,
    signal: context.signal
  });
  const wav = makeWav(pcm);
  await writeNewFile(outputPath, wav);
  process.stdout.write(
    `${JSON.stringify({ path: outputPath, mimeType: 'audio/wav', voice, bytes: wav.byteLength })}\n`
  );
}

export function selectVoice(defaultVoice, requested) {
  if (!voices.includes(defaultVoice))
    fail('VOICE_TTS_CONFIG_INVALID', 'Configured voice is unavailable.');
  return requested ?? defaultVoice;
}

export function parseArguments(args) {
  const usage = 'Use --list-voices or --input <file> --output <file> [--voice <name>].';
  const values = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const option = args[index];
    const value = args[index + 1];
    if (!['--input', '--output', '--voice'].includes(option) || !value || values.has(option))
      fail('VOICE_TTS_ARGUMENT_INVALID', usage);
    values.set(option, value);
  }
  if (!values.has('--input') || !values.has('--output')) fail('VOICE_TTS_ARGUMENT_INVALID', usage);
  const voice = values.get('--voice');
  if (voice !== undefined && !voices.includes(voice))
    fail('VOICE_TTS_ARGUMENT_INVALID', 'Unsupported voice. Use --list-voices to see the choices.');
  return {
    inputPath: resolve(values.get('--input')),
    outputPath: resolve(values.get('--output')),
    voice
  };
}

export async function synthesize({
  apiKey,
  proxyUrl,
  voice,
  text,
  signal,
  endpoint = `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(MODEL)}`
}) {
  if (signal.aborted) fail('VOICE_TTS_TIMEOUT', 'Synthesis was cancelled.');
  const controller = new AbortController();
  const realtimeUrl = new URL(endpoint);
  if (!['ws:', 'wss:'].includes(realtimeUrl.protocol))
    fail('VOICE_TTS_CONFIG_INVALID', 'Synthesis endpoint is invalid.');
  const createConnection =
    proxyUrl === undefined
      ? undefined
      : (options, callback) => {
          connectSocks5Target({
            socks5Url: proxyUrl,
            targetHost: realtimeUrl.hostname,
            targetPort: Number(realtimeUrl.port || (realtimeUrl.protocol === 'wss:' ? 443 : 80)),
            tls: realtimeUrl.protocol === 'wss:',
            servername: realtimeUrl.hostname,
            alpnProtocols: ['http/1.1'],
            requiredAlpnProtocol: 'http/1.1',
            signal: controller.signal
          }).then((socket) => callback(null, socket), callback);
        };
  const abortFromExecution = () => controller.abort();
  signal.addEventListener('abort', abortFromExecution, { once: true });
  if (signal.aborted) controller.abort();
  if (controller.signal.aborted) {
    signal.removeEventListener('abort', abortFromExecution);
    fail('VOICE_TTS_TIMEOUT', 'Synthesis was cancelled.');
  }
  let socket;
  try {
    socket = new WebSocket(realtimeUrl.href, {
      // A completed one-shot command must not wait for the peer's default 30s close timeout.
      closeTimeout: 1000,
      handshakeTimeout: 15000,
      maxPayload: 256 * 1024,
      headers: { authorization: `Bearer ${apiKey}` },
      ...(createConnection === undefined ? {} : { createConnection })
    });
  } catch {
    signal.removeEventListener('abort', abortFromExecution);
    fail('VOICE_TTS_CONNECTION_FAILED', 'Synthesis connection failed.');
  }
  const totalTimer = setTimeout(() => controller.abort(), TOTAL_TIMEOUT_MS);
  let idleTimer;
  let settled = false;
  let responseId;
  let complete = false;
  let requestSubmitted = false;
  let size = 0;
  const chunks = [];
  const pcm = await new Promise((resolve, reject) => {
    const failOnce = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
      controller.abort();
      socket.terminate();
    };
    const finish = () => {
      if (settled) return;
      if (!complete || size === 0) {
        failOnce(makeError('VOICE_TTS_RESPONSE_INVALID', 'Synthesis response was incomplete.'));
        return;
      }
      settled = true;
      resolve(Buffer.concat(chunks, size));
      socket.close();
    };
    const resetIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(
        () => failOnce(makeError('VOICE_TTS_TIMEOUT', 'Synthesis timed out.')),
        IDLE_TIMEOUT_MS
      );
    };
    socket.once('error', () =>
      failOnce(makeError('VOICE_TTS_CONNECTION_FAILED', 'Synthesis connection failed.'))
    );
    socket.once('close', () => {
      if (!settled)
        failOnce(
          makeError('VOICE_TTS_CONNECTION_FAILED', 'Synthesis connection closed before completion.')
        );
    });
    controller.signal.addEventListener(
      'abort',
      () => failOnce(makeError('VOICE_TTS_TIMEOUT', 'Synthesis timed out.')),
      { once: true }
    );
    if (controller.signal.aborted) {
      failOnce(makeError('VOICE_TTS_TIMEOUT', 'Synthesis was cancelled.'));
      return;
    }
    socket.once('open', () => {
      resetIdle();
      socket.send(
        JSON.stringify({
          type: 'session.update',
          session: {
            type: 'realtime',
            output_modalities: ['audio'],
            instructions: 'Read the provided text aloud exactly once. Do not add commentary.',
            audio: {
              output: {
                format: { type: 'audio/pcm', rate: 24_000 },
                voice
              }
            }
          }
        })
      );
    });
    socket.on('message', (data) => {
      resetIdle();
      if (data.byteLength > 256 * 1024) {
        failOnce(
          makeError('VOICE_TTS_RESPONSE_INVALID', 'Synthesis event exceeded its size limit.')
        );
        return;
      }
      let event;
      try {
        event = JSON.parse(data.toString());
      } catch {
        failOnce(makeError('VOICE_TTS_RESPONSE_INVALID', 'Synthesis event was invalid.'));
        return;
      }
      if (!event || typeof event.type !== 'string') {
        failOnce(makeError('VOICE_TTS_RESPONSE_INVALID', 'Synthesis event was invalid.'));
        return;
      }
      if (event.type === 'error') {
        failOnce(makeError('VOICE_TTS_REQUEST_FAILED', 'Synthesis service rejected the request.'));
      } else if (event.type === 'session.updated') {
        if (requestSubmitted) return;
        requestSubmitted = true;
        socket.send(
          JSON.stringify({
            type: 'conversation.item.create',
            item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] }
          })
        );
        socket.send(
          JSON.stringify({ type: 'response.create', response: { output_modalities: ['audio'] } })
        );
      } else if (event.type === 'response.created') {
        if (typeof event.response?.id !== 'string' || responseId !== undefined) {
          failOnce(
            makeError('VOICE_TTS_RESPONSE_INVALID', 'Synthesis response identity was invalid.')
          );
          return;
        }
        responseId = event.response.id;
      } else if (event.type === 'response.output_audio.delta') {
        if (
          responseId === undefined ||
          typeof event.response_id !== 'string' ||
          event.response_id !== responseId ||
          typeof event.delta !== 'string'
        ) {
          failOnce(
            makeError(
              'VOICE_TTS_RESPONSE_INVALID',
              'Synthesis audio response identity was invalid.'
            )
          );
          return;
        }
        const chunk = Buffer.from(event.delta, 'base64');
        size += chunk.byteLength;
        if (size > MAX_AUDIO_BYTES) {
          failOnce(makeError('VOICE_TTS_OUTPUT_LIMIT', 'Synthesis audio exceeded its size limit.'));
          return;
        }
        chunks.push(chunk);
      } else if (event.type === 'response.done') {
        if (responseId === undefined || event.response?.id !== responseId) {
          failOnce(
            makeError('VOICE_TTS_RESPONSE_INVALID', 'Synthesis completion identity was invalid.')
          );
          return;
        }
        complete = event.response?.status === 'completed';
        finish();
      }
    });
  }).finally(() => {
    clearTimeout(totalTimer);
    clearTimeout(idleTimer);
    signal.removeEventListener('abort', abortFromExecution);
  });
  return pcm;
}

export { makeWav };

function makeWav(pcm) {
  if (pcm.byteLength === 0 || pcm.byteLength % 2 !== 0)
    fail('VOICE_TTS_RESPONSE_INVALID', 'Synthesis audio was incomplete.');
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.byteLength, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24_000, 24);
  header.writeUInt32LE(48_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.byteLength, 40);
  return Buffer.concat([header, pcm]);
}

async function writeNewFile(outputPath, contents) {
  const parent = dirname(outputPath);
  await mkdir(parent, { recursive: true });
  const tempPath = join(parent, `.${basename(outputPath)}.${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await open(tempPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    await handle.writeFile(contents);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await link(tempPath, outputPath);
    await rm(tempPath, { force: true });
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(tempPath, { force: true }).catch(() => undefined);
    if (error?.code === 'EEXIST') fail('VOICE_TTS_OUTPUT_EXISTS', 'Output file already exists.');
    fail('VOICE_TTS_OUTPUT_FAILED', 'Could not write synthesized audio.');
  }
}

function makeError(code, message) {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}
function fail(code, message) {
  throw makeError(code, message);
}
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    const code = typeof error?.code === 'string' ? error.code : 'VOICE_TTS_FAILED';
    const message =
      String(error?.message ?? '').replace(new RegExp(`^${code}: `, 'u'), '') ||
      'Synthesis failed.';
    process.stderr.write(`${code}: ${message}\n`);
    process.exitCode = 1;
  });
}
