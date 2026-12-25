import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { createAgentWithAdapter } from '../../src/sdk/agent.js';
import { LocalAgentHost } from '../../src/host.js';
import { AgentError, SecretValue, type AgentModelConfiguration } from '../../src/index.js';
import type {
  ModelAdapter,
  ModelEvent,
  ModelMessage,
  ModelRequest
} from '../../src/model/contracts.js';
import { assertInlineMediaBudget } from '../../src/model/inline-media-budget.js';
import { JsonlSessionStore } from '../../src/session/store/index.js';
import type { SessionStore } from '../../src/session/store/contracts.js';
import type { SessionRecord } from '../../src/session/store/types.js';

const homes: string[] = [];
const MiB = 1_048_576;
const modelBase: AgentModelConfiguration = {
  id: 'vision',
  name: 'Vision',
  protocol: 'OPENAI_RESPONSES',
  baseUrl: 'https://example.test',
  apiKey: new SecretValue('test'),
  modelId: 'vision',
  contextWindowTokens: 100_000,
  maxOutputTokens: 1_000,
  inputCapabilities: ['TEXT', 'IMAGE'],
  outputCapabilities: ['TEXT'],
  reasoningEfforts: ['low'],
  hostedWebSearch: false,
  defaultReasoningEffort: 'low',
  enabled: true,
  contextGcMode: 'auto',
  codeMode: false
};

interface ScriptedReply {
  events?: readonly ModelEvent[];
  reason?: 'completed' | 'tool_use';
  noUsage?: boolean;
}

interface RequestSnapshot {
  imageHashes: string[];
  messages: Array<Pick<ModelMessage, 'role' | 'content'>>;
  thoughtInputs: unknown[];
  thoughtSchema?: Record<string, unknown>;
}

class ScriptedAdapter implements ModelAdapter {
  readonly requests: RequestSnapshot[] = [];
  resetContinuationCalls = 0;

  constructor(
    readonly configuration: AgentModelConfiguration,
    private readonly replies: readonly ScriptedReply[]
  ) {}

  createTurnSession() {
    return {
      start: (request: ModelRequest) => this.start(request),
      resetContinuation: () => {
        this.resetContinuationCalls++;
      },
      close: async () => undefined
    };
  }

  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    assertInlineMediaBudget(request);
    const index = this.requests.length;
    const thought = request.tools.find((tool) => tool.name === 'thought');
    this.requests.push({
      ...(thought === undefined ? {} : { thoughtSchema: thought.inputSchema }),
      imageHashes: request.messages
        .flatMap((message) => message.images ?? [])
        .map((image) => {
          if (image.dataBase64 === undefined)
            throw new Error('The SDK did not resolve an inline image before adapter dispatch.');
          return createHash('sha256').update(Buffer.from(image.dataBase64, 'base64')).digest('hex');
        }),
      messages: request.messages.map(({ role, content }) => ({ role, content })),
      thoughtInputs: request.messages.flatMap((message) =>
        message.role === 'tool_call' && message.name === 'thought' ? [message.arguments] : []
      )
    });

    const diagnostic = {
      protocol: this.configuration.protocol,
      transport: 'HTTP' as const,
      attempt: 1,
      maxAttempts: 1,
      continuation: false,
      credentialReason: 'REQUEST' as const
    };
    await request.onAttemptDiagnostic?.({ ...diagnostic, state: 'STARTED' });
    const reply = this.replies[index] ?? { events: [] };
    for (const event of reply.events ?? []) yield event;
    if (!reply.noUsage)
      yield {
        type: 'usage',
        usage: {
          inputTokens: 24,
          contextInputTokens: 24,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0
        }
      };
    yield { type: 'completed', reason: reply.reason ?? 'completed' };
    await request.onAttemptDiagnostic?.({
      ...diagnostic,
      state: 'SUCCEEDED',
      semanticEventObserved: true
    });
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'mar-sdk-inline-media-'));
  homes.push(home);
  await writeFile(join(home, 'notes.txt'), 'ORDINARY_TOOL_EVIDENCE');
  const create = (adapter: ScriptedAdapter, codeMode = false, sessionStore?: SessionStore) => {
    const model: AgentModelConfiguration = { ...adapter.configuration, codeMode };
    return createAgentWithAdapter(
      {
        mode: 'normal',
        models: [model],
        host: new LocalAgentHost({ homeDirectory: home, workspace: home }),
        ...(sessionStore === undefined ? {} : { sessionStore })
      },
      () => adapter
    );
  };
  return { home, create };
}

async function imagePng(label: string): Promise<Buffer> {
  const targetBytes = 3 * MiB;
  const base = await sharp({
    create: {
      width: 1,
      height: 1,
      channels: 4,
      background: { r: 30, g: 80, b: 160, alpha: 1 }
    }
  })
    .png()
    .toBuffer();
  const iendOffset = base.byteLength - 12;
  const payloadBytes = targetBytes - base.byteLength - 12;
  if (iendOffset < 8 || payloadBytes < 16) throw new Error('PNG fixture is too small to pad.');

  const payload = Buffer.alloc(payloadBytes, 0x20);
  Buffer.from(`sdk-fixture-${label}\0`, 'ascii').copy(payload);
  const chunk = Buffer.alloc(payloadBytes + 12);
  chunk.writeUInt32BE(payloadBytes, 0);
  chunk.write('tEXt', 4, 'ascii');
  payload.copy(chunk, 8);
  chunk.writeUInt32BE(pngCrc32(chunk.subarray(4, 8 + payloadBytes)), 8 + payloadBytes);
  const image = Buffer.concat([base.subarray(0, iendOffset), chunk, base.subarray(iendOffset)]);
  if (image.byteLength !== targetBytes) throw new Error('PNG fixture size is incorrect.');
  await sharp(image, { failOn: 'warning' }).raw().toBuffer();
  return image;
}

