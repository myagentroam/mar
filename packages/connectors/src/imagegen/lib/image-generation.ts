import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join, posix } from 'node:path';
import type {
  ModelCredentialProvider,
  ModelCredentialAcquireReason,
  ToolExecutionResult
} from '@myagentroam/agent';
import type { ToolExecutionContext } from '@myagentroam/agent/host';
import type { HttpRequestInit } from '@myagentroam/agent/host/network';
import { ConnectorError as AgentError } from './connector-error.js';
import { imageProviderAdapter } from './image-generation-providers.js';
import type { ImageGenerationInput } from './image-generation-tool.js';

export interface ImageGenerationConfiguration {
  readonly provider: string;
  readonly config: Readonly<Record<string, string>>;
  readonly generateEndpoint: string;
  readonly editEndpoint: string;
  readonly imageModelId: string;
  readonly httpVersion: '1.1' | '2';
  readonly credentialProvider?: ModelCredentialProvider;
  readonly apiKey?: string;
  readonly socks5Url?: string;
}

interface ToolRuntimeImage {
  readonly mimeType: string;
  readonly data: Buffer;
}
const IMAGE_MAX_BYTES = 20_971_520;

const RESPONSE_MAX_BYTES = Math.ceil((IMAGE_MAX_BYTES * 4) / 3) + 4096;
const RESERVED_HEADERS = new Set([
  'accept',
  'authorization',
  'connection',
  'content-length',
  'content-type',
  'host',
  'proxy-authorization',
  'transfer-encoding',
  'x-codex-image-turn-id'
]);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SUPPORTED_EDIT_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const IMAGE_GENERATION_RESPONSE_TIMEOUT_MS = 5 * 60 * 1000;
const IMAGE_GENERATION_READ_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

