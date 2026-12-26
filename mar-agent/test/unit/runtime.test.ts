import { homes, model, HistoryAdapter } from './support/runtime-fixture.js';
import { activeSessionDirectory } from '../support/jsonl-session-path.js';
import { baseMessages, effectiveInstructions } from './support/model-context.js';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LocalAgentHost } from '../../src/host.js';
import { AgentError, type AgentModelConfiguration } from '../../src/index.js';
import { observeModelStreamEvent } from '../../src/model/sse.js';
import { modelRetryMaxAttempts } from '../../src/model/http.js';
import { createAgentWithAdapter as createMarAgent } from '../../src/sdk/agent.js';
import {
  type ModelAdapter,
  type ModelEvent,
  type ModelRequest
} from '../../src/model/contracts.js';
import { JsonlSessionStore } from '../../src/session/store/index.js';

class ScriptedAdapter implements ModelAdapter {
  readonly configuration = model;
  calls = 0;
  async *start(): AsyncIterable<ModelEvent> {
    this.calls++;
    yield { type: 'response.started', responseId: `r${this.calls}` };
    if (this.calls === 1) {
      yield {
        type: 'client_tool.call',
        callId: 'c1',
        name: 'read',
        arguments: { reads: [{ path: 'input.txt' }] }
      };
      yield { type: 'completed', reason: 'tool_use' };
    } else {
      yield { type: 'text.delta', itemId: 'm1', phase: 'final_answer', delta: 'fin' };
      await new Promise((resolve) => setTimeout(resolve, 5));
      yield { type: 'text.delta', itemId: 'm1', phase: 'final_answer', delta: 'ished' };
      yield { type: 'text.completed', itemId: 'm1', text: 'finished' };
      yield { type: 'usage', usage: { outputTokens: 8 } };
      yield { type: 'completed', reason: 'completed' };
    }
  }
}
class CommentaryAdapter implements ModelAdapter {
  readonly configuration = model;
  calls = 0;
  async *start(): AsyncIterable<ModelEvent> {
    this.calls++;
    if (this.calls === 1) {
      yield { type: 'text.delta', itemId: 'progress', phase: 'commentary', delta: 'Checking.' };
      yield {
        type: 'text.completed',
        itemId: 'progress',
        phase: 'commentary',
        text: 'Checking.'
      };
      yield {
        type: 'client_tool.call',
        callId: 'read',
        name: 'read',
        arguments: { reads: [{ path: 'input.txt' }] }
      };
      yield { type: 'completed', reason: 'tool_use' };
      return;
    }
    yield { type: 'text.delta', itemId: 'answer', phase: 'final_answer', delta: 'Done.' };
    yield {
      type: 'text.completed',
      itemId: 'answer',
      phase: 'final_answer',
      text: 'Done.'
    };
    yield { type: 'completed', reason: 'completed' };
  }
}
class WorkflowAdapter implements ModelAdapter {
  readonly configuration = model;
  calls = 0;
  readonly requests: ModelRequest[] = [];
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    this.calls++;
    if (this.calls === 1) {
      yield {
        type: 'client_tool.call',
        callId: 'sleep',
        name: 'sleep',
        arguments: { durationMs: 1 }
      };
      yield { type: 'completed', reason: 'tool_use' };
    } else if (this.calls === 2) {
      yield {
        type: 'client_tool.call',
        callId: 'question',
        name: 'question',
        arguments: {
          questions: [
            {
              id: 'choice',
              header: 'Choice',
              question: 'Choose',
              options: [
                { label: 'A', description: 'Use A' },
                { label: 'B', description: 'Use B' }
              ]
            }
          ]
        }
      };
      yield { type: 'completed', reason: 'tool_use' };
    } else {
      yield { type: 'text.completed', itemId: 'final', text: 'selected' };
      yield { type: 'completed', reason: 'completed' };
    }
  }
}
class TitleAdapter implements ModelAdapter {
  readonly configuration = model;
  readonly requests: ModelRequest[] = [];
  constructor(private readonly failTitle = false) {}
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (request.system.includes('session title generator')) {
      if (this.failTitle) throw new Error('title unavailable');
      yield {
        type: 'text.completed',
        itemId: 'title',
        text: `<think>hidden</think>\n  ${'Title'.repeat(12)}  `
      };
      yield { type: 'completed', reason: 'completed' };
      return;
    }
    yield { type: 'text.completed', itemId: 'answer', text: 'done' };
    yield { type: 'completed', reason: 'completed' };
  }
}
class ParallelToolsAdapter implements ModelAdapter {
  readonly configuration = model;
  readonly requests: ModelRequest[] = [];
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (this.requests.length === 1) {
      yield {
        type: 'client_tool.call',
        callId: 'first',
        name: 'read',
        arguments: { reads: [{ path: 'a.txt' }] }
      };
      yield {
        type: 'client_tool.call',
        callId: 'second',
        name: 'read',
        arguments: { reads: [{ path: 'b.txt' }] }
      };
      yield { type: 'completed', reason: 'tool_use' };
      return;
    }
    yield { type: 'text.completed', itemId: 'answer', text: 'done' };
    yield { type: 'completed', reason: 'completed' };
  }
}
class ParallelExecToolsAdapter implements ModelAdapter {
  readonly configuration = model;
  readonly requests: ModelRequest[] = [];
  async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    if (this.requests.length === 1) {
      yield {
        type: 'client_tool.call',
        callId: 'exec-first',
        name: 'run_command',
        arguments: {
          command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => process.stdout.write('first'), 100)"`
        }
      };
      yield {
        type: 'client_tool.call',
        callId: 'exec-second',
        name: 'run_command',
        arguments: {
          command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('second')"`
        }
      };
      yield { type: 'completed', reason: 'tool_use' };
      return;
    }
    yield { type: 'text.completed', itemId: 'answer', text: 'done' };
    yield { type: 'completed', reason: 'completed' };
  }
}

