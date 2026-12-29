import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalAgentHost, type HostSessionResourceSnapshot } from '../../src/host.js';
import { SecretValue, createAgent, type AgentModelConfiguration } from '../../src/index.js';
import { restoreMessages } from '../../src/runtime/context/restore.js';
import { buildContextProjection } from '../../src/runtime/context/projection.js';
import { JsonlSessionStore } from '../../src/session/store/index.js';

const homes: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve()))
          )
      )
  );
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

async function startResponsesServer(answer: string) {
  const requests: Record<string, unknown>[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      requests.push(JSON.parse(body) as Record<string, unknown>);
      const responseId = `response-${requests.length}`;
      const item = {
        type: 'message',
        id: `${responseId}-message`,
        role: 'assistant',
        phase: 'final_answer',
        status: 'completed',
        content: [{ type: 'output_text', text: answer }]
      };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        [
          { type: 'response.created', response: { id: responseId, model: 'resolved-version' } },
          { type: 'response.output_item.done', item },
          {
            type: 'response.completed',
            response: {
              id: responseId,
              model: 'resolved-version',
              usage: {
                input_tokens: 10,
                output_tokens: 2,
                input_tokens_details: {}
              }
            }
          }
        ]
          .map((event) => `data: ${JSON.stringify(event)}\n\n`)
          .join('')
      );
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('server unavailable');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests
  };
}

async function startAnthropicServer(answer: string) {
  const requests: Record<string, unknown>[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      requests.push(JSON.parse(body) as Record<string, unknown>);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        [
          {
            type: 'message_start',
            message: { id: `message-${requests.length}`, model: 'resolved-version', usage: {} }
          },
          {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', id: `text-${requests.length}`, text: '' }
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: answer }
          },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {} },
          { type: 'message_stop' }
        ]
          .map((event) => `data: ${JSON.stringify(event)}\n\n`)
          .join('')
      );
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('server unavailable');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests
  };
}

function responsesModel(id: string, name: string, baseUrl: string): AgentModelConfiguration {
  return {
    id,
    name,
    protocol: 'OPENAI_RESPONSES',
    baseUrl,
    apiKey: new SecretValue('test-key'),
    modelId: id,
    contextWindowTokens: 272_000,
    maxOutputTokens: 16_384,
    inputCapabilities: ['TEXT'],
    outputCapabilities: ['TEXT'],
    reasoningEfforts: ['high'],
    hostedWebSearch: false,
    responsesPreviousResponseId: false,
    enabled: true
  };
}

function anthropicModel(id: string, name: string, baseUrl: string): AgentModelConfiguration {
  return {
    id,
    name,
    protocol: 'ANTHROPIC_MESSAGES',
    baseUrl,
    apiKey: new SecretValue('test-key'),
    modelId: id,
    contextWindowTokens: 256_000,
    maxOutputTokens: 16_384,
    inputCapabilities: ['TEXT'],
    outputCapabilities: ['TEXT'],
    reasoningEfforts: ['high'],
    hostedWebSearch: false,
    responsesPreviousResponseId: false,
    enabled: true
  };
}

function inputItems(request: Record<string, unknown>): Record<string, unknown>[] {
  return Array.isArray(request.input)
    ? request.input.filter(
        (item): item is Record<string, unknown> =>
          item !== null && typeof item === 'object' && !Array.isArray(item)
      )
    : [];
}

class ContextualWorldStateHost extends LocalAgentHost {
  #resourceReads = 0;

  override async listSessionResources(): Promise<HostSessionResourceSnapshot> {
    const read = this.#resourceReads++;
    if (read === 0)
      return {
        idleTtlMs: 60_000,
        processes: []
      };
    if (read < 3)
      return {
        idleTtlMs: 60_000,
        processes: [
          {
            processId: 'retained-process',
            status: 'running',
            command: 'long-running-command',
            cwd: '/workspace'
          }
        ]
      };
    return {
      idleTtlMs: 60_000,
      processes: []
    };
  }
}

