import { imageProviderAdapter } from '../src/imagegen/lib/image-generation-providers.js';
import { createServer, type Server } from 'node:http';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { imageGenerationNetwork } from './support/image-generation-network.js';
import { SecretValue } from '@myagentroam/agent';
import {
  executeImageGeneration,
  type ImageGenerationConfiguration
} from '../src/imagegen/lib/image-generation.js';

const MODEL_ID = 'gpt-image-2.6-flare';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
const directories: string[] = [];
const servers: Server[] = [];

interface CapturedRequest {
  readonly method: string;
  readonly url: string;
  readonly body: Record<string, unknown>;
}

interface TestApi {
  readonly port: number;
  readonly requests: CapturedRequest[];
}

function credentialProvider() {
  return {
    acquire: vi.fn(async () => ({
      revision: 1,
      expiresAt: Date.now() + 60_000,
      bearer: new SecretValue('png-test-token'),
      headers: { originator: 'myagentroam' }
    })),
    invalidate: vi.fn(),
    close: vi.fn(async () => undefined)
  };
}

async function startApi(payload: unknown, status = 200): Promise<TestApi> {
  const requests: CapturedRequest[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => (body += chunk));
    request.on('end', () => {
      requests.push({
        method: request.method ?? '',
        url: request.url ?? '',
        body: JSON.parse(body) as Record<string, unknown>
      });
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(payload));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('fake API unavailable');
  return { port: address.port, requests };
}

function imageConfiguration(port: number, provider = 'CODEX'): ImageGenerationConfiguration {
  const credentials = credentialProvider();
  return {
    provider,
    config: { credentialId: 'test-credential', modelId: MODEL_ID },
    generateEndpoint: `http://127.0.0.1:${port}/images/generations`,
    editEndpoint: `http://127.0.0.1:${port}/images/edits`,
    imageModelId: MODEL_ID,
    httpVersion: '1.1',
    credentialProvider: credentials
  };
}

async function sessionDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'codex-image-png-'));
  directories.push(directory);
  return directory;
}

async function execute(
  api: TestApi,
  arguments_: unknown,
  options: {
    readonly provider?: string;
    readonly readImage?: (
      path: string
    ) => Promise<{ readonly mimeType: string; readonly data: Buffer }>;
    readonly recentImages?: readonly { readonly mimeType: string; readonly data: Buffer }[];
  } = {}
) {
  return executeImageGeneration(arguments_, {
    configuration: {
      imageGeneration: imageConfiguration(api.port, options.provider),
      credentialProvider: credentialProvider()
    },
    sessionDirectory: await sessionDirectory(),
    callId: 'png-test',
    signal: new AbortController().signal,
    readImage:
      options.readImage ??
      (async (path: string) => {
        throw new Error(`Unexpected image read: ${path}`);
      }),
    network: imageGenerationNetwork,
    recentImages: options.recentImages ?? []
  });
}

async function executeAndRead(
  api: TestApi,
  arguments_: unknown,
  options: Parameters<typeof execute>[2] = {}
) {
  const directory = await sessionDirectory();
  const result = await executeImageGeneration(arguments_, {
    configuration: {
      imageGeneration: imageConfiguration(api.port, options.provider),
      credentialProvider: credentialProvider()
    },
    sessionDirectory: directory,
    callId: 'png-test',
    signal: new AbortController().signal,
    readImage:
      options.readImage ??
      (async (path: string) => {
        throw new Error(`Unexpected image read: ${path}`);
      }),
    network: imageGenerationNetwork,
    recentImages: options.recentImages ?? []
  });
  const artifact = result.artifacts?.[0];
  if (artifact?.fileName === undefined) throw new Error('image artifact was not returned');
  const bytes = await readFile(join(directory, 'generated_images', artifact.fileName));
  return { result, artifact, bytes };
}

function imageResponse(data: Buffer): unknown {
  return { data: [{ b64_json: data.toString('base64') }] };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve, reject) =>
            server.close((error) => (error === undefined ? resolve() : reject(error)))
          )
      )
  );
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))
  );
});

