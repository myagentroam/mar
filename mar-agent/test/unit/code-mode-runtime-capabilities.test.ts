import { fixture, code, observedJSON, model, answer } from './support/code-mode-runtime-fixture.js';
import { toolDirectory } from './support/code-mode-directory.js';
import { openAiInput } from '../../src/model/responses-request.js';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LocalAgentHost } from '../../src/host.js';
import { type AgentModelConfiguration } from '../../src/index.js';
import { createAgentWithAdapter as createMarAgent } from '../../src/sdk/agent.js';
import {
  type ModelAdapter,
  type ModelEvent,
  type ModelRequest
} from '../../src/model/contracts.js';
import { JsonlSessionStore } from '../../src/session/store/index.js';
import { startResponsesWebSocketServer } from './support/responses-transport-servers.js';
import { effectiveInstructions } from './support/model-context.js';
import { createSubagentExtension } from '../../extensions/subagent/src/index.js';
function response(id: string, items: unknown[]) {
  return [
    { type: 'response.created', response: { id } },
    ...items.map((item) => ({ type: 'response.output_item.done', item })),
    {
      type: 'response.completed',
      response: { id, output: items, usage: { input_tokens: 100, output_tokens: 10 } }
    }
  ];
}
const callItem = {
  type: 'function_call',
  id: 'item-code',
  call_id: 'call-code',
  name: 'run_code',
  arguments: JSON.stringify({ activity: 'Read and patch', code })
};