/** Owns one provider request and its managed artifact; only Codex can refresh and retry a 401. */
export async function executeImageGeneration(
  arguments_: unknown,
  input: {
    readonly configuration: {
      readonly imageGeneration: ImageGenerationConfiguration;
      readonly credentialProvider?: ModelCredentialProvider;
    };
    readonly sessionDirectory: string;
    readonly displayDirectory?: string;
    readonly callId: string;
    readonly signal: AbortSignal;
    readonly readImage: (
      path: string,
      execution?: ToolExecutionContext
    ) => Promise<ToolRuntimeImage>;
    readonly toolContext?: ToolExecutionContext;
    readonly recentImages: readonly ToolRuntimeImage[];
    readonly network: {
      requestHttp(
        url: string,
        init: HttpRequestInit,
        signal: AbortSignal,
        responseTimeoutMs: number
      ): Promise<Response>;
      acquireCredential: typeof import('@myagentroam/agent/host/network').acquireCredential;
      appendCredentialHeaders: typeof import('@myagentroam/agent/host/network').appendCredentialHeaders;
    };
  }
): Promise<ToolExecutionResult> {
  input.signal.throwIfAborted();
  const network = input.network;
  const capability = input.configuration.imageGeneration;
  if (
    capability === undefined ||
    (capability.credentialProvider === undefined && capability.apiKey === undefined)
  )
    throw new AgentError(
      'MAR_AGENT_MODEL_CONFIG_INVALID',
      'Image generation requires an independent credential provider.'
    );
  const adapter = imageProviderAdapter(capability.provider);
  const request = adapter.parseInput(arguments_);
  const images = await selectedEditImages(request, input);
  const endpoint = images.length === 0 ? capability.generateEndpoint : capability.editEndpoint;
  const imageUrls = images.map((image) => {
    const prefix = `data:${image.mimeType};base64,`;
    if (
      adapter.referenceUrlLimit !== undefined &&
      prefix.length + 4 * Math.ceil(image.data.length / 3) > adapter.referenceUrlLimit
    )
      throw new AgentError(
        'MAR_AGENT_TOOL_INPUT_INVALID',
        'A reference image exceeds the provider size limit.'
      );
    return prefix + image.data.toString('base64');
  });
  const body = JSON.stringify(
    adapter.buildBody({ modelId: capability.imageModelId, request, imageUrls })
  );
  const providerHeaders = adapter.createRequestHeaders?.();
  let reason: ModelCredentialAcquireReason = 'REQUEST';
  for (let authenticationAttempt = 0; authenticationAttempt < 2; authenticationAttempt++) {
    let credentialRevision: number | undefined;
    const response = await network.requestHttp(
      endpoint,
      async () => {
        const credential =
          capability.credentialProvider === undefined
            ? undefined
            : await waitForImageStep(
                network.acquireCredential(
                  { credentialProvider: capability.credentialProvider },
                  reason,
                  'Image generation requires a credential.'
                ),
                input.signal
              );
        credentialRevision = credential?.revision;
        const headers = new Headers({
          authorization: `Bearer ${credential?.bearer.reveal() ?? capability.apiKey}`,
          accept: 'application/json',
          'content-type': 'application/json',
          ...providerHeaders
        });
        if (credential !== undefined)
          network.appendCredentialHeaders(headers, credential, RESERVED_HEADERS);
        return {
          request: {
            method: 'POST',
            headers,
            body,
            redirect: 'manual'
          },
          httpVersion: capability.httpVersion,
          ...(credential?.socks5Url === undefined
            ? capability.socks5Url === undefined
              ? {}
              : { socks5Url: capability.socks5Url }
            : { socks5Url: credential.socks5Url.reveal() })
        };
      },
      input.signal,
      IMAGE_GENERATION_RESPONSE_TIMEOUT_MS
    );
    if (
      adapter.refreshOnUnauthorized &&
      capability.credentialProvider !== undefined &&
      response.status === 401 &&
      authenticationAttempt === 0
    ) {
      await response.body?.cancel().catch(() => undefined);
      if (credentialRevision !== undefined)
        await capability.credentialProvider!.invalidate(credentialRevision);
      reason = 'UNAUTHORIZED';
      continue;
    }
    // The official API can echo invalid key material in its authentication error body.
    if (adapter.omitUpstreamErrorBody && !response.ok) {
      await response.body?.cancel().catch(() => undefined);
      const requestId = response.headers.get('x-request-id');
      throw new AgentError(
        'MAR_AGENT_IMAGE_GENERATION_FAILED',
        `OpenAI image generation failed with HTTP ${response.status}.`,
        {
          details: {
            status: response.status,
            ...(requestId && /^req_[a-zA-Z0-9_-]{1,128}$/u.test(requestId) ? { requestId } : {})
          }
        }
      );
    }
    const payload = await readJsonResponse(response, input.signal);
    if (!response.ok) throw imageGenerationResponseError(response.status, payload);
    const data = decodePng(imageBase64(payload));
    const fileName = generatedFileName(input.callId);
    const directory = join(input.sessionDirectory, 'generated_images');
    const path = join(directory, fileName);
    const displayPath =
      input.displayDirectory === undefined ? path : posix.join(input.displayDirectory, fileName);
    input.signal.throwIfAborted();
    await mkdir(directory, { recursive: true });
    const temporary = join(directory, `.${fileName}.${randomUUID()}.tmp`);
    try {
      input.signal.throwIfAborted();
      await writeFile(temporary, data, { flag: 'wx', mode: 0o600 });
      input.signal.throwIfAborted();
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
    const sha256 = createHash('sha256').update(data).digest('hex');
    return {
      content: `Generated image saved to ${displayPath}.\n`,
      artifacts: [
        {
          kind: 'image',
          name: fileName,
          mimeType: 'image/png',
          byteSize: data.byteLength,
          sha256,
          fileName
        }
      ]
    };
  }
  throw new AgentError('MAR_AGENT_IMAGE_GENERATION_FAILED', 'Image generation failed.');
}

async function selectedEditImages(
  request: ImageGenerationInput,
  input: {
    readonly readImage: (
      path: string,
      execution?: ToolExecutionContext
    ) => Promise<ToolRuntimeImage>;
    readonly toolContext?: ToolExecutionContext;
    readonly recentImages: readonly ToolRuntimeImage[];
  }
): Promise<ToolRuntimeImage[]> {
  if (request.referencedImagePaths !== undefined) {
    const images: ToolRuntimeImage[] = [];
    for (const path of request.referencedImagePaths)
      images.push(validateEditImage(await input.readImage(path, input.toolContext)));
    return images;
  }
  if (request.numLastImagesToInclude === undefined) return [];
  const images = input.recentImages.slice(-request.numLastImagesToInclude);
  if (images.length !== request.numLastImagesToInclude)
    throw new AgentError(
      'MAR_AGENT_TOOL_INPUT_INVALID',
      `Requested the last ${request.numLastImagesToInclude} conversation images, but only ${images.length} were available.`
    );
  return images.map(validateEditImage);
}

function validateEditImage(image: ToolRuntimeImage): ToolRuntimeImage {
  if (
    !SUPPORTED_EDIT_MIME_TYPES.has(image.mimeType) ||
    !Buffer.isBuffer(image.data) ||
    image.data.byteLength === 0 ||
    image.data.byteLength > IMAGE_MAX_BYTES
  )
    throw new AgentError(
      'MAR_AGENT_TOOL_INPUT_INVALID',
      'Referenced image is invalid or unsupported.'
    );
  return { mimeType: image.mimeType, data: Buffer.from(image.data) };
}

async function readJsonResponse(response: Response, signal: AbortSignal): Promise<unknown> {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > RESPONSE_MAX_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new AgentError('MAR_AGENT_TOOL_OUTPUT_LIMIT', 'Image response exceeded the size limit.');
  }
  if (response.body === null) return {};
  const reader = response.body.getReader();
  const readController = new AbortController();
  const readSignal = AbortSignal.any([signal, readController.signal]);
  const abort = () => {
    void reader.cancel(readSignal.reason).catch(() => undefined);
  };
  readSignal.addEventListener('abort', abort, { once: true });
  const onIdle = () => {
    readController.abort(
      new AgentError(
        'MAR_AGENT_IMAGE_GENERATION_READ_TIMEOUT',
        'Image response body read timed out waiting for data.',
        {
          details: {
            reason: 'IMAGE_RESPONSE_READ_TIMEOUT',
            idleTimeoutMs: IMAGE_GENERATION_READ_IDLE_TIMEOUT_MS
          }
        }
      )
    );
  };
  let readTimeout = setTimeout(onIdle, IMAGE_GENERATION_READ_IDLE_TIMEOUT_MS);
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    readSignal.throwIfAborted();
    for (;;) {
      const chunk = await waitForImageStep(reader.read(), readSignal);
      readSignal.throwIfAborted();
      if (chunk.done) break;
      if (chunk.value.byteLength === 0) continue;
      clearTimeout(readTimeout);
      readTimeout = setTimeout(onIdle, IMAGE_GENERATION_READ_IDLE_TIMEOUT_MS);
      bytes += chunk.value.byteLength;
      if (bytes > RESPONSE_MAX_BYTES)
        throw new AgentError(
          'MAR_AGENT_TOOL_OUTPUT_LIMIT',
          'Image response exceeded the size limit.'
        );
      chunks.push(chunk.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(readTimeout);
    readSignal.removeEventListener('abort', abort);
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
  } catch (cause) {
    throw new AgentError(
      'MAR_AGENT_IMAGE_GENERATION_RESPONSE_INVALID',
      'Image response is invalid.',
      { cause }
    );
  }
}

async function waitForImageStep<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: () => void = () => undefined;
  const interrupted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    return await Promise.race([operation, interrupted]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

function imageBase64(value: unknown): string {
  const data =
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Array.isArray((value as { data?: unknown }).data)
      ? (value as { data: unknown[] }).data
      : undefined;
  const first =
    data?.length === 1 && data[0] !== null && typeof data[0] === 'object' && !Array.isArray(data[0])
      ? (data[0] as { b64_json?: unknown }).b64_json
      : undefined;
  if (typeof first !== 'string' || first.length === 0 || first.length > RESPONSE_MAX_BYTES)
    throw new AgentError(
      'MAR_AGENT_IMAGE_GENERATION_RESPONSE_INVALID',
      'Image response is invalid.'
    );
  return first;
}

function decodePng(encoded: string): Buffer {
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded))
    throw new AgentError(
      'MAR_AGENT_IMAGE_GENERATION_RESPONSE_INVALID',
      'Image response is invalid.'
    );
  const data = Buffer.from(encoded, 'base64');
  if (
    data.byteLength === 0 ||
    data.byteLength > IMAGE_MAX_BYTES ||
    data.toString('base64') !== encoded ||
    !data.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  )
    throw new AgentError(
      'MAR_AGENT_IMAGE_GENERATION_RESPONSE_INVALID',
      'Image response must be a PNG.'
    );
  return data;
}

