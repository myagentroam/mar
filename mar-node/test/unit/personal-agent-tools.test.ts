import { AgentError } from '@myagentroam/agent';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BubblewrapSandboxExecutor } from '@myagentroam/agent/sandbox/linux';
import { conversationSandboxProfile } from '../../src/hosting/conversation-sandbox-profile.js';
import { acquireSandboxMarctl } from '../../src/service/sandbox-marctl.js';
import { describe, expect, it, vi } from 'vitest';
import { createMarctl as createRelay } from '../../src/hosting/marctl.js';
import { runRelaySession } from '@myagentroam/marctl/src/sessions.mjs';
import { parseArgs } from '@myagentroam/marctl/src/command-args.mjs';
import { prepareWorkCommand, workHelp } from '@myagentroam/marctl/src/work-args.mjs';
import { personalAgentCommandSchema } from '@myagentroam/protocol';
import { Readable } from 'node:stream';

const parseCommand = (args: string[]) => parseArgs(args, undefined, { currentWorkspace: false });
async function parseMarctl(args: string[]) {
  try {
    const parsed = parseCommand(args);
    if (parsed.help) return;
    const stdin = Readable.from([]);
    if (parsed.command !== 'agents')
      return personalAgentCommandSchema.safeParse(await prepareWorkCommand(parsed, stdin)).data;
    let request: unknown;
    await runRelaySession({
      args: parsed,
      stdin,
      call: async (command) => {
        request = command;
        return { matches: [], partial: false, scan: { offset: 0, done: true } };
      }
    });
    return personalAgentCommandSchema.safeParse(request).data;
  } catch {
    return undefined;
  }
}
function createMarctl(invoke: Parameters<typeof createRelay>[0]) {
  const relay = createRelay(invoke);
  return async ({ argv, stdin }: { argv: string[]; stdin?: string }, signal: AbortSignal) => {
    const help = workHelp(argv);
    if (help) return help;
    const args = parseCommand(argv);
    if (stdin !== undefined && args.messageFile !== '-') throw Error('Unexpected input');
    const stream = Readable.from([stdin ?? '']);
    if (args.command === 'agents')
      return runRelaySession({
        args,
        stdin: stream,
        signal,
        call: async (command) => JSON.parse(await relay(command, signal))
      });
    return relay(await prepareWorkCommand(args, stream), signal);
  };
}
it('does not allow a sandbox process to call the internal receipt check', async () => {
  const invoke = vi.fn();
  await expect(
    createRelay(invoke)(
      { action: 'receipt.check', subscriptionId: 'c9cc542b-e967-4229-8cf6-49355753ab18' },
      new AbortController().signal
    )
  ).rejects.toThrow();
  expect(invoke).not.toHaveBeenCalled();
});
it('never exposes a terminal grant through the command endpoint', async () => {
  const invoke = vi.fn();
  await expect(
    createRelay(invoke)({ action: 'computer', nodeId: 'n' }, new AbortController().signal)
  ).rejects.toThrow();
  await expect(
    createRelay(invoke)(
      { action: 'terminal', target: { nodeId: 'n', rows: 24, cols: 80, command: 'pwd' } },
      new AbortController().signal
    )
  ).rejects.toThrow();
  expect(invoke).not.toHaveBeenCalled();
});

