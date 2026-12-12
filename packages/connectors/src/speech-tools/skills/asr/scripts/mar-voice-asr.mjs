import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readFile, rm } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openConnectorContext } from '../../../lib/connector-client.mjs';
import { requestHttp } from '@myagentroam/agent/host/network';

const MAX_INPUT_BYTES = 25 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MIME_TYPES = new Map([
  ['.flac', 'audio/flac'],
  ['.m4a', 'audio/mp4'],
  ['.mp3', 'audio/mpeg'],
  ['.mp4', 'video/mp4'],
  ['.mpeg', 'audio/mpeg'],
  ['.mpga', 'audio/mpeg'],
  ['.oga', 'audio/ogg'],
  ['.ogg', 'audio/ogg'],
  ['.wav', 'audio/wav'],
  ['.webm', 'audio/webm']
]);

async function main() {
  const { inputPath, outputPath } = parseArguments(process.argv.slice(2));
  const source = await lstat(inputPath).catch(() => undefined);
  if (source === undefined || !source.isFile() || source.size < 1 || source.size > MAX_INPUT_BYTES)
    fail(
      'VOICE_ASR_INPUT_INVALID',
      'Input must be a non-empty regular audio file no larger than 25 MiB.'
    );
  const mimeType = MIME_TYPES.get(extname(inputPath).toLowerCase());
  if (mimeType === undefined) fail('VOICE_ASR_INPUT_INVALID', 'Audio file type is not supported.');

  const context = await openConnectorContext('mar-voice-asr');
  const apiKey = await context.credentials.get('asrApiKey');
  if (apiKey.type !== 'API_KEY')
    fail('CONNECTOR_CREDENTIAL_UNAVAILABLE', 'API key is unavailable.');
  const proxy = context.config.hasSocks5Url ? await context.credentials.get('proxy') : undefined;
  if (proxy !== undefined && proxy.type !== 'SOCKS5_URL')
    fail('CONNECTOR_CREDENTIAL_UNAVAILABLE', 'Proxy credential is unavailable.');

  const audio = await readFile(inputPath);
  if (audio.byteLength !== source.size)
    fail('VOICE_ASR_INPUT_INVALID', 'Input file changed while reading.');
  const text = await transcribe({
    audio,
    mimeType,
    filename: basename(inputPath),
    apiKey: apiKey.value,
    ...(proxy === undefined ? {} : { proxyUrl: proxy.value }),
    signal: context.signal
  });
  await writeNewFile(outputPath, Buffer.from(text, 'utf8'));
  process.stdout.write(
    `${JSON.stringify({ path: outputPath, mimeType: 'text/plain; charset=utf-8', bytes: Buffer.byteLength(text) })}\n`
  );
}