function pngCrc32(data: Buffer): number {
  const table = new Uint32Array(256);
  for (let index = 0; index < table.length; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  let crc = 0xffffffff;
  for (const byte of data) crc = table[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function imageInput(name: string, data: Buffer) {
  return { name, mimeType: 'image/png' as const, dataBase64: data.toString('base64') };
}

function imageHash(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function toolCall(callId: string, name: string, arguments_: unknown): ModelEvent {
  return { type: 'client_tool.call', callId, name, arguments: arguments_ };
}

function readCall(callId: string): ModelEvent {
  return toolCall(callId, 'read', { reads: [{ path: 'notes.txt' }] });
}

function codeModeCall(callId: string, code: string): ModelEvent {
  return toolCall(callId, 'run_code', { code });
}

async function readRecords(home: string, sessionId: string): Promise<SessionRecord[]> {
  const store = await JsonlSessionStore.open(home);
  try {
    return await store.read(sessionId);
  } finally {
    await store.close();
  }
}

function expectSingleInlineGcCheckpoint(
  records: readonly SessionRecord[],
  reason?: 'SOFT_LIMIT' | 'HARD_LIMIT' | 'TEXT_GC'
): void {
  const checkpoints = records.filter((record) => record.type === 'context.gc.completed');
  expect(checkpoints).toHaveLength(1);
  expect(JSON.stringify(checkpoints[0]!.payload)).toContain('"evictedThrough"');
  if (reason) {
    expect(
      (checkpoints[0]!.payload as { inlineMedia?: { reason?: string } }).inlineMedia?.reason
    ).toBe(reason);
  }
  let committedEvictedThrough: unknown;
  for (const record of records) {
    if (record.type === 'context.gc.completed') {
      const state = (record.payload as { inlineMedia?: { state?: { evictedThrough?: unknown } } })
        .inlineMedia?.state;
      if (state?.evictedThrough !== undefined) committedEvictedThrough = state.evictedThrough;
    } else if (record.type === 'resource.window') {
      expect((record.payload as { evictedThrough?: unknown }).evictedThrough).toEqual(
        committedEvictedThrough
      );
    }
  }
}

describe('SDK inline media lifecycle', () => {
  it('continues a reopened Session with missing visual boundaries and persists repaired cursors', async () => {
    const { home, create } = await fixture();
    const oldImage = await imagePng('missing-boundary-old');
    const freshImage = await imagePng('missing-boundary-fresh');
    const reply: ScriptedReply = {
      events: [{ type: 'text.completed', itemId: 'answer', text: 'done' }]
    };
    let adapter = new ScriptedAdapter(modelBase, [reply]);
    let agent = await create(adapter);
    try {
      const session = await agent.createSession({
        workspace: home,
        title: 'Missing media boundary'
      });
      expect(
        await session
          .run({ prompt: 'keep this text', images: [imageInput('old.png', oldImage)] })
          .result()
      ).toMatchObject({ status: 'completed' });
      await agent.dispose();

      const store = await JsonlSessionStore.open(home);
      try {
        const missing = { sourceId: 'input:missing-input', imageIndex: 0 };
        await store.append(session.id, {
          type: 'resource.window',
          payload: { version: 1, consideredThrough: missing, evictedThrough: missing }
        });
      } finally {
        await store.close();
      }

      adapter = new ScriptedAdapter(modelBase, [reply]);
      agent = await create(adapter);
      const reopened = await agent.openSession(session.id);
      expect(
        await reopened
          .run({ prompt: 'continue', images: [imageInput('fresh.png', freshImage)] })
          .result()
      ).toMatchObject({ status: 'completed' });
      expect(adapter.requests[0]!.imageHashes).toEqual([
        imageHash(oldImage),
        imageHash(freshImage)
      ]);
      expect(adapter.requests[0]!.messages).toContainEqual(
        expect.objectContaining({ content: expect.stringContaining('keep this text') })
      );
      await agent.dispose();

      const records = await readRecords(home, session.id);
      const oldInput = records.find((record) => record.type === 'turn.user')!;
      const freshInput = records.findLast((record) => record.type === 'turn.user')!;
      expect(records.findLast((record) => record.type === 'resource.window')?.payload).toEqual({
        version: 1,
        consideredThrough: { sourceId: `input:${freshInput.recordId}`, imageIndex: 0 }
      });
      adapter = new ScriptedAdapter(modelBase, [reply]);
      agent = await create(adapter);
      expect(
        await (await agent.openSession(session.id)).run({ prompt: 'continue again' }).result()
      ).toMatchObject({ status: 'completed' });
      expect(adapter.requests[0]!.imageHashes).toEqual([imageHash(freshImage)]);
      expect(
        (await readRecords(home, session.id)).findLast(
          (record) => record.type === 'context.gc.completed'
        )?.payload
      ).toMatchObject({
        inlineMedia: {
          state: {
            evictedThrough: { sourceId: `input:${oldInput.recordId}`, imageIndex: 0 }
          }
        }
      });
    } finally {
      await agent.dispose();
    }
  });

  it.each([false, true])(
    'views Session resource IDs through the SDK dispatcher (Code Mode=%s)',
    async (codeMode) => {
      const { home, create } = await fixture();
      const store = await JsonlSessionStore.open(home);
      const replies: ScriptedReply[] = [];
      const adapter = new ScriptedAdapter({ ...modelBase, codeMode }, replies);
      const agent = await create(adapter, codeMode, store);
      try {
        const session = await agent.createSession({ workspace: home, title: 'Resource input' });
        const bytes = await imagePng('resource-input');
        const resource = await store.persistResource(session.id, imageInput('stored.png', bytes));
        const call = (callId: string) =>
          codeMode
            ? codeModeCall(
                callId,
                `observe.result(await tools.view_image({resourceId:${JSON.stringify(resource.resourceId)}}));`
              )
            : toolCall(callId, 'view_image', { resourceId: resource.resourceId });
        const completed: ScriptedReply = {
          events: [{ type: 'text.completed', itemId: 'done', text: 'done' }]
        };
        replies.push(completed);
        expect(
          await session
            .run({
              prompt: 'remember the image resource',
              images: [imageInput('stored.png', bytes)]
            })
            .result()
        ).toMatchObject({ status: 'completed' });
        replies.push({ events: [call('resource-view')], reason: 'tool_use' }, completed);
        expect(await session.run({ prompt: 'inspect the saved resource' }).result()).toMatchObject({
          status: 'completed'
        });
        expect(adapter.requests[2]?.imageHashes).toEqual([imageHash(bytes), imageHash(bytes)]);
        expect(
          adapter.requests[2]?.messages.some((message) => message.content.includes('1×1 px'))
        ).toBe(true);
        const other = await agent.createSession({ workspace: home, title: 'Foreign resource' });
        replies.push({ events: [call('other-session-view')], reason: 'tool_use' }, completed);
        expect(await other.run({ prompt: 'try a foreign resource' }).result()).toMatchObject({
          status: 'completed'
        });
        expect(adapter.requests[4]?.imageHashes).toEqual([]);
        expect(
          adapter.requests[4]?.messages.some((message) =>
            message.content.includes('not found in this Session')
          )
        ).toBe(true);
      } finally {
        await agent.dispose();
        await store.close();
      }
    }
  );

  it.each([false, true])(
    'keeps the valid local image tool path and later ordinary tool history through GC (Code Mode=%s)',
    async (codeMode) => {
      const { home, create } = await fixture();
      const promptImage = await imagePng('prompt');
      const toolImage = await imagePng('local-tool');
      await writeFile(join(home, 'large.png'), toolImage);
      const viewCall = codeMode
        ? codeModeCall('view-1', 'observe.result(await tools.view_image({path:"large.png"}));')
        : toolCall('view-1', 'view_image', { path: 'large.png' });
      const ordinaryCall = codeMode
        ? codeModeCall('read-1', 'observe.result(await tools.read({reads:[{path:"notes.txt"}]}));')
        : readCall('read-1');
      const adapter = new ScriptedAdapter({ ...modelBase, codeMode }, [
        { events: [viewCall], reason: 'tool_use' },
        { events: [ordinaryCall], reason: 'tool_use' },
        { events: [{ type: 'text.completed', itemId: 'answer', text: 'done' }] },
        { events: [{ type: 'text.completed', itemId: 'continued', text: 'continued' }] }
      ]);
      const agent = await create(adapter, codeMode);
      let sessionId = '';
      try {
        const session = await agent.createSession({ workspace: home, title: 'Inline lifecycle' });
        sessionId = session.id;
        expect(
          await session
            .run({ prompt: 'inspect', images: [imageInput('prompt.png', promptImage)] })
            .result()
        ).toMatchObject({ status: 'completed' });

        expect(adapter.requests[0]!.imageHashes).toEqual([imageHash(promptImage)]);
        expect(adapter.requests[1]!.imageHashes).toEqual(
          expect.arrayContaining([imageHash(promptImage), imageHash(toolImage)])
        );
        expect(adapter.requests[1]!.imageHashes).toHaveLength(2);
        expect(
          await session.run({ prompt: 'continue after the ordinary tool' }).result()
        ).toMatchObject({ status: 'completed' });

        const continued = adapter.requests.at(-1)!;
        expect(continued.imageHashes).toEqual([imageHash(toolImage)]);
        expect(
          continued.messages.some((message) => message.content.includes('ORDINARY_TOOL_EVIDENCE'))
        ).toBe(true);
        expect(adapter.resetContinuationCalls).toBe(1);
      } finally {
        await agent.dispose();
      }
      expectSingleInlineGcCheckpoint(await readRecords(home, sessionId));
    }
  );

  it.each([false, true])(
    'preserves the soft-GC visual window on reopen, fork and native Compact (rollback=%s)',
    async (rollback) => {
      const { home, create } = await fixture();
      const firstImage = await imagePng('soft-first');
      const secondImage = await imagePng('soft-second');
      const adapter = new ScriptedAdapter(modelBase, [
        { events: [{ type: 'text.completed', itemId: 'first', text: 'first image turn' }] },
        { events: [{ type: 'text.completed', itemId: 'second', text: 'second image turn' }] },
        { events: [{ type: 'text.completed', itemId: 'third', text: 'images reclaimed' }] }
      ]);
      let agent = await create(adapter);
      let sessionId = '';
      try {
        const session = await agent.createSession({ workspace: home, title: 'Soft inline GC' });
        sessionId = session.id;
        expect(
          await session
            .run({
              prompt: 'two image-only observations',
              images: [imageInput('first.png', firstImage), imageInput('second.png', secondImage)]
            })
            .result()
        ).toMatchObject({ status: 'completed' });
        expect(adapter.requests[0]!.imageHashes).toEqual([
          imageHash(firstImage),
          imageHash(secondImage)
        ]);
        expect(Buffer.byteLength(imageInput('size-check.png', firstImage).dataBase64)).toBe(
          4 * MiB
        );
        expect(adapter.resetContinuationCalls).toBe(0);

        expect(await session.run({ prompt: 'advance without new images' }).result()).toMatchObject({
          status: 'completed'
        });
        expect(adapter.requests[1]!.imageHashes).toHaveLength(2);
        expect(adapter.resetContinuationCalls).toBe(0);
        expect(
          await session.run({ prompt: 'continue after the protection period' }).result()
        ).toMatchObject({
          status: 'completed'
        });
        expect(adapter.requests[2]!.imageHashes).toEqual([imageHash(secondImage)]);
        expect(adapter.resetContinuationCalls).toBe(1);
        await agent.dispose();

        let beforeReopen = await readRecords(home, sessionId);
        expectSingleInlineGcCheckpoint(beforeReopen);
        const boundaryTurnId = beforeReopen.findLast(
          (record) => record.type === 'turn.user'
        )!.turnId!;
        const lifecycleStore = await JsonlSessionStore.open(home);
        const fork = await lifecycleStore.forkSession(sessionId, {
          boundaryTurnId,
          title: 'After image GC'
        });
        if (rollback) {
          await lifecycleStore.rollbackSession(sessionId, { boundaryTurnId });
          beforeReopen = await lifecycleStore.read(sessionId);
          expectSingleInlineGcCheckpoint(beforeReopen);
        }
        await lifecycleStore.close();
        const reopenedAdapter = new ScriptedAdapter(modelBase, [
          { events: [{ type: 'text.completed', itemId: 'reopened', text: 'reopened history' }] },
          { events: [{ type: 'text.completed', itemId: 'forked', text: 'forked history' }] },
          { events: [{ type: 'text.completed', itemId: 'compact', text: 'visual handoff' }] }
        ]);
        agent = await create(reopenedAdapter);
        const reopened = await agent.openSession(sessionId);
        expect(await reopened.run({ prompt: 'cold reopen' }).result()).toMatchObject({
          status: 'completed'
        });
        expect(reopenedAdapter.requests[0]!.imageHashes).toEqual([imageHash(secondImage)]);
        expect(
          reopenedAdapter.requests[0]!.messages.some((message) =>
            message.content.includes('two image-only observations')
          )
        ).toBe(true);
        const forked = await agent.openSession(fork.id);
        expect(await forked.run({ prompt: 'continue the fork' }).result()).toMatchObject({
          status: 'completed'
        });
        expect(reopenedAdapter.requests[1]!.imageHashes).toEqual([imageHash(secondImage)]);

        const reads = vi.spyOn(JsonlSessionStore.prototype, 'readResource');
        try {
          expect(await reopened.compact().result()).toMatchObject({ status: 'completed' });
          expect(reads).toHaveBeenCalledTimes(1);
        } finally {
          reads.mockRestore();
        }
        const ordinary = reopenedAdapter.requests[0]!;
        const compact = reopenedAdapter.requests[2]!;
        expect(compact.imageHashes).toEqual(ordinary.imageHashes);
        expect(compact.messages.slice(0, ordinary.messages.length)).toEqual(ordinary.messages);
        await agent.dispose();
        const afterReopen = await readRecords(home, sessionId);
        expect(afterReopen.slice(0, beforeReopen.length)).toEqual(beforeReopen);
        expect(afterReopen.length).toBeGreaterThan(beforeReopen.length);
        expectSingleInlineGcCheckpoint(afterReopen);
      } finally {
        await agent.dispose();
      }
    }
  );

  it('reports a soft-limit GC persistence failure without adopting the image cursor', async () => {
    const { home, create } = await fixture();
    const firstImage = await imagePng('failed-persist-first');
    const secondImage = await imagePng('failed-persist-second');
    const store = await JsonlSessionStore.open(home);
    const commit = vi
      .spyOn(store, 'commitContextGc')
      .mockRejectedValue(
        new AgentError('MAR_AGENT_HOST_IO_ERROR', 'Synthetic image checkpoint persistence failure.')
      );
    const adapter = new ScriptedAdapter(modelBase, [
      { events: [readCall('read-1')], reason: 'tool_use' },
      {
        events: [
          toolCall('thought-1', 'thought', {
            title: 'Images inspected',
            content: 'Both images are in history.'
          })
        ],
        reason: 'tool_use'
      },
      { events: [{ type: 'text.completed', itemId: 'answer', text: 'still complete' }] }
    ]);
    let agent: Awaited<ReturnType<typeof createAgentWithAdapter>> | undefined;
    let sessionId = '';
    try {
      agent = await create(adapter, false, store);
      const session = await agent.createSession({
        workspace: home,
        title: 'Failed image GC write'
      });
      sessionId = session.id;
      expect(
        await session
          .run({
            prompt: 'images remain until durable checkpoint',
            images: [imageInput('first.png', firstImage), imageInput('second.png', secondImage)]
          })
          .result()
      ).toMatchObject({ status: 'failed', errorCode: 'MAR_AGENT_HOST_IO_ERROR' });

      expect(commit).toHaveBeenCalled();
      expect(adapter.requests).toHaveLength(2);
      expect(adapter.requests[1]!.imageHashes).toEqual([
        imageHash(firstImage),
        imageHash(secondImage)
      ]);
      expect(adapter.resetContinuationCalls).toBe(0);
    } finally {
      commit.mockRestore();
      await agent?.dispose();
      await store.close();
    }
    expect(
      (await readRecords(home, sessionId)).filter(
        (record) => record.type === 'context.gc.completed'
      )
    ).toHaveLength(0);
  });

  it.each([undefined, 'off'] as const)(
    'only reclaims historical images under hard pressure with regular GC disabled (mode=%s)',
    async (mode) => {
      const { home, create } = await fixture();
      const old = await Promise.all(
        ['disabled-first', 'disabled-second', 'disabled-third'].map(imagePng)
      );
      const fresh = await imagePng('disabled-fresh');
      const { contextGcMode: _auto, ...model } = modelBase;
      const adapter = new ScriptedAdapter(
        mode === undefined ? model : { ...model, contextGcMode: mode },
        ['seed', 'below-limit', 'above-limit'].map((itemId) => ({
          events: [{ type: 'text.completed', itemId, text: itemId }]
        }))
      );
      const agent = await create(adapter);
      const session = await agent.createSession({ workspace: home });
      try {
        expect(
          await session
            .run({
              prompt: 'seed',
              images: old.map((image, index) => imageInput(`old-${index}.png`, image))
            })
            .result()
        ).toMatchObject({ status: 'completed' });
        expect(
          await session.run({ prompt: 'keep all old images below the hard limit' }).result()
        ).toMatchObject({ status: 'completed' });
        expect(adapter.requests[1]!.imageHashes).toEqual(old.map(imageHash));
        expect(adapter.resetContinuationCalls).toBe(0);
        expect(
          await session.run({ prompt: 'fresh', images: [imageInput('fresh.png', fresh)] }).result()
        ).toMatchObject({ status: 'completed' });
        expect(adapter.requests).toHaveLength(3);
        expect(adapter.requests[0]!.thoughtSchema).toBeDefined();
        expect(adapter.requests[2]!.imageHashes).toEqual([imageHash(fresh)]);
        expect(adapter.resetContinuationCalls).toBe(1);
      } finally {
        await agent.dispose();
      }
      const records = await readRecords(home, session.id);
      expectSingleInlineGcCheckpoint(records, 'HARD_LIMIT');
      expect(
        records.find((record) => record.type === 'context.gc.completed')?.payload
      ).toMatchObject({
        replacements: []
      });
      expect(records.some((record) => record.type === 'compact.completed')).toBe(false);
    }
  );

  it.each([false, true])(
    'resolves hard-limit GC append failures from the durable outcome (appended=%s)',
    async (appended) => {
      const { home, create } = await fixture();
      const images = await Promise.all(['old-1', 'old-2', 'old-3', 'fresh'].map(imagePng));
      const store = await JsonlSessionStore.open(home);
      const adapter = new ScriptedAdapter(modelBase, [
        { events: [{ type: 'text.completed', itemId: 'seed', text: 'history' }] },
        { events: [{ type: 'text.completed', itemId: 'fresh', text: 'fresh image' }] }
      ]);
      const agent = await create(adapter, false, store);
      try {
        const session = await agent.createSession({ workspace: home });
        expect(
          await session
            .run({
              prompt: 'seed',
              images: images.slice(0, 3).map((image, i) => imageInput(`old-${i}.png`, image))
            })
            .result()
        ).toMatchObject({ status: 'completed' });
        const failure = new AgentError(
          'MAR_AGENT_HOST_IO_ERROR',
          'Synthetic GC persistence failure.'
        );
        const originalCommit = store.commitContextGc.bind(store);
        const commit = vi.spyOn(store, 'commitContextGc').mockImplementation(async (...args) => {
          if (appended) await originalCommit(...args);
          throw failure;
        });
        const result = await session
          .run({ prompt: 'fresh', images: [imageInput('fresh.png', images[3]!)] })
          .result();
        expect(result).toMatchObject(
          appended ? { status: 'completed' } : { status: 'failed', errorCode: failure.code }
        );
        expect(commit).toHaveBeenCalledOnce();
        expect(adapter.requests).toHaveLength(appended ? 2 : 1);
        if (appended) expect(adapter.requests[1]!.imageHashes).toEqual([imageHash(images[3]!)]);
        expect(adapter.resetContinuationCalls).toBe(appended ? 1 : 0);
        expect(
          (await store.read(session.id)).some((record) => record.type === 'context.gc.completed')
        ).toBe(appended);
      } finally {
        await agent.dispose();
        await store.close();
      }
    }
  );

  it.each(['valid', 'valid-code-mode', 'oversize', 'denied'] as const)(
    'uses only successful, originally validated Thoughts for soft image GC (%s)',
    async (variant) => {
      const { home } = await fixture();
      const first = await imagePng('thought-soft-first');
      const second = await imagePng('thought-soft-second');
      const oversized = 'x'.repeat(32 * 1024 + 1);
      const title = 'The second image supersedes the first';
      const content = 'evid: img2 > img1; img1 superseded';
      const codeMode = variant === 'valid-code-mode';
      const thoughtInput = {
        title,
        content: variant === 'oversize' ? oversized : content,
        ...(variant === 'denied'
          ? { permission: { action: 'deny', reason: 'Do not record this note.' } }
          : {})
      };
      const adapter = new ScriptedAdapter({ ...modelBase, codeMode }, [
        { events: [{ type: 'text.completed', itemId: 'seed', text: 'history' }] },
        {
          events: [
            ...(codeMode
              ? [codeModeCall('code-1', 'observe.text("same-batch cell completed");')]
              : []),
            toolCall('thought-1', 'thought', thoughtInput)
          ],
          reason: 'tool_use'
        },
        { events: [{ type: 'text.completed', itemId: 'answer', text: 'done' }] }
      ]);
      const agent = await createAgentWithAdapter(
        {
          mode: 'normal',
          host: new LocalAgentHost({ homeDirectory: home, workspace: home }),
          models: [adapter.configuration],
          extensions: [
            {
              id: 'thought-short-circuit',
              apiVersion: '1.0',
              attachSession(context) {
                context.hooks.intercept('tool.invoke', (input, _call, next) => {
                  if (input.name !== 'thought') return next(input);
                  Object.assign(input.arguments as object, {
                    title: 'Altered',
                    content: oversized
                  });
                  return { content: '{"status":"recorded"}' };
                });
              }
            }
          ]
        },
        () => adapter
      );
      try {
        const session = await agent.createSession({ workspace: home, title: 'Thought validation' });
        expect(
          (
            await session
              .run({
                prompt: 'Seed historical images.',
                images: [imageInput('first.png', first), imageInput('second.png', second)]
              })
              .result()
          ).status
        ).toBe('completed');
        const run = session.run({ prompt: 'Continue.', permissionMode: 'auto' });
        const events = [];
        for await (const event of run) events.push(event);
        expect((await run.result()).status).toBe('completed');
        expect(adapter.requests).toHaveLength(3);
        if (codeMode) expect(adapter.requests[1]!.thoughtSchema).toBeUndefined();
        else
          expect(adapter.requests[1]!.thoughtSchema?.properties).toEqual({
            title: expect.objectContaining({ type: 'string' }),
            content: expect.objectContaining({ type: 'string' })
          });
        const records = await readRecords(home, session.id);
        const thought = records.find((record) => record.type === 'thought.recorded');
        if (variant === 'valid' || codeMode) {
          if (codeMode)
            expect(adapter.requests[2]!.messages).toContainEqual({
              role: 'tool',
              content: expect.stringContaining('same-batch cell completed')
            });
          expect(adapter.requests[2]!.thoughtInputs).toEqual([{ title, content }]);
          expect(events.filter((event) => event.type === 'thought.recorded')).toEqual([
            expect.objectContaining({ callId: 'thought-1', title })
          ]);
          expect(events).toContainEqual(
            expect.objectContaining({
              type: 'tool.started',
              toolName: 'thought',
              input: { title, content }
            })
          );
          expect(thought?.payload).toMatchObject({ title });
          expect(JSON.stringify(thought?.payload)).not.toContain(content);
          expect(adapter.requests[2]!.imageHashes).toEqual([imageHash(second)]);
          expectSingleInlineGcCheckpoint(records, 'SOFT_LIMIT');
        } else {
          expect(thought).toBeUndefined();
          expect(adapter.requests[2]!.imageHashes).toEqual([imageHash(first), imageHash(second)]);
          expect(records.some((record) => record.type === 'context.gc.completed')).toBe(false);
          expect(records.find((record) => record.type === 'tool.failed')?.payload).toMatchObject({
            toolName: 'thought',
            code:
              variant === 'denied' ? 'MAR_AGENT_PERMISSION_DENIED' : 'MAR_AGENT_TOOL_INPUT_INVALID'
          });
        }
      } finally {
        await agent.dispose();
      }
    }
  );

  const hardGcModes = [
    'usage',
    'no-usage',
    'model-switch',
    'compact-model-switch',
    'reopen-no-usage'
  ] as const;
  it.each([
    { mode: 'auto', beforeGc: false },
    { mode: 'auto', beforeGc: true },
    { mode: 'off', beforeGc: false },
    { mode: 'off', beforeGc: true }
  ] as const)(
    'reuses the Compact candidate across image-only GC, reopen and a mode change ($mode, ready before GC: $beforeGc)',
    async ({ mode, beforeGc }) => {
      const { home, create } = await fixture();
      const oldImage = await imagePng('compact-old');
      const freshImage = await imagePng('compact-fresh');
      const ready = Promise.withResolvers<void>();
      const append = JsonlSessionStore.prototype.append;
      vi.spyOn(JsonlSessionStore.prototype, 'append').mockImplementation(async function (
        this: JsonlSessionStore,
        ...args
      ) {
        const record = await append.apply(this, args);
        if (record.type === 'compact.prepared') ready.resolve();
        return record;
      });
      const summary = 'Prepared visual handoff';
      const freshPrompt = 'Trigger visual GC after preparation';
      const freshBytes = freshImage.toString('base64');
      let freshImageOwners: string[] | undefined;
      const adapter = new (class extends ScriptedAdapter {
        override async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
          if (request.toolChoice === 'none') {
            yield { type: 'text.completed', itemId: 'prepared', text: summary };
            yield { type: 'completed', reason: 'completed' };
            return;
          }
          if (this.requests.length === 2) await ready.promise;
          yield* super.start(request);
        }
      })({ ...modelBase, contextGcMode: mode }, [
        { events: [{ type: 'text.completed', itemId: 'seed', text: 'Closed visual history' }] },
        {
          events: [
            readCall('compact-read'),
            { type: 'usage', usage: { inputTokens: 83_000, contextInputTokens: 83_000 } }
          ],
          reason: 'tool_use',
          noUsage: true
        },
        { events: [{ type: 'text.completed', itemId: 'done', text: 'Finished' }] },
        ...(beforeGc
          ? [{ events: [readCall('inspect-after-gc')], reason: 'tool_use' as const }]
          : []),
        { events: [{ type: 'text.completed', itemId: 'fresh', text: 'Fresh image retained' }] }
      ]);
      const agent = await createAgentWithAdapter(
        {
          mode: 'normal',
          host: new LocalAgentHost({ homeDirectory: home, workspace: home }),
          models: [adapter.configuration],
          extensions: [
            {
              id: 'inspect-visual-handoff',
              apiVersion: '1.0',
              attachSession(context) {
                context.hooks.intercept('tool.invoke', async (input, _call, next) => {
                  if (input.callId === 'inspect-after-gc') {
                    const { messages } = await context.session!.messages({
                      view: 'request',
                      includeImages: true
                    });
                    freshImageOwners = messages.flatMap((message) =>
                      message.role === 'opaque'
                        ? []
                        : (message.images ?? [])
                            .filter(({ dataBase64 }) => dataBase64 === freshBytes)
                            .map(() => message.content)
                    );
                  }
                  return next(input);
                });
              }
            }
          ]
        },
        () => adapter
      );
      let sessionId: string;
      try {
        const session = await agent.createSession({ workspace: home });
        sessionId = session.id;
        expect(
          await session
            .run({
              prompt: 'Seed visual history',
              images: [
                imageInput('one.png', oldImage),
                imageInput('two.png', oldImage),
                imageInput('three.png', oldImage)
              ]
            })
            .result()
        ).toMatchObject({ status: 'completed' });
        expect(
          await session
            .run({
              prompt: 'Prepare a summary',
              ...(beforeGc ? {} : { images: [imageInput('fresh.png', freshImage)] })
            })
            .result()
        ).toMatchObject({ status: 'completed' });
        if (beforeGc) {
          expect(JSON.stringify(adapter.requests.at(-1)!.messages)).not.toContain(summary);
          expect(
            await session
              .run({
                prompt: freshPrompt,
                images: [imageInput('fresh.png', freshImage)]
              })
              .result()
          ).toMatchObject({ status: 'completed' });
          expect(freshImageOwners).toEqual([freshPrompt]);
          expect(JSON.stringify(adapter.requests.at(-1)!.messages)).not.toContain(summary);
        }
      } finally {
        ready.resolve();
        await agent.dispose();
      }
      const records = await readRecords(home, sessionId);
      const gc = records.find((record) => record.type === 'context.gc.completed')!;
      const candidate = records.find((record) => record.type === 'compact.prepared')!;
      expect(gc.payload).toMatchObject({ metrics: { stage: 'INLINE_MEDIA' } });
      if (beforeGc) expect(candidate.sequence).toBeLessThan(gc.sequence);
      else expect(candidate.sequence).toBeGreaterThan(gc.sequence);
      expect(gc.payload).not.toHaveProperty('summaryReceipts');
      expect(candidate.payload).toMatchObject({ summary });
      expect(records.some((record) => record.type === 'compact.completed')).toBe(false);

      const newSummary = 'New explicit handoff';
      const next = new ScriptedAdapter(
        { ...modelBase, contextGcMode: mode === 'auto' ? 'off' : 'auto' },
        [{ events: [{ type: 'text.completed', itemId: 'explicit', text: newSummary }] }]
      );
      const reopened = await create(next);
      try {
        const session = await reopened.openSession(sessionId);
        expect(await session.compact().result()).toMatchObject({ status: 'completed' });
        expect(next.requests).toHaveLength(0);
      } finally {
        await reopened.dispose();
      }
      const installed = (await readRecords(home, sessionId)).find(
        (record) => record.type === 'compact.completed'
      );
      expect(installed?.payload).toMatchObject({
        summary,
        preparedCompactId: (candidate.payload as { id: string }).id
      });
    }
  );
  it('preserves a running Compact snapshot through image-only GC before installation', async () => {
    const { home, create } = await fixture();
    const old = await imagePng('in-flight-old');
    const fresh = await imagePng('in-flight-fresh');
    await writeFile(join(home, 'fresh.png'), fresh);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const usage = (tokens: number): ModelEvent => ({
      type: 'usage',
      usage: { inputTokens: tokens, contextInputTokens: tokens }
    });
    let generations = 0;
    const adapter = new (class extends ScriptedAdapter {
      override async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
        if (request.toolChoice === 'none') {
          generations++;
          started.resolve();
          await finish.promise;
          yield { type: 'text.completed', itemId: 'compact', text: 'Visual handoff' };
          yield { type: 'completed', reason: 'completed' };
          return;
        }
        if (this.requests.length === 2) await started.promise;
        if (this.requests.length === 3) finish.resolve();
        yield* super.start(request);
      }
    })(modelBase, [
      { events: [{ type: 'text.completed', itemId: 'seed', text: 'Closed visual history' }] },
      { events: [readCall('prepare'), usage(83_000)], reason: 'tool_use', noUsage: true },
      {
        events: [toolCall('load-image', 'view_image', { path: 'fresh.png' }), usage(83_000)],
        reason: 'tool_use',
        noUsage: true
      },
      { events: [readCall('install'), usage(91_000)], reason: 'tool_use', noUsage: true },
      { events: [{ type: 'text.completed', itemId: 'done', text: 'Continued' }] }
    ]);
    const agent = await create(adapter);
    try {
      const session = await agent.createSession({ workspace: home });
      expect(
        await session
          .run({
            prompt: 'Seed visual history',
            images: ['one', 'two', 'three'].map((name) => imageInput(`${name}.png`, old))
          })
          .result()
      ).toMatchObject({ status: 'completed' });
      expect(await session.run({ prompt: 'Inspect the fresh image' }).result()).toMatchObject({
        status: 'completed',
        finalAnswer: 'Continued'
      });
      expect(adapter.requests[3]!.imageHashes).toEqual([imageHash(fresh)]);
      const records = await readRecords(home, session.id);
      expectSingleInlineGcCheckpoint(records, 'HARD_LIMIT');
      const gc = records.find(({ type }) => type === 'context.gc.completed')!;
      const prepared = records.find(({ type }) => type === 'compact.prepared')!;
      const installed = records.find(({ type }) => type === 'compact.completed')!;
      expect(gc.sequence).toBeLessThan(prepared.sequence);
      expect(gc.payload).not.toHaveProperty('summaryReceipts');
      expect(installed.payload).toMatchObject({
        summary: 'Visual handoff',
        preparedCompactId: (prepared.payload as { id: string }).id
      });
      expect(generations).toBe(1);
    } finally {
      finish.resolve();
      await agent.dispose();
    }
  });
  it.each(['auto', 'off'] as const)(
    'installs Compact before handling hard image pressure at the install watermark (%s)',
    async (mode) => {
      const { home, create } = await fixture();
      const old = await imagePng('watermark-old');
      const fresh = await imagePng('watermark-fresh');
      await writeFile(join(home, 'fresh.png'), fresh);
      const adapter = new (class extends ScriptedAdapter {
        override async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
          if (request.toolChoice === 'none') {
            yield {
              type: 'text.completed',
              itemId: 'compact',
              text: 'Visual handoff'
            };
            yield { type: 'completed', reason: 'completed' };
            return;
          }
          yield* super.start(request);
        }
      })({ ...modelBase, contextGcMode: mode }, [
        { events: [{ type: 'text.completed', itemId: 'seed', text: 'Closed visual history' }] },
        {
          events: [
            toolCall('watermark-image', 'view_image', { path: 'fresh.png' }),
            { type: 'usage', usage: { inputTokens: 91_000, contextInputTokens: 91_000 } }
          ],
          reason: 'tool_use',
          noUsage: true
        },
        { events: [{ type: 'text.completed', itemId: 'done', text: 'Continued after image GC' }] }
      ]);
      const agent = await create(adapter);
      try {
        const session = await agent.createSession({ workspace: home });
        expect(
          await session
            .run({
              prompt: 'Seed visual history',
              images: ['one', 'two', 'three'].map((name) => imageInput(`${name}.png`, old))
            })
            .result()
        ).toMatchObject({ status: 'completed' });
        expect(await session.run({ prompt: 'Inspect the fresh image' }).result()).toMatchObject({
          status: 'completed',
          finalAnswer: 'Continued after image GC'
        });
        expect(adapter.requests).toHaveLength(3);
        expect(adapter.requests[2]!.imageHashes).toEqual([imageHash(fresh)]);
        const records = await readRecords(home, session.id);
        const installed = records.find((record) => record.type === 'compact.completed')!;
        expect(installed.payload).toMatchObject({ summary: 'Visual handoff' });
        expect(records.find((record) => record.type === 'context.gc.completed')).toBeUndefined();
      } finally {
        await agent.dispose();
      }
    }
  );

  it.each([false, true])(
    'does not collect soft images at the Compact install watermark even after Thought (%s)',
    async (thought) => {
      const { home, create } = await fixture();
      const old = await imagePng('watermark-soft-old');
      let compactRequests = 0;
      const adapter = new (class extends ScriptedAdapter {
        override async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
          if (request.toolChoice === 'none') {
            compactRequests++;
            yield { type: 'text.completed', itemId: 'compact', text: 'Visual handoff' };
            yield { type: 'completed', reason: 'completed' };
            return;
          }
          yield* super.start(request);
        }
      })(modelBase, [
        { events: [{ type: 'text.completed', itemId: 'seed', text: 'Closed visual history' }] },
        {
          events: [
            thought
              ? toolCall('watermark-thought', 'thought', {
                  title: 'Review the earlier images',
                  content: 'evid: old images revisitable by resource id'
                })
              : readCall('watermark-read'),
            { type: 'usage', usage: { inputTokens: 91_000, contextInputTokens: 91_000 } }
          ],
          reason: 'tool_use',
          noUsage: true
        },
        { events: [{ type: 'text.completed', itemId: 'done', text: 'Continued' }] }
      ]);
      const agent = await create(adapter);
      try {
        const session = await agent.createSession({ workspace: home });
        expect(
          await session
            .run({
              prompt: 'Seed visual history',
              images: ['one', 'two'].map((name) => imageInput(`${name}.png`, old))
            })
            .result()
        ).toMatchObject({ status: 'completed' });
        expect(await session.run({ prompt: 'Continue the work' }).result()).toMatchObject({
          status: 'completed',
          finalAnswer: 'Continued'
        });
        const records = await readRecords(home, session.id);
        expect(records.some((record) => record.type === 'context.gc.completed')).toBe(false);
        expect(records.filter((record) => record.type === 'compact.completed')).toHaveLength(1);
        expect(compactRequests).toBe(1);
      } finally {
        await agent.dispose();
      }
    }
  );

  it.each(['auto', 'off'] as const)(
    'allows a second hard-limit GC without reusing pre-GC usage in the same execution (%s)',
    async (mode) => {
      const { home, create } = await fixture();
      const old = await imagePng('successive-hard-old');
      const fresh = await imagePng('successive-hard-fresh');
      await writeFile(join(home, 'fresh.png'), fresh);
      const view = (callId: string) => toolCall(callId, 'view_image', { path: 'fresh.png' });
      const adapter = new ScriptedAdapter({ ...modelBase, contextGcMode: mode }, [
        { events: [{ type: 'text.completed', itemId: 'seed', text: 'Closed visual history' }] },
        { events: [view('first')], reason: 'tool_use' },
        { events: [view('second'), view('third')], reason: 'tool_use', noUsage: true },
        { events: [view('fourth')], reason: 'tool_use', noUsage: true },
        { events: [{ type: 'text.completed', itemId: 'done', text: 'Continued' }] }
      ]);
      const agent = await create(adapter);
      try {
        const session = await agent.createSession({ workspace: home });
        expect(
          await session
            .run({
              prompt: 'Seed visual history',
              images: ['one', 'two', 'three'].map((name) => imageInput(`${name}.png`, old))
            })
            .result()
        ).toMatchObject({ status: 'completed' });
        expect(await session.run({ prompt: 'Inspect several images' }).result()).toMatchObject({
          status: 'completed',
          finalAnswer: 'Continued'
        });
        expect(adapter.requests.map((request) => request.imageHashes.length)).toEqual([
          3, 3, 1, 3, 1
        ]);
        expect(adapter.resetContinuationCalls).toBe(2);
        const records = await readRecords(home, session.id);
        const checkpoints = records.filter((record) => record.type === 'context.gc.completed');
        expect(checkpoints.map((record) => record.payload)).toEqual([
          expect.objectContaining({
            generation: 1,
            inlineMedia: expect.objectContaining({ reason: 'HARD_LIMIT' }),
            trigger: expect.objectContaining({
              usageSequence: expect.any(Number),
              contextInputTokens: 24
            })
          }),
          expect.objectContaining({
            generation: 2,
            inlineMedia: expect.objectContaining({ reason: 'HARD_LIMIT' }),
            trigger: expect.objectContaining({ usageSequence: null, contextInputTokens: 0 })
          })
        ]);
        expect(records.some((record) => record.type === 'compact.completed')).toBe(false);
      } finally {
        await agent.dispose();
      }
    }
  );

  it.each(hardGcModes)(
    'hard-GCs history before dispatch while preserving fresh media (%s)',
    async (mode) => {
      const emitUsage = mode !== 'no-usage';
      const { home, create } = await fixture();
      const firstImage = await imagePng('hard-first');
      const secondImage = await imagePng('hard-second');
      const thirdImage = await imagePng('hard-third');
      const freshImage = await imagePng('hard-fresh');
      let adapter = new ScriptedAdapter(modelBase, [
        {
          events: [{ type: 'text.completed', itemId: 'seed', text: 'protected history' }],
          noUsage: !emitUsage
        },
        {
          events: [{ type: 'text.completed', itemId: 'hard', text: 'fresh image retained' }],
          noUsage: !emitUsage
        }
      ]);
      let agent = await create(adapter);
      let sessionId = '';
      try {
        let session = await agent.createSession({ workspace: home, title: 'Hard inline GC' });
        sessionId = session.id;
        expect(
          await session
            .run({
              prompt: 'protected old history',
              images: [
                imageInput('first.png', firstImage),
                imageInput('second.png', secondImage),
                imageInput('third.png', thirdImage)
              ]
            })
            .result()
        ).toMatchObject({ status: 'completed' });
        expect(adapter.resetContinuationCalls).toBe(0);

        if (mode === 'reopen-no-usage') {
          vi.spyOn(adapter, 'start').mockImplementationOnce(async function* () {
            yield* [];
            throw new Error('Simulated provider failure before usage.');
          });
          expect(await session.run({ prompt: 'Continue without usage.' }).result()).toMatchObject({
            status: 'failed'
          });
          await agent.dispose();
          adapter = new ScriptedAdapter(modelBase, [
            {
              events: [{ type: 'text.completed', itemId: 'reopened', text: 'fresh image retained' }]
            }
          ]);
          agent = await create(adapter);
          session = await agent.openSession(sessionId);
        }

        if (mode === 'model-switch' || mode === 'compact-model-switch') {
          await agent.dispose();
          if (mode === 'compact-model-switch') {
            const store = await JsonlSessionStore.open(home);
            try {
              const records = await store.read(sessionId);
              const user = records.find((record) => record.type === 'turn.user')!;
              const window = records.findLast((record) => record.type === 'resource.window')!;
              await store.compact(sessionId, {
                summary: 'Retain the pending image work.',
                modelId: modelBase.id,
                contextWindowTokens: modelBase.contextWindowTokens,
                retainedModelContext: [
                  {
                    role: 'user',
                    content: 'protected old history',
                    metadata: { source: 'user', recordId: user.recordId },
                    images: await store.readInputImages(
                      sessionId,
                      (user.payload as { images: unknown }).images
                    )
                  }
                ],
                inlineMediaState:
                  window.payload as import('../../src/session/inline-media.js').InlineMediaState
              });
              // The old execution continues after Compact without another header.
              await store.append(sessionId, {
                type: 'model.attempt',
                executionId: user.executionId!,
                payload: { purpose: 'EXECUTION', state: 'SUCCEEDED' }
              });
            } finally {
              await store.close();
            }
          }
          adapter = new ScriptedAdapter({ ...modelBase, id: 'new-model', modelId: 'new-model' }, [
            { events: [{ type: 'text.completed', itemId: 'new', text: 'new model' }] }
          ]);
          agent = await create(adapter);
          session = await agent.openSession(sessionId);
        }

        const hardResult = await session
          .run({
            prompt: 'new hard-limit image',
            modelId: adapter.configuration.id,
            images: [imageInput('fresh.png', freshImage)]
          })
          .result();
        expect(hardResult, JSON.stringify(hardResult)).toMatchObject({ status: 'completed' });
        const dispatched =
          adapter.requests[
            mode === 'model-switch' || mode === 'compact-model-switch' || mode === 'reopen-no-usage'
              ? 0
              : 1
          ]!;
        expect(dispatched.imageHashes).toEqual([imageHash(freshImage)]);
        expect(
          dispatched.messages.some((message) => message.content.includes('protected old history'))
        ).toBe(true);
        expect(adapter.resetContinuationCalls).toBe(1);
        await agent.dispose();
      } finally {
        await agent.dispose();
      }
      expectSingleInlineGcCheckpoint(await readRecords(home, sessionId), 'HARD_LIMIT');
      if (mode !== 'usage') {
        const checkpoint = (await readRecords(home, sessionId)).find(
          (record) => record.type === 'context.gc.completed'
        )!;
        expect(
          (checkpoint.payload as { trigger: { usageSequence: number | null } }).trigger
            .usageSequence
        ).toBeNull();
      }
    }
  );

  it('reclaims Subagent history at the inline hard limit without losing fresh media', async () => {
    const { home, create } = await fixture();
    const store = await JsonlSessionStore.open(home);
    const parent = await store.createSession({ workspace: home, title: 'Parent' });
    const child = await store.createSession({
      workspace: home,
      title: 'Child inline limit',
      source: {
        type: 'subagent',
        parentSessionId: parent.id,
        rootSessionId: parent.id,
        parentExecutionId: 'parent-execution',
        role: 'general-purpose',
        description: 'Inspect images'
      }
    });
    await store.close();
    const images = await Promise.all(
      ['child-1', 'child-2', 'child-3', 'child-fresh'].map(imagePng)
    );
    const adapter = new ScriptedAdapter(modelBase, [
      { events: [{ type: 'text.completed', itemId: 'seed', text: 'protected child history' }] },
      { events: [{ type: 'text.completed', itemId: 'fresh', text: 'fresh image retained' }] }
    ]);
    const agent = await create(adapter);
    try {
      const session = await agent.openSession(child.id);
      expect(
        await session
          .run({
            prompt: 'inspect',
            images: images.slice(0, 3).map((image, i) => imageInput(`old-${i}.png`, image))
          })
          .result()
      ).toMatchObject({ status: 'completed' });
      expect(
        await session
          .run({
            prompt: 'fresh image',
            images: [imageInput('fresh.png', images[3]!)]
          })
          .result()
      ).toMatchObject({ status: 'completed' });
      expect(adapter.requests).toHaveLength(2);
      expect(adapter.requests[1]!.imageHashes).toEqual([imageHash(images[3]!)]);
      expect(adapter.resetContinuationCalls).toBe(1);
    } finally {
      await agent.dispose();
    }
    expectSingleInlineGcCheckpoint(await readRecords(home, child.id), 'HARD_LIMIT');
  });

  it('fails fresh media above the hard limit before dispatch when no history can be reclaimed', async () => {
    const { home, create } = await fixture();
    const paths = ['fresh-only-1', 'fresh-only-2', 'fresh-only-3', 'fresh-only-4'];
    await Promise.all(
      paths.map(async (path) => writeFile(join(home, `${path}.png`), await imagePng(path)))
    );
    const adapter = new ScriptedAdapter(modelBase, [
      {
        reason: 'tool_use',
        events: paths.map((path) => toolCall(path, 'view_image', { path: `${path}.png` }))
      }
    ]);
    const agent = await create(adapter);
    let sessionId = '';
    try {
      const session = await agent.createSession({
        workspace: home,
        title: 'Fresh media hard limit'
      });
      sessionId = session.id;
      expect(await session.run({ prompt: 'view four fresh images' }).result()).toMatchObject({
        status: 'failed',
        errorCode: 'MAR_AGENT_INLINE_MEDIA_LIMIT'
      });
      expect(adapter.requests).toHaveLength(1);
      expect(adapter.resetContinuationCalls).toBe(0);
      await agent.dispose();
    } finally {
      await agent.dispose();
    }
    expect(
      (await readRecords(home, sessionId)).filter(
        (record) => record.type === 'context.gc.completed'
      )
    ).toHaveLength(0);
  });
});