describe('model switch history recovery', () => {
  it.each(['openai', 'anthropic'] as const)(
    'replays only compatible complete client tool pairs through %s',
    async (protocol) => {
      const server = await (protocol === 'openai' ? startResponsesServer : startAnthropicServer)(
        'Continued'
      );
      const model = (protocol === 'openai' ? responsesModel : anthropicModel)(
        'selected',
        'Selected',
        server.baseUrl
      );
      const home = await mkdtemp(join(tmpdir(), 'mar-incomplete-tool-history-'));
      homes.push(home);
      const workspace = join(home, 'workspace');
      await mkdir(workspace);
      const store = await JsonlSessionStore.open(home);
      const agent = await createAgent({
        mode: 'normal',
        models: [{ ...model, modelId: 'provider-selected' }],
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        sessionStore: store
      });
      try {
        const session = await agent.createSession({ workspace });
        for (const payload of [
          { role: 'tool_call', callId: 'portable-call', name: 'read', arguments: {}, content: '' },
          { role: 'tool', callId: 'portable-call', name: 'read', isError: true, content: 'Failed' },
          {
            role: 'provider',
            provider: 'OPENAI_RESPONSES',
            providerModelId: protocol === 'openai' ? 'previous' : model.id,
            content: '',
            item: { type: 'function_call', call_id: 'native-only', name: 'read', arguments: '{}' }
          },
          {
            role: 'tool',
            callId: 'native-only',
            name: 'read',
            content: 'Cannot project this call'
          },
          {
            role: 'tool_call',
            callId: 'incomplete-call',
            name: 'read',
            arguments: {},
            content: ''
          },
          { role: 'tool', callId: 'result-only', name: 'read', content: 'Lacks a call' }
        ])
          await store.append(session.id, { type: 'model.context', payload });
        // A later Execution's result must not settle an abandoned call with the same ID.
        await store.append(session.id, {
          type: 'model.context',
          executionId: 'interrupted',
          payload:
            protocol === 'openai'
              ? {
                  role: 'provider',
                  provider: 'OPENAI_RESPONSES',
                  providerModelId: model.id,
                  content: '',
                  item: {
                    type: 'function_call',
                    call_id: 'reused-id',
                    name: 'read',
                    arguments: '{"path":"abandoned-marker"}'
                  }
                }
              : {
                  role: 'tool_call',
                  callId: 'reused-id',
                  name: 'read',
                  arguments: { path: 'abandoned-marker' },
                  content: ''
                }
        });
        for (const entry of [
          { type: 'turn.user', payload: { prompt: 'Follow-up before the settled call' } },
          {
            type: 'model.context',
            payload: {
              role: 'tool_call',
              callId: 'reused-id',
              name: 'read',
              arguments: { path: 'settled-marker' },
              content: ''
            }
          },
          {
            type: 'model.context',
            payload: { role: 'tool', callId: 'reused-id', name: 'read', content: 'Settled result' }
          }
        ])
          await store.append(session.id, { ...entry, executionId: 'settled' });
        await expect(session.run({ prompt: 'Continue' }).result()).resolves.toMatchObject({
          status: 'completed',
          finalAnswer: 'Continued'
        });
        await expect(store.executionConfiguration(session.id)).resolves.toMatchObject({
          modelId: 'selected',
          upstreamModelId: 'provider-selected'
        });
        expect(server.requests[0]?.model).toBe('provider-selected');
        expect(server.requests).toHaveLength(1);
        const body = JSON.stringify(server.requests[0]);
        expect(body.match(/portable-call/g)).toHaveLength(2);
        expect(body).toContain('Failed');
        expect(body).not.toContain('abandoned-marker');
        expect(body).toContain('settled-marker');
        expect(body.indexOf('Follow-up before the settled call')).toBeGreaterThan(-1);
        expect(body.indexOf('Follow-up before the settled call')).toBeLessThan(
          body.indexOf('settled-marker')
        );
        for (const id of ['native-only', 'incomplete-call', 'result-only'])
          expect(body).not.toContain(id);
      } finally {
        await agent.dispose();
        await store.close();
      }
    }
  );

  it('replays append-only world-state patches through full Responses HTTP history', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-context-continuation-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    const server = await startResponsesServer('Responses answer');
    const configuration = responsesModel(
      'responses-continuation',
      'Responses Continuation',
      server.baseUrl
    );
    const agent = await createAgent({
      mode: 'normal',
      host: new ContextualWorldStateHost({ homeDirectory: home, workspace }),
      models: [configuration]
    });
    const session = await agent.createSession({ workspace, title: 'World-state continuation' });
    await session.run({ prompt: 'first request' }).result();
    await session.run({ prompt: 'second request' }).result();
    await session.run({ prompt: 'third request' }).result();
    await session.run({ prompt: 'fourth request' }).result();
    await agent.dispose();

    expect(server.requests).toHaveLength(4);
    expect(server.requests.every((request) => !('previous_response_id' in request))).toBe(true);
    expect(JSON.stringify(server.requests[1]?.input)).not.toContain('processId: retained-process');
    expect(JSON.stringify(server.requests[1]?.input)).toContain('second request');
    expect(JSON.stringify(server.requests[2]?.input)).toContain('third request');
    expect(JSON.stringify(server.requests[3]?.input)).not.toContain(
      'previously provided retained Session resources no longer apply'
    );
    expect(JSON.stringify(server.requests[3]?.input)).toContain('fourth request');
  });

  it.each(['OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'] as const)(
    'keeps the contextual world-state prefix stable across %s executions',
    async (protocol) => {
      const home = await mkdtemp(join(tmpdir(), 'mar-context-prefix-'));
      homes.push(home);
      const workspace = join(home, 'workspace');
      await mkdir(workspace);
      await writeFile(join(workspace, 'AGENTS.md'), 'STABLE_CONTEXT_RULE');
      const server =
        protocol === 'OPENAI_RESPONSES'
          ? await startResponsesServer('Responses answer')
          : await startAnthropicServer('Anthropic answer');
      const configuration =
        protocol === 'OPENAI_RESPONSES'
          ? responsesModel('responses-prefix', 'Responses Prefix', server.baseUrl)
          : anthropicModel('anthropic-prefix', 'Anthropic Prefix', server.baseUrl);
      const host = new ContextualWorldStateHost({ homeDirectory: home, workspace });
      const create = () =>
        createAgent({
          mode: 'normal',
          host,
          models: [configuration]
        });
      let agent = await create();
      const session = await agent.createSession({ workspace, title: 'Stable prefix' });
      await session.run({ prompt: 'first request' }).result();
      await session.run({ prompt: 'second request' }).result();
      await agent.dispose();
      agent = await create();
      const restored = await agent.openSession(session.id);
      await restored.run({ prompt: 'third request' }).result();
      await restored.run({ prompt: 'fourth request' }).result();
      await agent.dispose();

      expect(server.requests).toHaveLength(4);
      const histories = server.requests.map((request) =>
        protocol === 'OPENAI_RESPONSES' ? inputItems(request) : (request.messages as unknown[])
      );
      const [first, second, third, fourth] = histories;
      expect(JSON.stringify(first)).toContain('STABLE_CONTEXT_RULE');
      expect(JSON.stringify(second)).not.toContain('processId: retained-process');
      expect(JSON.stringify(third)).not.toContain('processId: retained-process');
      expect(JSON.stringify(fourth)).not.toContain(
        'The previously provided retained Session resources no longer apply.'
      );
      const systems = server.requests.map((request) =>
        protocol === 'OPENAI_RESPONSES' ? (request.input as unknown[])[0] : request.system
      );
      expect(systems.slice(1)).toEqual([systems[0], systems[0], systems[0]]);
      expect(JSON.stringify(systems)).not.toContain('Earlier work (snapshot)');
      const semantic = (value: unknown): unknown => {
        if (!Array.isArray(value)) return value;
        return value.map((item) => {
          if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
          const message = item as Record<string, unknown>;
          const content = Array.isArray(message.content)
            ? message.content
                .map((block) =>
                  block !== null &&
                  typeof block === 'object' &&
                  !Array.isArray(block) &&
                  typeof (block as Record<string, unknown>).text === 'string'
                    ? (block as Record<string, unknown>).text
                    : JSON.stringify(block)
                )
                .join('')
            : message.content;
          return { role: message.role, content };
        });
      };
      expect(semantic(second!.slice(0, first!.length))).toEqual(semantic(first));
      expect(semantic(third!.slice(0, second!.length))).toEqual(semantic(second));
      expect(semantic(fourth!.slice(0, third!.length))).toEqual(semantic(third));
      const store = await JsonlSessionStore.open(home);
      expect(
        (await store.read(session.id)).some((record) => record.type === 'responses.continuation')
      ).toBe(false);
      await store.close();
    }
  );

  it.each(['freeform', 'historical JSON'] as const)(
    'replays %s tool history as a paired Anthropic exchange without rewriting arguments',
    async (transport) => {
      const home = await mkdtemp(join(tmpdir(), 'mar-model-switch-freeform-'));
      homes.push(home);
      const workspace = join(home, 'workspace');
      await mkdir(workspace);
      const store = await JsonlSessionStore.open(home);
      const session = await store.createSession({ workspace, title: 'Freeform model switch' });
      const patch = '*** Begin Patch\n*** Add File: added.txt\n+added\n*** End Patch';
      await store.append(session.id, {
        type: 'execution.header',
        payload: { modelId: 'responses-source', mode: 'run' },
        executionId: 'responses-execution',
        turnId: 'responses-turn'
      });
      await store.append(session.id, {
        type: 'turn.user',
        payload: { prompt: 'Create the file.' },
        executionId: 'responses-execution',
        turnId: 'responses-turn'
      });
      await store.append(session.id, {
        type: 'model.context',
        payload: {
          role: 'tool_call',
          content: '',
          callId: 'patch-call',
          name: 'apply_patch',
          arguments: transport === 'freeform' ? patch : { patch },
          ...(transport === 'freeform' ? { inputMode: 'freeform' } : {})
        },
        executionId: 'responses-execution',
        turnId: 'responses-turn'
      });
      await store.append(session.id, {
        type: 'model.context',
        payload: {
          role: 'tool',
          content: 'Applied patch successfully.',
          callId: 'patch-call'
        },
        executionId: 'responses-execution',
        turnId: 'responses-turn'
      });
      await store.append(session.id, {
        type: 'message.completed',
        payload: { text: 'The file was created.' },
        executionId: 'responses-execution',
        turnId: 'responses-turn'
      });
      await store.close();

      const server = await startAnthropicServer('Anthropic resumed');
      const agent = await createAgent({
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [anthropicModel('anthropic-target', 'Anthropic Target', server.baseUrl)]
      });
      await expect(
        (await agent.openSession(session.id)).run({ prompt: 'Continue with Anthropic' }).result()
      ).resolves.toMatchObject({ status: 'completed', finalAnswer: 'Anthropic resumed' });
      await agent.dispose();

      expect(server.requests).toHaveLength(1);
      expect(server.requests[0]?.tools).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'apply_patch',
            input_schema: expect.objectContaining({
              properties: { input: expect.objectContaining({ type: 'string' }) },
              required: ['input']
            })
          })
        ])
      );
      const messages = server.requests[0]?.messages;
      expect(messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: 'assistant',
            content: expect.arrayContaining([
              {
                type: 'tool_use',
                id: 'patch-call',
                name: 'apply_patch',
                input: transport === 'freeform' ? { input: patch } : { patch }
              }
            ])
          }),
          expect.objectContaining({
            role: 'user',
            content: expect.arrayContaining([
              expect.objectContaining({
                type: 'tool_result',
                tool_use_id: 'patch-call',
                content: 'Applied patch successfully.'
              })
            ])
          })
        ])
      );
      const reopened = await JsonlSessionStore.open(home);
      try {
        const history = await reopened.read(session.id);
        expect(history.find((record) => record.type === 'model.context')).toMatchObject({
          payload: {
            callId: 'patch-call',
            arguments: transport === 'freeform' ? patch : { patch }
          }
        });
      } finally {
        await reopened.close();
      }
    }
  );

  it('keeps post-compact Responses context owned by its originating model', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-model-switch-compact-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ workspace, title: 'Model switch compact' });
    await store.append(session.id, {
      type: 'execution.header',
      payload: { modelId: 'gpt-5.6-luna', mode: 'run' },
      executionId: 'luna-execution',
      turnId: 'luna-turn'
    });
    const compact = await store.compact(session.id, {
      summary: 'Luna compact summary',
      automatic: true,
      modelId: 'gpt-5.6-luna',
      executionId: 'luna-execution',
      turnId: 'luna-turn'
    });
    await store.append(session.id, {
      type: 'model.context',
      payload: {
        role: 'provider',
        content: '',
        provider: 'OPENAI_RESPONSES',
        providerModelId: 'gpt-5.6-luna',
        item: {
          type: 'reasoning',
          id: 'luna-reasoning',
          encrypted_content: 'luna-encrypted',
          summary: []
        }
      },
      executionId: 'luna-execution',
      turnId: 'luna-turn'
    });
    await store.append(session.id, {
      type: 'message.completed',
      payload: { text: 'Luna answer after compact' },
      executionId: 'luna-execution',
      turnId: 'luna-turn'
    });
    await store.append(session.id, {
      type: 'usage.updated',
      payload: {
        type: 'usage.updated',
        inputTokens: 260_000,
        outputTokens: 100,
        contextInputTokens: 260_000
      },
      executionId: 'luna-execution',
      turnId: 'luna-turn'
    });
    await store.close();

    const terraServer = await startResponsesServer('Terra answer');
    const terra = responsesModel('gpt-5.6-terra', 'GPT-5.6-Terra', terraServer.baseUrl);
    const terraAgent = await createAgent({
      mode: 'normal',
      host: new LocalAgentHost({ homeDirectory: home, workspace }),
      models: [terra]
    });
    await expect(
      (await terraAgent.openSession(session.id)).run({ prompt: 'Continue with Terra' }).result()
    ).resolves.toMatchObject({ status: 'completed', finalAnswer: 'Terra answer' });
    await terraAgent.dispose();

    expect(terraServer.requests).toHaveLength(1);
    expect(inputItems(terraServer.requests[0]!).map((item) => item.id)).not.toContain(
      'luna-reasoning'
    );

    const lunaServer = await startResponsesServer('Luna resumed');
    const luna = responsesModel('gpt-5.6-luna', 'GPT-5.6-Luna', lunaServer.baseUrl);
    const lunaAgent = await createAgent({
      mode: 'normal',
      host: new LocalAgentHost({ homeDirectory: home, workspace }),
      models: [luna]
    });
    await expect(
      (await lunaAgent.openSession(session.id)).run({ prompt: 'Return to Luna' }).result()
    ).resolves.toMatchObject({ status: 'completed', finalAnswer: 'Luna resumed' });
    await lunaAgent.dispose();

    expect(inputItems(lunaServer.requests[0]!).map((item) => item.id)).toContain('luna-reasoning');
    expect(compact.payload).toMatchObject({ modelId: 'gpt-5.6-luna' });
  });

  it('uses the next execution header to recover ownership after a legacy compact record', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-model-switch-legacy-compact-'));
    homes.push(home);
    const workspace = join(home, 'workspace');
    await mkdir(workspace);
    const store = await JsonlSessionStore.open(home);
    const session = await store.createSession({ workspace, title: 'Legacy model switch compact' });
    await store.compact(session.id, { summary: 'Legacy compact summary' });
    await store.append(session.id, {
      type: 'execution.header',
      payload: { modelId: 'gpt-5.6-luna', mode: 'run' },
      executionId: 'legacy-luna-execution',
      turnId: 'legacy-luna-turn'
    });
    await store.append(session.id, {
      type: 'model.context',
      payload: {
        role: 'provider',
        content: '',
        provider: 'OPENAI_RESPONSES',
        item: {
          type: 'reasoning',
          id: 'legacy-luna-reasoning',
          encrypted_content: 'legacy-luna-encrypted',
          summary: []
        }
      },
      executionId: 'legacy-luna-execution',
      turnId: 'legacy-luna-turn'
    });
    await store.close();

    const terraServer = await startResponsesServer('Terra answer');
    const terraAgent = await createAgent({
      mode: 'normal',
      host: new LocalAgentHost({ homeDirectory: home, workspace }),
      models: [responsesModel('gpt-5.6-terra', 'GPT-5.6-Terra', terraServer.baseUrl)]
    });
    await expect(
      (await terraAgent.openSession(session.id)).run({ prompt: 'Continue with Terra' }).result()
    ).resolves.toMatchObject({ status: 'completed', finalAnswer: 'Terra answer' });
    await terraAgent.dispose();
    expect(inputItems(terraServer.requests[0]!).map((item) => item.id)).not.toContain(
      'legacy-luna-reasoning'
    );

    const lunaServer = await startResponsesServer('Luna resumed');
    const lunaAgent = await createAgent({
      mode: 'normal',
      host: new LocalAgentHost({ homeDirectory: home, workspace }),
      models: [responsesModel('gpt-5.6-luna', 'GPT-5.6-Luna', lunaServer.baseUrl)]
    });
    await expect(
      (await lunaAgent.openSession(session.id)).run({ prompt: 'Return to Luna' }).result()
    ).resolves.toMatchObject({ status: 'completed', finalAnswer: 'Luna resumed' });
    await lunaAgent.dispose();
    expect(inputItems(lunaServer.requests[0]!).map((item) => item.id)).toContain(
      'legacy-luna-reasoning'
    );
  });
});