describe('Conversation marctl command boundary', () => {
  it('accepts only a single typed command with no caller-controlled authority', async () => {
    expect(
      await parseMarctl(['agents', 'view', '--node', 'n', '--workspace', 'w', '--session', 's'])
    ).toEqual({
      action: 'session',
      nodeId: 'n',
      workspaceId: 'w',
      command: { action: 'network', command: { operation: 'view', input: { agentId: 's' } } }
    });
    expect(
      await parseMarctl(['agents', 'list', '--node', 'n', '--workspace', 'w', '--workspace', 'x'])
    ).toBeUndefined();
    for (const args of [
      ['--help', 'nodes'],
      ['nodes', '--user', '1'],
      ['agents', 'nodes'],
      ['send'],
      ['agents', 'list'],
      ['nodes', ';', 'ls'],
      ['agents', 'approval', 'decide']
    ])
      expect(await parseMarctl(args)).toBeUndefined();
  });
  it('keeps snapshot, directory and question selectors disjoint', async () => {
    const parse = (text: string) => parseMarctl(text.split(' '));
    expect(await parse('overview')).toEqual({ action: 'overview' });
    expect(await parse('runs list --attention --limit 2')).toEqual({
      action: 'runs',
      attention: true,
      limit: 2
    });
    expect(await parse('notifications list --unread')).toEqual({
      action: 'notifications',
      unread: true
    });
    expect(await parse('notifications list --id key')).toEqual({
      action: 'notifications',
      id: 'key'
    });
    expect(await parse('agents list --node n --workspace w')).toEqual({
      action: 'session',
      command: { action: 'network', command: { operation: 'list', input: {} } },
      nodeId: 'n',
      workspaceId: 'w'
    });
    expect(await parse('agents list --node n --workspace w --all')).toEqual({
      action: 'list',
      nodeId: 'n',
      workspaceId: 'w'
    });
    expect(await parse('agents wait s --node n --workspace w --timeout 0ms')).toMatchObject({
      action: 'session',
      command: {
        action: 'network',
        command: { operation: 'wait', input: { agentIds: ['s'], waitMs: 0 } }
      }
    });
    expect(await parse('agents search term --node n --workspace w')).toBeUndefined();
    expect(await parse('agents search term --node n --workspace w --all')).toMatchObject({
      action: 'session',
      command: { action: 'search', query: 'term' }
    });
    expect(await parse('agents list --all --query Test')).toEqual({
      action: 'recent',
      query: 'Test'
    });
    expect(
      (await parse('agents view --node n --workspace w --session s --questions'))?.action
    ).toBe('questions');
    for (const text of [
      'agents recent',
      'agents runs',
      'agents questions',
      'notifications list --id key --unread',
      'runs list --failed --active',
      'runs list --limit 21',
      'runs list --since 2026-01-01',
      'agents list --all --node n',
      'overview --limit 2',
      'runs',
      'notifications list --unread --unread'
    ])
      expect(await parse(text)).toBeUndefined();
  });
  it('binds a question inspection to the exact request and consumes it before submission', async () => {
    const invoke = vi.fn(async (command: { action: string }) => {
      if (command.action === 'questions')
        return { workspaceId: 'w', sessionId: 's', runId: 'r', requests: [{ requestId: 'q' }] };
      throw Error('lost receipt');
    });
    const run = createMarctl(invoke);
    const signal = new AbortController().signal;
    const address = ['--node', 'n', '--workspace', 'w', '--session', 's'];
    const view = () => run({ argv: ['agents', 'view', ...address, '--questions'] }, signal);
    const answer = (id: string) =>
      run(
        {
          argv: [
            'agents',
            'question',
            'answer',
            ...address,
            '--run',
            'r',
            '--question',
            id,
            '--stdin'
          ],
          stdin: JSON.stringify({ platform: ['linux'] })
        },
        signal
      );
    await expect(answer('q')).rejects.toThrow(/Inspect/);
    await view();
    await expect(answer('other')).rejects.toThrow(/Inspect/);
    await expect(answer('q')).rejects.toThrow('lost receipt');
    await view();
    await expect(answer('q')).rejects.toThrow(/attempted/);
    expect(invoke).toHaveBeenCalledTimes(3);
  });
  it('reopens only an explicitly rejected answer for correction', async () => {
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({
        workspaceId: 'w',
        sessionId: 's',
        runId: 'r',
        requests: [{ requestId: 'q' }]
      })
      .mockRejectedValueOnce(new AgentError('USER_INPUT_INVALID', 'Invalid option'))
      .mockResolvedValueOnce({ accepted: true });
    const run = createMarctl(invoke),
      signal = new AbortController().signal,
      address = ['--node', 'n', '--workspace', 'w', '--session', 's'];
    await run({ argv: ['agents', 'view', ...address, '--questions'] }, signal);
    const answer = (value: string) =>
      run(
        {
          argv: [
            'agents',
            'question',
            'answer',
            ...address,
            '--run',
            'r',
            '--question',
            'q',
            '--stdin'
          ],
          stdin: JSON.stringify({ platform: [value] })
        },
        signal
      );
    await expect(answer('wrong')).rejects.toMatchObject({ code: 'USER_INPUT_INVALID' });
    await expect(answer('linux')).resolves.toEqual({ accepted: true });
    await expect(answer('linux')).rejects.toThrow(/attempted/);
    expect(invoke).toHaveBeenCalledTimes(3);
  });
  it('requires one exact history selector', async () => {
    const args = ['agents', 'history', '--node', 'n', '--workspace', 'w', '--session', 's'];
    expect(await parseMarctl([...args, '--page', '--cursor', 'before'])).toMatchObject({
      page: true,
      cursor: 'before'
    });
    expect(await parseMarctl([...args, '--page', '--turn', 't'])).toBeUndefined();
    expect(await parseMarctl([...args, '--turn', 't', '--cursor', 'before'])).toBeUndefined();
    expect(await parseMarctl([...args, '--turn', 't'])).toMatchObject({
      action: 'history',
      turnId: 't'
    });
    expect(await parseMarctl([...args, '--input', 'b'])).toMatchObject({
      action: 'history',
      clientMessageId: 'b'
    });
    expect(await parseMarctl([...args, '--input', 'b', '--turn', 't'])).toBeUndefined();
    expect(await parseMarctl([...args, '--message', 'r', '--input', 'b'])).toBeUndefined();
    expect(await parseMarctl(args)).toMatchObject({
      action: 'session',
      command: { action: 'history', sessionId: 's' }
    });
  });
  it('does not use the relay for help or invalid input and passes cancellation to reads', async () => {
    const invoke = vi.fn(async () => ({ nodes: [] }));
    const extension = createMarctl(invoke);
    const signal = new AbortController().signal;
    const call = (argv: string[]) => extension({ argv }, signal);
    expect(await call(['--help'])).toContain('marctl nodes');
    expect(await call(['nodes', '--help'])).toBe('marctl nodes [--query ID_OR_NAME]');
    const help = await call(['agents', 'approval', '--help']);
    expect(help).toContain('approval show');
    expect(help).not.toContain('agents list');
    await expect(call(['arbitrary'])).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
    expect(await call(['nodes'])).toEqual('{"nodes":[]}');
    expect(invoke).toHaveBeenCalledWith({ action: 'nodes' }, signal);
  });
});
it('requires inspecting the same approval and consumes that inspection on uncertain delivery', async () => {
  const invoke = vi
    .fn()
    .mockResolvedValueOnce({ details: { command: 'pwd' } })
    .mockRejectedValueOnce(new Error('timeout'))
    .mockResolvedValueOnce({ details: { command: 'pwd' } });
  const extension = createMarctl(invoke);
  const call = (verb: string, id = 'a') =>
    extension(
      {
        argv: [
          'agents',
          'approval',
          verb,
          '--node',
          'n',
          '--workspace',
          'w',
          '--session',
          's',
          '--run',
          'r',
          '--approval',
          id,
          ...(verb === 'decide' ? ['--decision', 'approve'] : [])
        ]
      },
      new AbortController().signal
    );
  await expect(call('decide')).rejects.toThrow('Inspect');
  await call('show');
  await expect(call('decide', 'b')).rejects.toThrow('Inspect');
  await expect(call('decide')).rejects.toThrow('timeout');
  await expect(call('decide')).rejects.toThrow('already attempted');
  await call('show');
  await expect(call('decide')).rejects.toThrow('already attempted');
  expect(invoke).toHaveBeenCalledTimes(3);
});

