import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs } from '../../src/command-args.mjs';
import { prepareAgentNetworkRequest } from '../../src/session-prepare.mjs';
import { runSessionCommand } from '../../src/sessions.mjs';
async function wire(argv, currentWorkspace) {
  let payload;
  const client = {
    sessionCommand: async (body) => {
      payload = body;
      return {};
    }
  };
  await runSessionCommand({
    client,
    args: parseArgs(argv, undefined, { currentWorkspace }),
    env: { MAR_CTL_SESSION_ID: 'private' }
  });
  return payload;
}
for (const argv of [
  ['schedule', 'list'],
  ['schedule', 'get', '--task', 't'],
  ['schedule', 'runs', '--task', 't', '--page', '3'],
  ['schedule', 'update', '--task', 't', '--expected-revision', '1', '--name', 'T'],
  ['show', 'S'],
  ['prompt', 'set', 'S', '-m', 'hint'],
  ['rename', 'S', '--title', 'new'],
  ['config', 'S', '--model-id', 'm'],
  ['graph', 'S'],
  ['stop', 'S'],
  ['wait', 'S', '--timeout', '0ms'],
  ['goal', 'get', 'S'],
  ['history', 'S', '--input', 'request'],
  ['view', 'S', '--questions'],
  ['send', 'S', '--queue', '--wake', '--client-message-id', 'msg', '-m', 'test']
]) {
  test('both entrypoints agree on ' + argv.join(' '), async () => {
    const cmd = ['agents', ...argv, ...target];
    const hosted = await wire(cmd, false);
    assert.deepEqual(hosted, await wire(cmd, true));
    assert.ok(hosted);
    assert.ok(!JSON.stringify(hosted).includes('private'));
  });
}
import { isSessionWrite, sessionExitCode } from '../../src/sessions.mjs';

test('lost relay replies are uncertain for writes even without a client message ID', () => {
  for (const action of ['stop', 'goal.set', 'goal.clear', 'approval.decide', 'question.answer'])
    assert.equal(isSessionWrite(action), true, action);
  for (const action of ['view', 'goal.get', 'approval.show', 'questions', 'history'])
    assert.equal(isSessionWrite(action), false, action);
});
test('session exit status preserves structured relay failures without an HTTP status', () => {
  for (const [code, expected] of [
    ['MESSAGE_INPUT_NOT_CONFIRMED', 6],
    ['APPROVAL_DECISION_OUTCOME_UNKNOWN', 6],
    ['REMOTE_OPERATION_OUTCOME_UNKNOWN', 6],
    ['SCHEDULE_OUTCOME_UNKNOWN', 6],
    ['PERSONAL_AGENT_AUTH_TIMEOUT', 5],
    ['NODE_REQUEST_TIMEOUT', 5],
    ['WORKSPACE_ACCESS_DENIED', 3],
    ['RESOURCE_ACCESS_DENIED', 3],
    ['NODE_ACCESS_DENIED', 3],
    ['MAR_AGENT_TOOL_INPUT_INVALID', 2],
    ['USER_INPUT_INVALID', 2],
    ['RUN_STATE_CONFLICT', 1]
  ])
    assert.equal(sessionExitCode({ code }), expected, code);
});
const target = ['--node', 'N', '--workspace', 'W'];
test('both parsers distinguish output flags from literal input on a usage failure', () => {
  for (const currentWorkspace of [true, false]) {
    const invalid = (...tail) =>
      parseArgs(['agents', 'send', 'S', '--node', 'N', ...tail], undefined, { currentWorkspace });
    assert.throws(() => invalid('-m', '--json'), { json: false });
    assert.throws(() => invalid('--message', '--json', '--json'), { json: true });
    assert.throws(() => invalid('--json', '-m', '--json'), { json: true });
  }
});
test('watch commands require exact references before contacting the relay', () => {
  const parse = (args) => parseArgs(args, undefined, { currentWorkspace: false });
  const watch = ['subscribe', ...target, '--session', 'S', '--turn', 'T'];
  assert.deepEqual(parse(watch), {
    action: 'subscribe',
    nodeId: 'N',
    workspaceId: 'W',
    sessionId: 'S',
    turnId: 'T'
  });
  for (let i = 1; i < watch.length; i += 2) {
    assert.throws(() => parse(watch.toSpliced(i, 2)), {
      code: 'MARCTL_SESSION_INPUT_INVALID',
      message: /--turn/
    });
  }
  assert.throws(() => parse(['unsubscribe']), /--subscription/);
});
for (const flags of [[], ['--steer'], ['--queue']]) {
  test('explicit send has one delivery contract: ' + (flags[0] ?? 'default'), async () => {
    const argv = [
      'agents',
      'send',
      'S',
      ...target,
      ...flags,
      '-m',
      '--help',
      '--client-message-id',
      'I'
    ];
    const args = parseArgs(argv);
    const {
      command: { input }
    } = await prepareAgentNetworkRequest({ args, sessionId: args.sessionId });
    const command = await wire(argv, false);
    const { agentId, ...message } = input;
    assert.equal(message.deliveryIntent, flags[0] === '--queue' ? 'QUEUE' : 'REPLACE_CURRENT');
    assert.deepEqual(command, {
      action: 'network',
      workspaceTarget: args.target,
      command: { operation: 'send', input: { agentId, ...message } }
    });
  });
}
test('same explicit start settings; missing targets never fall back', async () => {
  const argv = [
    'agents',
    'start',
    ...target,
    '--runner',
    'codex',
    '--model-id',
    'selected',
    '--title',
    'Review',
    '--effort',
    'high',
    '--request-id',
    'I',
    '-m',
    'test'
  ];
  const args = parseArgs(argv);
  const {
    command: { input }
  } = await prepareAgentNetworkRequest({ args });
  assert.deepEqual(await wire(argv, false), {
    action: 'network',
    workspaceTarget: args.target,
    command: { operation: 'start', input }
  });
  for (const currentWorkspace of [true, false])
    for (const missing of [target.slice(0, 2), target.slice(2)]) {
      assert.throws(
        () => parseArgs(['agents', 'list', ...missing], undefined, { currentWorkspace }),
        { code: 'MARCTL_SESSION_INPUT_INVALID' }
      );
    }
});