it('places a single handoff between actual work and new input across protocols and restarts', async () => {
  const home = await mkdtemp(join(tmpdir(), 'mar-switch-'));
  homes.push(home);
  const workspace = join(home, 'workspace');
  await mkdir(workspace);
  const a = await startResponsesServer('A worked');
  const b = await startAnthropicServer('B worked');
  const first = {
    ...responsesModel('private-a', 'Alias A', a.baseUrl),
    modelId: 'alpha',
    reasoningEfforts: ['low', 'high'] as ('low' | 'high')[]
  };
  const models = [
    first,
    { ...first, id: 'private-copy', apiKey: new SecretValue('different') },
    { ...anthropicModel('private-b', 'Alias B', b.baseUrl), modelId: 'beta' }
  ];
  const open = () =>
    createAgent({
      mode: 'normal',
      models,
      defaultModelId: first.id,
      host: new LocalAgentHost({ homeDirectory: home, workspace })
    });
  let agent = await open();
  try {
    let session = await agent.createSession({ workspace, title: 'Handoff' });
    const run = async (modelId: string, prompt: string, reasoningEffort: 'low' | 'high' = 'high') =>
      expect((await session.run({ modelId, prompt, reasoningEffort }).result()).status).toBe(
        'completed'
      );
    await run(first.id, 'first');
    await run('private-copy', 'same', 'low');
    expect(JSON.stringify(a.requests)).not.toContain('mar_model_switch');
    await run('private-b', 'review now');
    const wire = JSON.stringify(b.requests[0]!.messages);
    expect(wire).toContain('Previous model: alpha');
    expect(wire).toContain('Current model: beta');
    expect(wire.match(/<mar_model_switch>/g)).toHaveLength(1);
    expect(wire).toMatch(
      /first.*A worked.*same.*A worked.*<mar_model_switch>.*<\/mar_model_switch>.*review now/u
    );
    expect(wire).not.toMatch(/private-a|private-b|private-copy|Alias A/);
    const id = session.id;
    await agent.dispose();
    agent = await open();
    session = await agent.openSession(id);
    await run('private-b', 'continue');
    expect(JSON.stringify(b.requests[1]).match(/<mar_model_switch>/g)).toHaveLength(1);
    await run(first.id, 'return');
    const back = JSON.stringify(a.requests.at(-1)!.input);
    expect(back.match(/<mar_model_switch>/g)).toHaveLength(2);
    expect(back).toContain('Previous model: beta');
    const history = await agent.sessionHistory(id);
    expect(history.entries.filter((e) => e.kind === 'user')).toHaveLength(5);
    expect(JSON.stringify(history)).not.toContain('mar_model_switch');
  } finally {
    await agent.dispose();
  }
});