describe('Code Mode SDK and protocol integration', () => {
  it('commits a retained cell across Compact when state is unchanged', async () => {
    const { home, workspace } = await fixture();
    const host = new LocalAgentHost({ homeDirectory: home, workspace });
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const executeTool = host.executeTool.bind(host);
    host.executeTool = async (call, context) => {
      if (call.name === 'apply_patch') {
        entered.resolve();
        await proceed.promise;
      }
      return executeTool(call, context);
    };
    const requests: ModelRequest[] = [];
    let cellId = '';
    const adapter: ModelAdapter = {
      configuration: model,
      async *start(request) {
        requests.push(request);
        const index = requests.length;
        if (index === 1 || index === 4) {
          yield {
            type: 'client_tool.call',
            name: index === 1 ? 'run_code' : 'run_code_wait',
            callId: `compact-cell-${index}`,
            arguments:
              index === 1
                ? 'await cell.yield_control(); await tools.apply_patch("*** Begin Patch\\n*** Add File: completed.txt\\n+done\\n*** End Patch"); state.set("done", true);'
                : { cellId }
          };
          yield { type: 'completed', reason: 'tool_use' };
        } else {
          yield { type: 'text.completed', itemId: `answer-${index}`, text: 'Work in progress.' };
          yield { type: 'completed', reason: 'completed' };
        }
      }
    };
    const agent = await createMarAgent({ mode: 'normal', host, models: [model] }, () => adapter);
    try {
      const session = await agent.createSession({ workspace, title: 'Compact continuity' });
      expect((await session.run({ prompt: 'Start the work.' }).result()).status).toBe('completed');
      await entered.promise;
      cellId = (await host.listSessionResources(session.id)).codeCells![0]!.cellId;
      expect((await session.compact().result()).status).toBe('completed');
      proceed.resolve();
      expect((await session.run({ prompt: 'Wait for the original cell.' }).result()).status).toBe(
        'completed'
      );
      const result = requests[4]!.messages.find(
        (message) => message.role === 'tool' && message.callId === 'compact-cell-4'
      );
      expect(result?.content).toContain('completed');
      const store = await JsonlSessionStore.open(home);
      try {
        expect(await store.readCodeModeState(session.id)).toEqual([{ key: 'done', value: true }]);
        expect(await readFile(join(workspace, 'completed.txt'), 'utf8')).toBe('done\n');
      } finally {
        await store.close();
      }
    } finally {
      proceed.resolve();
      await agent.dispose();
    }
  });
  it.each([{ protocol: 'OPENAI_RESPONSES' as const }, { protocol: 'ANTHROPIC_MESSAGES' as const }])(
    'advertises only programmatic apply_patch without revoking direct caller compatibility for $protocol',
    async (overrides) => {
      const { home, workspace } = await fixture();
      const requests: ModelRequest[] = [];
      const directText =
        [
          'const value = `hello ${name}`;',
          'const path = "C:\\temp\\file";',
          '"double" and unescaped multiline text'
        ]
          .join('\n')
          .repeat(80) + '\n';
      const configuration = {
        ...model,
        ...overrides,
        responsesPreviousResponseId: overrides.protocol === 'OPENAI_RESPONSES'
      };
      const adapter: ModelAdapter = {
        configuration,
        async *start(request): AsyncIterable<ModelEvent> {
          requests.push(request);
          if (requests.length === 1) {
            yield {
              type: 'client_tool.call',
              name: 'apply_patch',
              callId: 'compatible-direct',
              arguments:
                '*** Begin Patch\n*** Add File: direct.txt\n' +
                directText
                  .trimEnd()
                  .split('\n')
                  .map((line) => '+' + line)
                  .join('\n') +
                '\n*** End Patch'
            };
            yield { type: 'completed', reason: 'tool_use' };
          } else if (requests.length === 2) {
            yield {
              type: 'client_tool.call',
              name: 'run_code',
              callId: 'only-cell',
              arguments: overrides.protocol === 'ANTHROPIC_MESSAGES' ? { code } : code
            };
            yield { type: 'completed', reason: 'tool_use' };
          } else {
            yield { type: 'text.completed', itemId: 'answer', text: 'done' };
            yield { type: 'completed', reason: 'completed' };
          }
        }
      };
      const agent = await createMarAgent(
        {
          mode: 'normal',
          host: new LocalAgentHost({ homeDirectory: home, workspace }),
          models: [configuration]
        },
        () => adapter
      );
      try {
        const session = await agent.createSession({ workspace, title: 'Code Mode Only' });
        const execution = session.run({ prompt: 'Read and patch using Code Mode.' });
        const events = [];
        for await (const event of execution) events.push(event);
        expect((await execution.result()).status).toBe('completed');
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'tool.completed',
            callId: 'compatible-direct'
          })
        );
        expect(events.filter((event) => event.type === 'tool.failed')).toEqual([]);
        expect(await readFile(join(workspace, 'direct.txt'), 'utf8')).toBe(directText);
        expect(await readFile(join(workspace, 'output.txt'), 'utf8')).toBe('done\n');
        for (const request of requests) {
          expect(request.tools.map((tool) => tool.name)).toEqual([
            'run_code',
            'run_code_wait',
            'sleep'
          ]);
          expect(effectiveInstructions(request)).not.toContain('Available client tools:');
          expect(effectiveInstructions(request)).not.toContain('Code Mode Only:');
          expect(effectiveInstructions(request)).not.toContain('# Subagents');
          const description = request.tools.find((tool) => tool.name === 'run_code')!.description;
          const directory = toolDirectory(description);
          expect(directory).toContainEqual(expect.objectContaining({ name: 'apply_patch' }));
          expect(directory).toContainEqual(
            expect.objectContaining({
              name: 'read',
              signature: expect.stringContaining('reads: Array<')
            })
          );
          expect(description).not.toContain('other schemas are provided by their direct');
        }
      } finally {
        await agent.dispose();
      }
    }
  );
  it('keeps full cell output inside the tool while bounding model-visible history to 10000 tokens', async () => {
    const { home, workspace } = await fixture();
    const requests: ModelRequest[] = [];
    let calls = 0;
    const adapter: ModelAdapter = {
      configuration: model,
      async *start(request): AsyncIterable<ModelEvent> {
        requests.push(request);
        if (++calls === 1) {
          yield {
            type: 'client_tool.call',
            name: 'run_code',
            callId: 'large-code-output',
            inputMode: 'freeform',
            arguments: `observe.text("x".repeat(80000));`
          };
          yield { type: 'completed', reason: 'tool_use' };
          return;
        }
        yield { type: 'text.completed', itemId: 'answer', text: 'done' };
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
      const session = await agent.createSession({ workspace, title: 'Bounded Code Mode output' });
      expect(await session.run({ prompt: 'Emit a large value.' }).result()).toMatchObject({
        status: 'completed'
      });
      const output = requests[1]?.messages.find(
        (message) => message.role === 'tool' && message.callId === 'large-code-output'
      )?.content;
      expect(output).toContain('Warning: truncated output (original token count: 20000)');
      expect(output).toContain('tokens of tool output omitted');
      expect(output).not.toBe('x'.repeat(80_000));
      const store = await JsonlSessionStore.open(home);
      try {
        const completed = (await store.read(session.id)).find(
          (record) =>
            record.type === 'tool.completed' &&
            (record.payload as { callId?: string }).callId === 'large-code-output'
        );
        expect(completed?.payload).toMatchObject({
          toolName: 'run_code',
          truncated: true
        });
      } finally {
        await store.close();
      }
    } finally {
      await agent.dispose();
    }
  });
  it('restores valid large code cells whose JSON escaping exceeds the ordinary record limit', async () => {
    const { home, workspace } = await fixture();
    const testModel = { ...model, contextWindowTokens: 2_000_000 };
    const requests: ModelRequest[] = [];
    const adapter: ModelAdapter = {
      configuration: testModel,
      async *start(request) {
        requests.push(request);
        yield { type: 'text.completed', itemId: 'answer', text: 'done' };
        yield { type: 'completed', reason: 'completed' };
      }
    };
    const create = () =>
      createMarAgent(
        {
          mode: 'normal',
          host: new LocalAgentHost({ homeDirectory: home, workspace }),
          models: [testModel]
        },
        () => adapter
      );
    let agent = await create();
    let id: string;
    try {
      id = (await agent.createSession({ workspace, title: 'Large code history' })).id;
    } finally {
      await agent.dispose();
    }
    const source = `/*${'"'.repeat(600_000)}*/ observe.text('done');`;
    const store = await JsonlSessionStore.open(home);
    try {
      await store.append(id!, { type: 'turn.user', payload: { prompt: 'Previous task.' } });
      for (const payload of [
        {
          role: 'tool_call',
          content: '',
          name: 'run_code',
          callId: 'large',
          inputMode: 'freeform',
          arguments: source
        },
        {
          role: 'provider',
          provider: 'OPENAI_RESPONSES',
          providerModelId: model.id,
          content: '',
          item: {
            type: 'custom_tool_call',
            id: 'large-item',
            call_id: 'large',
            name: 'run_code',
            input: source
          }
        },
        { role: 'tool', callId: 'large', content: 'done' }
      ])
        await store.append(id!, { type: 'model.context', payload });
    } finally {
      await store.close();
    }
    agent = await create();
    try {
      const session = await agent.openSession(id!);
      expect(
        (await session.run({ prompt: 'Continue without repeating completed work.' }).result())
          .status
      ).toBe('completed');
      const messages = requests.at(-1)!.messages;
      expect(messages.find((message) => message.role === 'tool_call')?.arguments).toBe(source);
      expect(messages.find((message) => message.role === 'provider')?.item?.input).toBe(source);
      expect(messages.find((message) => message.role === 'tool')?.callId).toBe('large');
    } finally {
      await agent.dispose();
    }
  });
  it('does not advertise Code Mode when the Host omits code.execute', async () => {
    const { home, workspace } = await fixture();
    const host = new LocalAgentHost({ homeDirectory: home, workspace });
    const describe = host.describe.bind(host);
    host.describe = async () => {
      const description = await describe();
      return {
        ...description,
        capabilities: description.capabilities.filter((capability) => capability !== 'code.execute')
      };
    };
    const requests: ModelRequest[] = [];
    const adapter: ModelAdapter = {
      configuration: model,
      async *start(request) {
        requests.push(request);
        yield { type: 'text.completed', itemId: 'answer', text: 'done' };
        yield { type: 'completed', reason: 'completed' };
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
    try {
      const session = await agent.createSession({ workspace, title: 'No Code Mode' });
      expect((await session.run({ prompt: 'Hello.' }).result()).status).toBe('completed');
      expect(requests[0]?.tools.some((tool) => tool.name === 'run_code')).toBe(false);
      expect(requests[0]?.tools.some((tool) => tool.name === 'run_command')).toBe(true);
      expect(requests[0]?.tools.some((tool) => tool.name === 'apply_patch')).toBe(true);
    } finally {
      await agent.dispose();
    }
  });
  it('does not advertise Code Mode when the selected model leaves it disabled', async () => {
    const { home, workspace } = await fixture();
    const requests: ModelRequest[] = [];
    const disabledModel = { ...model, codeMode: false };
    const adapter: ModelAdapter = {
      configuration: disabledModel,
      async *start(request) {
        requests.push(request);
        yield { type: 'text.completed', itemId: 'answer', text: 'done' };
        yield { type: 'completed', reason: 'completed' };
      }
    };
    const agent = await createMarAgent(
      {
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [disabledModel]
      },
      () => adapter
    );
    try {
      const session = await agent.createSession({ workspace, title: 'Disabled Code Mode' });
      expect((await session.run({ prompt: 'Hello.' }).result()).status).toBe('completed');
      expect(requests[0]?.tools.some((tool) => tool.name === 'run_code')).toBe(false);
      expect(requests[0]?.tools.some((tool) => tool.name === 'run_command')).toBe(true);
      expect(requests[0]?.tools.some((tool) => tool.name === 'apply_patch')).toBe(true);
    } finally {
      await agent.dispose();
    }
  });
  it.each(
    [false, true].flatMap((codeMode) => [false, true].map((complete) => ({ codeMode, complete })))
  )(
    'preserves image results and durable WS diagnostics for codeMode=$codeMode complete=$complete',
    async ({ codeMode, complete }) => {
      const { home, workspace } = await fixture();
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64'
      );
      await writeFile(join(workspace, 'image.png'), complete ? png : png.subarray(0, 8));
      const toolCall = codeMode
        ? {
            ...callItem,
            arguments: JSON.stringify({
              activity: 'Inspect images',
              code: 'const results = await Promise.all([tools.view_image({path:"image.png"}), tools.view_image({path:"image.png"})]); for (const result of results) observe.result(result);'
            })
          }
        : {
            type: 'function_call',
            id: 'item-image',
            call_id: 'call-image',
            name: 'view_image',
            arguments: JSON.stringify({ path: 'image.png' })
          };
      const server = await startResponsesWebSocketServer([], {
        responsesByRequest: [response('first', [toolCall]), response('second', [answer])],
        maxClientFrameBytes: 1_048_576
      });
      const agent = await createMarAgent({
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [
          {
            ...model,
            codeMode,
            inputCapabilities: ['TEXT', 'IMAGE'],
            baseUrl: server.baseUrl,
            responsesTransport: { transport: 'WEBSOCKET' }
          }
        ]
      });
      let id = '';
      const imageCount = complete ? (codeMode ? 2 : 1) : 0;
      try {
        const session = await agent.createSession({
          workspace,
          title: 'Image WebSocket integration'
        });
        id = session.id;
        expect(await session.run({ prompt: 'Inspect the image.' }).result()).toMatchObject({
          status: 'completed',
          finalAnswer: 'done'
        });
        expect(server.requests).toHaveLength(2);
        expect(server.connections()).toBe(1);
        const body = server.requests[1] as { input: Array<{ type: string; output?: unknown }> };
        const output = body.input.find((item) => item.type === 'function_call_output')!.output;
        const images = Array.isArray(output)
          ? output.filter((item) => item.type === 'input_image')
          : [];
        expect(images).toHaveLength(imageCount);
        for (const image of images)
          expect(image.image_url).toBe(`data:image/png;base64,${png.toString('base64')}`);
        if (!complete) expect(JSON.stringify(output)).toContain('MAR_AGENT_IMAGE_INCOMPLETE');
      } finally {
        await agent.dispose();
        await new Promise<void>((resolve, reject) =>
          server.server.close((error) => (error ? reject(error) : resolve()))
        );
      }
      const store = await JsonlSessionStore.open(home);
      try {
        const records = await store.read(id);
        const terminal = records.findLast(
          (record) =>
            record.type === 'model.attempt' &&
            (record.payload as { state?: string }).state === 'SUCCEEDED'
        )!;
        expect(terminal.payload).toMatchObject({
          imageCount,
          imageBytes: imageCount * png.length,
          webSocketPhase: 'RECEIVE',
          continuation: true,
          requestBytes: Buffer.byteLength(JSON.stringify(server.requests[1]))
        });
        const diagnostic = terminal.payload as {
          requestFrameCount: number;
          sentFrameCount: number;
        };
        expect(diagnostic.requestFrameCount).toBeGreaterThan(0);
        expect(diagnostic.sentFrameCount).toBe(diagnostic.requestFrameCount);
        expect(JSON.stringify(records)).not.toContain(png.toString('base64'));
        expect(JSON.stringify(records)).not.toContain('test-key');
      } finally {
        await store.close();
      }
    }
  );
  it.each(['STANDARD'] as const)(
    'executes Code Mode through %s WS and preserves incremental continuation',
    async (_encoding) => {
      const { home, workspace } = await fixture();
      const server = await startResponsesWebSocketServer([], {
        responsesByRequest: [response('first', [callItem]), response('second', [answer])]
      });
      const agent = await createMarAgent({
        mode: 'normal',
        host: new LocalAgentHost({ homeDirectory: home, workspace }),
        models: [
          {
            ...model,
            baseUrl: server.baseUrl,
            responsesTransport: { transport: 'WEBSOCKET' }
          }
        ]
      });
      let id = '';
      try {
        const session = await agent.createSession({ workspace, title: 'Code Mode' });
        id = session.id;
        const execution = session.run({
          prompt: 'Read input and create output.'
        });
        const events = [];
        for await (const event of execution) events.push(event);
        expect(await execution.result()).toMatchObject({
          status: 'completed',
          finalAnswer: 'done'
        });
        expect(events.filter((e) => e.type === 'tool.started').map((e) => e.toolName)).toEqual([
          'run_code',
          'read',
          'apply_patch'
        ]);
        for (const event of events) {
          if (event.type !== 'tool.started' && event.type !== 'tool.completed') continue;
          if (event.callId === 'call-code') expect(event).not.toHaveProperty('parentCallId');
          else expect(event).toHaveProperty('parentCallId', 'call-code');
        }
        const definition = (
          server.requests[0] as {
            tools: Array<{ name: string; type: string; parameters: { properties: object } }>;
          }
        ).tools.find((t) => t.name === 'run_code')!;
        expect(definition.type).toBe('function');
        expect(definition.parameters).toMatchObject({
          required: ['activity', 'code'],
          properties: { activity: { type: 'string' } }
        });
        expect(Object.keys(definition.parameters.properties)).toEqual(['activity', 'code']);
        const wire = JSON.stringify(server.requests[0]);
        expect(wire).toContain('Programmatic tools');
        expect(wire).not.toContain('callableNames');
        expect(wire).not.toContain('ToolResults');
        expect(wire).not.toContain('"outputSchema":');
        expect(await readFile(join(workspace, 'output.txt'), 'utf8')).toBe('done\n');
        expect(server.connections()).toBe(1);
        expect(server.requests).toHaveLength(2);
        expect(server.requests.at(-1)).toMatchObject({
          previous_response_id: 'first',
          input: [
            {
              type: 'function_call_output',
              call_id: 'call-code',
              output: [
                { type: 'input_text', text: expect.stringContaining('"status":"completed"') },
                {
                  type: 'input_text',
                  text: '{"type":"value","format":"json"}\n{"read":true,"files":1}'
                }
              ]
            }
          ]
        });
      } finally {
        await agent.dispose();
        await new Promise<void>((resolve, reject) =>
          server.server.close((error) => (error ? reject(error) : resolve()))
        );
      }
      const store = await JsonlSessionStore.open(home);
      try {
        const records = await store.read(id);
        const calls = records.filter(
          (r) => r.type === 'model.context' && (r.payload as { role?: string }).role === 'tool_call'
        );
        expect(calls.map((r) => (r.payload as { name: string }).name)).toEqual(['run_code']);
        expect(records.filter((r) => r.type === 'tool.started').map((r) => r.payload)).toEqual([
          expect.not.objectContaining({ parentCallId: expect.anything() }),
          expect.objectContaining({ toolName: 'read', parentCallId: 'call-code' }),
          expect.objectContaining({ toolName: 'apply_patch', parentCallId: 'call-code' })
        ]);
      } finally {
        await store.close();
      }
    }
  );
  it('uses Anthropic JSON code input and keeps tool_result immediately after tool_use', async () => {
    const { home, workspace } = await fixture();
    const bodies: Array<{ readonly tools: unknown; readonly messages: unknown[] }> = [];
    const server = createServer((request, result) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk) => {
        body += chunk;
      });
      request.on('end', () => {
        bodies.push(JSON.parse(body) as { readonly tools: unknown; readonly messages: unknown[] });
        const first = bodies.length === 1;
        const events = [
          {
            type: 'message_start',
            message: { id: `m-${bodies.length}`, usage: { input_tokens: 100, output_tokens: 0 } }
          },
          {
            type: 'content_block_start',
            index: 0,
            content_block: first
              ? {
                  type: 'tool_use',
                  id: 'call-code',
                  name: 'run_code',
                  input: { activity: 'Read and patch', code }
                }
              : { type: 'text', text: 'done' }
          },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: first ? 'tool_use' : 'end_turn' },
            usage: { output_tokens: 10 }
          },
          { type: 'message_stop' }
        ];
        result.writeHead(200, { 'content-type': 'text/event-stream' });
        result.end(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test server');
    const agent = await createMarAgent({
      mode: 'normal',
      host: new LocalAgentHost({ homeDirectory: home, workspace }),
      models: [
        {
          ...model,
          protocol: 'ANTHROPIC_MESSAGES',
          responsesPreviousResponseId: false,
          baseUrl: `http://127.0.0.1:${address.port}`
        }
      ]
    });
    try {
      const session = await agent.createSession({ workspace, title: 'Anthropic Code Mode' });
      expect(await session.run({ prompt: 'Read and patch.' }).result()).toMatchObject({
        status: 'completed',
        finalAnswer: 'done'
      });
      expect(bodies).toHaveLength(2);
      const definition = (
        bodies[0]!.tools as Array<{ name: string; input_schema: { properties: object } }>
      ).find((t) => t.name === 'run_code')!;
      expect(Object.keys(definition.input_schema.properties)).toEqual(['activity', 'code']);
      expect(bodies[0]!.tools).toContainEqual(
        expect.objectContaining({
          name: 'run_code',
          input_schema: expect.objectContaining({ required: ['activity', 'code'] })
        })
      );
      expect(bodies[1]!.messages.slice(-2)).toMatchObject([
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', name: 'run_code', input: { activity: 'Read and patch', code } }
          ]
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call-code',
              content: [
                { type: 'text', text: expect.stringContaining('"status":"completed"') },
                { type: 'text', text: '{"type":"value","format":"json"}\n{"read":true,"files":1}' }
              ]
            }
          ]
        }
      ]);
      expect(await readFile(join(workspace, 'output.txt'), 'utf8')).toBe('done\n');
    } finally {
      await agent.dispose();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });
  it.each(['OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'] as const)(
    'preserves %s child Code Mode and private native evidence through the external extension',
    async (protocol) => {
      const { home, workspace } = await fixture();
      const requests: ModelRequest[] = [];
      const testModel = { ...model, protocol, responsesPreviousResponseId: false };
      const nativeItem =
        protocol === 'ANTHROPIC_MESSAGES'
          ? { type: 'thinking', thinking: '', signature: 'CHILD_PRIVATE_SIGNATURE' }
          : {
              type: 'reasoning',
              id: 'child-reasoning',
              encrypted_content: 'CHILD_PRIVATE_SIGNATURE'
            };
      const adapter: ModelAdapter = {
        configuration: testModel,
        async *start(request): AsyncIterable<ModelEvent> {
          requests.push(request);
          const child = request.messages.some(
            (message) =>
              message.role === 'user' && message.content.includes('Read input and patch output.')
          );
          const results = request.messages.filter((message) => message.role === 'tool');
          if (child && results.length === 0) {
            yield {
              type: 'response.item',
              provider: protocol,
              ...(protocol === 'ANTHROPIC_MESSAGES' ? { contextKind: 'private' as const } : {}),
              item: nativeItem
            };
            yield {
              type: 'client_tool.call',
              name: 'run_code',
              callId: 'child-code',
              arguments: code,
              inputMode: 'freeform'
            };
            yield { type: 'completed', reason: 'tool_use' };
          } else if (!child && results.length < 5) {
            const controls = ['agent_start', 'agent_wait', 'agent_send', 'agent_stop'];
            for (const name of controls) {
              expect(request.tools.find((tool) => tool.name === 'run_code')!.description).toContain(
                `\ntools.${name}(`
              );
            }
            const name = ['agent_start', 'agent_wait', 'agent_send', 'agent_wait', 'agent_stop'][
              results.length
            ]!;
            const agentId = results.length ? observedJSON(results[0]!.content).agentId : undefined;
            const input =
              name === 'agent_start'
                ? {
                    title: 'Read and patch',
                    content: 'Read input and patch output.'
                  }
                : name === 'agent_wait'
                  ? { agentIds: [agentId] }
                  : name === 'agent_send'
                    ? { agentId, content: 'Confirm the completed patch.' }
                    : { agentId };
            yield {
              type: 'client_tool.call',
              name: 'run_code',
              callId: `parent-${name}-${results.length}`,
              inputMode: 'freeform',
              arguments: `const result = await tools.${name}(${JSON.stringify(input)}); observe.text(JSON.stringify(result.data));`
            };
            yield { type: 'completed', reason: 'tool_use' };
          } else {
            yield {
              type: 'text.completed',
              itemId: child ? 'child-answer' : 'parent-answer',
              text: 'done'
            };
            yield { type: 'completed', reason: 'completed' };
          }
        }
      };
      const agent: Awaited<ReturnType<typeof createMarAgent>> = await createMarAgent(
        {
          mode: 'normal',
          host: new LocalAgentHost({ homeDirectory: home, workspace }),
          models: [testModel],
          extensions: [createSubagentExtension({ agent: () => agent })]
        },
        () => adapter
      );
      try {
        await agent.reconfigureModels({ models: [{ ...testModel, subagentModel: true }] });
        const session = await agent.createSession({ workspace, title: 'Subagent Code Mode' });
        const parentResult = await session.run({ prompt: 'Delegate.' }).result();
        expect(parentResult.status, JSON.stringify(parentResult)).toBe('completed');
        const child = requests
          .filter((r) =>
            r.messages.some(
              (message) =>
                message.role === 'user' && message.content.includes('Read input and patch output.')
            )
          )
          .at(-1)!;
        expect(child.messages).toContainEqual({
          role: 'provider',
          provider: protocol,
          providerModelId: model.id,
          ...(protocol === 'ANTHROPIC_MESSAGES' ? { contextKind: 'private' } : {}),
          content: '',
          item: nativeItem
        });
        expect(child.messages.filter((m) => m.role === 'tool').map((m) => m.callId)).toEqual([
          'child-code'
        ]);
        const childCodeModeDescription = child.tools.find(
          (tool) => tool.name === 'run_code'
        )?.description;
        expect(childCodeModeDescription).toContain('Programmatic tools');
        expect(childCodeModeDescription).not.toContain('callableNames');
        expect(childCodeModeDescription).not.toContain('ToolResults');
        expect(childCodeModeDescription).toContain('\ntools.agent_start(');
        expect(childCodeModeDescription).toContain('\ntools.run_command(');
        expect(child.tools.some((tool) => tool.name === 'run_command')).toBe(false);
        expect(child.messages).toContainEqual(
          expect.objectContaining({
            role: 'user',
            content: expect.stringContaining('Confirm the completed patch.')
          })
        );
        const parent = requests.at(-1)!;
        expect(JSON.stringify(parent.messages)).not.toContain('CHILD_PRIVATE_SIGNATURE');
        expect(
          parent.messages
            .filter((message) => message.role === 'tool')
            .map((message) => message.name)
        ).toEqual(['run_code', 'run_code', 'run_code', 'run_code', 'run_code']);
        const wait = observedJSON(
          parent.messages.find((m) => m.role === 'tool' && m.callId === 'parent-agent_wait-1')!
            .content
        );
        expect(wait.agents).toHaveLength(1);
        const [task] = wait.agents;
        expect(task.agentId).toEqual(expect.any(String));
        expect(task).not.toHaveProperty('taskId');
        expect(task.status).toBe('SUCCEEDED');
        expect(task.changedFiles).toContain('output.txt');
        expect(task).not.toHaveProperty('evidence');
        expect(task).not.toHaveProperty('verification');
        expect(task.summary ?? task.latestMessage?.text).toBe('done');
        const store = await JsonlSessionStore.open(home);
        try {
          expect(await store.read(task.agentId)).toContainEqual(
            expect.objectContaining({
              type: 'tool.completed',
              payload: expect.objectContaining({
                toolName: 'read',
                data: expect.objectContaining({
                  results: [expect.objectContaining({ path: expect.stringContaining('input.txt') })]
                })
              })
            })
          );
        } finally {
          await store.close();
        }
      } finally {
        await agent.dispose();
      }
    }
  );
});
it('delivers selected video segments and audio in observation order through SDK and history', async () => {
  const { home, workspace } = await fixture();
  const host = new LocalAgentHost({ homeDirectory: home, workspace });
  host.media.open = async (input) => ({
    durationSeconds: 10,
    width: 'path' in input && input.path === 'clip.mp4' ? 320 : 0,
    height: 0,
    fps: 4,
    hasAudio: true,
    async read({ frames, audio, startSeconds, spectrogram }) {
      return {
        ...(spectrogram
          ? { spectrogram: { mimeType: 'image/png', byteSize: 3, dataBase64: 'bW5v' } }
          : {}),
        frames: frames
          ? [
              {
                timestampSeconds: startSeconds,
                mimeType: 'image/jpeg',
                byteSize: 3,
                dataBase64: startSeconds === 3 ? 'YWJj' : 'ZGVm'
              }
            ]
          : [],
        ...(audio
          ? {
              audio: {
                mimeType: 'audio/mp4',
                startSeconds,
                durationSeconds: 1,
                sampleRate: 24000,
                channels: 1,
                byteSize: 3,
                dataBase64: frames ? 'Z2hp' : 'amts'
              }
            }
          : {})
      };
    }
  });
  const configuration: AgentModelConfiguration = {
    ...model,
    inputCapabilities: ['TEXT', 'IMAGE', 'VIDEO', 'AUDIO'],
    responsesNativeVideo: false
  };
  const requests: ModelRequest[] = [];
  const agent = await createMarAgent({ mode: 'normal', host, models: [configuration] }, () => ({
    configuration,
    async *start(request): AsyncIterable<ModelEvent> {
      requests.push(request);
      if (requests.length === 1) {
        yield {
          type: 'client_tool.call',
          name: 'run_code',
          callId: 'samples',
          arguments: `
        const meta=await tools.view_video({action:'metadata',path:'clip.mp4'});
        if(meta.data.durationSeconds!==10 || typeof observe.image!=='undefined')throw Error('bad interface');
        const spectrum = await tools.view_video({action:'read',path:'clip.mp4',startSeconds:8,endSeconds:9,modalities:['spectrogram']});
        if(spectrum.data.frameCount!==0 || !spectrum.data.hasSpectrogram || spectrum.media) throw Error('bad spectrum');
        const clips=[];
        for(const startSeconds of [0,3,6]) clips.push(await tools.view_video({action:'read',path:'clip.mp4',startSeconds,endSeconds:startSeconds+1,frames:{fps:1},modalities:['frames','audio']}));
        const audio=await tools.audio_read({path:'sound.m4a',resourceId:null,startSeconds:null,endSeconds:null});
        if (clips.some(r=>r.media||r.data.frameCount!==1)||audio.media||audio.data.channels!==1) throw Error('guest payload');
        observe.result(clips[1]);observe.result(audio);observe.result(clips[0]);observe.result(spectrum);`
        };
        yield { type: 'completed', reason: 'tool_use' };
      } else {
        yield { type: 'text.completed', itemId: 'answer', text: 'done' };
        yield { type: 'completed', reason: 'completed' };
      }
    }
  }));
  try {
    const session = await agent.createSession({ workspace, title: 'Media' });
    await session.run({ prompt: 'sample' }).result();
    const msg = requests[1]!.messages.find((m) => m.role === 'tool' && m.callId === 'samples')!;
    expect(msg.isError, msg.content).toBe(false);
    expect(msg.media?.map((m) => m.type)).toEqual([
      'video_segment',
      'audio',
      'video_segment',
      'video_segment'
    ]);
    const wire = JSON.stringify(openAiInput(requests[1]!.messages, undefined, 'test', false));
    expect(wire).toMatch(/Sample at 3s.*YWJj.*Sample at 0s.*ZGVm/);
    expect(wire).not.toContain('Sample at 6s');
    expect(wire).toMatch(/Media 4:.*spectrogram.*image\/png;base64,bW5v/);
    expect(wire).toMatch(/Media 1:.*base64,Z2hp.*Media 2:.*base64,amts.*Media 3:.*base64,Z2hp/);
    const store = await JsonlSessionStore.open(home);
    try {
      const saved = (await store.read(session.id))
        .filter((r) => r.type === 'model.context')
        .map((r) => r.payload as ModelRequest['messages'][number])
        .find((m) => m.role === 'tool' && m.callId === 'samples');
      expect(saved?.media).toHaveLength(4);
      const segment = msg.media?.[3];
      if (segment?.type !== 'video_segment') throw Error('Missing saved spectrum');
      const id = segment.spectrogram!.resourceId!;
      expect(await store.readMedia(session.id, id, 'segment')).toMatchObject({
        mimeType: 'image/png',
        dataBase64: 'bW5v'
      });
      expect(await store.readResource(session.id, id)).toBeUndefined();
      expect(JSON.stringify(saved?.media)).not.toContain('dataBase64');
    } finally {
      await store.close();
    }
  } finally {
    await agent.dispose();
  }
});
