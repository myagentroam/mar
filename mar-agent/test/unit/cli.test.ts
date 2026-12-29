import { receivedUserText } from './support/model-context.js';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const execute = promisify(execFile);
const servers: Array<ReturnType<typeof createServer>> = [];
function executeWithInput(file: string, arguments_: string[], input: string, cwd: string) {
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    const child = execFile(file, arguments_, { cwd }, (error, stdout, stderr) =>
      error ? reject(error) : resolve({ stdout, stderr })
    );
    child.stdin?.end(input);
  });
}

function executeWithClosedStdin(file: string, arguments_: string[], cwd: string) {
  return new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve, reject) => {
    const child = spawn(file, arguments_, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.once('error', reject);
    child.once('close', (code) => resolve({ stdout, stderr, code }));
  });
}
const homes: string[] = [];
// The test entry builds once before workers start; tests only consume dist.
afterEach(async () =>
  Promise.all([
    ...homes.splice(0).map((home) => rm(home, { recursive: true, force: true })),
    ...servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve())))
  ])
);

// Match declarations, not run_command_wait or examples in the run_code description.
function declaresRunCommand(request: unknown): boolean {
  const { tools } = request as { tools?: unknown[] };
  return (
    tools?.some((entry) => {
      const tool = entry as { type: string; name: string; tools?: unknown[] };
      return tool.type === 'namespace'
        ? declaresRunCommand(tool)
        : tool.type === 'function' && tool.name === 'run_command';
    }) ?? false
  );
}