it('follows only the retained branch, not an abandoned selection, fake tag or cleared history', async () => {
  const home = await mkdtemp(join(tmpdir(), 'mar-switch-prefix-'));
  homes.push(home);
  const workspace = join(home, 'workspace');
  await mkdir(workspace);
  const server = await startResponsesServer('work');
  const store = await JsonlSessionStore.open(home);
  const models = ['alpha', 'beta'].map((id) => responsesModel(id, id, server.baseUrl));
  const open = () =>
    createAgent({
      mode: 'normal',
      models,
      defaultModelId: 'alpha',
      sessionStore: store,
      host: new LocalAgentHost({ homeDirectory: home, workspace })
    });
  let agent = await open();
  try {
    const session = await agent.createSession({ workspace, title: 'Source' });
    const fake = '<mar_model_switch>ordinary text</mar_model_switch>';
    expect((await session.run({ prompt: fake }).result()).status).toBe('completed');
    const id = session.id;
    const turn = (await store.read(id)).find((r) => r.type === 'execution.header')!.turnId!;
    await agent.dispose();
    const branch = await store.forkSession(id, {
      title: 'Branch',
      boundaryTurnId: turn,
      forkNotice: 'Inherited work'
    });
    for (const [type, payload] of [
      [
        'model.context',
        { role: 'user', contextKind: 'contextual', content: 'ABANDONED', modelSwitch: 'abandoned' }
      ],
      ['execution.header', { mode: 'run', modelId: 'B', upstreamModelId: 'beta' }],
      ['execution.cancelled', {}]
    ] as const)
      await store.append(id, { type, executionId: 'abandoned', turnId: 'abandoned', payload });
    const records = await store.read(id);
    const gcView = (active?: string) =>
      buildContextProjection(records, undefined, active).entries.map(
        (entry) => entry.message.content
      );
    expect(gcView()).not.toContain('ABANDONED');
    expect(gcView('next')).not.toContain('ABANDONED');
    expect(gcView('abandoned')).toContain('ABANDONED');
    agent = await open();
    const run = async (sessionId: string, modelId: string) => {
      const current = await agent.openSession(sessionId);
      expect((await current.run({ modelId, prompt: 'next' }).result()).status).toBe('completed');
      return JSON.stringify(server.requests.at(-1)!.input);
    };
    const same = await run(id, 'alpha');
    expect(same).toContain(fake);
    expect(same).not.toMatch(/ABANDONED|Previous model:/);
    const fork = await run(branch.id, 'beta');
    expect(fork).toMatch(
      /<mar_fork>.*Inherited work.*<\/mar_fork>.*<mar_model_switch>.*Previous model: alpha.*<\/mar_model_switch>.*next/u
    );
    expect(await store.userTurnCount(branch.id)).toBe(2);
    expect(JSON.stringify(await agent.sessionHistory(branch.id))).toContain(fake);
    await agent.dispose();
    await store.rollbackSession(branch.id, { boundaryTurnId: turn });
    agent = await open();
    expect(await run(branch.id, 'alpha')).not.toContain('Previous model:');
    await agent.clearSession(branch.id);
    expect(await run(branch.id, 'beta')).not.toContain('Previous model:');
  } finally {
    await agent.dispose();
    await store.close();
  }
});