it.runIf(process.platform === 'linux' && existsSync('/usr/bin/bwrap'))(
  'mounts marctl only for the admitted offline sandbox and retires it at settlement',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'mar-pa-'));
    const invoke = vi.fn(async () => ({ nodes: [] }));
    const lease = await acquireSandboxMarctl(root, invoke);
    try {
      const workspaceDirectory = join(root, 'workspace');
      const profile = {
        workspaceDirectory,
        sandboxHomeDirectory: join(root, 'sandbox-home'),
        filesDirectory: join(root, 'files'),
        scratchDirectory: join(root, 'scratch'),
        temporaryDirectory: join(root, 'tmp'),
        networkMode: 'NONE' as const
      };
      await Promise.all(
        [
          join(workspaceDirectory, 'files'),
          join(workspaceDirectory, 'scratch'),
          profile.sandboxHomeDirectory,
          profile.filesDirectory,
          profile.scratchDirectory,
          profile.temporaryDirectory
        ].map((dir) => mkdir(dir, { recursive: true }))
      );
      const run = async (granted: boolean) => {
        const executor = new BubblewrapSandboxExecutor({
          profile: conversationSandboxProfile(
            granted ? { ...profile, mountedCommands: [lease.profile] } : profile
          )
        });
        const child = await executor.spawn({
          cwd: workspaceDirectory,
          command: '/bin/bash',
          args: [
            '-ec',
            granted
              ? 'marctl agents --help >/dev/null; marctl nodes'
              : '! command -v marctl; test ! -e /mar-ctl/relay.sock'
          ],
          environment: {},
          detached: false
        });
        child.stdin.end();
        let output = '';
        let error = '';
        child.stdout.on('data', (part) => (output += part));
        child.stderr.on('data', (part) => (error += part));
        const [code] = await once(child, 'close');
        expect(code, error).toBe(0);
        return output;
      };
      expect(await run(false)).toBe('');
      expect(JSON.parse(await run(true))).toEqual({ nodes: [] });
      expect(invoke).toHaveBeenCalledTimes(1);
    } finally {
      await lease.close();
      const retired = !existsSync(lease.profile.mount.source);
      await rm(root, { recursive: true, force: true });
      expect(retired).toBe(true);
    }
  }
);
it('dispatches stdin once, defaults to Composer steering and keeps goal commands separate', async () => {
  const invoke = vi.fn(async () => ({ ok: true }));
  const cli = createMarctl(invoke);
  const signal = new AbortController().signal;
  const target = ['--node', 'n', '--workspace', 'w', '--session', 's'];
  const send = ['agents', 'send', ...target, '--request-id', 'm', '--stdin'];
  await cli({ argv: send, stdin: 'a\nb' }, signal);
  expect(invoke).toHaveBeenLastCalledWith(
    expect.objectContaining({
      action: 'session',
      command: {
        action: 'network',
        command: {
          operation: 'send',
          input: expect.objectContaining({ deliveryIntent: 'REPLACE_CURRENT' })
        }
      }
    }),
    signal
  );
  await cli({ argv: [...send, '--queue'], stdin: 'a\nb' }, signal);
  expect(invoke).toHaveBeenCalledWith(
    {
      action: 'session',
      nodeId: 'n',
      workspaceId: 'w',
      command: {
        action: 'network',
        command: {
          operation: 'send',
          input: { agentId: 's', clientMessageId: 'm', content: 'a\nb', deliveryIntent: 'QUEUE' }
        }
      }
    },
    signal
  );
  await cli({ argv: [...send, '--steer'], stdin: 'update' }, signal);
  expect(invoke).toHaveBeenLastCalledWith(
    expect.objectContaining({
      action: 'session',
      command: {
        action: 'network',
        command: {
          operation: 'send',
          input: expect.objectContaining({ deliveryIntent: 'REPLACE_CURRENT' })
        }
      }
    }),
    signal
  );
  await cli({ argv: ['agents', 'goal', 'set', ...target, '--stdin'], stdin: 'task' }, signal);
  expect(invoke).toHaveBeenLastCalledWith(
    expect.objectContaining({
      action: 'session',
      command: { action: 'goal.set', sessionId: 's', content: 'task' }
    }),
    signal
  );
  for (const argv of [
    [...send, '--queue', '--steer'],
    [...send, '--steer', '--wake'],
    ['agents', 'send', ...target, '--input', 'm', '--stdin'],
    ['agents', 'goal', 'clear', ...target, '--stdin'],
    ['nodes']
  ])
    await expect(cli({ argv, stdin: 'task' }, signal)).rejects.toThrow();
  expect(invoke).toHaveBeenCalledTimes(4);
});