describe('Image generation PNG and transparent background', () => {
  it('preserves the Codex detail string when transparency is disabled upstream', async () => {
    const api = await startApi({ detail: 'Transparency is not enabled for this request.' }, 400);
    await expect(
      execute(api, { prompt: 'Make a cutout.', transparent_background: true })
    ).rejects.toMatchObject({
      code: 'MAR_AGENT_IMAGE_GENERATION_FAILED',
      publicMessage: 'Transparency is not enabled for this request.',
      details: { status: 400 }
    });
    expect(api.requests).toHaveLength(1);
  });

  it('does not expose credentials in a Codex detail error', async () => {
    const api = await startApi({ detail: 'Bearer fake-token must not be exposed.' }, 400);
    await expect(
      execute(api, { prompt: 'Make a cutout.', transparent_background: true })
    ).rejects.toMatchObject({
      code: 'MAR_AGENT_IMAGE_GENERATION_FAILED',
      publicMessage: 'Image generation failed with HTTP 400.',
      details: { status: 400 }
    });
  });

  it('preserves the legacy PNG request shape and maps the default background to opaque', async () => {
    const api = await startApi(imageResponse(PNG));
    const { artifact, bytes } = await executeAndRead(api, {
      prompt: 'Generate a static PNG.'
    });

    expect(api.requests).toEqual([
      {
        method: 'POST',
        url: '/images/generations',
        body: {
          prompt: 'Generate a static PNG.',
          background: 'opaque',
          model: MODEL_ID,
          quality: 'auto',
          size: 'auto'
        }
      }
    ]);
    expect(artifact).toMatchObject({
      mimeType: 'image/png',
      fileName: expect.stringMatching(/\.png$/u)
    });
    expect(bytes).toEqual(PNG);
  });

  it('maps true transparent_background to the Codex transparent background request', async () => {
    const api = await startApi(imageResponse(PNG));
    await executeAndRead(api, {
      prompt: 'Generate with transparency.',
      transparent_background: true
    });

    expect(api.requests[0]?.body).toMatchObject({
      background: 'transparent',
      quality: 'auto',
      size: 'auto'
    });
    expect(api.requests[0]?.body).not.toHaveProperty('transparent_background');
    expect(api.requests[0]?.body).not.toHaveProperty('n');
    expect(api.requests[0]?.body).not.toHaveProperty('output_format');
  });

  it('maps explicit false transparency to an opaque request', async () => {
    const api = await startApi(imageResponse(PNG));
    await executeAndRead(api, {
      prompt: 'Generate an opaque image.',
      transparent_background: false
    });

    expect(api.requests[0]?.body).toHaveProperty('background', 'opaque');
  });

  it.each([
    [true, 'transparent'],
    [false, 'opaque'],
    [null, undefined],
    [undefined, undefined]
  ] as const)('maps MAR transparency %s to OpenAI API background %s', async (flag, background) => {
    const api = await startApi(imageResponse(PNG));
    await executeAndRead(
      api,
      {
        prompt: 'Generate a PNG.',
        ...(flag === undefined ? {} : { transparent_background: flag })
      },
      { provider: 'OPENAI_API' }
    );
    expect(api.requests[0]?.body).toHaveProperty('output_format', 'png');
    if (background === undefined) expect(api.requests[0]?.body).not.toHaveProperty('background');
    else expect(api.requests[0]?.body).toHaveProperty('background', background);
    expect(api.requests[0]?.body).not.toHaveProperty('transparent_background');
  });

  it('treats null options as omitted and maps false transparency to opaque', async () => {
    const api = await startApi(imageResponse(PNG));
    await executeAndRead(api, {
      prompt: 'Keep legacy defaults.',
      referenced_image_paths: null,
      num_last_images_to_include: null,
      transparent_background: null
    });

    expect(api.requests[0]?.body).toMatchObject({
      background: 'opaque',
      quality: 'auto',
      size: 'auto'
    });
    expect(api.requests[0]?.body).not.toHaveProperty('output_format');
    expect(api.requests[0]?.body).not.toHaveProperty('frame_count');
    expect(api.requests[0]?.body).not.toHaveProperty('frame_duration_ms');
  });

  it.each(['CODEX', 'OPENAI_API', 'BYTED_ARK'])(
    'rejects empty file references without sending a generate or edit request (%s)',
    async (provider) => {
      const api = await startApi(imageResponse(PNG));
      for (const selectors of [
        { referenced_image_paths: [] },
        { referenced_image_paths: [], num_last_images_to_include: 1 }
      ]) {
        await expect(
          execute(api, { prompt: 'Edit this.', ...selectors }, { provider })
        ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' });
      }
      expect(api.requests).toHaveLength(0);
    }
  );

  it.each(['CODEX', 'OPENAI_API', 'BYTED_ARK'])(
    'rejects GIF arguments before a request and never saves GIF responses (%s)',
    async (provider) => {
      const api = await startApi(imageResponse(GIF));
      for (const gif of [{}, null])
        await expect(
          execute(api, { prompt: 'Animate this.', gif }, { provider })
        ).rejects.toMatchObject({
          code: 'MAR_AGENT_TOOL_INPUT_INVALID'
        });
      expect(api.requests).toHaveLength(0);
      await expect(execute(api, { prompt: 'Generate a PNG.' }, { provider })).rejects.toMatchObject(
        {
          code: 'MAR_AGENT_IMAGE_GENERATION_RESPONSE_INVALID'
        }
      );
      expect(api.requests).toHaveLength(1);
      for (const directory of directories) await expect(readdir(directory)).resolves.toEqual([]);
    }
  );

  it.each([
    { name: 'unknown signature', data: Buffer.from('not an image') },
    { name: 'truncated GIF signature', data: Buffer.from('GIF8') },
    { name: 'non-ASCII GIF signature', data: Buffer.from([0xc7, 0xc9, 0xc6, 0xb8, 0xb9, 0xe1]) },
    { name: 'truncated PNG signature', data: PNG.subarray(0, 4) }
  ])('rejects a bad image response ($name)', async ({ data }) => {
    const api = await startApi(imageResponse(data));
    await expect(execute(api, { prompt: 'Reject malformed output.' })).rejects.toMatchObject({
      code: 'MAR_AGENT_IMAGE_GENERATION_RESPONSE_INVALID'
    });
  });

  it('rejects invalid option types and unknown API keys before requesting', async () => {
    const api = await startApi(imageResponse(PNG));
    const invalidInputs: unknown[] = [
      { prompt: 'bad', transparent_background: 'true' },
      { prompt: 'bad', output_format: 'png' },
      { prompt: 'bad', output_compression: 80 },
      { prompt: 'bad', quality: 'high' },
      { prompt: 'bad', size: '1024x1024' },
      { prompt: 'bad', complexity: 'low' },
      { prompt: 'bad', frame_count: 2 },
      { prompt: 'bad', frame_duration_ms: 200 },
      { prompt: 'bad', markup_image_path: join(tmpdir(), 'markup.png') },
      { prompt: 'bad', background: 'transparent' },
      { prompt: 'bad', unexpected: true }
    ];

    for (const input of invalidInputs)
      await expect(execute(api, input)).rejects.toMatchObject({
        code: 'MAR_AGENT_TOOL_INPUT_INVALID'
      });
    expect(api.requests).toEqual([]);
  });

  it('keeps the Ark schema unchanged and rejects OpenAI-only transparency', async () => {
    expect(
      Object.keys(imageProviderAdapter('BYTED_ARK').tool.inputSchema.properties ?? {}).sort()
    ).toEqual(['num_last_images_to_include', 'prompt', 'referenced_image_paths']);
    const api = await startApi(imageResponse(PNG));
    await expect(
      execute(
        api,
        { prompt: 'Ark rejects this.', transparent_background: true },
        { provider: 'BYTED_ARK' }
      )
    ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' });
    expect(api.requests).toEqual([]);
  });

  it('does not expose sensitive upstream error text', async () => {
    const api = await startApi(
      {
        error: {
          code: 'invalid_request_error',
          message: 'Authorization: Bearer png-upstream-secret'
        }
      },
      400
    );
    const error = await execute(api, { prompt: 'Generate an image.' }).catch(
      (reason: unknown) => reason
    );
    expect(error).toMatchObject({ code: 'invalid_request_error' });
    expect(JSON.stringify(error)).not.toContain('png-upstream-secret');
  });
});