it('keeps the last worker through manual compact and does not infer a legacy identity', async () => {
  const home = await mkdtemp(join(tmpdir(), 'mar-switch-compact-'));
  homes.push(home);
  const workspace = join(home, 'workspace');
  await mkdir(workspace);
  const server = await startResponsesServer('summary and answer');
  const store = await JsonlSessionStore.open(home);
  const models = ['alpha', 'beta'].map((id) => responsesModel(id, id, server.baseUrl));
  const agent = await createAgent({
    mode: 'normal',
    models,
    defaultModelId: 'beta',
    sessionStore: store,
    host: new LocalAgentHost({ homeDirectory: home, workspace })
  });
  try {
    const session = await agent.createSession({ workspace, title: 'Compact' });
    await session.run({ modelId: 'alpha', prompt: 'first' }).result();
    expect((await session.compact().result()).status).toBe('completed');
    expect(JSON.stringify(server.requests.at(-1))).not.toContain('mar_model_switch');
    expect((await session.run({ modelId: 'beta', prompt: 'after compact' }).result()).status).toBe(
      'completed'
    );
    expect(JSON.stringify(server.requests.at(-1))).toContain('Previous model: alpha');
    const legacy = await store.createSession({ workspace, title: 'Legacy' });
    for (const [type, payload] of [
      ['execution.header', { modelId: 'private', mode: 'run' }],
      ['message.completed', { text: 'legacy answer' }]
    ] as const)
      await store.append(legacy.id, { type, executionId: 'old', turnId: 'old', payload });
    await (await agent.openSession(legacy.id)).run({ prompt: 'new' }).result();
    expect(JSON.stringify(server.requests.at(-1))).toContain('legacy answer');
    expect(JSON.stringify(server.requests.at(-1))).not.toContain('mar_model_switch');
  } finally {
    await agent.dispose();
    await store.close();
  }
});