function generatedFileName(callId: string): string {
  const normalized = callId
    .normalize('NFKC')
    .replace(/[^a-zA-Z0-9._-]+/gu, '_')
    .replace(/^[_\-.]+|[_\-.]+$/gu, '')
    .slice(0, 96);
  const stem =
    normalized.length > 0 ? normalized : createHash('sha256').update(callId).digest('hex');
  const fileName = `${stem.startsWith('image_') ? stem : `image_${stem}`}.png`;
  return basename(fileName);
}

function imageGenerationResponseError(status: number, value: unknown): AgentError {
  const payload =
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as { error?: unknown; detail?: unknown })
      : undefined;
  const error = payload?.error;
  const record =
    error !== null && typeof error === 'object' && !Array.isArray(error)
      ? (error as { code?: unknown; message?: unknown })
      : undefined;
  const fallbackMessage = `Image generation failed with HTTP ${status}.`;
  const rawCode = typeof record?.code === 'string' ? record.code.trim() : '';
  const code = /^[a-zA-Z0-9._-]{1,80}$/u.test(rawCode)
    ? rawCode
    : 'MAR_AGENT_IMAGE_GENERATION_FAILED';
  const rawMessage =
    typeof record?.message === 'string'
      ? record.message.trim()
      : typeof payload?.detail === 'string'
        ? payload.detail.trim()
        : '';
  const message =
    rawMessage.length > 0 &&
    rawMessage.length <= 1_000 &&
    !/\b(?:authorization|bearer|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|secret|proxy-authorization|chatgpt-account-id)\b|socks5:\/\//iu.test(
      rawMessage
    )
      ? rawMessage
      : fallbackMessage;
  return new AgentError(code, message, { details: { status } });
}