test('reports missing watch selectors as JSON input errors on both transports', async () => {
  const { main } = await import('../../src/cli.mjs');
  const argv = ['subscribe', '--json'];
  for (const currentWorkspace of [true, false])
    assert.throws(() => parseArgs(argv, undefined, { currentWorkspace }), {
      code: 'MARCTL_SESSION_INPUT_INVALID',
      json: true
    });
  let output = '';
  assert.equal(
    await main(argv, {
      stdout: {
        write: (chunk) => {
          output += chunk;
        }
      },
      stderr: { write: assert.fail }
    }),
    2
  );
  assert.equal(JSON.parse(output).error.code, 'MARCTL_SESSION_INPUT_INVALID');
});

test('action help distinguishes the local shortcut from an explicit destination', async () => {
  const { main } = await import('../../src/cli.mjs');
  for (const action of ['list', 'send', 'start', 'wait', 'search', 'schedule']) {
    let text = '';
    assert.equal(
      await main(['agents', action, '--help'], {
        stdout: {
          write: (line) => {
            text += line;
          }
        }
      }),
      0
    );
    assert.match(text, /current Workspace/);
    assert.match(text, /--node/);
    if (action === 'send') assert.ok(text.includes('marctl agents send S -m'));
    const hosted = parseArgs(['agents', action, '--help'], undefined, {
      currentWorkspace: false
    }).help;
    assert.match(hosted, /--workspace/);
    assert.doesNotMatch(hosted, /current Workspace/);
    if (action === 'schedule') assert.match(hosted, /"kind":"daily"/);
  }
});

test('rejects disjoint directory filters and explains missing selectors before dispatch', () => {
  for (const currentWorkspace of [true, false]) {
    const parse = (...argv) => parseArgs(argv, undefined, { currentWorkspace });
    for (const args of [
      ['runs', 'list', '--failed', '--active'],
      ['notifications', 'list', '--id', 'x', '--unread'],
      ['runs', 'list', '--limit', '21']
    ])
      assert.throws(() => parse(...args), { code: 'MARCTL_SESSION_INPUT_INVALID' });
    assert.throws(() => parse('agents', 'start', ...target, '-m', 'task'), { details: /--runner/ });
    assert.throws(() => parse('agents', 'send', ...target, '-m', 'task'), { details: /--session/ });
    assert.throws(() => parse('agents', 'approval', 'show', 'S', ...target), {
      details: /approval show/
    });
    assert.throws(
      () => parse('agents', 'history', 'S', ...target, '--input', 'ID', '--limit', '2'),
      { details: /--input/ }
    );
  }
});

test('sandbox help never advertises a local parent or current session', () => {
  for (const argv of [
    ['agents'],
    ['agents', '--help'],
    ['agents', 'current', '--help'],
    ['help', 'agents', 'automation']
  ]) {
    const { help } = parseArgs(argv, undefined, { currentWorkspace: false });
    assert.match(help, /--node/);
    assert.doesNotMatch(help, /--parent|--current/);
  }
});