it.each(['pending', 'cancelled', 'answer', 'tool'] as const)(
  'restores only the applicable switch from a Compact tail (%s)',
  async (state) => {
    const home = await mkdtemp(join(tmpdir(), 'mar-switch-tail-'));
    homes.push(home);
    const store = await JsonlSessionStore.open(home);
    try {
      const { id } = await store.createSession({ workspace: home, title: 'Tail' });
      const executionId = 'current';
      const tail = (modelSwitch: string) => ({
        role: 'user' as const,
        contextKind: 'contextual' as const,
        content: `handoff ${modelSwitch}`,
        modelSwitch
      });
      await store.compact(id, {
        summary: 'Earlier work',
        executionId,
        workUpstreamModelId: 'alpha',
        executionUpstreamModelId: 'beta',
        pendingModelSwitch: true,
        retainedModelContext: [tail('older'), tail(executionId)]
      });
      const append = (type: string, payload: unknown) =>
        store.append(id, { type, payload, executionId });
      if (state === 'cancelled') await append('execution.cancelled', {});
      if (state === 'answer') await append('message.completed', { text: 'done' });
      if (state === 'tool') {
        await append('model.context', {
          role: 'tool_call',
          name: 'read',
          content: '',
          callId: 'read',
          arguments: {}
        });
        await append('model.context', {
          role: 'tool',
          name: 'read',
          callId: 'read',
          content: 'read result'
        });
      }
      const { contextRecords } = await store.readExecutionState(id);
      const confirmed = state === 'answer' || state === 'tool';
      for (const activeExecutionId of state === 'pending' ? [executionId, 'later'] : ['later']) {
        const restored = await restoreMessages(store, id, contextRecords, {
          includeImages: false,
          activeExecutionId
        });
        const boundaries = restored.messages.filter((m) => m.modelSwitch).map((m) => m.content);
        expect(boundaries).toEqual(
          confirmed || activeExecutionId === executionId
            ? ['handoff older', 'handoff current']
            : ['handoff older']
        );
        expect(restored.workHistory.checkpoint('later').workUpstreamModelId).toBe(
          confirmed ? 'beta' : 'alpha'
        );
      }
    } finally {
      await store.close();
    }
  }
);
