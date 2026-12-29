import { fixture, observedJSON, model } from './support/code-mode-runtime-fixture.js';
import { toolDirectory } from './support/code-mode-directory.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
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
import { effectiveInstructions } from './support/model-context.js';
import { BUILTIN_TOOL_DEFINITIONS } from '../../src/tools/registry.js';

describe('Code Mode SDK and protocol integration', () => {
  it('keeps a missing process local to its poll when a cell aborts sibling waits', async () => {
    const { home, workspace } = await fixture();
    const command = `${JSON.stringify(process.execPath)} -e "process.stdin.once('data', () => process.exit(0))"`;
    const missing = 'p_000000000000';
    const cells = [
      `const started = await tools.run_command(${JSON.stringify({ command, yieldMs: 0 })});
       state.pid = started.data.processId;
       await Promise.all([
         tools.run_command_wait({processId: state.pid}),
         tools.run_command_wait({processId: '${missing}'})
       ]);`,
      `const processId = state.pid;
       await tools.run_command_wait({processId, action: 'write', data: 'finish'});
       const results = await Promise.allSettled([
         tools.run_command_wait({processId}),
         tools.run_command_wait({processId: '${missing}'})
       ]);
       observe.text([results[0].value.data.exitCode, results[1].reason.code]);`
    ];
    let turn = 0;
    const adapter: ModelAdapter = {
      configuration: model,
      async *start() {
        const source = cells[turn++];
        if (source) {
          yield {
            type: 'client_tool.call',
            name: 'run_code',
            callId: `cell-${turn}`,
            arguments: source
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
        models: [model]
      },
      () => adapter
    );
    try {
      const session = await agent.createSession({ workspace, title: 'Concurrent polls' });
      const run = session.run({ prompt: 'Poll a running process alongside a missing handle.' });
      const events = [];
      for await (const event of run) events.push(event);
      const failures = events.filter((e) => e.type === 'tool.failed');
      const notFound = 'MAR_AGENT_PROCESS_NOT_FOUND';
      const cancelled = 'MAR_AGENT_CODE_CANCELLED';
      expect(failures).toMatchObject([
        { toolName: 'run_command_wait', parentCallId: 'cell-1', code: notFound },
        { toolName: 'run_command_wait', parentCallId: 'cell-1', code: cancelled },
        { toolName: 'run_code', callId: 'cell-1', code: notFound },
        { toolName: 'run_command_wait', parentCallId: 'cell-2', code: notFound }
      ]);
      expect(
        events.filter((e) => e.type === 'tool.started' && e.toolName === 'run_command')
      ).toHaveLength(1);
      const store = await JsonlSessionStore.open(home);
      try {
        const results = (await store.read(session.id)).filter(
          (r) => r.type === 'model.context' && (r.payload as { role?: string }).role === 'tool'
        );
        expect(results[0]?.payload).toMatchObject({
          calls: [
            { toolName: 'run_command', status: 'completed' },
            { callId: failures[1]!.callId, status: 'failed', error: { code: cancelled } },
            {
              callId: failures[0]!.callId,
              status: 'failed',
              input: { processId: missing },
              error: { code: notFound }
            }
          ]
        });
        expect(observedJSON((results[1]!.payload as { content: string }).content)).toEqual([
          0,
          notFound
        ]);
      } finally {
        await store.close();
      }
    } finally {
      await agent.dispose();
    }
  });
  it('starts two independent outer code cells concurrently in one model batch', async () => {
    const { home, workspace } = await fixture();
    const host = new LocalAgentHost({ homeDirectory: home, workspace });
    const original = host.executeTool.bind(host);
    const release = Promise.withResolvers<void>();
    let entered = 0;
    host.executeTool = async (call, context) => {
      if (call.name === 'read') {
        entered++;
        await release.promise;
      }
      return original(call, context);
    };
    let turn = 0;
    const adapter: ModelAdapter = {
      configuration: model,
      async *start() {
        if (turn++ === 0) {
          for (const id of ['one', 'two'])
            yield {
              type: 'client_tool.call',
              name: 'run_code',
              callId: id,
              arguments: 'observe.result(await tools.read({ reads: [{ path: "input.txt" }] }));'
            };
          yield { type: 'completed', reason: 'tool_use' };
        } else {
          yield { type: 'text.completed', itemId: 'answer', text: 'done' };
          yield { type: 'completed', reason: 'completed' };
        }
      }
    };
    const agent = await createMarAgent({ mode: 'normal', host, models: [model] }, () => adapter);
    try {
      const session = await agent.createSession({ workspace, title: 'Parallel cells' });
      const execution = session.run({ prompt: 'Run independent cells.' });
      await expect.poll(() => entered, { timeout: 3000 }).toBe(2);
      release.resolve();
      expect((await execution.result()).status).toBe('completed');
    } finally {
      release.resolve();
      await agent.dispose();
    }
  }, 15000);
  it.each(['OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'] as const)(
    'keeps new code execution available after an expired cell wait under %s',
    async (protocol) => {
      const { home, workspace } = await fixture();
      const configuration = {
        ...model,
        protocol,
        responsesPreviousResponseId: protocol === 'OPENAI_RESPONSES'
      };
      const requests: ModelRequest[] = [];
      const adapter: ModelAdapter = {
        configuration,
        async *start(request) {
          requests.push(request);
          expect(request.tools.find((tool) => tool.name === 'run_code')).toBeDefined();
          const wait = request.tools.find((tool) => tool.name === 'run_code_wait');
          expect(wait?.inputSchema).toMatchObject({
            properties: { cellId: { type: 'string' } },
            required: expect.arrayContaining(['cellId'])
          });
          if (requests.length === 1) {
            yield {
              type: 'client_tool.call',
              name: 'run_code_wait',
              callId: 'expired-wait',
              arguments: { cellId: 'expired-cell', yieldMs: 0 }
            };
          } else if (requests.length === 2) {
            expect(
              request.messages.find(
                (message) => message.role === 'tool' && message.callId === 'expired-wait'
              )?.content
            ).toContain('MAR_AGENT_CODE_CELL_NOT_FOUND');
            const source = 'observe.text("fresh work");';
            yield {
              type: 'client_tool.call',
              name: 'run_code',
              callId: 'fresh-cell',
              arguments: protocol === 'ANTHROPIC_MESSAGES' ? { code: source } : source
            };
          } else {
            expect(
              request.messages.find(
                (message) => message.role === 'tool' && message.callId === 'fresh-cell'
              )?.content
            ).toContain('fresh work');
            yield { type: 'text.completed', itemId: 'answer', text: 'done' };
            yield { type: 'completed', reason: 'completed' };
            return;
          }
          yield { type: 'completed', reason: 'tool_use' };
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
        const session = await agent.createSession({ workspace, title: 'Expired cell recovery' });
        expect((await session.run({ prompt: 'Continue with new work.' }).result()).status).toBe(
          'completed'
        );
        expect(requests).toHaveLength(3);
        expect(requests[1]!.tools).toEqual(requests[0]!.tools);
        expect(requests[2]!.tools).toEqual(requests[0]!.tools);
      } finally {
        await agent.dispose();
      }
    }
  );
  it.each([
    { protocol: 'OPENAI_RESPONSES' as const, caller: 'direct' },
    { protocol: 'ANTHROPIC_MESSAGES' as const, caller: 'direct' },
    { protocol: 'OPENAI_RESPONSES' as const, caller: 'programmatic' },
    { protocol: 'ANTHROPIC_MESSAGES' as const, caller: 'programmatic' }
  ])(
    'starts in a cell and controls the process through $caller run_command_wait for $protocol',
    async ({ caller, ...overrides }) => {
      const { home, workspace } = await fixture();
      const configuration = {
        ...model,
        ...overrides,
        responsesPreviousResponseId: overrides.protocol === 'OPENAI_RESPONSES'
      };
      const requests: ModelRequest[] = [];
      const encode = (code: string) =>
        overrides.protocol === 'ANTHROPIC_MESSAGES' ? { code } : code;
      let processId: string | undefined;
      const command = `${JSON.stringify(process.execPath)} -e "process.stdin.once('data', d => { process.stdout.write(d); process.exit(0); })"`;
      const source = `const started = await tools.run_command(${JSON.stringify({ command, yieldMs: 0 })}); observe.text({ ...started.data, exitCode: started.data.exitCode });`;
      const adapter: ModelAdapter = {
        configuration,
        async *start(request): AsyncIterable<ModelEvent> {
          requests.push(request);
          const previous = request.messages.findLast((message) => message.role === 'tool');
          const result = previous ? observedJSON(previous.content) : undefined;
          if (result?.processId) processId = result.processId;
          if (requests.length === 1) {
            yield {
              type: 'client_tool.call',
              name: 'run_code',
              callId: 'start-cell',
              arguments: overrides.protocol === 'ANTHROPIC_MESSAGES' ? { code: source } : source
            };
          } else if (requests.length === 2) {
            expect(result).toMatchObject({ status: 'running', processId });
            yield {
              type: 'client_tool.call',
              name: caller === 'direct' ? 'run_command_wait' : 'run_code',
              callId: 'write-process',
              arguments:
                caller === 'direct'
                  ? { processId, action: 'write', data: 'PROGRAMMATIC_WAIT_OK\n' }
                  : encode(
                      `observe.text((await tools.run_command_wait(${JSON.stringify({ processId, action: 'write', data: 'PROGRAMMATIC_WAIT_OK\n' })})).data);`
                    )
            };
          } else if (result?.status === 'running' && requests.length < 8) {
            yield {
              type: 'client_tool.call',
              name: caller === 'direct' ? 'run_command_wait' : 'run_code',
              callId: `wait-${requests.length}`,
              arguments:
                caller === 'direct'
                  ? { processId }
                  : encode(
                      `observe.text((await tools.run_command_wait(${JSON.stringify({ processId })})).data);`
                    )
            };
          } else {
            expect(result).toMatchObject({ exitCode: 0 });
            expect(result).not.toHaveProperty('status');
            yield { type: 'text.completed', itemId: 'answer', text: 'done' };
            yield { type: 'completed', reason: 'completed' };
            return;
          }
          yield { type: 'completed', reason: 'tool_use' };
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
        const session = await agent.createSession({
          workspace,
          title: `${caller} process control`
        });
        const run = session.run({
          prompt: `Start a process through Code Mode, then write stdin and wait through ${caller} calls.`
        });
        const events = [];
        for await (const event of run) events.push(event);
        expect((await run.result()).status).toBe('completed');
        expect(events.filter((event) => event.type === 'tool.failed')).toEqual([]);
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'tool.completed',
            toolName: 'run_command_wait',
            data: expect.objectContaining({
              status: 'completed',
              waitOutcome: 'completion',
              exitCode: 0,
              processId,
              stdout: expect.stringContaining('PROGRAMMATIC_WAIT_OK')
            })
          })
        );
        for (const request of requests) {
          expect(request.tools.some((tool) => tool.name === 'run_command_wait')).toBe(false);
          expect(request.tools.some((tool) => tool.name === 'run_command')).toBe(false);
          const description = request.tools.find((tool) => tool.name === 'run_code')!.description;
          const directory = toolDirectory(description);
          expect(directory).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                name: 'run_command',
                signature: expect.stringMatching(
                  /timeoutMs\?: int 1\.\.3600000[^}]*Omitted means no process timeout/
                )
              }),
              expect.objectContaining({
                name: 'run_command_wait',
                description: expect.stringContaining(
                  'Poll, write to, or cancel a run_command process. Check incremental data.stdout and data.stderr on every call, including write.'
                ),
                signature: expect.stringContaining('processId: string len >=1')
              })
            ])
          );
        }
        expect(
          events.filter((event) => event.type === 'tool.started' && event.toolName === 'run_code')
        ).toHaveLength(caller === 'direct' ? 1 : requests.length - 1);
      } finally {
        await agent.dispose();
      }
    }
  );
  it.each(
    [
      { protocol: 'OPENAI_RESPONSES' as const },
      { protocol: 'ANTHROPIC_MESSAGES' as const }
    ].flatMap((configuration) => [false, true].map((emitText) => ({ ...configuration, emitText })))
  )(
    'loads Skill context and forwards pixels without Base64 text for $protocol emitText=$emitText',
    async (overrides) => {
      const { home, workspace } = await fixture();
      const png = {
        mimeType: 'image/png',
        dataBase64:
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
      };
      await writeFile(join(workspace, 'image.png'), Buffer.from(png.dataBase64, 'base64'));
      const configuration: AgentModelConfiguration = {
        ...model,
        protocol: overrides.protocol,
        responsesPreviousResponseId: overrides.protocol === 'OPENAI_RESPONSES',
        inputCapabilities: ['TEXT', 'IMAGE']
      };
      const requests: ModelRequest[] = [];
      const host = new LocalAgentHost({ homeDirectory: home, workspace });
      await mkdir(join(workspace, '.agents', 'skills', 'inspection'), { recursive: true });
      await writeFile(
        join(workspace, '.agents', 'skills', 'inspection', 'SKILL.md'),
        '---\nname: inspection\ndescription: Inspect images\n---\nInspect the image pixels before answering.\n'
      );
      const agent = await createMarAgent(
        {
          mode: 'normal',
          host,
          models: [configuration]
        },
        () => ({
          configuration,
          async *start(request): AsyncIterable<ModelEvent> {
            requests.push(request);
            if (requests.length === 1) {
              const source = 'await tools.skill_load({name:"inspection"});';
              yield {
                type: 'client_tool.call',
                name: 'run_code',
                callId: 'load-skill',
                arguments: overrides.protocol === 'ANTHROPIC_MESSAGES' ? { code: source } : source
              };
              yield { type: 'completed', reason: 'tool_use' };
            } else if (requests.length === 2) {
              const source = `const r=await tools.view_image({path:"image.png"}); if('dataBase64' in r.images[0] || 'url' in r.images[0]) throw Error('Guest received pixels'); ${overrides.emitText ? 'observe.result(r);' : 'observe.text(r);'}`;
              yield {
                type: 'client_tool.call',
                name: 'run_code',
                callId: 'view-pixels',
                arguments: overrides.protocol === 'ANTHROPIC_MESSAGES' ? { code: source } : source
              };
              yield { type: 'completed', reason: 'tool_use' };
            } else {
              yield { type: 'text.completed', itemId: 'answer', text: 'done' };
              yield { type: 'completed', reason: 'completed' };
            }
          }
        })
      );
      try {
        const session = await agent.createSession({
          workspace,
          title: 'Skill loading and image output'
        });
        expect(
          (
            await session
              .run({ prompt: 'Load the inspection skill, then inspect the image.' })
              .result()
          ).status
        ).toBe('completed');
        expect(
          BUILTIN_TOOL_DEFINITIONS.find((tool) => tool.name === 'skill_load')?.allowedCallers
        ).toEqual(['direct', 'programmatic']);
        expect(requests[0]!.tools.find((tool) => tool.name === 'skill_load')).toBeUndefined();
        expect(requests[0]!.tools.find((tool) => tool.name === 'run_code')!.description).toContain(
          '\ntools.skill_load('
        );
        expect(
          requests[1]!.messages.find(
            (message) => message.contextualBlock?.id === 'runtime:loaded-skill:inspection'
          )!.content
        ).toContain('Inspect the image pixels before answering.');
        const imageResult = requests[2]!.messages.find(
          (message) => message.callId === 'view-pixels' && message.role === 'tool'
        )!;
        expect(imageResult.content).not.toContain(png.dataBase64);
        expect(imageResult).not.toHaveProperty('observations');
        expect(imageResult.contentParts?.some((part) => part.type === 'image')).toBe(true);
        const store = await JsonlSessionStore.open(home);
        try {
          expect(await store.read(session.id)).toContainEqual(
            expect.objectContaining({
              type: 'model.context',
              payload: expect.objectContaining({
                callId: 'view-pixels',
                role: 'tool',
                observations: [
                  expect.objectContaining({
                    type: 'tool_result',
                    source: expect.objectContaining({ toolName: 'view_image' })
                  })
                ]
              })
            })
          );
        } finally {
          await store.close();
        }
        expect(imageResult.images).toEqual([
          {
            ...png,
            resourceId: expect.stringMatching(/^[a-f0-9]{64}$/),
            resourceInputVersion: 1,
            byteSize: Buffer.from(png.dataBase64, 'base64').length
          }
        ]);
      } finally {
        await agent.dispose();
      }
    }
  );
  it.each(
    ['OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'].flatMap((protocol) =>
      ['direct', 'cell', 'caught'].map((caller) => ({
        protocol: protocol as 'OPENAI_RESPONSES' | 'ANTHROPIC_MESSAGES',
        caller
      }))
    )
  )(
    'returns incomplete-image errors without pixels through $caller for $protocol',
    async ({ protocol, caller }) => {
      const { home, workspace } = await fixture();
      await writeFile(join(workspace, 'unfinished.png'), Buffer.from('iVBORw0KGgo=', 'base64'));
      const configuration: AgentModelConfiguration = {
        ...model,
        protocol,
        responsesPreviousResponseId: protocol === 'OPENAI_RESPONSES',
        codeMode: caller !== 'direct',
        inputCapabilities: ['TEXT', 'IMAGE']
      };
      const requests: ModelRequest[] = [];
      const host = new LocalAgentHost({ homeDirectory: home, workspace });
      const agent = await createMarAgent(
        {
          mode: 'normal',
          host,
          models: [configuration]
        },
        () => ({
          configuration,
          async *start(request): AsyncIterable<ModelEvent> {
            requests.push(request);
            if (requests.length === 1) {
              let source =
                'const result = await tools.view_image({path:"unfinished.png"}); observe.result(result);';
              if (caller === 'caught')
                source = `try { ${source} } catch (error) { observe.result(error); }`;
              yield {
                type: 'client_tool.call',
                callId: 'unfinished-image',
                name: caller === 'direct' ? 'view_image' : 'run_code',
                arguments:
                  caller === 'direct'
                    ? { path: 'unfinished.png' }
                    : protocol === 'ANTHROPIC_MESSAGES'
                      ? { code: source }
                      : source
              };
              yield { type: 'completed', reason: 'tool_use' };
            } else {
              yield {
                type: 'text.completed',
                itemId: 'answer',
                text: 'Wait for the writer to finish.'
              };
              yield { type: 'completed', reason: 'completed' };
            }
          }
        })
      );
      try {
        const session = await agent.createSession({
          workspace,
          title: 'Incomplete image recovery'
        });
        expect((await session.run({ prompt: 'Inspect the image.' }).result()).status).toBe(
          'completed'
        );
        const result = requests[1]!.messages.find(
          (message) => message.role === 'tool' && message.callId === 'unfinished-image'
        )!;
        expect(result.content).toContain('MAR_AGENT_IMAGE_INCOMPLETE');
        expect(result.content).toContain('writer');
        expect(result.images?.length ?? 0).toBe(0);
        expect(requests[1]!.messages.every((message) => !message.images?.length)).toBe(true);
      } finally {
        await agent.dispose();
      }
    }
  );
  it.each([true, false])(
    'preserves the cached prefix without resource refresh after Host recreation with enumeration=%s',
    async (enumeratesResources) => {
      const { home, workspace } = await fixture();
      const requests: ModelRequest[] = [];
      const adapter: ModelAdapter = {
        configuration: model,
        async *start(request) {
          requests.push(request);
          if (requests.length === 1) {
            yield {
              type: 'client_tool.call',
              name: 'run_code',
              callId: 'old-cell',
              arguments: 'observe.text("previous work");'
            };
            yield { type: 'completed', reason: 'tool_use' };
          } else {
            yield { type: 'text.completed', itemId: `answer-${requests.length}`, text: 'done' };
            yield { type: 'completed', reason: 'completed' };
          }
        }
      };
      const create = () => {
        const host = new LocalAgentHost({ homeDirectory: home, workspace });
        if (!enumeratesResources)
          Object.defineProperty(host, 'listSessionResources', { value: undefined });
        return createMarAgent(
          {
            mode: 'normal',
            host,
            models: [model]
          },
          () => adapter
        );
      };
      let agent = await create();
      try {
        const session = await agent.createSession({ workspace, title: 'Expired resources' });
        await session.run({ prompt: 'Produce a cell.' }).result();
        await agent.dispose();
        agent = await create();
        const reopened = await agent.openSession(session.id);
        await reopened.run({ prompt: 'Continue after Host recreation.' }).result();
        await reopened.run({ prompt: 'Continue without resource changes.' }).result();
        for (const request of requests.slice(2)) {
          expect(JSON.stringify(request.messages)).not.toContain(
            'No retained processes, code cells or subagents remain.'
          );
          expect(JSON.stringify(request.messages)).not.toContain('# Earlier work (snapshot)');
        }
        expect(requests[2]!.messages.slice(0, requests[1]!.messages.length)).toEqual(
          requests[1]!.messages
        );
        expect(requests[3]!.messages.slice(0, requests[2]!.messages.length)).toEqual(
          requests[2]!.messages
        );
        for (const request of requests.slice(1)) {
          expect(request.system).toBe(requests[0]!.system);
          expect(request.tools).toEqual(requests[0]!.tools);
          expect(request.promptCacheKey).toBe(session.id);
        }
      } finally {
        await agent.dispose();
      }
    }
  );
  it('delivers already emitted output after a later tool failure without marking the cell successful', async () => {
    const { home, workspace } = await fixture();
    const requests: ModelRequest[] = [];
    const adapter: ModelAdapter = {
      configuration: model,
      async *start(request) {
        requests.push(request);
        if (requests.length === 1) {
          yield {
            type: 'client_tool.call',
            name: 'run_code',
            callId: 'partial-cell',
            arguments:
              'observe.text((await tools.read({reads:[{path:"input.txt"}]})).data.results[0].text); await tools.run_command({action:"poll",processId:"missing-process"});'
          };
          yield { type: 'completed', reason: 'tool_use' };
        } else {
          yield { type: 'text.completed', itemId: 'done', text: 'done' };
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
      const session = await agent.createSession({ workspace, title: 'Partial cell output' });
      const run = session.run({ prompt: 'Read then attempt an invalid run_command input.' });
      const events = [];
      for await (const event of run) events.push(event);
      expect((await run.result()).status).toBe('completed');
      const result = requests[1]!.messages.find(
        (message) => message.role === 'tool' && message.callId === 'partial-cell'
      )!;
      expect(result.contentParts?.at(-1)).toEqual({ type: 'text', text: 'hello\n' });
      expect(JSON.parse(result.content.split('\n')[0]!)).toMatchObject({
        status: 'failed',
        error: { code: 'MAR_AGENT_TOOL_INPUT_INVALID' }
      });
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'tool.failed',
          callId: 'partial-cell',
          code: 'MAR_AGENT_TOOL_INPUT_INVALID'
        })
      );
      expect(
        events.some((event) => event.type === 'tool.completed' && event.callId === 'partial-cell')
      ).toBe(false);
    } finally {
      await agent.dispose();
    }
  });
  it.each([{ protocol: 'OPENAI_RESPONSES' }, { protocol: 'ANTHROPIC_MESSAGES' }] as const)(
    'preserves compiler errors through Runtime, persistence, and restart: $protocol',
    async (overrides) => {
      const { home, workspace } = await fixture();
      const configuration = {
        ...model,
        ...overrides,
        responsesPreviousResponseId: overrides.protocol === 'OPENAI_RESPONSES'
      };
      const source =
        'observe.result(await tools.read({reads:[{path:"input.txt"}]})); await tools.run_command({command": "echo harmless"});';
      const requests: ModelRequest[] = [];
      const adapter: ModelAdapter = {
        configuration,
        async *start(request) {
          requests.push(request);
          if (requests.length === 1) {
            yield {
              type: 'client_tool.call',
              name: 'run_code',
              callId: 'syntax-cell',
              arguments: overrides.protocol === 'ANTHROPIC_MESSAGES' ? { code: source } : source
            };
            yield { type: 'completed', reason: 'tool_use' };
          } else {
            yield { type: 'text.completed', itemId: `done-${requests.length}`, text: 'done' };
            yield { type: 'completed', reason: 'completed' };
          }
        }
      };
      const create = () =>
        createMarAgent(
          {
            mode: 'normal',
            host: new LocalAgentHost({ homeDirectory: home, workspace }),
            models: [configuration]
          },
          () => adapter
        );
      let agent = await create();
      try {
        const session = await agent.createSession({ workspace, title: 'Compiler error replay' });
        const run = session.run({ prompt: 'Attempt a malformed Code Mode script.' });
        const events = [];
        for await (const event of run) events.push(event);
        expect((await run.result()).status).toBe('completed');
        expect(
          events.filter((event) => event.type === 'tool.started').map((event) => event.toolName)
        ).toEqual(['run_code']);
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'tool.failed',
            callId: 'syntax-cell',
            code: 'MAR_AGENT_CODE_SYNTAX_ERROR'
          })
        );
        const toolResult = requests[1]!.messages.find(
          (message) => message.role === 'tool' && message.callId === 'syntax-cell'
        )!;
        expect(JSON.parse(toolResult.content)).toMatchObject({
          status: 'failed',
          error: {
            code: 'MAR_AGENT_CODE_SYNTAX_ERROR',
            message: expect.stringMatching(
              /Line 1, column \d+\. No tools were executed\.[\s\S]*\^/u
            )
          }
        });
        const diagnostic = JSON.parse(toolResult.content).error.message;
        expect(diagnostic).toContain('command": "echo harmless"');
        expect(diagnostic).not.toContain('MAR_AGENT_CODE_SYNTAX_ERROR:');
        expect(diagnostic).not.toContain('code-mode.js');
        const store = await JsonlSessionStore.open(home);
        try {
          const records = await store.read(session.id);
          expect(records).toContainEqual(
            expect.objectContaining({
              type: 'tool.failed',
              payload: expect.objectContaining({ code: 'MAR_AGENT_CODE_SYNTAX_ERROR' })
            })
          );
          const canonical = records.find(
            (record) =>
              record.type === 'model.context' &&
              (record.payload as { role?: string }).role === 'tool' &&
              (record.payload as { callId?: string }).callId === 'syntax-cell'
          )!;
          expect(canonical.payload).toMatchObject({ calls: [], observations: [] });
        } finally {
          await store.close();
        }
        await agent.dispose();
        agent = await create();
        await (
          await agent.openSession(session.id)
        )
          .run({ prompt: 'Continue from persisted history.' })
          .result();
        expect(
          requests[2]!.messages.find(
            (message) => message.role === 'tool' && message.callId === 'syntax-cell'
          )?.content
        ).toBe(toolResult.content);
      } finally {
        await agent.dispose();
      }
    }
  );
  it('keeps legacy Todo names absent from Code Mode on successive turns', async () => {
    const { home, workspace } = await fixture();
    const host = new LocalAgentHost({ homeDirectory: home, workspace });
    const requests: ModelRequest[] = [];
    const adapter: ModelAdapter = {
      configuration: model,
      async *start(request) {
        requests.push(request);
        if (requests.length === 1 || requests.length === 3) {
          yield {
            type: 'client_tool.call',
            name: 'run_code',
            callId: `todo-${requests.length}`,
            arguments: `
              const names = ["todo", "todo_read", "todo_write"];
              const output = {
                registered: names.some((name) => Object.hasOwn(tools, name))
              };
              for (const name of names) {
                try {
                  await tools[name](name === "todo_write" ? { items: [] } : {});
                  output[name] = "available";
                } catch (error) {
                  output[name] = error.code;
                }
              }
              observe.text(output);
            `
          };
          yield { type: 'completed', reason: 'tool_use' };
        } else {
          yield { type: 'text.completed', itemId: 'done', text: 'done' };
          yield { type: 'completed', reason: 'completed' };
        }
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
      const session = await agent.createSession({ workspace, title: 'Todo restore' });
      expect((await session.run({ prompt: 'Inspect available tools.' }).result()).status).toBe(
        'completed'
      );
      expect(
        (await session.run({ prompt: 'Inspect available tools after restoration.' }).result())
          .status
      ).toBe('completed');
      for (const index of [1, 3]) {
        const result = requests[index]!.messages.find(
          (message) => message.role === 'tool' && message.callId === `todo-${index}`
        )!;
        expect(observedJSON(result.content)).toEqual({
          registered: false,
          todo: 'MAR_AGENT_TOOL_NOT_AVAILABLE',
          todo_read: 'MAR_AGENT_TOOL_NOT_AVAILABLE',
          todo_write: 'MAR_AGENT_TOOL_NOT_AVAILABLE'
        });
        expect(
          requests[index]!.tools.find((t) => t.name === 'run_code')!.description
        ).not.toContain('tools.todo');
        expect(effectiveInstructions(requests[index]!)).not.toContain('todo_read');
        expect(effectiveInstructions(requests[index]!)).not.toContain('todo_write');
      }
    } finally {
      await agent.dispose();
    }
  });
  it.each([{ protocol: 'OPENAI_RESPONSES' as const }, { protocol: 'ANTHROPIC_MESSAGES' as const }])(
    'retains a yielded cell across Executions with frozen tool identity for $protocol',
    async (overrides) => {
      const { home, workspace } = await fixture();
      const host = new LocalAgentHost({ homeDirectory: home, workspace });
      const nestedEntered = Promise.withResolvers<void>();
      const releaseNested = Promise.withResolvers<void>();
      const executeTool = host.executeTool.bind(host);
      host.executeTool = async (call, context) => {
        if (call.name === 'apply_patch') {
          nestedEntered.resolve();
          await releaseNested.promise;
        }
        return executeTool(call, context);
      };
      const requests: ModelRequest[] = [];
      let cellId = '';
      const configuration = {
        ...model,
        ...overrides,
        responsesPreviousResponseId: overrides.protocol === 'OPENAI_RESPONSES'
      };
      const source =
        'observe.text("phase-one"); await cell.yield_control(); ' +
        'await tools.apply_patch("*** Begin Patch\\n*** Add File: background.txt\\n+background\\n*** End Patch"); state.set("done", true); observe.text("phase-two");';
      const adapter: ModelAdapter = {
        configuration,
        async *start(request) {
          requests.push(request);
          const index = requests.length;
          if (index === 1 || index === 3 || index === 4) {
            const code = index === 1 ? source : 'observe.text(state.get("done"));';
            yield {
              type: 'client_tool.call',
              name: index === 3 ? 'run_code_wait' : 'run_code',
              callId: `cell-${index}`,
              arguments:
                index === 3
                  ? { cellId }
                  : configuration.protocol === 'ANTHROPIC_MESSAGES'
                    ? { code }
                    : code
            };
            yield { type: 'completed', reason: 'tool_use' };
          } else {
            yield { type: 'text.completed', itemId: `answer-${index}`, text: 'done' };
            yield { type: 'completed', reason: 'completed' };
          }
        }
      };
      const agent = await createMarAgent(
        {
          mode: 'normal',
          host,
          models: [configuration]
        },
        () => adapter
      );
      try {
        const session = await agent.createSession({ workspace, title: 'Retained cells' });
        const first = session.run({ prompt: 'Start background work.' });
        expect((await first.result()).status).toBe('completed');
        await nestedEntered.promise;
        cellId = (await host.listSessionResources(session.id)).codeCells![0]!.cellId;
        expect(
          requests[1]!.messages.find(
            (message) => message.role === 'tool' && message.callId === 'cell-1'
          )!.content
        ).toContain('phase-one');
        releaseNested.resolve();
        await expect
          .poll(async () => readFile(join(workspace, 'background.txt'), 'utf8'))
          .toBe('background\n');
        await expect
          .poll(async () => (await host.listSessionResources(session.id)).codeCells![0]!.status)
          .toBe('completed');
        const second = session.run({
          prompt: 'Collect the existing cell and its committed state.'
        });
        expect((await second.result()).status).toBe('completed');
        expect(JSON.stringify(requests[2]!.messages)).toContain(cellId);
        const result = requests[3]!.messages.find(
          (message) => message.role === 'tool' && message.callId === 'cell-3'
        )!;
        expect(result.content).toBe('phase-two');
        expect(result.isError).toBe(false);
        expect(result.contentParts).toEqual([{ type: 'text', text: 'phase-two' }]);
        expect(
          observedJSON(
            requests[4]!.messages.find(
              (message) => message.role === 'tool' && message.callId === 'cell-4'
            )!.content
          )
        ).toBe(true);
        const store = await JsonlSessionStore.open(home);
        try {
          const records = await store.read(session.id);
          const nested = records.find(
            (record) =>
              record.type === 'tool.completed' &&
              (record.payload as { toolName?: string }).toolName === 'apply_patch'
          );
          expect(nested).toMatchObject({
            executionId: first.executionId,
            payload: { parentCallId: 'cell-1' }
          });
          expect(
            records.some(
              (record) =>
                record.type === 'code.cell.completed' &&
                (record.payload as { cellId?: string }).cellId === cellId
            )
          ).toBe(true);
          expect(new Set(records.map((record) => record.sequence)).size).toBe(records.length);
        } finally {
          await store.close();
        }
      } finally {
        releaseNested.resolve();
        await agent.dispose();
      }
    }
  );
});
