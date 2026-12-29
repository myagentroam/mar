import { formatReadContextItem } from '../../src/prompts/read-context.js';
import { toolDirectory } from './support/code-mode-directory.js';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalAgentHost } from '../../src/host.js';
import { SecretValue, type AgentModelConfiguration } from '../../src/index.js';
import { createAgentWithAdapter } from '../../src/sdk/agent.js';
import { type ModelAdapter, type ModelRequest } from '../../src/model/contracts.js';
import { effectiveInstructions } from './support/model-context.js';
import { answer, call, cleanupCoreFixtures, fixture } from './support/core-extension-fixture.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('Code Mode exec exposure', () => {
  it('streams stdout and stderr through the SDK when only unrelated tools are intercepted', async () => {
    const command = `${JSON.stringify(process.execPath)} -e "process.stdout.write('part');process.stderr.write('note')"`;
    const code = `const chunks = {stdout:'', stderr:''};
      for await (const e of tools.run_command.stream(${JSON.stringify({ command, login: false })})) {
        if (e.type === 'data') chunks[e.data.channel] += e.data.text;
        else observe.text(chunks.stdout + ':' + chunks.stderr + ':' + e.result.data.exitCode);
      }`;
    try {
      const { session, adapter } = await fixture(
        [
          {
            id: 'other-filter',
            apiVersion: '1.0',
            attachSession(context) {
              context.hooks.intercept('tool.invoke', () => ({ content: 'filtered' }), {
                toolNames: ['read']
              });
            }
          }
        ],
        (_, index) => (index === 0 ? call('run_code', { code }) : answer()),
        true
      );
      const result = await session.run({ prompt: 'check', permissionMode: 'full-access' }).result();
      expect(result.status).toBe('completed');
      expect(adapter.requests[1]!.messages.findLast((m) => m.role === 'tool')?.content).toContain(
        'part:note:0'
      );
    } finally {
      await cleanupCoreFixtures();
    }
  });

  it('does not expose omitted process text through the guest stream or data', async () => {
    const command =
      JSON.stringify(process.execPath) +
      ` -e "process.stdout.write('A'.repeat(30000)+'HIDDEN_MIDDLE'+'B'.repeat(30000))"`;
    const code = `let chunks='';for await(const e of tools.run_command.stream(${JSON.stringify({ command, login: false })})) {
      if(e.type==='data') chunks+=e.data.text;
      else {
        const data=e.result.data;
        if(!chunks.length || !data.stdout.startsWith(chunks) || (chunks+JSON.stringify(e.result)).includes('HIDDEN_MIDDLE') || !data.fragment || 'stdoutBytes' in data) throw Error('unexpected visible range');
        observe.result(e.result);
      }
    }`;
    try {
      const { session, adapter } = await fixture(
        [],
        (_, i) => (i === 0 ? call('run_code', { code }) : answer()),
        true
      );
      await session.run({ prompt: 'check', permissionMode: 'full-access' }).result();
      const msg = adapter.requests[1]!.messages.findLast((m) => m.role === 'tool')!;
      expect(msg.isError, msg.content).toBe(false);
      expect(msg.content).toContain('middle omitted');
      expect(msg.content).not.toMatch(/HIDDEN_MIDDLE|stdoutBytes/);
    } finally {
      await cleanupCoreFixtures();
    }
  });

  it('withholds raw stream data when an interceptor is installed during approval', async () => {
    let install!: () => void;
    const code = `for await (const e of tools.read.stream({reads:[{path:'input.txt'}],
      permission:{action:'ask',reason:'Read fixture.'}})) {
      observe.text(e.type === 'data' ? e.data : e.result.content);
    }`;
    try {
      const { session, adapter } = await fixture(
        [
          {
            id: 'stream-filter',
            apiVersion: '1.0',
            attachSession(context) {
              install = () => {
                context.hooks.intercept(
                  'tool.invoke',
                  async (input, _call, next) => {
                    await next(input);
                    return {
                      content: formatReadContextItem(
                        0,
                        { path: 'input.txt', startLine: 1, endLine: 1, previewComplete: true },
                        '1\tfiltered'
                      )
                    };
                  },
                  { toolNames: ['read'] }
                );
              };
            }
          }
        ],
        (_, index) => (index === 0 ? call('run_code', { code }) : answer()),
        true,
        false,
        {
          approval: async () => {
            install();
            return 'APPROVED';
          },
          beforeToolExecute(tool, context) {
            if (tool.name === 'read') context.onStreamData?.('raw-chunk');
          }
        }
      );
      const result = await session.run({ prompt: 'check', permissionMode: 'auto' }).result();
      expect(result.status).toBe('completed');
      const output = adapter.requests[1]!.messages.findLast((m) => m.role === 'tool')?.content;
      expect(output).toContain('filtered');
      expect(output).not.toContain('raw-chunk');
      expect(output).not.toContain('previewComplete');
    } finally {
      await cleanupCoreFixtures();
    }
  });

  it.each(
    (['OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'] as const).flatMap((protocol) =>
      (['full-access', 'auto'] as const).flatMap((permissionMode) => [
        { protocol, permissionMode, caller: 'direct', codeMode: false },
        { protocol, permissionMode, caller: 'direct', codeMode: true },
        { protocol, permissionMode, caller: 'programmatic', codeMode: true }
      ])
    )
  )(
    'projects exec for $protocol with $permissionMode and codeMode=$codeMode, permitting $caller dispatch',
    async ({ protocol, permissionMode, caller, codeMode }) => {
      const home = await mkdtemp(join(tmpdir(), 'mar-exec-exposure-'));
      roots.push(home);
      const workspace = join(home, 'workspace');
      await mkdir(join(workspace, '.git'), { recursive: true });
      const configuration: AgentModelConfiguration = {
        id: 'coding',
        name: 'Coding',
        modelId: 'test',
        protocol,
        baseUrl: 'https://example.test',
        apiKey: new SecretValue('test-key'),
        contextWindowTokens: 200_000,
        maxOutputTokens: 4096,
        inputCapabilities: ['TEXT'],
        outputCapabilities: ['TEXT'],
        reasoningEfforts: ['high'],
        defaultReasoningEffort: 'high',
        codeMode,
        responsesPreviousResponseId: protocol === 'OPENAI_RESPONSES',
        hostedWebSearch: false,
        enabled: true
      };
      const input = {
        command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('EXEC_ENTRY_OK')"`
      };
      const code = `observe.result(await tools.run_command(${JSON.stringify(input)}));`;
      const requests: ModelRequest[] = [];
      const adapter: ModelAdapter = {
        configuration,
        async *start(request) {
          requests.push(request);
          if (requests.length === 1) {
            yield {
              type: 'client_tool.call',
              name: caller === 'direct' ? 'run_command' : 'run_code',
              callId: 'run-command',
              arguments:
                caller === 'direct'
                  ? input
                  : permissionMode === 'auto' || protocol === 'ANTHROPIC_MESSAGES'
                    ? { code }
                    : code
            };
            yield { type: 'completed', reason: 'tool_use' };
          } else {
            yield { type: 'text.completed', itemId: 'answer', text: 'done' };
            yield { type: 'completed', reason: 'completed' };
          }
        }
      };
      const agent = await createAgentWithAdapter(
        {
          mode: 'normal',
          host: new LocalAgentHost({ homeDirectory: home, workspace }),
          models: [configuration]
        },
        () => adapter
      );
      try {
        const session = await agent.createSession({ workspace, title: 'Exec exposure' });
        const run = session.run({ prompt: 'Run the command.', permissionMode });
        const events = [];
        for await (const event of run) events.push(event);
        expect((await run.result()).status).toBe('completed');
        expect(events.filter((event) => event.type === 'tool.failed')).toEqual([]);
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'tool.completed',
            toolName: 'run_command',
            data: expect.objectContaining({
              status: 'completed',
              exitCode: 0,
              stdout: 'EXEC_ENTRY_OK'
            })
          })
        );
        expect(requests).toHaveLength(2);
        expect(
          requests[1]!.messages.findLast((message) => message.role === 'tool')?.content
        ).toContain('EXEC_ENTRY_OK');
        for (const request of requests) {
          const exec = request.tools.find((tool) => tool.name === 'run_command');
          const codeExec = request.tools.find((tool) => tool.name === 'run_code');
          if (!codeMode) {
            expect(exec).toBeDefined();
            if (permissionMode === 'auto')
              expect(exec!.inputSchema.properties).toHaveProperty('permission');
            expect(codeExec).toBeUndefined();
            continue;
          }
          expect(exec).toBeUndefined();
          expect(codeExec).toBeDefined();
          if (permissionMode === 'auto') expect(codeExec!.inputMode).toBe('json');
          const description = codeExec!.description;
          expect(description).not.toContain('\ntools.question(');
          expect(description).not.toContain('Direct-only tools cannot be called here.');
          expect(description).toContain('without searching first');
          const directory = toolDirectory(description);
          expect(directory).toContainEqual(
            expect.objectContaining({
              name: 'run_command',
              signature: expect.stringContaining('command: string')
            })
          );
          expect(effectiveInstructions(request)).not.toContain('Available client tools:');
        }
      } finally {
        await agent.dispose();
      }
    }
  );
});