async function responsesServer(requests: unknown[], permission?: 'ask' | 'deny') {
  let permissionSent = false;
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const parsed = JSON.parse(body);
      requests.push(parsed);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      if (permission && !permissionSent && declaresRunCommand(parsed)) {
        permissionSent = true;
        response.end(
          [
            { type: 'response.created', response: { id: 'permission-response' } },
            {
              type: 'response.output_item.done',
              item: {
                type: 'function_call',
                id: 'permission-item',
                call_id: 'permission-call',
                name: 'run_command',
                namespace: 'tools',
                arguments: JSON.stringify({
                  command: 'exit 99',
                  permission: { action: permission, reason: 'Confirm the shared target.' }
                })
              }
            },
            {
              type: 'response.completed',
              response: {
                id: 'permission-response',
                usage: { input_tokens: 10, output_tokens: 10 }
              }
            }
          ]
            .map((event) => `data: ${JSON.stringify(event)}\n\n`)
            .join('')
        );
        return;
      }
      response.end(
        [
          {
            type: 'response.created',
            response: { id: `response-${requests.length}` }
          },
          {
            type: 'response.output_text.done',
            item_id: `message-${requests.length}`,
            phase: 'final_answer',
            text: 'Completed'
          },
          {
            type: 'response.completed',
            response: {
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
  return `http://127.0.0.1:${address.port}`;
}

async function subagentResponsesServer(requests: unknown[]) {
  let started = false;
  let childSeen = false;
  let pendingParent: (() => void) | undefined;
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const input = JSON.parse(body);
      requests.push(input);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (events: unknown[]) =>
        response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
      if (!Array.isArray(input.tools) || input.tools.length === 0) {
        send([
          { type: 'response.created', response: { id: 'title' } },
          {
            type: 'response.output_text.done',
            item_id: 'title',
            phase: 'final_answer',
            text: 'Test'
          },
          { type: 'response.completed', response: { id: 'title', status: 'completed' } }
        ]);
        return;
      }
      if (!started) {
        started = true;
        send([
          { type: 'response.created', response: { id: 'parent-first' } },
          {
            type: 'response.output_item.done',
            item: {
              type: 'function_call',
              id: 'child-call-item',
              call_id: 'child-call',
              name: 'agent_start',
              namespace: 'tools',
              arguments: JSON.stringify({
                title: 'Inspect',
                description: 'Inspect',
                content: 'Inspect delegated fixture',
                role: 'general-purpose'
              })
            }
          },
          { type: 'response.completed', response: { id: 'parent-first' } }
        ]);
        return;
      }
      const finish = () =>
        send([
          { type: 'response.created', response: { id: `answer-${requests.length}` } },
          {
            type: 'response.output_text.done',
            item_id: 'answer',
            phase: 'final_answer',
            text: 'Done'
          },
          { type: 'response.completed', response: { status: 'completed' } }
        ]);
      if (JSON.stringify(input.input).includes('<mar_session_origin')) {
        childSeen = true;
        finish();
        pendingParent?.();
      } else if (childSeen) finish();
      else pendingParent = finish;
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server unavailable');
  return `http://127.0.0.1:${address.port}`;
}

async function subagentLifecycleServer(requests: unknown[]) {
  let parentStep = 0;
  let childTurns = 0;
  let pendingParent: (() => void) | undefined;
  const findAgentId = (value: unknown): string | undefined => {
    if (typeof value === 'string') {
      try {
        return findAgentId(JSON.parse(value));
      } catch {
        return undefined;
      }
    }
    if (!value || typeof value !== 'object') return undefined;
    if ('agentId' in value && typeof value.agentId === 'string') return value.agentId;
    for (const child of Object.values(value)) {
      const found = findAgentId(child);
      if (found) return found;
    }
    return undefined;
  };
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      const input = JSON.parse(body);
      requests.push(input);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (events: unknown[]) =>
        response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
      const answer = (text: string) =>
        send([
          { type: 'response.created', response: { id: `answer-${requests.length}` } },
          { type: 'response.output_text.done', item_id: 'answer', phase: 'final_answer', text },
          { type: 'response.completed', response: { status: 'completed' } }
        ]);
      const tool = (name: string, args: unknown) =>
        send([
          { type: 'response.created', response: { id: `tool-${requests.length}` } },
          {
            type: 'response.output_item.done',
            item: {
              type: 'function_call',
              id: `item-${requests.length}`,
              call_id: `call-${requests.length}`,
              name,
              namespace: 'tools',
              arguments: JSON.stringify(args)
            }
          },
          { type: 'response.completed', response: { status: 'completed' } }
        ]);
      if (!Array.isArray(input.tools) || input.tools.length === 0) return answer('Test');
      if (JSON.stringify(input.input).includes('<mar_session_origin')) {
        childTurns += 1;
        if (childTurns === 1) {
          answer('Child final result');
          pendingParent?.();
          return;
        }
        return tool('sleep', { durationMs: 300000 });
      }
      const agentId = findAgentId(input.input);
      switch (parentStep++) {
        case 0:
          return tool('agent_start', {
            title: 'Inspect',
            description: 'Inspect',
            content: 'First child task',
            role: 'general-purpose'
          });
        case 1:
          if (childTurns === 0) {
            pendingParent = () => tool('sleep', { durationMs: 500 });
            return;
          }
          return tool('sleep', { durationMs: 500 });
        case 2:
          return tool('agent_wait', { agentIds: [agentId], waitFor: 'completion', waitMs: 30000 });
        case 3:
          return tool('agent_send', { agentId, content: 'Continue with a long task' });
        case 4:
          return tool('agent_wait', { agentIds: [agentId], waitMs: 0 });
        case 5:
          return tool('agent_stop', { agentId });
        default:
          return answer('Parent completed');
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server unavailable');
  return `http://127.0.0.1:${address.port}`;
}

async function modelTestServer(
  requests: unknown[],
  protocol: 'OPENAI_RESPONSES' | 'ANTHROPIC_MESSAGES',
  text: string,
  fail = false
) {
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      requests.push(JSON.parse(body));
      if (fail) {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'Rejected test credential' } }));
        return;
      }
      const events =
        protocol === 'OPENAI_RESPONSES'
          ? [
              { type: 'response.created', response: { id: 'smoke' } },
              { type: 'response.output_text.done', item_id: 'answer', phase: 'final_answer', text },
              {
                type: 'response.completed',
                response: { id: 'smoke', status: 'completed', output: [] }
              }
            ]
          : [
              { type: 'message_start', message: { id: 'smoke', usage: {} } },
              { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
              { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
              { type: 'content_block_stop', index: 0 },
              { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {} },
              { type: 'message_stop' }
            ];
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('server unavailable');
  return `http://127.0.0.1:${address.port}`;
}

async function writeResponsesModel(home: string, baseUrl: string) {
  await mkdir(join(home, '.mar', 'agent'), { recursive: true });
  await writeFile(
    join(home, '.mar', 'agent', 'models.json'),
    JSON.stringify({
      version: 1,
      defaultModelId: 'reasoning',
      models: [
        {
          id: 'reasoning',
          name: 'Reasoning',
          protocol: 'OPENAI_RESPONSES',
          baseUrl,
          apiKey: 'test-key',
          modelId: 'reasoning-model',
          contextWindowTokens: 200000,
          maxOutputTokens: 4096,
          inputCapabilities: ['TEXT'],
          outputCapabilities: ['TEXT'],
          reasoningEfforts: ['low', 'high'],
          hostedWebSearch: false,
          responsesPreviousResponseId: false,
          enabled: true
        }
      ]
    })
  );
}

function jwt(payload: Record<string, unknown>): string {
  return [
    Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url'),
    Buffer.from(JSON.stringify(payload)).toString('base64url'),
    'signature'
  ].join('.');
}

async function writeCodexAuthModel(home: string, baseUrl: string) {
  await mkdir(join(home, '.mar', 'agent'), { recursive: true });
  await writeFile(
    join(home, '.mar', 'agent', 'models.json'),
    JSON.stringify({
      version: 1,
      defaultModelId: 'codex',
      models: [
        {
          id: 'codex',
          name: 'Codex',
          protocol: 'OPENAI_RESPONSES',
          baseUrl,
          credential: { type: 'CODEX_AUTH_FILE' },
          modelId: 'gpt-codex',
          contextWindowTokens: 200000,
          maxOutputTokens: 4096,
          inputCapabilities: ['TEXT'],
          outputCapabilities: ['TEXT'],
          reasoningEfforts: ['high'],
          hostedWebSearch: false,
          responsesTransport: { transport: 'HTTP', httpVersion: '1.1' },
          responsesPreviousResponseId: false,
          enabled: true
        }
      ]
    })
  );
}

async function writeCodexAuthFile(root: string, mode = 0o600) {
  const path = join(root, 'codex-auth.json');
  const accountId = 'account-cli-test';
  await writeFile(
    path,
    JSON.stringify({
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: null,
      tokens: {
        id_token: jwt({
          'https://api.openai.com/auth': {
            chatgpt_account_id: accountId,
            chatgpt_account_is_fedramp: true
          }
        }),
        access_token: jwt({ exp: Math.floor(Date.now() / 1000) + 3600 }),
        refresh_token: 'refresh-schema-only',
        account_id: accountId
      },
      last_refresh: new Date().toISOString()
    }),
    { mode }
  );
  return path;
}

describe('maragent CLI', () => {
  it.each(['OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'] as const)(
    'tests %s through the shared model probe and truncates only the displayed response',
    async (protocol) => {
      const home = await mkdtemp(join(tmpdir(), 'mar-cli-model-test-'));
      homes.push(home);
      const requests: unknown[] = [];
      const rawResponse = `  ${'response'.repeat(15)}  `;
      await writeResponsesModel(home, await modelTestServer(requests, protocol, rawResponse));
      const path = join(home, '.mar', 'agent', 'models.json');
      const saved = JSON.parse(await readFile(path, 'utf8'));
      saved.models[0].protocol = protocol;
      if (protocol === 'ANTHROPIC_MESSAGES') delete saved.models[0].responsesPreviousResponseId;
      await writeFile(path, JSON.stringify(saved));

      const result = await execute(
        process.execPath,
        ['dist/cli/main.js', '--home', home, 'models', 'test', 'reasoning'],
        { cwd: process.cwd() }
      );
      expect(JSON.parse(result.stdout)).toEqual({
        success: true,
        modelId: 'reasoning',
        response: rawResponse.slice(0, 80)
      });
      expect(requests).toHaveLength(1);
      if (protocol === 'OPENAI_RESPONSES')
        expect(requests[0]).toMatchObject({
          input: [
            { role: 'developer', content: [{ type: 'input_text', text: 'Reply OK.' }] },
            { role: 'user', content: 'Reply OK.' }
          ]
        });
      else
        expect(requests[0]).toMatchObject({
          system: expect.arrayContaining([expect.objectContaining({ text: 'Reply OK.' })]),
          messages: [
            expect.objectContaining({
              role: 'user',
              content: expect.arrayContaining([expect.objectContaining({ text: 'Reply OK.' })])
            })
          ]
        });
    }
  );

  it.each([false, true])(
    'uses a 30-second signal and closes the credential provider after failure=%s',
    async (fail) => {
      const home = await mkdtemp(join(tmpdir(), 'mar-cli-probe-provider-'));
      homes.push(home);
      const requests: unknown[] = [];
      await writeCodexAuthModel(
        home,
        await modelTestServer(requests, 'OPENAI_RESPONSES', 'OK', fail)
      );
      const authFile = await writeCodexAuthFile(home);
      const evidence = join(home, 'probe-evidence.txt');
      const preload = join(home, 'probe-preload.mjs');
      const providerModule = pathToFileURL(join(process.cwd(), 'dist/cli/codex-auth-file.js')).href;
      await writeFile(
        preload,
        `
      import { appendFileSync } from 'node:fs';
      import { CodexAuthFileCredentialProvider } from ${JSON.stringify(providerModule)};
      const originalTimeout = AbortSignal.timeout;
      AbortSignal.timeout = function (ms) { appendFileSync(${JSON.stringify(evidence)}, 'timeout:' + ms + '\\n'); return originalTimeout.call(this, ms); };
      const originalClose = CodexAuthFileCredentialProvider.prototype.close;
      CodexAuthFileCredentialProvider.prototype.close = async function () { appendFileSync(${JSON.stringify(evidence)}, 'provider:close\\n'); return originalClose.call(this); };
    `
      );
      const result = await executeWithClosedStdin(
        process.execPath,
        [
          '--import',
          preload,
          'dist/cli/main.js',
          '--home',
          home,
          '--codex-auth-file',
          authFile,
          'models',
          'test',
          'codex'
        ],
        process.cwd()
      );
      expect(result.code).toBe(fail ? 4 : 0);
      if (fail) expect(result.stderr).toContain('MAR_AGENT_MODEL_AUTH_FAILED');
      else
        expect(JSON.parse(result.stdout)).toEqual({
          success: true,
          modelId: 'codex',
          response: 'OK'
        });
      const lines = (await readFile(evidence, 'utf8')).trim().split('\n');
      expect(lines).toContain('timeout:30000');
      expect(lines.filter((line) => line === 'provider:close')).toHaveLength(1);
    }
  );

  it.each(['ask', 'deny'] as const)(
    'returns the Auto %s outcome without executing the denied call',
    async (action) => {
      const home = await mkdtemp(join(tmpdir(), 'mar-cli-auto-'));
      homes.push(home);
      const requests: unknown[] = [];
      await writeResponsesModel(home, await responsesServer(requests, action));
      const result = await executeWithClosedStdin(
        process.execPath,
        [
          'dist/cli/main.js',
          'run',
          'Inspect shared target',
          '--home',
          home,
          '--permission-mode',
          'auto',
          '--format',
          'json'
        ],
        process.cwd()
      );
      expect(result.code).toBe(action === 'ask' ? 3 : 0);
      const output = JSON.parse(result.stdout);
      expect(output).toMatchObject({
        status: 'completed',
        finalAnswer: action === 'ask' ? '' : 'Completed'
      });
      const workRequests = requests.filter(declaresRunCommand);
      if (action === 'ask') {
        expect(output.permissionStop).toMatchObject({
          action,
          reason: 'Confirm the shared target.'
        });
        expect(workRequests).toHaveLength(1);
      } else {
        expect(output.permissionStop).toBeUndefined();
        expect(workRequests).toHaveLength(2);
        const followup = workRequests[1] as {
          input: Array<{ type: string; call_id?: string; output?: string }>;
        };
        const toolResult = followup.input.find(
          (item) => item.type === 'function_call_output' && item.call_id === 'permission-call'
        );
        const failedCall = JSON.parse(toolResult!.output!);
        expect(failedCall).toMatchObject({ error: 'MAR_AGENT_PERMISSION_DENIED' });
        expect(failedCall).not.toHaveProperty('exitCode');
      }
      expect(result.stdout).not.toContain('exitCode');
    }
  );
  it.each(['invalid', null, ['STANDARD'], { toString: 'LITE' }].map((encoding) => ({ encoding })))(
    'rejects malformed legacy catalog encoding $encoding without changing the file',
    async ({ encoding }) => {
      const home = await mkdtemp(join(tmpdir(), 'mar-cli-legacy-invalid-'));
      homes.push(home);
      await writeCodexAuthModel(home, 'https://chatgpt.com/backend-api/codex');
      const path = join(home, '.mar', 'agent', 'models.json');
      const saved = JSON.parse(await readFile(path, 'utf8'));
      saved.models[0].responsesEncoding = encoding;
      const before = JSON.stringify(saved);
      await writeFile(path, before);
      await expect(
        execute(process.execPath, ['dist/cli/main.js', '--home', home, 'models', 'list'], {
          cwd: process.cwd()
        })
      ).rejects.toMatchObject({
        stderr: expect.stringContaining('MAR_AGENT_MODEL_CONFIG_INVALID')
      });
      expect(await readFile(path, 'utf8')).toBe(before);
    }
  );

  it.each([
    ['OPENAI_RESPONSES', 'stand'],
    ['OPENAI_RESPONSES', 'standard'],
    ['OPENAI_RESPONSES', 'lite'],
    ['ANTHROPIC_MESSAGES', 'lite']
  ])('rejects encoding for %s / %s without changing the catalog', async (protocol, encoding) => {
    const home = await mkdtemp(join(tmpdir(), 'mar-cli-invalid-encoding-'));
    homes.push(home);
    await writeCodexAuthModel(home, 'https://chatgpt.com/backend-api/codex');
    const path = join(home, '.mar', 'agent', 'models.json');
    const before = await readFile(path, 'utf8');
    await expect(
      execute(
        process.execPath,
        [
          'dist/cli/main.js',
          '--home',
          home,
          'models',
          'edit',
          'codex',
          '--protocol',
          protocol!,
          '--responses-encoding',
          encoding!
        ],
        { cwd: process.cwd() }
      )
    ).rejects.toMatchObject({
      stderr: expect.stringContaining('MAR_AGENT_CLI_ARGUMENT_INVALID')
    });
    expect(await readFile(path, 'utf8')).toBe(before);
  });

  it.each([undefined, 'STANDARD', 'LITE'])(
    'normalizes legacy Codex catalog encoding %s to standard Responses',
    async (encoding) => {
      const home = await mkdtemp(join(tmpdir(), 'mar-cli-encoding-'));
      homes.push(home);
      const requests: unknown[] = [];
      await writeCodexAuthModel(home, await responsesServer(requests));
      const authFile = await writeCodexAuthFile(home);
      const path = join(home, '.mar', 'agent', 'models.json');
      if (encoding !== undefined) {
        const saved = JSON.parse(await readFile(path, 'utf8'));
        saved.models[0].responsesEncoding = encoding;
        await writeFile(path, JSON.stringify(saved));
      }
      await execute(
        process.execPath,
        [
          'dist/cli/main.js',
          '--home',
          home,
          '--codex-auth-file',
          authFile,
          'models',
          'test',
          'codex'
        ],
        { cwd: process.cwd() }
      );
      expect(requests).toHaveLength(1);
      expect(requests[0]).not.toHaveProperty('instructions');
      expect(requests[0]).toMatchObject({
        input: [
          { role: 'developer', content: [{ type: 'input_text', text: 'Reply OK.' }] },
          { role: 'user', content: 'Reply OK.' }
        ]
      });
      expect(JSON.stringify(requests)).not.toContain('additional_tools');
      await execute(
        process.execPath,
        ['dist/cli/main.js', '--home', home, 'models', 'edit', 'codex', '--title-generation'],
        { cwd: process.cwd() }
      );
      expect(JSON.parse(await readFile(path, 'utf8')).models[0]).not.toHaveProperty(
        'responsesEncoding'
      );
    }
  );

  it('toggles Codex Fast mode and forwards priority only while enabled', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-cli-fast-'));
    homes.push(home);
    const requests: unknown[] = [];
    await writeCodexAuthModel(home, await responsesServer(requests));
    const authFile = await writeCodexAuthFile(home);
    const path = join(home, '.mar', 'agent', 'models.json');
    const testModel = async () =>
      execute(
        process.execPath,
        [
          'dist/cli/main.js',
          '--home',
          home,
          '--codex-auth-file',
          authFile,
          'models',
          'test',
          'codex'
        ],
        { cwd: process.cwd() }
      );
    const editModel = async (flag: string) =>
      execute(
        process.execPath,
        ['dist/cli/main.js', '--home', home, 'models', 'edit', 'codex', flag],
        { cwd: process.cwd() }
      );

    await testModel();
    await editModel('--fast-mode');
    expect(JSON.parse(await readFile(path, 'utf8')).models[0].fastMode).toBe(true);
    await testModel();
    await editModel('--no-fast-mode');
    await testModel();
    expect(requests.map((body) => (body as Record<string, unknown>).service_tier)).toEqual([
      undefined,
      'priority',
      undefined
    ]);
    const catalog = JSON.parse(await readFile(path, 'utf8'));
    catalog.models[0].serviceTier = 'ultrafast';
    await writeFile(path, JSON.stringify(catalog));
    await editModel('--code-mode');
    expect(JSON.parse(await readFile(path, 'utf8')).models[0].serviceTier).toBe('ultrafast');
    await editModel('--fast-mode');
    expect(JSON.parse(await readFile(path, 'utf8')).models[0].serviceTier).toBe('priority');
    await editModel('--no-fast-mode');
    expect(JSON.parse(await readFile(path, 'utf8')).models[0].serviceTier).toBe('default');

    const before = await readFile(path, 'utf8');
    await expect(
      execute(
        process.execPath,
        [
          'dist/cli/main.js',
          '--home',
          home,
          'models',
          'edit',
          'codex',
          '--credential',
          'api-key',
          '--fast-mode'
        ],
        { cwd: process.cwd() }
      )
    ).rejects.toMatchObject({ stderr: expect.stringContaining('MAR_AGENT_CLI_ARGUMENT_INVALID') });
    expect(await readFile(path, 'utf8')).toBe(before);
  });

  it('prints the stable command name and command tree', async () => {
    const { stdout } = await execute(process.execPath, ['dist/cli/main.js', '--help'], {
      cwd: process.cwd()
    });
    expect(stdout).toContain('maragent run');
    expect(stdout).toContain('maragent models');
    expect(stdout).toContain('--reasoning-effort EFFORT');
  });

  it('lists model metadata without exposing API keys', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-cli-home-'));
    homes.push(home);
    await mkdir(join(home, '.mar', 'agent'), { recursive: true });
    await writeFile(
      join(home, '.mar', 'agent', 'models.json'),
      JSON.stringify({
        version: 1,
        models: [
          {
            id: 'coding',
            name: 'Coding',
            protocol: 'ANTHROPIC_MESSAGES',
            baseUrl: 'https://example.test',
            apiKey: 'never-print-me',
            socks5Url: 'socks5://never-print-user:never-print-password@proxy.invalid:1080',
            modelId: 'coding',
            contextWindowTokens: 200000,
            maxOutputTokens: 4096,
            inputCapabilities: ['TEXT'],
            outputCapabilities: ['TEXT'],
            reasoningEfforts: [],
            hostedWebSearch: false,
            enabled: true
          }
        ]
      })
    );
    const { stdout } = await execute(
      process.execPath,
      ['dist/cli/main.js', '--home', home, 'models', 'list'],
      { cwd: process.cwd() }
    );
    expect(stdout).toContain('coding');
    expect(stdout).not.toContain('never-print-me');
    expect(stdout).not.toContain('never-print-password');
    expect(stdout).not.toContain('proxy.invalid');
  });

  it.each([true, false])(
    'discards the legacy high-density catalog value %s on edit',
    async (value) => {
      const home = await mkdtemp(join(tmpdir(), 'mar-cli-legacy-compaction-'));
      homes.push(home);
      await writeCodexAuthModel(home, 'https://chatgpt.com/backend-api/codex');
      const path = join(home, '.mar', 'agent', 'models.json');
      const catalog = JSON.parse(await readFile(path, 'utf8'));
      catalog.models[0].highDensityCompaction = value;
      catalog.models[0].conversationModel = value;
      await writeFile(path, JSON.stringify(catalog));
      await execute(
        process.execPath,
        ['dist/cli/main.js', '--home', home, 'models', 'edit', 'codex'],
        {
          cwd: process.cwd()
        }
      );
      const saved = JSON.parse(await readFile(path, 'utf8'));
      delete catalog.models[0].highDensityCompaction;
      expect(saved).toMatchObject(catalog);
      expect(saved.models[0]).not.toHaveProperty('highDensityCompaction');
    }
  );

  it.each(['--high-density-compaction', '--no-high-density-compaction'])(
    'rejects removed compaction flag %s without changing the catalog',
    async (flag) => {
      const home = await mkdtemp(join(tmpdir(), 'mar-cli-removed-compaction-'));
      homes.push(home);
      await writeCodexAuthModel(home, 'https://chatgpt.com/backend-api/codex');
      const path = join(home, '.mar', 'agent', 'models.json');
      const before = await readFile(path, 'utf8');
      await expect(
        execute(
          process.execPath,
          ['dist/cli/main.js', '--home', home, 'models', 'edit', 'codex', flag],
          { cwd: process.cwd() }
        )
      ).rejects.toMatchObject({
        stderr: expect.stringContaining('MAR_AGENT_CLI_ARGUMENT_INVALID')
      });
      expect(await readFile(path, 'utf8')).toBe(before);
    }
  );

  it.each(['OPENAI_RESPONSES', 'ANTHROPIC_MESSAGES'])(
    'defaults new %s models to 256000/32000 and preserves explicit limits on edit',
    async (protocol) => {
      const home = await mkdtemp(join(tmpdir(), 'mar-cli-model-limits-'));
      homes.push(home);
      await executeWithInput(
        process.execPath,
        [
          'dist/cli/main.js',
          '--home',
          home,
          'models',
          'add',
          'coding',
          '--name',
          'Coding',
          '--protocol',
          protocol,
          '--url',
          'https://example.test',
          '--model',
          'coding',
          '--api-key-stdin'
        ],
        'private-key\n',
        process.cwd()
      );
      const path = join(home, '.mar', 'agent', 'models.json');
      expect(JSON.parse(await readFile(path, 'utf8')).models[0]).toMatchObject({
        contextWindowTokens: 256_000,
        maxOutputTokens: 32_000
      });
      await execute(
        process.execPath,
        [
          'dist/cli/main.js',
          '--home',
          home,
          'models',
          'edit',
          'coding',
          '--context',
          '120000',
          '--max-output',
          '16384'
        ],
        { cwd: process.cwd() }
      );
      await execute(
        process.execPath,
        ['dist/cli/main.js', '--home', home, 'models', 'edit', 'coding', '--name', 'Renamed'],
        { cwd: process.cwd() }
      );
      expect(JSON.parse(await readFile(path, 'utf8')).models[0]).toMatchObject({
        name: 'Renamed',
        contextWindowTokens: 120_000,
        maxOutputTokens: 16_384
      });
    }
  );

  it('adds and removes models without accepting a key argument', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-cli-model-home-'));
    homes.push(home);
    await executeWithInput(
      process.execPath,
      [
        'dist/cli/main.js',
        '--home',
        home,
        'models',
        'add',
        'coding',
        '--name',
        'Coding',
        '--protocol',
        'OPENAI_RESPONSES',
        '--url',
        'https://example.test',
        '--model',
        'coding',
        '--reasoning-efforts',
        'low,high',
        '--default-reasoning-effort',
        'high',
        '--code-mode',
        '--responses-transport',
        'websocket',
        '--responses-continuation',
        '--audio',
        '--video',
        '--responses-native-video',
        '--api-key-stdin'
      ],
      'private-key\n',
      process.cwd()
    );
    const path = join(home, '.mar', 'agent', 'models.json');
    const raw = await readFile(path, 'utf8');
    expect(JSON.parse(raw)).toMatchObject({
      defaultModelId: 'coding',
      models: [
        expect.objectContaining({
          reasoningEfforts: ['low', 'high'],
          defaultReasoningEffort: 'high',
          codeMode: true,
          contextGcMode: 'off',
          inputCapabilities: ['TEXT', 'AUDIO', 'VIDEO'],
          responsesNativeVideo: true,
          responsesTransport: { transport: 'WEBSOCKET' },
          responsesPreviousResponseId: true
        })
      ]
    });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(raw).models[0]).not.toHaveProperty('responsesEncoding');
    expect(JSON.parse(raw).models[0]).not.toHaveProperty('highDensityCompaction');
    const proxyCatalog = JSON.parse(raw);
    // Old catalogs could enable images and video together before local sampling existed.
    delete proxyCatalog.models[0].responsesNativeVideo;
    proxyCatalog.models[0].inputCapabilities.push('IMAGE');
    await writeFile(path, JSON.stringify(proxyCatalog));
    await execute(
      process.execPath,
      ['dist/cli/main.js', '--home', home, 'models', 'edit', 'coding', '--name', 'Coding'],
      { cwd: process.cwd() }
    );
    expect(JSON.parse(await readFile(path, 'utf8')).models[0].responsesNativeVideo).toBe(true);
    proxyCatalog.models[0].contextGcMode = 'with_thought';
    proxyCatalog.models[0].gcEnabled = false;
    proxyCatalog.models[0].socks5Url = 'socks5://fixture-user:fixture-password@proxy.invalid:1080';
    await writeFile(path, JSON.stringify(proxyCatalog));
    await execute(
      process.execPath,
      [
        'dist/cli/main.js',
        '--home',
        home,
        'models',
        'edit',
        'coding',
        '--reasoning-efforts',
        'low',
        '--image',
        '--no-responses-native-video',
        '--no-code-mode'
      ],
      { cwd: process.cwd() }
    );
    const edited = JSON.parse(await readFile(path, 'utf8'));
    expect(edited).toMatchObject({
      models: [
        expect.objectContaining({
          reasoningEfforts: ['low'],
          defaultReasoningEffort: 'low',
          codeMode: false,
          contextGcMode: 'auto',
          inputCapabilities: ['TEXT', 'IMAGE', 'AUDIO', 'VIDEO'],
          responsesNativeVideo: false,
          socks5Url: proxyCatalog.models[0].socks5Url
        })
      ]
    });
    expect(edited.models[0]).not.toHaveProperty('gcEnabled');
    await execute(
      process.execPath,
      ['dist/cli/main.js', '--home', home, 'models', 'edit', 'coding', '--no-audio', '--no-video'],
      { cwd: process.cwd() }
    );
    expect(JSON.parse(await readFile(path, 'utf8')).models[0].inputCapabilities).toEqual([
      'TEXT',
      'IMAGE'
    ]);
    await execute(
      process.execPath,
      ['dist/cli/main.js', '--home', home, 'models', 'remove', 'coding', '--yes'],
      { cwd: process.cwd() }
    );
    expect(JSON.parse(await readFile(path, 'utf8')).models).toEqual([]);
  });

  it('adds an external Codex credential marker with an explicit Responses transport', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-cli-external-model-home-'));
    homes.push(home);

    await execute(
      process.execPath,
      [
        'dist/cli/main.js',
        '--home',
        home,
        'models',
        'add',
        'codex',
        '--name',
        'Codex',
        '--protocol',
        'OPENAI_RESPONSES',
        '--url',
        'https://chatgpt.com/backend-api/codex',
        '--model',
        'gpt-codex',
        '--credential',
        'codex-auth-file',
        '--responses-transport',
        'websocket',
        '--responses-continuation'
      ],
      { cwd: process.cwd() }
    );

    const raw = await readFile(join(home, '.mar', 'agent', 'models.json'), 'utf8');
    expect(JSON.parse(raw)).toMatchObject({
      models: [
        expect.objectContaining({
          credential: { type: 'CODEX_AUTH_FILE' },
          responsesTransport: { transport: 'WEBSOCKET' },
          responsesPreviousResponseId: true
        })
      ]
    });
    expect(raw).not.toContain('apiKey');
    expect(raw).not.toContain('auth.json');
  });

  it('selects a configured reasoning effort without appending the option to the prompt', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-cli-reasoning-home-'));
    homes.push(home);
    const requests: unknown[] = [];
    await writeResponsesModel(home, await responsesServer(requests));

    const { stdout } = await execute(
      process.execPath,
      [
        'dist/cli/main.js',
        '--home',
        home,
        'run',
        'Inspect the current task',
        '--reasoning-effort',
        'high',
        '--access',
        'full-access',
        '--format',
        'json'
      ],
      { cwd: process.cwd() }
    );

    expect(stdout).toContain('Completed');
    const reasoningRequest = requests.find(
      (request) =>
        typeof request === 'object' &&
        request !== null &&
        'reasoning' in request &&
        (request as { reasoning?: { effort?: unknown } }).reasoning?.effort === 'high'
    ) as { reasoning: unknown; input: unknown[] } | undefined;
    expect(reasoningRequest).toMatchObject({
      reasoning: { effort: 'high', summary: 'auto' }
    });
    expect(reasoningRequest?.input).toEqual(
      expect.arrayContaining([
        {
          role: 'user',
          content: expect.stringMatching(receivedUserText('Inspect the current task'))
        }
      ])
    );
    expect(JSON.stringify(reasoningRequest?.input)).not.toContain('--reasoning-effort');
    expect(JSON.stringify(reasoningRequest?.input)).not.toContain('--access');
    expect(
      requests.filter((request) => JSON.stringify(request).includes('session title generator'))
    ).toHaveLength(1);
    const index = JSON.parse(
      await readFile(join(home, '.mar', 'agent', 'sessions', 'index.json'), 'utf8')
    );
    expect(index.sessions).toEqual([
      expect.objectContaining({ title: 'Completed', automaticTitlePending: false })
    ]);
  });

  it('rejects the removed on-request access mode', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-cli-access-invalid-home-'));
    homes.push(home);
    await writeResponsesModel(home, await responsesServer([]));

    const result = await executeWithClosedStdin(
      process.execPath,
      ['dist/cli/main.js', '--home', home, '--access', 'on-request', 'run', 'Reply OK.'],
      process.cwd()
    );

    expect(result.code).toBe(2);
    expect(result.stderr).toContain('deprecated --access option only accepts full-access');
  });

  it('runs non-interactively when stdin is closed', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-cli-closed-stdin-home-'));
    homes.push(home);
    const requests: unknown[] = [];
    await writeResponsesModel(home, await responsesServer(requests));

    const result = await executeWithClosedStdin(
      process.execPath,
      [
        'dist/cli/main.js',
        '--home',
        home,
        '--model',
        'reasoning',
        '--reasoning-effort',
        'high',
        '--format',
        'stream-json',
        'run',
        'Reply OK.'
      ],
      process.cwd()
    );

    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.stdout).toContain('"type":"usage.updated"');
    expect(result.stdout).toContain('"type":"model.usage"');
    expect(requests).toContainEqual(
      expect.objectContaining({
        input: expect.arrayContaining([
          expect.objectContaining({ role: 'user', content: 'Reply OK.' })
        ])
      })
    );
  });

  it('assembles the packaged Subagent extension in the actual CLI entry', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-cli-subagent-home-'));
    homes.push(home);
    const requests: unknown[] = [];
    await writeResponsesModel(home, await responsesServer(requests));
    const result = await executeWithClosedStdin(
      process.execPath,
      ['dist/cli/main.js', '--home', home, '--model', 'reasoning', 'run', 'Reply OK.'],
      process.cwd()
    );
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(
      requests.some((request) =>
        JSON.stringify((request as { tools?: unknown }).tools ?? []).includes('agent_start')
      )
    ).toBe(true);
  });

  it('configures child model use through the CLI and starts a real child Session', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-cli-subagent-model-'));
    const workspace = await mkdtemp(join(tmpdir(), 'mar-cli-subagent-workspace-'));
    homes.push(home, workspace);
    const requests: unknown[] = [];
    const url = await subagentResponsesServer(requests);
    await executeWithInput(
      process.execPath,
      [
        'dist/cli/main.js',
        '--home',
        home,
        'models',
        'add',
        'coding',
        '--name',
        'Coding',
        '--protocol',
        'OPENAI_RESPONSES',
        '--url',
        url,
        '--model',
        'coding-model',
        '--api-key-stdin'
      ],
      'test-key\n',
      process.cwd()
    );
    const catalog = join(home, '.mar', 'agent', 'models.json');
    expect(JSON.parse(await readFile(catalog, 'utf8')).models[0]).toMatchObject({
      conversationModel: true,
      subagentModel: false
    });
    await execute(process.execPath, [
      'dist/cli/main.js',
      '--home',
      home,
      'models',
      'edit',
      'coding',
      '--subagent-model'
    ]);
    const listing = await execute(process.execPath, [
      'dist/cli/main.js',
      '--home',
      home,
      'models',
      'list'
    ]);
    expect(listing.stdout).toContain('conversation=true\tsubagent=true');
    const run = await execute(
      process.execPath,
      [
        join(process.cwd(), 'dist/cli/main.js'),
        '--home',
        home,
        'run',
        'Delegate one task',
        '--format',
        'stream-json'
      ],
      { cwd: workspace, timeout: 10_000 }
    ).catch((error) => {
      throw new Error(`CLI failed after ${requests.length} requests: ${String(error.stdout)}`);
    });
    const events = run.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'tool.completed',
        toolName: 'agent_start',
        data: expect.objectContaining({ agentId: expect.any(String) })
      })
    );
    expect(
      requests.some((request) =>
        JSON.stringify((request as { input?: unknown }).input).includes('Inspect delegated fixture')
      )
    ).toBe(true);
    await execute(process.execPath, [
      'dist/cli/main.js',
      '--home',
      home,
      'models',
      'edit',
      'coding',
      '--no-subagent-model'
    ]);
    expect(JSON.parse(await readFile(catalog, 'utf8')).models[0].subagentModel).toBe(false);
  });

  it('creates, observes, sends, waits and stops a child through the CLI entry', async () => {
    const cli = process.env.MAR_CLI_TEST_ENTRY ?? join(process.cwd(), 'dist/cli/main.js');
    const home = await mkdtemp(join(tmpdir(), 'mar-cli-subagent-lifecycle-'));
    const workspace = await mkdtemp(join(tmpdir(), 'mar-cli-subagent-lifecycle-workspace-'));
    homes.push(home, workspace);
    const requests: unknown[] = [];
    const url = await subagentLifecycleServer(requests);
    await executeWithInput(
      process.execPath,
      [
        cli,
        '--home',
        home,
        'models',
        'add',
        'coding',
        '--name',
        'Coding',
        '--protocol',
        'OPENAI_RESPONSES',
        '--url',
        url,
        '--model',
        'coding-model',
        '--api-key-stdin'
      ],
      'test-key\n',
      process.cwd()
    );
    await execute(process.execPath, [
      cli,
      '--home',
      home,
      'models',
      'edit',
      'coding',
      '--subagent-model'
    ]);
    const run = await execute(
      process.execPath,
      [cli, '--home', home, 'run', 'Exercise child lifecycle', '--format', 'stream-json'],
      { cwd: workspace, timeout: 20000 }
    );
    const events = run.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const completed = events.filter((event) => event.type === 'tool.completed');
    expect(completed.map((event) => event.toolName)).toEqual(
      expect.arrayContaining(['agent_start', 'agent_send', 'agent_wait', 'agent_stop'])
    );
    expect(events.filter((event) => event.type === 'tool.failed')).toEqual([]);
    expect(requests.some((request) => JSON.stringify(request).includes('Child final result'))).toBe(
      true
    );
    expect(
      requests.some((request) => JSON.stringify(request).includes('<mar_subagent_update>'))
    ).toBe(true);
    const stopped = completed.find((event) => event.toolName === 'agent_stop');
    expect(JSON.parse(stopped.summary)).toMatchObject({
      cancel: { executionStatus: 'CANCELLED' }
    });
  });

  it('rejects a reasoning effort not declared by the selected model', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-cli-reasoning-invalid-home-'));
    homes.push(home);
    const requests: unknown[] = [];
    await writeResponsesModel(home, await responsesServer(requests));

    await expect(
      execute(
        process.execPath,
        [
          'dist/cli/main.js',
          '--home',
          home,
          'run',
          'Inspect the current task',
          '--reasoning-effort',
          'medium'
        ],
        { cwd: process.cwd() }
      )
    ).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining(
        'Reasoning effort "medium" is not supported by model "reasoning".'
      )
    });
    expect(requests).toHaveLength(0);
  });

  it('injects a Codex auth file only for the current CLI process', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-cli-codex-auth-home-'));
    homes.push(home);
    const requests: Array<{
      body: unknown;
      headers: Record<string, string | string[] | undefined>;
    }> = [];
    const server = createServer((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        requests.push({ body: JSON.parse(body), headers: request.headers });
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(
          [
            { type: 'response.created', response: { id: 'response-cli-auth' } },
            {
              type: 'response.output_text.done',
              item_id: 'message-cli-auth',
              phase: 'final_answer',
              text: 'Authenticated'
            },
            {
              type: 'response.completed',
              response: {
                usage: { input_tokens: 4, output_tokens: 1, input_tokens_details: {} }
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
    await writeCodexAuthModel(home, `http://127.0.0.1:${address.port}`);
    const authPath = await writeCodexAuthFile(home);

    const result = await execute(
      process.execPath,
      [
        'dist/cli/main.js',
        '--home',
        home,
        'run',
        'Use local Codex auth',
        '--codex-auth-file',
        authPath,
        '--format',
        'json'
      ],
      { cwd: process.cwd() }
    );

    expect(result.stdout).toContain('Authenticated');
    expect(result.stdout).not.toContain(authPath);
    expect(result.stderr).not.toContain(authPath);
    expect(requests[0]?.headers).toMatchObject({
      'chatgpt-account-id': 'account-cli-test',
      originator: 'myagentroam'
    });
    expect(requests[0]?.body).toMatchObject({
      tools: [],
      input: expect.arrayContaining([
        expect.objectContaining({
          role: 'developer',
          content: [{ type: 'input_text', text: expect.any(String) }]
        })
      ])
    });
    expect(requests[0]?.body).not.toHaveProperty('instructions');
    expect(requests[0]?.body).not.toHaveProperty('parallel_tool_calls');
    expect(requests[0]?.headers).not.toHaveProperty('x-openai-internal-codex-responses-lite');
    expect(requests[0]?.headers).not.toHaveProperty('x-openai-fedramp');
    expect(await readFile(join(home, '.mar', 'agent', 'models.json'), 'utf8')).not.toContain(
      authPath
    );
  });

  it('rejects duplicate Codex auth file options without exposing the path', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-cli-codex-auth-duplicate-home-'));
    homes.push(home);
    const requests: unknown[] = [];
    await writeCodexAuthModel(home, await responsesServer(requests));
    const authPath = await writeCodexAuthFile(home);

    await expect(
      execute(
        process.execPath,
        [
          'dist/cli/main.js',
          '--home',
          home,
          'run',
          'Do not persist credential paths',
          '--codex-auth-file',
          authPath,
          '--codex-auth-file',
          authPath
        ],
        { cwd: process.cwd() }
      )
    ).rejects.toMatchObject({
      code: 2,
      stderr: expect.not.stringContaining(authPath)
    });
    expect(requests).toHaveLength(0);
  });

  it('returns exit code 4 when a selected external credential has no auth file', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-cli-codex-auth-missing-home-'));
    homes.push(home);
    await writeCodexAuthModel(home, 'http://127.0.0.1:1');

    const failure = await execute(
      process.execPath,
      ['dist/cli/main.js', '--home', home, 'run', 'Missing auth file'],
      {
        cwd: process.cwd()
      }
    ).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: 4,
      stderr: expect.stringContaining('Codex auth file is required')
    });
    expect(
      (failure as { stderr: string }).stderr.match(/MAR_AGENT_MODEL_AUTH_FAILED/g)
    ).toHaveLength(1);
  });
});