export async function transcribe({
  audio,
  mimeType,
  filename,
  apiKey,
  proxyUrl,
  signal,
  endpoint = 'https://api.openai.com/v1/audio/transcriptions'
}) {
  if (!Buffer.isBuffer(audio) || audio.byteLength === 0 || audio.byteLength > MAX_INPUT_BYTES)
    fail('VOICE_ASR_INPUT_INVALID', 'Audio input is invalid.');
  if (
    ![...MIME_TYPES.values()].includes(mimeType) ||
    typeof filename !== 'string' ||
    filename.length === 0
  )
    fail('VOICE_ASR_INPUT_INVALID', 'Audio metadata is invalid.');
  const form = new FormData();
  form.set('model', 'gpt-transcribe');
  form.set('file', new Blob([audio], { type: mimeType }), filename);
  const encodedForm = new Response(form);
  const contentType = encodedForm.headers.get('content-type');
  if (contentType === null)
    fail('VOICE_ASR_REQUEST_FAILED', 'Could not encode transcription request.');
  const requestBody = Buffer.from(await encodedForm.arrayBuffer());
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5 * 60 * 1000);
  const abortFromCaller = () => controller.abort();
  signal.addEventListener('abort', abortFromCaller, { once: true });
  if (signal.aborted) controller.abort();
  try {
    let response;
    try {
      response = await requestHttp(
        endpoint,
        {
          request: {
            method: 'POST',
            headers: {
              authorization: `Bearer ${apiKey}`,
              accept: 'application/json',
              'content-type': contentType
            },
            body: requestBody,
            redirect: 'manual'
          },
          httpVersion: '1.1',
          ...(proxyUrl === undefined ? {} : { socks5Url: proxyUrl })
        },
        controller.signal,
        5 * 60 * 1000
      );
    } catch {
      fail('VOICE_ASR_REQUEST_FAILED', 'Transcription request failed or was cancelled.');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      fail('VOICE_ASR_REQUEST_FAILED', `Transcription service returned HTTP ${response.status}.`);
    }
    const body = await readBounded(response, MAX_RESPONSE_BYTES, controller.signal);
    let result;
    try {
      result = JSON.parse(body);
    } catch {
      fail('VOICE_ASR_RESPONSE_INVALID', 'Transcription service response was invalid.');
    }
    if (typeof result?.text !== 'string' || result.text.length === 0)
      fail('VOICE_ASR_RESPONSE_INVALID', 'Transcription service returned no text.');
    return result.text;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abortFromCaller);
  }
}

function parseArguments(args) {
  const values = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const option = args[index];
    const value = args[index + 1];
    if (!['--input', '--output'].includes(option) || !value || values.has(option))
      fail('VOICE_ASR_ARGUMENT_INVALID', 'Use --input <file> --output <file>.');
    values.set(option, value);
  }
  if (values.size !== 2) fail('VOICE_ASR_ARGUMENT_INVALID', 'Use --input <file> --output <file>.');
  return { inputPath: resolve(values.get('--input')), outputPath: resolve(values.get('--output')) };
}

async function readBounded(response, limit, signal) {
  const reader = response.body?.getReader();
  if (reader === undefined)
    fail('VOICE_ASR_RESPONSE_INVALID', 'Transcription service response was empty.');
  const abortReader = () => void reader.cancel(signal.reason).catch(() => undefined);
  signal.addEventListener('abort', abortReader, { once: true });
  if (signal.aborted) abortReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      if (signal.aborted) fail('VOICE_ASR_REQUEST_FAILED', 'Transcription request was cancelled.');
      const { done, value } = await reader.read();
      if (done) {
        if (signal.aborted)
          fail('VOICE_ASR_REQUEST_FAILED', 'Transcription request was cancelled.');
        break;
      }
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        fail(
          'VOICE_ASR_RESPONSE_INVALID',
          'Transcription service response exceeded its size limit.'
        );
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, size).toString('utf8');
  } catch (error) {
    if (error?.code === 'VOICE_ASR_RESPONSE_INVALID' || error?.code === 'VOICE_ASR_REQUEST_FAILED')
      throw error;
    if (signal.aborted) fail('VOICE_ASR_REQUEST_FAILED', 'Transcription request was cancelled.');
    fail('VOICE_ASR_RESPONSE_INVALID', 'Transcription response stream failed.');
  } finally {
    signal.removeEventListener('abort', abortReader);
  }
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
    if (error?.code === 'EEXIST') fail('VOICE_ASR_OUTPUT_EXISTS', 'Output file already exists.');
    fail('VOICE_ASR_OUTPUT_FAILED', 'Could not write transcription output.');
  }
}

function fail(code, message) {
  throw Object.assign(new Error(`${code}: ${message}`), { code });
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    const code = typeof error?.code === 'string' ? error.code : 'VOICE_ASR_FAILED';
    const message =
      String(error?.message ?? '').replace(new RegExp(`^${code}: `, 'u'), '') ||
      'Transcription failed.';
    process.stderr.write(`${code}: ${message}\n`);
    process.exitCode = 1;
  });
}