test('hosted writes retain the message ID on invalid relay responses without replay', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'marctl-'));
  const socket =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\marctl-${crypto.randomUUID()}`
      : join(dir, 'r.sock');
  const cases = [
    [
      JSON.stringify({ agentId: 'S', message: { status: 'unknown', code: 'AGENT_SEND_FAILED' } }),
      6,
      null
    ],
    [null, 6, 'MARCTL_OUTCOME_UNKNOWN'],
    ['bad response', 6, 'MARCTL_OUTCOME_UNKNOWN'],
    ['{}', 6, 'MARCTL_OUTCOME_UNKNOWN'],
    [
      JSON.stringify({ error: 'RESOURCE_ACCESS_DENIED', message: 'Denied' }),
      3,
      'RESOURCE_ACCESS_DENIED'
    ]
  ];
  let calls = 0;
  const server = createServer((req, res) => {
    req.resume();
    const [body, , code] = cases[calls++];
    if (body === null) res.destroy();
    else res.writeHead(code === null ? 200 : 400).end(body);
  });
  t.after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  server.listen(socket);
  await once(server, 'listening');
  for (const [, status, code] of cases) {
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL('../../src/sandbox.mjs', import.meta.url)),
        'agents',
        'send',
        'S',
        ...target,
        '--client-message-id',
        'known',
        '-m',
        'task',
        '--json'
      ],
      { env: { ...process.env, MARCTL_SOCKET: socket }, timeout: 10000 }
    );
    let output = '',
      diagnostic = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (diagnostic += chunk));
    const [exit] = await once(child, 'close');
    assert.equal(exit, status, diagnostic);
    assert.equal(diagnostic, '');
    if (code === null) {
      assert.deepEqual(JSON.parse(output), {
        agentId: 'S',
        message: { status: 'unknown', code: 'AGENT_SEND_FAILED' },
        clientMessageId: 'known'
      });
      continue;
    }
    const { error } = JSON.parse(output);
    assert.equal(error.code, code);
    assert.equal(error.clientMessageId, 'known');
    assert.equal(output.includes('bad response'), false);
  }
  assert.equal(calls, cases.length);
});

test('the same opaque input key survives dispatch, wake and exact history', async () => {
  for (const size of [128, 161, 512, 513]) {
    const id = 'k'.repeat(size);
    for (const current of [true, false])
      for (const args of [
        ['start', '--runner', 'codex', '--client-message-id', id, '-m', 'task'],
        ['start', '--runner', 'codex', '--wake', '--client-message-id', id, '-m', 'task'],
        ['send', 's', '--queue', '--request-id', id, '-m', 'task'],
        ['send', 's', '--queue', '--wake', '--client-message-id', id, '-m', 'task'],
        ['history', 's', '--input', id]
      ]) {
        const argv = ['agents', ...args, ...target];
        if (size > 512)
          assert.throws(() => parseArgs(argv, undefined, { currentWorkspace: current }), {
            code: 'MARCTL_SESSION_INPUT_INVALID'
          });
        else {
          const { command } = await wire(argv, current);
          assert.equal((command.input ?? command).clientMessageId, id);
        }
      }
  }
});

test('unknown network writes retain completed steps and exit uncertain without replay', async () => {
  const { main } = await import('../../src/cli.mjs');
  for (const [action, field, status, expected] of [
    ['send', 'message', 'unknown', 6],
    ['stop', 'cancel', 'unknown', 6],
    ['send', 'message', 'accepted', 0]
  ]) {
    const receipt = { agentId: 'S', goal: { status: 'cleared' }, [field]: { status } };
    let output = '',
      calls = 0;
    const exit = await main(
      [
        'agents',
        action,
        'S',
        ...target,
        ...(action === 'send' ? ['--client-message-id', 'known', '-m', 'task'] : []),
        '--json'
      ],
      {
        stdout: {
          write(text) {
            output += text;
          }
        },
        client: {
          sessionCommand: async () => {
            calls++;
            return receipt;
          }
        }
      }
    );
    assert.equal(exit, expected);
    assert.equal(calls, 1);
    assert.deepEqual(JSON.parse(output), {
      ...receipt,
      ...(action === 'send' ? { clientMessageId: 'known' } : {})
    });
  }
});

test('watch reasons use the same trimmed boundary for subscriptions and dispatch', () => {
  for (const argv of [
    ['subscribe', '--session', 'S', '--turn', 'T'],
    ['agents', 'start', '--runner', 'codex', '--wake', '-m', 'task'],
    ['agents', 'send', 'S', '--queue', '--wake', '-m', 'task']
  ]) {
    for (const currentWorkspace of [true, false]) {
      const parse = (reason) =>
        parseArgs([...argv, ...target, '--reason', reason], undefined, { currentWorkspace });
      const reason = 'x'.repeat(512);
      assert.equal(parse(' ' + reason + ' ').reason, reason);
      for (const invalid of ['  ', reason + 'x'])
        assert.throws(() => parse(invalid), { code: 'MARCTL_SESSION_INPUT_INVALID' });
    }
  }
});