describe('agent runtime', () => {
  it('offers view_image only to vision models, forwards pixels, and never persists base64', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-image-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const imageBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    await writeFile(join(workspace, 'pixel.png'), Buffer.from(imageBase64, 'base64'));
    const visionModel: AgentModelConfiguration = {
      ...model,
      id: 'vision',
      inputCapabilities: ['TEXT', 'IMAGE']
    };
    class ImageAdapter implements ModelAdapter {
      readonly configuration = visionModel;
      readonly requests: ModelRequest[] = [];
      async *start(request: ModelRequest): AsyncIterable<ModelEvent> {
        this.requests.push(request);
        if (this.requests.length === 1) {
          expect(request.tools.map((tool) => tool.name)).toContain('view_image');
          expect(request.images).toBeUndefined();
          expect(
            request.messages.find(
              (message) => message.role === 'user' && message.content === 'view image'
            )
          ).toMatchObject({ images: [{ mimeType: 'image/png', dataBase64: imageBase64 }] });
          yield {
            type: 'client_tool.call',
            callId: 'image',
            name: 'view_image',
            arguments: { path: 'pixel.png' }
          };
          yield { type: 'completed', reason: 'tool_use' };
          return;
        }
        expect(request.messages.at(-1)).toMatchObject({
          role: 'tool',
          images: [{ mimeType: 'image/png', dataBase64: imageBase64 }]
        });
        expect(
          request.messages.slice(0, -1).flatMap((message) => message.images ?? [])
        ).toMatchObject([{ mimeType: 'image/png', dataBase64: imageBase64 }]);
        expect(request.promptCacheKey).toBe(this.requests[0]?.promptCacheKey);
        expect(request.tools.map((tool) => tool.name)).toEqual(
          this.requests[0]?.tools.map((tool) => tool.name)
        );
        yield { type: 'text.completed', itemId: 'answer', text: 'seen' };
        yield { type: 'completed', reason: 'completed' };
      }
    }
    const adapter = new ImageAdapter();
    const host = new LocalAgentHost({ homeDirectory: home, workspace });
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host,
        models: [visionModel]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Image' });
    await expect(
      session
        .run({
          prompt: 'view image',
          images: [{ name: 'pixel.png', mimeType: 'image/png', dataBase64: imageBase64 }]
        })
        .result()
    ).resolves.toMatchObject({ status: 'completed', finalAnswer: 'seen' });
    const persisted = await readFile(
      join(await activeSessionDirectory(home, session.id), 'events-000001.jsonl'),
      'utf8'
    );
    const userRecord = persisted
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type?: string; payload?: unknown })
      .find((record) => record.type === 'turn.user');
    expect(userRecord?.payload).toMatchObject({
      prompt: 'view image',
      images: [
        {
          name: 'pixel.png',
          mimeType: 'image/png',
          byteSize: 68,
          resourceInputVersion: 1,
          resourceId: expect.stringMatching(/^[a-f0-9]{64}$/u),
          sha256: createHash('sha256').update(Buffer.from(imageBase64, 'base64')).digest('hex')
        }
      ]
    });
    expect((userRecord?.payload as { images: unknown[] }).images[0]).not.toHaveProperty('fileName');
    expect(persisted).toContain('image/png');
    expect(persisted).not.toContain(imageBase64);
    await agent.dispose();

    const textAdapter = new HistoryAdapter();
    const textHost = new LocalAgentHost({ homeDirectory: join(home, 'text-home'), workspace });
    const textAgent = await createMarAgent(
      {
        mode: 'normal',
        host: textHost,
        models: [model]
      },
      () => textAdapter
    );
    const textSession = await textAgent.createSession({ workspace, title: 'Text' });
    await textSession.run({ prompt: 'inspect tools' }).result();
    expect(textAdapter.requests[0]?.tools.map((tool) => tool.name)).not.toContain('view_image');
    expect(textAdapter.requests[0]?.tools.map((tool) => tool.name)).not.toContain('skill_load');
    await textAgent.dispose();
  });
  it('retains recent inline pixels across restart and degrades a missing resource', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-image-history-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    const imageBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const visionModel: AgentModelConfiguration = {
      ...model,
      id: 'vision-history',
      inputCapabilities: ['TEXT', 'IMAGE']
    };
    const firstAdapter: ModelAdapter = {
      configuration: visionModel,
      async *start(request) {
        expect(request.images).toBeUndefined();
        expect(request.messages.flatMap((message) => message.images ?? [])).toMatchObject([
          { mimeType: 'image/png', dataBase64: imageBase64 }
        ]);
        yield { type: 'text.completed', itemId: 'first', text: 'Microsoft logo' };
        yield { type: 'completed', reason: 'completed' };
      }
    };
    const firstAgent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [visionModel]
      },
      () => firstAdapter
    );
    const session = await firstAgent.createSession({ workspace, title: 'Image history' });
    await expect(
      session
        .run({
          prompt: 'What is in the image?',
          images: [{ name: 'logo.png', mimeType: 'image/png', dataBase64: imageBase64 }]
        })
        .result()
    ).resolves.toMatchObject({ status: 'completed', finalAnswer: 'Microsoft logo' });
    await firstAgent.dispose();

    const eventsPath = join(await activeSessionDirectory(home, session.id), 'events-000001.jsonl');
    const persisted = await readFile(eventsPath, 'utf8');
    const userRecord = persisted
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type?: string; payload?: Record<string, unknown> })
      .find((record) => record.type === 'turn.user');
    const storedImage = (
      userRecord?.payload?.images as
        | Array<{
            name: string;
            mimeType: string;
            byteSize: number;
            resourceInputVersion?: number;
            resourceId?: string;
            sha256?: string;
          }>
        | undefined
    )?.[0];
    expect(storedImage).toMatchObject({
      name: 'logo.png',
      mimeType: 'image/png',
      byteSize: 68,
      resourceInputVersion: 1,
      resourceId: expect.stringMatching(/^[a-f0-9]{64}$/u),
      sha256: createHash('sha256').update(Buffer.from(imageBase64, 'base64')).digest('hex')
    });
    expect(persisted).not.toContain(imageBase64);
    expect(storedImage).not.toHaveProperty('fileName');
    const storedImagePath = join(
      await activeSessionDirectory(home, session.id),
      'resources',
      `${storedImage!.resourceId!}.bin`
    );
    await expect(readFile(storedImagePath)).resolves.toEqual(Buffer.from(imageBase64, 'base64'));
    if (process.platform !== 'win32')
      expect((await stat(storedImagePath)).mode & 0o777).toBe(0o600);

    const secondAdapter: ModelAdapter = {
      configuration: visionModel,
      async *start(request) {
        expect(request.images).toBeUndefined();
        expect(request.messages).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              role: 'user',
              content: 'What is in the image?'
            }),
            expect.objectContaining({ role: 'user', content: 'Look at it again.' })
          ])
        );
        expect(request.messages.flatMap((message) => message.images ?? [])).toMatchObject([
          { mimeType: 'image/png', dataBase64: imageBase64 }
        ]);
        yield { type: 'text.completed', itemId: 'second', text: 'Still a Microsoft logo' };
        yield { type: 'completed', reason: 'completed' };
      }
    };
    const secondAgent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [visionModel]
      },
      () => secondAdapter
    );
    const reopened = await secondAgent.openSession(session.id);
    await expect(reopened.run({ prompt: 'Look at it again.' }).result()).resolves.toMatchObject({
      status: 'completed',
      finalAnswer: 'Still a Microsoft logo'
    });
    await secondAgent.dispose();

    await rm(storedImagePath);
    const degradedRequests: ModelRequest[] = [];
    const thirdAgent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [visionModel]
      },
      () => ({
        configuration: visionModel,
        async *start(request) {
          degradedRequests.push(request);
          yield { type: 'text.completed', itemId: 'third', text: 'Continued without the image' };
          yield { type: 'completed', reason: 'completed' };
        }
      })
    );
    const reopenedAgain = await thirdAgent.openSession(session.id);
    await expect(reopenedAgain.run({ prompt: 'Continue.' }).result()).resolves.toMatchObject({
      status: 'completed',
      finalAnswer: 'Continued without the image'
    });
    expect(degradedRequests).toHaveLength(1);
    expect(degradedRequests[0]!.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'user',
          content: expect.stringContaining('What is in the image?')
        }),
        expect.objectContaining({ role: 'user', content: 'Continue.' })
      ])
    );
    const missingImageMessage = degradedRequests[0]!.messages.find((message) =>
      message.content.includes('What is in the image?')
    );
    expect(missingImageMessage?.content).toContain('Image unavailable');
    expect(missingImageMessage?.images ?? []).toEqual([]);
    const warningRecord = (await readFile(eventsPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type?: string; payload?: unknown })
      .findLast((record) => record.type === 'context.warning');
    expect(warningRecord).toBeUndefined();
    await thirdAgent.dispose();
  });
  it('rejects a text-only model instead of dropping restored user images', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-image-model-switch-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    const imageBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const visionModel: AgentModelConfiguration = {
      ...model,
      id: 'vision-switch',
      inputCapabilities: ['TEXT', 'IMAGE']
    };
    const textModel: AgentModelConfiguration = {
      ...model,
      id: 'text-switch'
    };
    const modelCalls: string[] = [];
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [visionModel, textModel],
        defaultModelId: visionModel.id
      },
      (configuration) => ({
        configuration,
        async *start() {
          modelCalls.push(configuration.id);
          yield { type: 'text.completed', itemId: configuration.id, text: 'seen' };
          yield { type: 'completed', reason: 'completed' };
        }
      })
    );
    const session = await agent.createSession({ workspace, title: 'Image model switch' });
    await expect(
      session
        .run({
          prompt: 'See this image.',
          images: [{ name: 'pixel.png', mimeType: 'image/png', dataBase64: imageBase64 }]
        })
        .result()
    ).resolves.toMatchObject({ status: 'completed' });

    await expect(
      session
        .run({
          prompt: 'Describe it with the text model.',
          modelId: textModel.id
        })
        .result()
    ).resolves.toMatchObject({
      status: 'failed',
      errorCode: 'MAR_AGENT_INPUT_CAPABILITY_UNSUPPORTED'
    });
    expect(modelCalls).toEqual([visionModel.id]);
    await agent.dispose();
  });
  it('uses the caller-selected extension directory for web tools', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-web-tools-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    for (const hostedWebSearch of [false, true]) {
      const configuration: AgentModelConfiguration = {
        ...model,
        id: `web-${hostedWebSearch}`,
        protocol: 'OPENAI_RESPONSES',
        hostedWebSearch
      };
      const requests: ModelRequest[] = [];
      const adapter: ModelAdapter = {
        configuration,
        async *start(request) {
          requests.push(request);
          yield { type: 'text.completed', itemId: 'answer', text: 'ok' };
          yield { type: 'completed', reason: 'completed' };
        }
      };
      const fetchTool = {
        name: 'web_fetch',
        description: 'Fetch a web resource.',
        inputSchema: {
          type: 'object',
          properties: {
            url: { type: 'string' },
            mode: { type: 'string', enum: ['http', 'browser'] }
          },
          required: ['url', 'mode']
        }
      };
      const searchTool = {
        name: 'web_search',
        description: 'Search the web.',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query']
        }
      };
      const extensionTools = hostedWebSearch ? [fetchTool] : [searchTool, fetchTool];
      const agent = await createMarAgent(
        {
          mode: 'normal',
          host: new LocalAgentHost({
            homeDirectory: join(home, String(hostedWebSearch)),
            workspace,
            extensions: {
              tools: extensionTools,
              executeTool: async () => ({ content: '{}' })
            }
          }),
          models: [configuration]
        },
        () => adapter
      );
      const session = await agent.createSession({ workspace });
      await session.run({ prompt: 'test' }).result();
      const tools = requests
        .find((request) => !request.system.includes('session title generator'))!
        .tools.map((tool) => tool.name);
      expect(tools).toEqual(expect.arrayContaining(extensionTools.map((tool) => tool.name)));
      expect(tools.includes('web_search')).toBe(!hostedWebSearch);
      await agent.dispose();
    }
  });
  it.each([
    ['short', 'Implement MAR Agent title generation', 'Implement MAR Agent title generation'],
    ['boundary', 'b'.repeat(1000), 'b'.repeat(1000)],
    ['long', 'a'.repeat(1000) + 'follow-up critical task', 'a'.repeat(1000)],
    ['unicode', '中'.repeat(999) + '😀follow-up critical task', '中'.repeat(999) + '😀']
  ])('does not generate titles or truncate main input: %s', async (_name, prompt) => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-title-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const adapter = new TitleAdapter();
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model],
        systemInstruction: 'private project context'
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace });
    await expect(
      session.run({ prompt: prompt!, reasoningEffort: 'high' }).result()
    ).resolves.toMatchObject({ status: 'completed' });
    await expect(session.run({ prompt: 'second turn' }).result()).resolves.toMatchObject({
      status: 'completed'
    });
    expect(adapter.requests).toHaveLength(2);
    expect(adapter.requests[0]?.reasoningEffort).toBe('high');
    expect(adapter.requests[1]?.reasoningEffort).toBe('medium');
    expect(
      adapter.requests.every((request) => !request.system.includes('session title generator'))
    ).toBe(true);
    for (const request of adapter.requests)
      expect(request.messages).toContainEqual({
        role: 'user',
        content: prompt,
        metadata: { source: 'user', receivedAt: expect.any(String), recordId: expect.any(String) }
      });
    const store = await JsonlSessionStore.open(home);
    expect(
      (await store.read(session.id)).find((record) => record.type === 'turn.user')?.payload
    ).toMatchObject({ prompt });
    await store.close();
    await expect(agent.getSession(session.id)).resolves.toMatchObject({
      title: 'New session',
      automaticTitlePending: false
    });
    await agent.dispose();
  });
  it('does not select a title model during a Core Execution', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-title-model-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const adapters = new Map<string, TitleAdapter>();
    const titleModel = { ...model, id: 'title-model', name: 'Title model', titleGeneration: true };
    const currentModel = { ...model, id: 'current-model', name: 'Current model' };
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [titleModel, currentModel],
        defaultModelId: currentModel.id
      },
      (configuration) => {
        const adapter = new TitleAdapter();
        adapters.set(configuration.id, adapter);
        return adapter;
      }
    );
    const session = await agent.createSession({ workspace });
    await session
      .run({
        prompt: 'Use a dedicated title model',
        modelId: currentModel.id
      })
      .result();
    expect(
      adapters
        .get(titleModel.id)
        ?.requests.some((request) => request.system.includes('session title generator'))
    ).toBeUndefined();
    expect(
      adapters
        .get(currentModel.id)
        ?.requests.some((request) => request.system.includes('session title generator'))
    ).toBe(false);
    await agent.dispose();
  });
  it('does not call title generation even when it would fail', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-title-failure-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const adapter = new TitleAdapter(true);
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace });
    await expect(session.run({ prompt: 'hello' }).result()).resolves.toMatchObject({
      status: 'completed'
    });
    await expect(agent.listSessions()).resolves.toMatchObject({
      sessions: [{ title: 'New session' }]
    });
    await agent.dispose();
  });
  it('executes one model tool batch concurrently and preserves protocol order', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-parallel-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    await Promise.all([
      writeFile(join(workspace, 'a.txt'), 'a\n'),
      writeFile(join(workspace, 'b.txt'), 'b\n')
    ]);
    const adapter = new ParallelToolsAdapter();
    const host = new LocalAgentHost({ homeDirectory: home, workspace });
    const executeTool = host.executeTool.bind(host);
    let active = 0;
    let maximumActive = 0;
    host.executeTool = async (...arguments_) => {
      active++;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 25));
      try {
        return await executeTool(...arguments_);
      } finally {
        active--;
      }
    };
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host,
        models: [model]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'History' });
    expect((await session.run({ prompt: 'read both' }).result()).status).toBe('completed');
    expect(maximumActive).toBe(2);
    expect(adapter.requests[1]?.messages.slice(-4).map((message) => message.role)).toEqual([
      'tool_call',
      'tool_call',
      'tool',
      'tool'
    ]);
    expect(adapter.requests[1]?.messages.slice(-4).map((message) => message.callId)).toEqual([
      'first',
      'second',
      'first',
      'second'
    ]);
    await agent.dispose();
  });
  it('executes independent exec calls concurrently and returns results in model order', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-parallel-exec-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const adapter = new ParallelExecToolsAdapter();
    const host = new LocalAgentHost({ homeDirectory: home, workspace });
    const executeTool = host.executeTool.bind(host);
    let activeExec = 0;
    let maximumActiveExec = 0;
    host.executeTool = async (call, ...options) => {
      if (call.name !== 'run_command') return executeTool(call, ...options);
      activeExec++;
      maximumActiveExec = Math.max(maximumActiveExec, activeExec);
      try {
        return await executeTool(call, ...options);
      } finally {
        activeExec--;
      }
    };
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host,
        models: [model]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Parallel exec' });

    await expect(session.run({ prompt: 'run both' }).result()).resolves.toMatchObject({
      status: 'completed'
    });
    expect(maximumActiveExec).toBe(2);
    const messages = adapter.requests[1]?.messages.slice(-4);
    expect(messages?.map((message) => message.role)).toEqual([
      'tool_call',
      'tool_call',
      'tool',
      'tool'
    ]);
    expect(messages?.map((message) => message.callId)).toEqual([
      'exec-first',
      'exec-second',
      'exec-first',
      'exec-second'
    ]);
    expect(messages?.[2]?.content).toContain('first');
    expect(messages?.[3]?.content).toContain('second');
    await agent.dispose();
  });
  it.each(['RUNNING', 'COMPLETED', 'FAILED'] as const)(
    'publishes hosted %s as standard tool events without client-tool context',
    async (status) => {
      const home = await mkdtemp(join(tmpdir(), 'mar-hosted-tool-home-'));
      homes.push(home);
      const workspace = join(home, 'workspace');
      await mkdir(workspace);
      const hosted: ModelEvent = {
        type: 'hosted_tool',
        itemId: 'native-web',
        kind: 'WEB_FETCH',
        toolName: 'web_search',
        input: { type: 'find_in_page', url: 'https://example.test', pattern: 'exact phrase' },
        output: { sources: [{ url: 'https://example.test', title: 'Actual source' }] },
        truncated: true,
        status,
        summary: {}
      };
      const agent = await createMarAgent(
        {
          mode: 'normal',
          host: new LocalAgentHost({ homeDirectory: home, workspace }),
          models: [model]
        },
        () => ({
          configuration: model,
          async *start(): AsyncIterable<ModelEvent> {
            yield hosted;
            yield { type: 'text.completed', itemId: 'answer', text: 'Done.' };
            yield { type: 'completed', reason: 'completed' };
          }
        })
      );
      try {
        const session = await agent.createSession({ workspace, title: 'Hosted tool' });
        const execution = session.run({ prompt: 'Find the phrase.' });
        const events = [];
        for await (const event of execution) events.push(event);
        await execution.result();
        const expectedStart = {
          type: 'tool.started',
          toolName: 'web_search',
          callId: 'native-web',
          input: hosted.input,
          truncated: true
        };
        expect(events.find((event) => event.type === 'tool.started')).toMatchObject(expectedStart);
        expect(events.some((event) => event.type === 'hosted_tool.updated')).toBe(false);
        const expectedTerminal =
          status === 'RUNNING'
            ? undefined
            : status === 'COMPLETED'
              ? {
                  type: 'tool.completed',
                  toolName: 'web_search',
                  callId: 'native-web',
                  summary: JSON.stringify(hosted.output),
                  truncated: true
                }
              : {
                  type: 'tool.failed',
                  toolName: 'web_search',
                  callId: 'native-web',
                  code: 'HOSTED_TOOL_FAILED',
                  message: JSON.stringify(hosted.output),
                  truncated: true
                };
        if (expectedTerminal)
          expect(events.find((event) => event.type === expectedTerminal.type)).toMatchObject(
            expectedTerminal
          );
        const persisted = (
          await readFile(
            join(await activeSessionDirectory(home, session.id), 'events-000001.jsonl'),
            'utf8'
          )
        )
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line));
        expect(persisted.find((event) => event.type === 'tool.started')?.payload).toMatchObject(
          expectedStart
        );
        if (expectedTerminal)
          expect(
            persisted.find((event) => event.type === expectedTerminal.type)?.payload
          ).toMatchObject(expectedTerminal);
        expect(persisted.some((event) => event.type === 'hosted_tool.updated')).toBe(false);
        expect(
          persisted.some(
            (event) =>
              event.type === 'model.context' && ['tool_call', 'tool'].includes(event.payload.role)
          )
        ).toBe(false);
      } finally {
        await agent.dispose();
      }
    }
  );
  it('runs a model/tool loop and persists events before completion', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-home-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    await writeFile(join(workspace, 'input.txt'), 'content\n');
    const adapter = new ScriptedAdapter();
    const host = new LocalAgentHost({ homeDirectory: home, workspace });
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host,
        models: [model]
      },
      () => ({
        configuration: model,
        async *start(): AsyncIterable<ModelEvent> {
          const observedAt = performance.now();
          for await (const event of adapter.start())
            yield observeModelStreamEvent(event, observedAt);
        }
      })
    );
    const session = await agent.createSession({ workspace, title: 'Runtime' });
    const handle = session.run({ prompt: 'read it' });
    const events = [];
    for await (const event of handle) events.push(event);
    expect((await handle.result()).finalAnswer).toBe('finished');
    expect(adapter.calls).toBe(2);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'tool.completed', toolName: 'read' }),
        expect.objectContaining({
          type: 'model.performance',
          latencyMs: expect.any(Number)
        }),
        expect.objectContaining({ type: 'usage.updated', outputTokens: 8 }),
        expect.objectContaining({ type: 'execution.completed' })
      ])
    );
    const persisted = await readFile(
      join(await activeSessionDirectory(home, session.id), 'events-000001.jsonl'),
      'utf8'
    );
    expect(persisted).toContain('"type":"message.completed"');
    expect(persisted).not.toContain('"type":"message.performance"');
    expect(persisted).not.toContain('"type":"model.performance"');
    expect(persisted).toContain('"type":"usage.updated"');
    const measurements = events.filter((event) => event.type === 'model.performance');
    const firstToolStarted = events.find(
      (event) => event.type === 'tool.started' && event.toolName === 'read'
    );
    expect(measurements).toHaveLength(3);
    expect(measurements[0]).not.toHaveProperty('tokensPerSecond');
    expect(measurements[0]?.sequence).toBeLessThan(firstToolStarted?.sequence ?? Infinity);
    expect(measurements[1]).not.toHaveProperty('tokensPerSecond');
    expect(measurements[2]).toMatchObject({ outputTokens: 8, tokensPerSecond: 8 });
    expect(measurements[2]).not.toHaveProperty('outputDurationMs');
    expect(persisted).not.toContain('"type":"message.delta"');
    await agent.dispose();
  });
  it('refreshes transient latency for each model request without carrying usage into later rounds', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-model-performance-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    await writeFile(join(workspace, 'input.txt'), 'content');
    let calls = 0;
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const adapter: ModelAdapter = {
      configuration: model,
      async *start(): AsyncIterable<ModelEvent> {
        calls++;
        if (calls === 1) {
          for (const itemId of ['first', 'second']) {
            yield { type: 'text.delta', itemId, phase: 'commentary', delta: 'Checking.' };
            yield { type: 'text.completed', itemId, phase: 'commentary', text: 'Checking.' };
            now += 500;
          }
          yield { type: 'usage', usage: { outputTokens: 8 } };
          yield {
            type: 'client_tool.call',
            callId: 'read',
            name: 'read',
            arguments: { reads: [{ path: 'input.txt' }] }
          };
          yield { type: 'completed', reason: 'tool_use' };
        } else {
          yield { type: 'text.delta', itemId: 'final', phase: 'final_answer', delta: 'Done.' };
          now += 500;
          yield { type: 'text.completed', itemId: 'final', text: 'Done.' };
          yield { type: 'completed', reason: 'completed' };
        }
      }
    };
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => adapter
    );
    try {
      const session = await agent.createSession({ workspace, title: 'Performance' });
      const handle = session.run({ prompt: 'read it' });
      const measurements = [];
      for await (const event of handle)
        if (event.type === 'model.performance') measurements.push(event);
      await handle.result();
      expect(measurements).toHaveLength(3);
      expect(measurements[0]).toMatchObject({ latencyMs: expect.any(Number) });
      expect(measurements[0]).not.toHaveProperty('outputTokens');
      expect(measurements[0]).not.toHaveProperty('tokensPerSecond');
      expect(measurements[1]).toMatchObject({
        outputTokens: 8,
        tokensPerSecond: expect.any(Number)
      });
      expect(measurements[2]).toMatchObject({ latencyMs: expect.any(Number) });
      expect(measurements[2]).not.toHaveProperty('outputTokens');
      expect(measurements[2]).not.toHaveProperty('tokensPerSecond');
      expect(measurements.every((event) => !('itemId' in event))).toBe(true);
      const persisted = await readFile(
        join(await activeSessionDirectory(home, session.id), 'events-000001.jsonl'),
        'utf8'
      );
      expect(persisted).not.toContain('"type":"model.performance"');
      expect(persisted).not.toContain('"type":"message.performance"');
      expect(persisted).toContain('"type":"usage.updated"');
    } finally {
      clock.mockRestore();
      await agent.dispose();
    }
  });
  it('uses the first reasoning output as the model response latency boundary', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-model-reasoning-latency-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    let now = 0;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const adapter: ModelAdapter = {
      configuration: model,
      async *start(): AsyncIterable<ModelEvent> {
        now = 50;
        yield { type: 'usage', usage: { outputTokens: 12 } };
        now = 120;
        yield {
          type: 'reasoning.completed',
          representation: 'summary',
          itemId: 'reasoning',
          text: 'Checking.'
        };
        now = 200;
        yield { type: 'text.delta', itemId: 'answer', phase: 'final_answer', delta: 'Do' };
        now = 1_500;
        yield { type: 'text.delta', itemId: 'answer', phase: 'final_answer', delta: 'ne.' };
        yield { type: 'text.completed', itemId: 'answer', text: 'Done.' };
        yield { type: 'completed', reason: 'completed' };
      }
    };
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => adapter
    );
    try {
      const session = await agent.createSession({ workspace, title: 'Reasoning latency' });
      const handle = session.run({ prompt: 'think first' });
      const events = [];
      for await (const event of handle) events.push(event);
      await handle.result();
      const reasoning = events.find((event) => event.type === 'reasoning.completed');
      const measurements = events.filter((event) => event.type === 'model.performance');
      expect(measurements).toHaveLength(2);
      expect(measurements[0]).toMatchObject({ latencyMs: 120 });
      expect(measurements[0]).not.toHaveProperty('outputDurationMs');
      expect(measurements[0]).not.toHaveProperty('tokensPerSecond');
      expect(measurements[0]?.sequence).toBe((reasoning?.sequence ?? 0) + 1);
      expect(measurements[1]).toMatchObject({
        latencyMs: 120,
        outputTokens: 12,
        outputDurationMs: 1_300,
        tokensPerSecond: 8
      });
    } finally {
      nowSpy.mockRestore();
      await agent.dispose();
    }
  });
  it('does not treat lifecycle, usage, unknown, or empty text events as a model response', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-model-performance-empty-response-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    const adapter: ModelAdapter = {
      configuration: model,
      async *start(request): AsyncIterable<ModelEvent> {
        // This case checks performance projection, not transport retries.
        if (request.retryState)
          request.retryState.attempts = modelRetryMaxAttempts(request.retryState);
        yield { type: 'response.started', responseId: 'response' };
        yield { type: 'usage', usage: { outputTokens: 0 } };
        yield { type: 'unknown', nativeType: 'response.heartbeat' };
        yield { type: 'text.delta', itemId: 'answer', phase: 'final_answer', delta: '' };
        yield { type: 'text.completed', itemId: 'answer', text: '' };
        yield { type: 'completed', reason: 'completed' };
      }
    };
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => adapter
    );
    try {
      const session = await agent.createSession({ workspace, title: 'Empty response' });
      const events = [];
      const handle = session.run({ prompt: 'wait' });
      for await (const event of handle) events.push(event);
      expect(await handle.result()).toMatchObject({ status: 'failed' });
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'execution.failed',
          code: 'MAR_AGENT_MODEL_OUTPUT_INCOMPLETE'
        })
      );
      const metrics = events.filter((event) => event.type === 'model.performance');
      expect(metrics).toHaveLength(1);
      expect(metrics[0]).toMatchObject({ outputTokens: 0, tokensPerSecond: 0 });
      expect(metrics[0]).not.toHaveProperty('latencyMs');
      expect(metrics[0]).not.toHaveProperty('outputDurationMs');
    } finally {
      await agent.dispose();
    }
  });
  it('emits latency immediately and publishes average output TPS only after completion', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-model-performance-average-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    let now = 0;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const adapter: ModelAdapter = {
      configuration: model,
      async *start(): AsyncIterable<ModelEvent> {
        now = 100;
        yield { type: 'text.delta', itemId: 'answer', phase: 'final_answer', delta: 'A' };
        now = 200;
        yield { type: 'usage', usage: { outputTokens: 10 } };
        now = 900;
        yield { type: 'text.delta', itemId: 'answer', phase: 'final_answer', delta: 'B' };
        now = 1_200;
        yield { type: 'usage', usage: { outputTokens: 20 } };
        now = 1_300;
        yield { type: 'text.delta', itemId: 'answer', phase: 'final_answer', delta: 'C' };
        now = 1_350;
        yield { type: 'text.completed', itemId: 'answer', text: 'ABC' };
        now = 1_400;
        yield { type: 'usage', usage: { outputTokens: 30 } };
        now = 1_450;
        yield { type: 'completed', reason: 'completed' };
      }
    };
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => adapter
    );
    try {
      const session = await agent.createSession({ workspace, title: 'Live performance' });
      const handle = session.run({ prompt: 'stream it' });
      const events = [];
      for await (const event of handle) events.push(event);
      await handle.result();
      const deltas = events.filter((event) => event.type === 'message.delta');
      const measurements = events.filter((event) => event.type === 'model.performance');
      expect(measurements).toHaveLength(2);
      expect(measurements[0]).toMatchObject({
        latencyMs: 100
      });
      expect(measurements[0]).not.toHaveProperty('outputDurationMs');
      expect(measurements[0]).not.toHaveProperty('tokensPerSecond');
      expect(measurements[0]?.sequence).toBe((deltas[0]?.sequence ?? 0) + 1);
      expect(measurements[1]).toMatchObject({
        latencyMs: 100,
        outputTokens: 30,
        outputDurationMs: 1_350,
        tokensPerSecond: 20.69
      });
      expect(measurements[1]?.sequence).toBeGreaterThan(deltas[2]?.sequence ?? 0);
    } finally {
      nowSpy.mockRestore();
      await agent.dispose();
    }
  });
  it('clears an SDK session after releasing warm resources and restarts its context', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-clear-session-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    const host = new LocalAgentHost({ homeDirectory: home, workspace });
    const disposeSessionResources = vi.spyOn(host, 'disposeSessionResources');
    const adapter = new HistoryAdapter();
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host,
        models: [model]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Kept title' });
    await await session.run({ prompt: 'history to clear' }).result();

    await agent.clearSession(session.id);

    expect(disposeSessionResources).toHaveBeenCalledWith(session.id);
    await expect(agent.listSessions()).resolves.toMatchObject({
      sessions: [expect.objectContaining({ id: session.id, title: 'Kept title', workspace })]
    });
    const store = await JsonlSessionStore.open(home);
    await expect(store.read(session.id)).resolves.toEqual([
      expect.objectContaining({
        sequence: 1,
        type: 'session.created',
        payload: expect.objectContaining({ title: 'Kept title', workspace })
      })
    ]);
    await store.close();

    await (await agent.openSession(session.id)).run({ prompt: 'new context' }).result();
    const request = adapter.requests.at(-1)!;
    expect(request.messages.map((message) => message.content).join('\n')).toContain('new context');
    expect(request.messages.map((message) => message.content).join('\n')).not.toContain(
      'history to clear'
    );
    await agent.dispose();
  });
  it('preserves provider commentary separately from the terminal answer', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-commentary-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    await writeFile(join(workspace, 'input.txt'), 'content\n');
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => new CommentaryAdapter()
    );
    const handle = (await agent.createSession({ workspace })).run({
      prompt: 'inspect it'
    });
    const events = [];
    for await (const event of handle) events.push(event);

    await expect(handle.result()).resolves.toMatchObject({
      status: 'completed',
      finalAnswer: 'Done.'
    });
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'message.completed',
          itemId: 'progress',
          phase: 'commentary',
          text: 'Checking.'
        }),
        expect.objectContaining({
          type: 'message.completed',
          itemId: 'answer',
          phase: 'final_answer',
          text: 'Done.'
        })
      ])
    );
    await agent.dispose();
  });
  it('lets a Local Host policy hook reject apply_patch', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-approval-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const host = new LocalAgentHost({
      homeDirectory: home,
      workspace,
      beforeToolExecute: async () => {
        throw new AgentError('TEST_TOOL_POLICY_DENIED', 'Tool policy denied execution.');
      }
    });
    await expect(
      host.executeTool(
        { name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** End Patch' } },
        {
          mode: 'run',
          signal: new AbortController().signal,
          sessionId: 'direct-session',
          executionId: 'direct-execution'
        }
      )
    ).rejects.toMatchObject({ code: 'TEST_TOOL_POLICY_DENIED' });
    await host.dispose();
  });
  it('keeps normal tool availability and Host policy semantics in plan mode', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-plan-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const host = new LocalAgentHost({ homeDirectory: home, workspace });
    await expect(
      host.executeTool(
        { name: 'run_command', arguments: { command: 'rg --files', yieldMs: 5_000 } },
        {
          mode: 'plan',
          signal: new AbortController().signal,
          sessionId: 'direct-session',
          executionId: 'direct-execution'
        }
      )
    ).resolves.toMatchObject({ data: expect.objectContaining({ status: 'completed' }) });
    await expect(
      host.executeTool(
        { name: 'run_command', arguments: { command: 'touch changed.txt' } },
        {
          mode: 'plan',
          signal: new AbortController().signal,
          sessionId: 'direct-session',
          executionId: 'direct-execution'
        }
      )
    ).resolves.toMatchObject({ data: expect.objectContaining({ status: 'completed' }) });
    await host.dispose();
  });
  it('executes question only through Plan without exposing retired Todo tools', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-workflow-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const host = new LocalAgentHost({
      homeDirectory: home,
      workspace,
      question: async () => ({ choice: 'A' })
    });
    const adapter = new WorkflowAdapter();
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host,
        models: [model]
      },
      () => adapter
    );
    const session = await agent.createSession({ workspace, title: 'Continuation' });
    const handle = session.plan({ prompt: 'workflow' });
    const events = [];
    for await (const event of handle) events.push(event);
    expect(adapter.requests[0]?.tools.map((tool) => tool.name)).toContain('question');
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'user_input.requested' }),
        expect.objectContaining({ type: 'user_input.resolved' }),
        expect.objectContaining({
          type: 'message.completed',
          itemId: 'final',
          text: 'selected'
        })
      ])
    );
    expect(events.some((event) => event.type === 'plan.completed')).toBe(false);
    expect((await handle.result()).finalAnswer).toBe('selected');

    adapter.calls = 0;
    const planRequestCount = adapter.requests.length;
    const runHandle = session.run({ prompt: 'workflow again' });
    for await (const event of runHandle) void event;
    expect(adapter.requests[planRequestCount]?.tools.map((tool) => tool.name)).not.toContain(
      'question'
    );
    expect((await runHandle.result()).finalAnswer).toBe('selected');
    for (const request of adapter.requests) {
      expect(request.tools.map((tool) => tool.name)).not.toContain('todo');
      expect(request.tools.map((tool) => tool.name)).not.toContain('todo_read');
      expect(request.tools.map((tool) => tool.name)).not.toContain('todo_write');
      expect(effectiveInstructions(request)).not.toContain('todo_read');
      expect(effectiveInstructions(request)).not.toContain('todo_write');
    }
    await agent.dispose();
  });
  it('keeps historical tool messages across cancellation, failure and reopen without registering the tool', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-reopen-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    const store = await JsonlSessionStore.open(home);
    const stored = await store.createSession({ workspace, title: 'Reopen' });
    const tool = { name: 'previous_extension', callId: 'previous-call' };
    const history = [
      { ...tool, role: 'tool_call', arguments: { key: 'a' }, content: '' },
      { ...tool, role: 'tool', content: 'Previous result' }
    ];
    try {
      for (const payload of history)
        await store.append(stored.id, { type: 'model.context', payload });
    } finally {
      await store.close();
    }
    for (const status of ['cancelled', 'failed', 'completed'] as const) {
      const requests: ModelRequest[] = [];
      const adapter: ModelAdapter = {
        configuration: model,
        async *start(request): AsyncIterable<ModelEvent> {
          requests.push(request);
          if (status === 'cancelled') {
            yield {
              type: 'client_tool.call',
              callId: 'pause',
              name: 'sleep',
              arguments: { durationMs: 30000 }
            };
            yield { type: 'completed', reason: 'tool_use' };
            return;
          }
          if (status === 'failed') throw new Error('Simulated provider failure.');
          yield { type: 'text.completed', itemId: 'answer', text: 'continued' };
          yield { type: 'completed', reason: 'completed' };
        }
      };
      const agent = await createMarAgent(
        {
          mode: 'normal',
          host: new LocalAgentHost({ homeDirectory: home, workspace }),
          models: [model]
        },
        () => adapter
      );
      try {
        const session = await agent.openSession(stored.id);
        const handle = session.run({ prompt: 'Continue.' });
        for await (const event of handle) if (event.type === 'sleep.started') handle.cancel();
        expect(await handle.result()).toMatchObject({
          status,
          ...(status === 'failed' ? { errorCode: 'MAR_AGENT_EXECUTION_FAILED' } : {})
        });
        expect(
          requests[0]!.messages.filter(
            (message) => 'callId' in message && message.callId === tool.callId
          )
        ).toMatchObject(history);
        expect(requests[0]!.tools.map((entry) => entry.name)).not.toContain(tool.name);
      } finally {
        await agent.dispose();
      }
    }
  });
  it('restores a completed Plan as assistant context after reopening the session', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-plan-resume-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const firstAgent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({
          homeDirectory: home,
          workspace,
          question: async () => ({ choice: 'A' })
        }),
        models: [model]
      },
      () => new WorkflowAdapter()
    );
    const session = await firstAgent.createSession({ workspace, title: 'Plan recovery' });
    expect((await session.plan({ prompt: 'workflow' }).result()).finalAnswer).toBe('selected');
    await firstAgent.dispose();

    const resumedAdapter = new HistoryAdapter();
    const resumedAgent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [model]
      },
      () => resumedAdapter
    );
    await (await resumedAgent.openSession(session.id)).run({ prompt: 'continue' }).result();
    expect(resumedAdapter.requests[0]?.messages).toEqual(
      expect.arrayContaining([
        {
          role: 'user',
          content: 'workflow',
          metadata: { source: 'user', receivedAt: expect.any(String), recordId: expect.any(String) }
        },
        { role: 'assistant', content: 'selected' },
        {
          role: 'user',
          content: 'continue',
          metadata: { source: 'user', receivedAt: expect.any(String), recordId: expect.any(String) }
        }
      ])
    );
    await resumedAgent.dispose();
  });
  it('restores prior turns and persists a compact context boundary', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-runtime-resume-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(workspace));
    const adapter = new HistoryAdapter();
    const create = () =>
      createMarAgent(
        {
          mode: 'normal',
          host: new LocalAgentHost({ homeDirectory: home, workspace }),
          models: [model]
        },
        () => adapter
      );
    let agent = await create();
    const session = await agent.createSession({ workspace, title: 'Instructions' });
    expect(
      (await session.run({ prompt: 'first', clientMessageId: 'client-first' }).result()).status
    ).toBe('completed');
    const sessionId = session.id;
    await agent.dispose();
    agent = await create();
    const resumed = await agent.openSession(sessionId);
    expect((await resumed.run({ prompt: 'second' }).result()).status).toBe('completed');
    expect(baseMessages(adapter.requests[1]!)).toEqual([
      {
        role: 'user',
        contextKind: 'environment',
        content: expect.stringContaining(`<cwd>${workspace}</cwd>`)
      },
      {
        role: 'user',
        content: 'first',
        metadata: {
          source: 'user',
          receivedAt: expect.any(String),
          recordId: expect.any(String),
          clientMessageId: 'client-first'
        }
      },
      { role: 'assistant', content: 'answer-1' },
      {
        role: 'user',
        content: 'second',
        metadata: { source: 'user', receivedAt: expect.any(String), recordId: expect.any(String) }
      }
    ]);
    expect(adapter.requests.slice(0, 2).map((request) => request.promptCacheKey)).toEqual([
      sessionId,
      sessionId
    ]);
    const compactHandle = resumed.compact();
    const compactEvents = [];
    for await (const event of compactHandle) compactEvents.push(event);
    const compactResult = await compactHandle.result();
    expect(compactResult, JSON.stringify(compactResult)).toMatchObject({
      status: 'completed',
      finalAnswer: ''
    });
    const compacting = compactEvents.find((event) => event.type === 'context.compacting');
    const compacted = compactEvents.find((event) => event.type === 'context.compacted');
    expect(compacting).toMatchObject({ compactionId: expect.any(String) });
    expect(compacted).toMatchObject({ compactionId: compacting?.compactionId });
    expect(compacted).not.toHaveProperty('summary');
    expect(
      compactEvents.some(
        (event) =>
          event.type === 'message.delta' ||
          event.type === 'message.completed' ||
          event.type === 'reasoning.completed'
      )
    ).toBe(false);
    expect(adapter.requests[2]?.system).toBe(adapter.requests[1]?.system);
    expect(adapter.requests[2]?.tools).toEqual(adapter.requests[1]?.tools);
    expect(adapter.requests[2]?.toolChoice).toBe('none');
    const requestPrefix = adapter.requests[1]!.messages.filter(
      (message) => message.contextKind !== 'private'
    );
    expect(adapter.requests[2]!.messages.slice(0, requestPrefix.length)).toEqual(requestPrefix);
    expect(
      adapter.requests[2]?.messages.some(
        (message) => message.contextualBlock?.authority === 'instruction'
      )
    ).toBe(true);
    expect(adapter.requests[2]?.messages.at(-2)).toEqual({
      role: 'assistant',
      content: 'answer-2'
    });
    expect(adapter.requests[2]?.messages.at(-1)?.content).toContain(
      'Output only the notes in compact Markdown.'
    );
    expect(adapter.requests[2]?.promptCacheKey).toBe(sessionId);
    const persisted = await import('../../src/session/store/index.js').then(
      async ({ JsonlSessionStore }) => {
        const store = await JsonlSessionStore.open(home);
        const records = await store.read(sessionId);
        await store.close();
        return records;
      }
    );
    const compactRecords = persisted.filter(
      (record) => record.executionId === compactResult.executionId
    );
    expect(JSON.stringify(compactRecords)).not.toContain(
      'Output only the notes in compact Markdown.'
    );
    expect(compactRecords).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'compact.completed',
          payload: expect.objectContaining({
            summary: 'answer-3',
            boundarySequence: expect.any(Number),
            automatic: false,
            modelId: model.id
          })
        })
      ])
    );
    expect(compactRecords.some((record) => record.type === 'context.compacting')).toBe(true);
    expect(compactRecords).toContainEqual(
      expect.objectContaining({
        type: 'context.compacted',
        payload: expect.objectContaining({ compactionId: compacting?.compactionId })
      })
    );
    expect(compactRecords.some((record) => record.type === 'message.completed')).toBe(false);
    expect(
      persisted.filter((record) => record.type === 'turn.user').map((record) => record.payload)
    ).toEqual([
      { prompt: 'first', clientMessageId: 'client-first', initialReceipt: true },
      { prompt: 'second', initialReceipt: true }
    ]);
    await agent.dispose();
    agent = await create();
    await (await agent.openSession(sessionId)).run({ prompt: 'after compact' }).result();
    const restoredSummary = adapter.requests[3]?.messages.find(
      (message) => message.contextKind === 'summary'
    );
    expect(restoredSummary).toMatchObject({
      role: 'user',
      content: expect.stringContaining('answer-3')
    });
    expect(restoredSummary?.content).toContain('a factual handoff, not a new user request');
    expect(
      adapter.requests[3]?.messages.filter((message) => message.metadata?.source === 'user')
    ).toEqual([expect.objectContaining({ content: 'after compact' })]);
    const reopened = await agent.openSession(sessionId);
    await reopened.compact({ prompt: 'Keep task facts, not this control instruction.' }).result();
    await reopened.run({ prompt: 'continue again' }).result();
    const lastRequest = adapter.requests.at(-1)!;
    expect(lastRequest.messages.filter((message) => message.metadata?.source === 'user')).toEqual([
      expect.objectContaining({ content: 'continue again' })
    ]);
    const latestSummary = lastRequest.messages.find(
      ({ contextKind }) => contextKind === 'summary'
    )?.content;
    expect(latestSummary?.endsWith('\n\nanswer-5')).toBe(true);
    expect(latestSummary).toMatch(/<user received_at="[^"\n]+">after compact<\/user>/);
    expect(latestSummary?.split('## History summary')[1]).not.toContain('after compact');
    expect(lastRequest.messages.map((message) => message.content).join('\n')).not.toContain(
      'Keep task facts'
    );
    expect(lastRequest.messages.filter((message) => message.contextKind === 'summary')).toEqual([
      expect.objectContaining({
        content: expect.stringContaining('a factual handoff, not a new user request')
      })
    ]);
    await agent.dispose();
  });
});
