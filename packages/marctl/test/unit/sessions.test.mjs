import { watchEnvelope, env, triggers, scheduleCreate } from './support/sessions-fixture.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import test from 'node:test';
import { main, parseArgs } from '../../src/cli.mjs';
import { MarctlError } from '../../src/errors.mjs';
import { MarctlClient } from '../../src/client.mjs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('uses agents as the sole CLI command group', () => {
  assert.equal(parseArgs(['agents', 'current']).command, 'agents');
  assert.throws(() => parseArgs(['sessions', 'current']));
});
test('history search keeps explicit scope, continues heartbeats and cancels at the limit', async () => {
  const calls = [];
  const output = [];
  const hit = { sessionId: 'child', messageRef: 'opaque', snippet: { match: 'needle' } };
  const client = {
    async sessionCommand(body) {
      calls.push(body);
      if (body.action === 'history.window') return { anchor: { itemId: 'item' } };
      if (body.scan.cancel) return {};
      if (calls.length === 1)
        return { matches: [], partial: false, scan: { offset: 0, done: false } };
      return { matches: [hit], partial: false, scan: { offset: 1, done: false } };
    }
  };
  const invoke = (...args) =>
    main(['agents', ...args, '--json'], {
      env,
      client,
      stdout: { write: (text) => output.push(JSON.parse(text)) }
    });
  assert.equal(await invoke('search', 'needle', '--all', '--limit', '1'), 0);
  const { id } = calls[0].scan;
  assert.match(id, /^[a-f0-9]{32}$/u);
  assert.deepEqual(calls, [
    { action: 'search', query: 'needle', scan: { id } },
    { action: 'search', query: 'needle', scan: { id, offset: 0 } },
    { action: 'search', query: 'needle', scan: { id, cancel: true } }
  ]);
  assert.deepEqual(output[0], { matches: [hit], partial: true, truncated: true });
  assert.equal(await invoke('search', 'needle', '--session', 'child', '--limit', '1'), 0);
  assert.equal(calls[3].sessionId, 'child');
  assert.equal(await invoke('search', 'needle', '--limit', '1'), 0);
  assert.equal(calls[5].sessionId, 'source');
  assert.throws(() => parseArgs(['agents', 'search', 'needle', '--all', '--session', 'child']));
  for (const limit of ['0', '101', '1.5'])
    assert.throws(() => parseArgs(['agents', 'search', 'needle', '--limit', limit]));
  assert.equal(await invoke('history', 'child', '--message-ref', 'opaque'), 0);
  assert.deepEqual(calls.at(-1), {
    action: 'history.window',
    sessionId: 'child',
    messageRef: 'opaque'
  });
  assert.equal(await invoke('history', 'child', '--message-ref', 'opaque', '--query=--help'), 0);
  assert.deepEqual(calls.at(-1), {
    action: 'history.window',
    sessionId: 'child',
    messageRef: 'opaque',
    query: '--help'
  });
  const longestQuery = 'a'.repeat(256);
  assert.equal(parseArgs(['agents', 'search', longestQuery]).query, longestQuery);
  assert.equal(
    await invoke('history', 'child', '--message-ref', 'opaque', '--query', longestQuery),
    0
  );
  assert.equal(calls.at(-1).query, longestQuery);
  assert.throws(() => parseArgs(['agents', 'history', 'child', '--query', 'needle']));
  for (const query of [' ', 'a\nb', 'a'.repeat(257)])
    assert.throws(() =>
      parseArgs(['agents', 'history', 'child', '--message-ref', 'ref', '--query', query])
    );
  assert.throws(() => parseArgs(['agents', 'history', 'child', '--item-id', 'item']));
  assert.throws(() =>
    parseArgs(['agents', 'history', 'child', '--message-ref', 'ref', '--limit', '1'])
  );
});
test('search without a current Session requires an explicit scope and does not scan', async () => {
  const output = [];
  const { MAR_CTL_SESSION_ID: _session, ...terminalEnv } = env;
  assert.equal(
    await main(['agents', 'search', 'needle', '--json'], {
      env: terminalEnv,
      stdout: { write: (line) => output.push(JSON.parse(line)) },
      client: { sessionCommand: () => assert.fail('Must not search the Workspace implicitly') }
    }),
    1
  );
  assert.equal(output[0].error.code, 'MARCTL_SESSION_CONTEXT_REQUIRED');
  assert.match(output[0].error.message, /--all/u);
});
test('history search follows the standard end-of-options rule', () => {
  for (const query of ['--all', '--help', '-h', '--']) {
    const args = parseArgs(['agents', 'search', '--session', 'child', '--json', '--', query]);
    assert.equal(args.query, query);
    assert.equal(args.sessionId, 'child');
    assert.equal(args.all, undefined);
    assert.equal(args.json, true);
  }
  assert.equal(parseArgs(['agents', 'search', '--', '--json']).json, undefined);
  assert.equal(parseArgs(['agents', 'search', '--help']).help, true);
  assert.equal(parseArgs(['agents', 'search', '-h']).help, true);
  assert.throws(() => parseArgs(['agents', 'search', '--all']));
  assert.throws(() => parseArgs(['agents', 'search', '--']));
  assert.throws(() => parseArgs(['agents', 'search', '--', '--help', '--all']));
  assert.throws(() => parseArgs(['agents', 'search', '--all', 'needle', '--all']));
  assert.throws(() => parseArgs(['agents', 'search', 'needle', '--unknown']));
});
test('history search parse errors only emit JSON when requested before the terminator', async () => {
  const stdout = [];
  const stderr = [];
  const invoke = (...argv) =>
    main(['agents', 'search', ...argv], {
      env,
      client: { sessionCommand: () => assert.fail('Invalid arguments must not scan') },
      stdout: { write: (line) => stdout.push(line) },
      stderr: { write: (line) => stderr.push(line) }
    });
  assert.equal(await invoke('--', '--json', 'extra'), 2);
  assert.equal(stdout.length, 0);
  assert.match(stderr.join(''), /MARCTL_SESSION_INPUT_INVALID/u);
  assert.equal(await invoke('--session', '--', '--json'), 2);
  assert.equal(await invoke('--session=--json', '--unknown'), 2);
  assert.equal(stdout.length, 0);
  assert.equal(await invoke('--json', '--unknown'), 2);
  assert.equal(await invoke('--limit', '--json', 'needle'), 2);
  assert.deepEqual(
    stdout.map((line) => JSON.parse(line).error.code),
    ['MARCTL_SESSION_INPUT_INVALID', 'MARCTL_SESSION_INPUT_INVALID']
  );
});
test('SIGINT cancels an in-flight history search using a fresh request and exits 130', async () => {
  const calls = [];
  const output = [];
  const client = {
    async sessionCommand(body, { signal } = {}) {
      calls.push({ body, signal });
      if (body.scan.cancel) return {};
      queueMicrotask(() => process.emit('SIGINT'));
      return new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      );
    }
  };
  assert.equal(
    await main(['agents', 'search', 'needle', '--json'], {
      env,
      client,
      stdout: { write: (line) => output.push(JSON.parse(line)) }
    }),
    130
  );
  assert.equal(calls[0].signal.aborted, true);
  assert.deepEqual(calls[1], {
    body: { ...calls[0].body, scan: { id: calls[0].body.scan.id, cancel: true } },
    signal: undefined
  });
  assert.equal(output[0].error.code, 'MARCTL_SEARCH_CANCELLED');
});
test('SIGINT during history search cleanup takes precedence over a successful result', async () => {
  const output = [];
  const client = {
    async sessionCommand(body) {
      if (body.scan.cancel) {
        process.emit('SIGINT');
        return {};
      }
      return { matches: [{}], partial: false, scan: { offset: 1, done: false } };
    }
  };
  assert.equal(
    await main(['agents', 'search', 'needle', '--limit', '1', '--json'], {
      env,
      client,
      stdout: { write: (line) => output.push(JSON.parse(line)) }
    }),
    130
  );
  assert.equal(output[0].error.code, 'MARCTL_SEARCH_CANCELLED');
});
test('maps six Agent operations to the common Node command without inventing a source', async () => {
  const calls = [];
  const invoke = (args) =>
    main(['agents', ...args, '--json'], {
      env,
      stdout: { write() {} },
      client: {
        sessionCommand: async (body) => {
          calls.push(body);
          return { ok: true };
        }
      }
    });
  assert.equal(
    await invoke(['start', '-m', 'work', '--goal', 'finish', '--model-id', 'selected-id']),
    0
  );
  assert.equal(await invoke(['send', 'child', '--clear-goal']), 0);
  assert.equal(
    await invoke([
      'wait',
      '--agent',
      'child',
      '--agent',
      'other',
      '--mode',
      'all',
      '--wait-for',
      'message',
      '--timeout',
      '0ms'
    ]),
    0
  );
  assert.equal(await invoke(['stop', 'child']), 0);
  assert.equal(await invoke(['list', '--scope', 'active', '--query', 'Task', '--limit', '10']), 0);
  assert.equal(await invoke(['view', 'child']), 0);
  assert.deepEqual(
    calls.map((call) => call.command.operation),
    ['start', 'send', 'wait', 'stop', 'list', 'view']
  );
  assert.deepEqual(calls[0].command.input.goal, { objective: 'finish' });
  assert.equal(calls[0].command.input.modelId, 'selected-id');
  assert.equal(Object.hasOwn(calls[0].command.input, 'model'), false);
  assert.equal(calls[0].command.input.runner, undefined);
  assert.equal(calls[0].command.input.parentSessionId, undefined);
  assert.deepEqual(calls[1].command.input.goal, { clear: true });
  assert.equal(calls[1].command.input.content, undefined);
  assert.equal(Object.hasOwn(calls[1].command.input, 'deliveryIntent'), false);
  assert.deepEqual(calls[2].command.input.agentIds, ['child', 'other']);
  assert.equal(calls[2].command.input.waitMs, 0);
  assert.deepEqual(calls[3].command.input, { agentId: 'child' });
  assert.deepEqual(calls[4].command.input, { scope: 'active', query: 'Task', limit: 10 });
  assert.deepEqual(calls[5].command.input, { agentId: 'child' });
});
test('state view rejects history options locally while dedicated history retains pagination', async () => {
  let calls = 0;
  for (const options of [['--history'], ['--limit', '5'], ['--cursor', 'older']]) {
    assert.equal(
      await main(['agents', 'view', 'child', ...options, '--json'], {
        env,
        stdout: { write() {} },
        stderr: { write() {} },
        client: {
          sessionCommand: async () => {
            calls++;
          }
        }
      }),
      2
    );
  }
  assert.equal(calls, 0);
  assert.deepEqual(parseArgs(['agents', 'history', 'child', '--cursor', 'older', '--limit', '5']), {
    command: 'agents',
    action: 'history',
    sessionId: 'child',
    cursor: 'older',
    limit: 5
  });
  const requests = [];
  assert.equal(
    await main(['agents', 'history', 'child', '--cursor', 'older', '--limit', '5', '--json'], {
      env,
      stdout: { write() {} },
      client: {
        sessionCommand: async (body) => {
          requests.push(body);
          return { segments: [], nextCursor: 'next' };
        }
      }
    }),
    0
  );
  assert.deepEqual(requests, [
    { action: 'history', sessionId: 'child', cursor: 'older', limit: 5 }
  ]);
});
test('forwards a positional wait target as an array and preserves the requested duration', async () => {
  for (const [timeout, waitMs, transportTimeout] of [
    [undefined, undefined, 40000],
    ['0ms', 0, 10000],
    ['1ms', 1, 20000],
    ['10s', 10000, 20000],
    ['5m', 300000, 310000]
  ]) {
    let request;
    let options;
    const exit = await main(
      [
        'agents',
        'wait',
        'child',
        '--mode',
        'all',
        ...(timeout ? ['--timeout', timeout] : []),
        '--json'
      ],
      {
        env,
        stdout: { write() {} },
        client: {
          sessionCommand: async (body, supplied) => {
            request = body;
            options = supplied;
            return { waitOutcome: 'snapshot' };
          }
        }
      }
    );
    assert.equal(exit, 0);
    assert.deepEqual(request.command, {
      operation: 'wait',
      input: { agentIds: ['child'], mode: 'all', ...(waitMs === undefined ? {} : { waitMs }) }
    });
    assert.equal(options.timeoutMs, transportTimeout);
  }
});
test('leaves an untargeted wait to Node direct-child selection', async () => {
  const calls = [];
  assert.equal(
    await main(['agents', 'wait', '--timeout', '0ms', '--json'], {
      env,
      stdout: { write() {} },
      client: {
        sessionCommand: async (body) => {
          calls.push(body);
          return { agents: [], waitOutcome: 'snapshot' };
        }
      }
    }),
    0
  );
  assert.deepEqual(calls, [
    { action: 'network', command: { operation: 'wait', input: { waitMs: 0 } } }
  ]);
});
test('send maps an approval ID and decision without a Run ID', async () => {
  const calls = [];
  const client = {
    sessionCommand: async (body) => {
      calls.push(body);
      return { accepted: true };
    }
  };
  assert.equal(
    await main(
      ['agents', 'send', 'child', '--approval', 'approval-1', '--decision', 'approve', '--json'],
      { env, stdout: { write() {} }, client }
    ),
    0
  );
  assert.deepEqual(calls[0].command.input.approval, {
    approvalId: 'approval-1',
    decision: 'approve'
  });
  assert.equal(calls[0].command.input.runId, undefined);
  assert.equal(Object.hasOwn(calls[0].command.input, 'deliveryIntent'), false);
  assert.throws(() => parseArgs(['agents', 'send', 'child', '--approval', 'approval-1']));
  assert.throws(() => parseArgs(['agents', 'send', 'child', '--decision', 'approve']));
  assert.throws(() =>
    parseArgs(['agents', 'send', 'child', '--approval', 'approval-1', '--decision', 'maybe'])
  );
});
test('renames sessions, manages prompts, and decides approvals', async () => {
  const calls = [];
  const invoke = (args) =>
    main(['agents', ...args, '--json'], {
      env,
      stdout: { write() {} },
      client: {
        sessionCommand: async (body) => {
          calls.push(body);
          return { accepted: true };
        }
      }
    });
  assert.equal(await invoke(['rename', 'other', '--title', '  fixer#42 New title  ']), 0);
  assert.equal(await invoke(['prompt', 'get']), 0);
  assert.equal(await invoke(['prompt', 'set', '-m', '  Agent role  ']), 0);
  assert.equal(await invoke(['prompt', 'clear']), 0);
  assert.equal(
    await invoke([
      'approval',
      'decide',
      'other',
      '--run',
      'run-1',
      '--approval',
      'approval-1',
      '--decision',
      'approve'
    ]),
    0
  );
  assert.equal(
    await invoke([
      'approval',
      'decide',
      'other',
      '--run',
      'run-2',
      '--approval',
      'approval-2',
      '--decision',
      'reject'
    ]),
    0
  );
  assert.deepEqual(calls, [
    { action: 'rename', sessionId: 'other', title: 'fixer#42 New title' },
    { action: 'prompt.get', sessionId: 'source' },
    { action: 'prompt.set', sessionId: 'source', content: '  Agent role  ' },
    { action: 'prompt.clear', sessionId: 'source' },
    {
      action: 'approval.decide',
      sessionId: 'other',
      runId: 'run-1',
      approvalId: 'approval-1',
      decision: 'APPROVED'
    },
    {
      action: 'approval.decide',
      sessionId: 'other',
      runId: 'run-2',
      approvalId: 'approval-2',
      decision: 'REJECTED'
    }
  ]);
  for (const args of [
    ['rename', 'other'],
    ['rename', 'other', '--title', '   ']
  ])
    assert.throws(() => parseArgs(['agents', ...args]));
});
test('addresses schedules by task ID and creates a separate task for each supported target', async () => {
  const root = await mkdtemp(join(tmpdir(), 'marctl-schedule-'));
  const triggersFile = join(root, 'triggers.json');
  const calls = [];
  const invoke = (args, sessionId = 'source') =>
    main(['agents', ...args, '--json'], {
      env: { ...env, MAR_CTL_SESSION_ID: sessionId },
      stdin: [JSON.stringify(triggers)],
      stdout: { write() {} },
      client: {
        sessionCommand: async (body) => {
          calls.push(body);
          return {};
        }
      }
    });
  try {
    await writeFile(triggersFile, JSON.stringify(triggers));
    assert.equal(await invoke(['schedule', 'list', '--limit', '2', '--cursor', 'cursor'], ''), 0);
    assert.equal(await invoke(['schedule', 'list', '--session', 'other']), 0);
    assert.equal(await invoke(['schedule', 'get', '--task', 'task-b'], ''), 0);
    assert.equal(await invoke(['schedule', 'runs', '--task', 'task-b', '--page', '2'], ''), 0);
    assert.equal(await invoke(scheduleCreate), 0);
    assert.equal(await invoke([...scheduleCreate, '--session', 'other'], ''), 0);
    assert.equal(
      await invoke(
        [...scheduleCreate, '--new-session', '--runner', 'codex', '--default-model'],
        ''
      ),
      0
    );
    assert.equal(
      await invoke([
        ...scheduleCreate,
        '--new-session',
        '--runner',
        'mar-agent',
        '--model-id',
        'model',
        '--effort',
        'high'
      ]),
      0
    );
    assert.equal(
      await invoke(
        [
          'schedule',
          'update',
          '--task',
          'task-b',
          '--expected-revision',
          '3',
          '--name',
          'Review',
          '--triggers-file',
          triggersFile,
          '-m',
          'Check tests'
        ],
        ''
      ),
      0
    );
    const create = { action: 'schedule.create', name: 'Build', objective: 'Check build', triggers };
    assert.deepEqual(calls, [
      { action: 'schedule.list', limit: 2, cursor: 'cursor' },
      { action: 'schedule.list', sessionId: 'other' },
      { action: 'schedule.get', taskId: 'task-b' },
      { action: 'schedule.runs', taskId: 'task-b', occurrencePage: 2 },
      { ...create, target: { kind: 'existing', sessionId: 'source' } },
      { ...create, target: { kind: 'existing', sessionId: 'other' } },
      { ...create, target: { kind: 'newSession', runner: 'codex', model: { kind: 'default' } } },
      {
        ...create,
        target: {
          kind: 'newSession',
          runner: 'mar-agent',
          model: { kind: 'fixed', modelId: 'model' },
          effort: 'high'
        }
      },
      {
        action: 'schedule.update',
        taskId: 'task-b',
        expectedRevision: 3,
        patch: { name: 'Review', objective: 'Check tests', triggers }
      }
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test('lists current Session tasks in one request without widening the scope when context is absent', async () => {
  const calls = [];
  let output = '';
  const invoke = (options, sessionId = 'source') =>
    main(['agents', 'schedule', 'list', ...options, '--json'], {
      env: { ...env, MAR_CTL_SESSION_ID: sessionId },
      stdout: { write: (value) => (output = value) },
      client: {
        sessionCommand: async (body) => {
          calls.push(body);
          return { tasks: [], nextCursor: null };
        }
      }
    });
  assert.equal(await invoke(['--current', '--cursor', 'cursor', '--limit', '2']), 0);
  assert.deepEqual(JSON.parse(output), { tasks: [], nextCursor: null });
  assert.equal(await invoke([], 'source'), 0);
  assert.equal(await invoke(['--current'], ''), 1);
  assert.equal(JSON.parse(output).error.code, 'MARCTL_SESSION_CONTEXT_REQUIRED');
  assert.deepEqual(calls, [
    { action: 'schedule.list', sessionId: 'source', cursor: 'cursor', limit: 2 },
    { action: 'schedule.list' }
  ]);
});
test('rejects legacy syntax, invalid task options and competing stdin inputs before reading', async () => {
  for (const args of [
    ['schedule', 'get'],
    ['schedule', 'get', 'other'],
    ['schedule', 'get', '--task', 'task', '--node', 'foreign'],
    ['schedule', 'list', '--current', '--session', 'other'],
    ['schedule', 'list', '--session', 'other', '--current'],
    ['schedule', 'list', '--current', '--current'],
    ['schedule', 'list', '--current', 'other'],
    [...scheduleCreate, '--current'],
    ['schedule', 'runs', '--task', 'task', '--page', '0'],
    ['schedule', 'create', '--name', 'Build', '--cron', '0 9 * * *', '-m', 'Check'],
    ['schedule', 'create', '--name', 'Build', '--groups-file', '-', '-m', 'Check'],
    ['schedule', 'create', '--name', 'Build', '--triggers-file', '-', '--message-file', '-'],
    [...scheduleCreate, '--new-session', '--runner', 'codex'],
    [
      ...scheduleCreate,
      '--new-session',
      '--runner',
      'codex',
      '--default-model',
      '--model-id',
      'model'
    ],
    [
      ...scheduleCreate,
      '--session',
      'other',
      '--new-session',
      '--runner',
      'codex',
      '--default-model'
    ],
    [...scheduleCreate, '--new-session', '--runner', 'invalid', '--default-model'],
    ...['1.5', '9007199254740992'].map((value) => [
      'schedule',
      'update',
      '--task',
      'other',
      '--expected-revision',
      value,
      '-m',
      'Check'
    ]),
    ['schedule', 'update', '--task', 'other', '-m', 'Check'],
    ['schedule', 'update', '--task', 'other', '--expected-revision', '1'],
    ['schedule', 'update', '--task', 'other', '--expected-revision', '1', '--enabled', 'false']
  ])
    assert.throws(() => parseArgs(['agents', ...args]));

  let read = false;
  let output = '';
  const code = await main(['agents', ...scheduleCreate, '--json'], {
    env: { ...env, MAR_CTL_SESSION_ID: '' },
    stdin: (async function* () {
      read = true;
      yield JSON.stringify(triggers);
    })(),
    stdout: { write: (value) => (output += value) },
    client: { sessionCommand: async () => assert.fail('must not call Server') }
  });
  assert.notEqual(code, 0);
  assert.equal(JSON.parse(output).error.code, 'MARCTL_SESSION_CONTEXT_REQUIRED');
  assert.equal(read, false);
});
test('defaults only state and configuration commands to the current Session before reading input', async () => {
  for (const args of [
    ['show'],
    ['history'],
    ['graph'],
    ['config', '--effort', 'high'],
    ['rename', '--title', 'Renamed']
  ]) {
    const calls = [];
    const options = {
      env,
      stdout: { write() {} },
      stderr: { write() {} },
      client: {
        sessionCommand: async (body) => {
          calls.push(body);
          return {};
        }
      }
    };
    assert.equal(await main(['agents', ...args, '--json'], options), 0);
    assert.equal(calls[0].sessionId, 'source');
    const explicit = [...args];
    explicit.splice(1, 0, 'target');
    assert.equal(await main(['agents', ...explicit, '--json'], options), 0);
    assert.equal(calls[1].sessionId, 'target');
    let errorOutput = '';
    assert.notEqual(
      await main(['agents', ...args, '--json'], {
        ...options,
        env: { ...env, MAR_CTL_SESSION_ID: '' },
        stdout: {
          write: (value) => {
            errorOutput += value;
          }
        },
        stderr: {
          write: (value) => {
            errorOutput += value;
          }
        }
      }),
      0
    );
    assert.match(errorOutput, /MARCTL_SESSION_CONTEXT_REQUIRED/u);
    assert.equal(calls.length, 2);
  }
  for (const args of [
    ['send', '--steer', '-m', 'Urgent'],
    ['send', '--queue', '-m', 'Later'],
    ['goal', 'get'],
    ['goal', 'set', '-m', 'Finish'],
    ['goal', 'clear'],
    ['stop', '--run', 'r'],
    ['stop', 'child', '--execution', 'old'],
    ['wait', '--run', 'r', '--timeout', '1s']
  ])
    assert.throws(() => parseArgs(['agents', ...args]));
});
test('schedule text uses bounded UTF-8 stdin and new writes never retry uncertain outcomes', async () => {
  for (const [text, valid] of [
    [Buffer.from('x'.repeat(20000)), true],
    [Buffer.from('x'.repeat(20001)), false],
    [Buffer.from([0xff]), false]
  ]) {
    let calls = 0;
    const code = await main(
      [
        'agents',
        'schedule',
        'update',
        '--task',
        'task',
        '--expected-revision',
        '1',
        '--message-file',
        '-',
        '--json'
      ],
      {
        env,
        stdin: (async function* () {
          yield text;
        })(),
        stdout: { write() {} },
        client: {
          sessionCommand: async () => {
            calls++;
            return {};
          }
        }
      }
    );
    assert.equal(code === 0, valid);
    assert.equal(calls, valid ? 1 : 0);
  }
  for (const input of [
    '{',
    'null',
    '{}',
    '[]',
    `${' '.repeat(64_001)}${JSON.stringify(triggers)}`,
    Buffer.from([0xff])
  ]) {
    let output = '';
    assert.equal(
      await main(['agents', ...scheduleCreate, '--json'], {
        env,
        stdin: [input],
        stdout: { write: (value) => (output += value) },
        client: { sessionCommand: async () => assert.fail('must not call Server') }
      }),
      2
    );
    assert.equal(JSON.parse(output).error.code, 'MARCTL_SESSION_INPUT_INVALID');
  }
  for (const args of [
    ['rename', '--title', 'Updated'],
    scheduleCreate,
    ['schedule', 'update', '--task', 'task', '--expected-revision', '1', '--triggers-file', '-']
  ]) {
    let output = '';
    let calls = 0;
    const client = new MarctlClient({
      serverUrl: 'https://server.test',
      key: 'fixture-token',
      fetchImpl: async () => {
        calls++;
        return {
          ok: true,
          json: async () => {
            throw new SyntaxError('Unreadable response');
          }
        };
      }
    });
    assert.equal(
      await main(['agents', ...args, '--json'], {
        env,
        stdin: [JSON.stringify(triggers)],
        client,
        stdout: {
          write: (value) => {
            output += value;
          }
        }
      }),
      6
    );
    assert.equal(calls, 1);
    assert.equal(JSON.parse(output).error.code, 'MARCTL_OUTCOME_UNKNOWN');
  }
});
test('prompt set reports invalid UTF-8 input and rejects missing context before reading stdin', async () => {
  const root = await mkdtemp(join(tmpdir(), 'marctl-prompt-'));
  const invalidUtf8 = join(root, 'invalid.txt');
  const validUtf8 = join(root, 'valid.txt');
  await writeFile(invalidUtf8, Buffer.from([0xff]));
  await writeFile(validUtf8, 'instructions 日本語');
  try {
    for (const args of [
      ['prompt', 'set', 's', '-m', ' \n\t'],
      ['prompt', 'set', 's', '-m', 'x'.repeat(20_001)],
      ['prompt', 'set', 's', '--message-file', invalidUtf8]
    ]) {
      let output = '';
      let calls = 0;
      assert.equal(
        await main(['agents', ...args, '--json'], {
          env,
          stdout: { write: (value) => (output += value) },
          client: { sessionCommand: async () => (calls++, {}) }
        }),
        2
      );
      const error = JSON.parse(output).error;
      assert.equal(error.code, 'MARCTL_SESSION_INPUT_INVALID');
      assert.match(error.details, /at most 20000 characters/u);
      assert.equal(calls, 0);
    }

    const submitted = [];
    const client = { sessionCommand: async (body) => (submitted.push(body), {}) };
    assert.equal(
      await main(['agents', 'prompt', 'set', 's', '--message-file', validUtf8, '--json'], {
        env,
        stdout: { write() {} },
        client
      }),
      0
    );
    assert.equal(
      await main(['agents', 'prompt', 'set', 's', '--message-file', '-', '--json'], {
        env,
        stdin: (async function* () {
          yield Buffer.from('stdin instructions');
        })(),
        stdout: { write() {} },
        client
      }),
      0
    );
    assert.deepEqual(
      submitted.map(({ action, sessionId, content }) => ({ action, sessionId, content })),
      [
        { action: 'prompt.set', sessionId: 's', content: 'instructions 日本語' },
        { action: 'prompt.set', sessionId: 's', content: 'stdin instructions' }
      ]
    );

    let consumed = false;
    let output = '';
    let calls = 0;
    assert.equal(
      await main(['agents', 'prompt', 'set', '--message-file', '-', '--json'], {
        env: { ...env, MAR_CTL_SESSION_ID: '' },
        stdin: (async function* () {
          consumed = true;
          yield Buffer.from('private prompt');
        })(),
        stdout: { write: (value) => (output += value) },
        client: { sessionCommand: async () => (calls++, {}) }
      }),
      1
    );
    assert.equal(JSON.parse(output).error.code, 'MARCTL_SESSION_CONTEXT_REQUIRED');
    assert.equal(consumed, false);
    assert.equal(calls, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test('send uses the same Node intent for default and explicit steer, and queues only explicitly', async () => {
  for (const [flags, intent] of [
    [[], 'REPLACE_CURRENT'],
    [['--steer'], 'REPLACE_CURRENT'],
    [['--queue'], 'QUEUE']
  ]) {
    const calls = [];
    assert.equal(
      await main(
        [
          'agents',
          'send',
          'target',
          '-m',
          'notice',
          '--client-message-id',
          'input',
          ...flags,
          '--json'
        ],
        {
          env,
          stdout: { write() {} },
          client: {
            sessionCommand: async (body) => {
              calls.push(body);
              return { accepted: true };
            }
          }
        }
      ),
      0
    );
    assert.deepEqual(calls, [
      {
        action: 'network',
        command: {
          operation: 'send',
          input: {
            agentId: 'target',
            content: 'notice',
            clientMessageId: 'input',
            deliveryIntent: intent
          }
        }
      }
    ]);
  }
  for (const args of [
    ['send', 'target', '-m', 'task', '--steer', '--queue'],
    ['send', 'target', '-m', 'task', '--queue', '--steer'],
    ['send', 'target', '-m', 'task', '--steer', '--steer'],
    ['send', 'target', '-m', 'task', '--steer', 'true'],
    ['send', 'target', '-m', 'task', '--queue', '--queue'],
    ['send', 'target', '-m', 'task', '--queue', 'true'],
    ['send', 'target', '-m', 'task', '--delivery', 'queue'],
    ['send', 'target', '-m', 'task', '--replace'],
    ['send', 'target', '-m', 'task', '--forced'],
    ['send', 'target', '-m', 'task', '--queue', '--forced'],
    ['start', '--runner', 'codex', '-m', 'task', '--queue'],
    ['start', '--runner', 'codex', '-m', 'task', '--steer'],
    ['start', '--runner', 'codex', '-m', 'task', '--forced']
  ])
    assert.throws(() => parseArgs(['agents', ...args]));
});
test('rejects conflicting, repeated, or retired send modes locally before reading input or authorization', async () => {
  for (const locale of ['en_US.UTF-8', 'zh_CN.UTF-8']) {
    for (const [flags, expectsDeliveryError] of [
      [['--steer', '--queue'], true],
      [['--queue', '--steer'], true],
      [['--steer', '--steer'], false],
      [['--queue', '--queue'], false],
      [['--forced'], false],
      [['--queue', '--forced'], false]
    ]) {
      let output = '';
      const code = await main(
        ['agents', 'send', 'target', '--message-file', '-', ...flags, '--json'],
        {
          env: new Proxy(
            { LANG: locale },
            {
              get(target, key) {
                assert.ok(
                  !String(key).startsWith('MAR_CTL_'),
                  'Invalid delivery must not read credentials'
                );
                return target[key];
              }
            }
          ),
          stdin: {
            [Symbol.asyncIterator]() {
              assert.fail('Invalid delivery must not read stdin');
            }
          },
          client: new Proxy(
            {},
            {
              get() {
                assert.fail('Invalid delivery must not contact Server');
              }
            }
          ),
          stdout: {
            write(value) {
              output += value;
            }
          },
          stderr: {
            write(value) {
              assert.fail(value);
            }
          }
        }
      );
      assert.equal(code, 2);
      const error = JSON.parse(output).error;
      assert.equal(error.code, 'MARCTL_SESSION_INPUT_INVALID');
      if (expectsDeliveryError) {
        assert.match(error.message, /--steer/u);
        assert.match(error.message, /--queue/u);
      }
    }
  }
});
test('updates model and effort independently and forwards startup effort', async () => {
  const calls = [];
  const client = {
    sessionCommand: async (body) => {
      calls.push(body);
      return { session: { id: 'target' } };
    }
  };
  const invoke = (args) =>
    main(['agents', ...args, '--json'], { env, client, stdout: { write() {} } });
  assert.equal(
    await invoke(['config', 'target', '--model-id', 'next-model', '--effort', 'high']),
    0
  );
  assert.deepEqual(calls[0], {
    action: 'config',
    sessionId: 'target',
    modelId: 'next-model',
    effort: 'high'
  });
  assert.equal(await invoke(['config', 'target', '--effort', '']), 0);
  assert.deepEqual(calls[1], { action: 'config', sessionId: 'target', effort: '' });
  assert.equal(await invoke(['config', 'target', '--model-id', 'next-model']), 0);
  assert.equal(Object.hasOwn(calls[2], 'effort'), false);
  assert.equal(await invoke(['start', '--runner', 'codex', '--effort', 'low', '-m', 'task']), 0);
  assert.equal(calls[3].command.input.effort, 'low');
  for (const args of [
    ['config', 'target'],
    ['config', 'target', '--access', 'full-access'],
    ['config', 'target', '--model-id', ''],
    ['config', 'target', '--model', 'old'],
    ['start', '--model', 'old', '-m', 'work'],
    ['start', '--model', 'old', '--model-id', 'selected', '-m', 'work'],
    ['config', 'target', '--effort', 'x'.repeat(121)],
    ['config', 'target', '--model-id', 'x'.repeat(121)]
  ])
    assert.throws(() => parseArgs(['agents', ...args]));
  let output = '';
  let writes = 0;
  assert.equal(
    await main(['agents', 'config', 'target', '--effort', 'low', '--json'], {
      env,
      stdout: {
        write: (value) => {
          output += value;
        }
      },
      client: {
        sessionCommand: async () => {
          writes += 1;
          throw new MarctlError('Network failure', { code: 'MARCTL_REQUEST_TIMEOUT' });
        }
      }
    }),
    6
  );
  assert.equal(writes, 1);
  assert.equal(JSON.parse(output).error.code, 'MARCTL_OUTCOME_UNKNOWN');
});
test('forwards tree and graph queries without assigning parents to sends or terminal-created Sessions', async () => {
  const calls = [];
  let output = '';
  const client = {
    sessionCommand: async (body) => {
      calls.push(body);
      return { rootSessionId: 'source', nodes: [], truncated: true };
    }
  };
  const invoke = (args, context = env) =>
    main(['agents', ...args, '--json'], {
      env: context,
      client,
      stdout: {
        write: (value) => {
          output = value;
        }
      }
    });
  assert.equal(await invoke(['list', '--scope', 'tree', '--limit', '1']), 0);
  assert.deepEqual(calls[0], {
    action: 'network',
    command: {
      operation: 'list',
      input: { scope: 'tree', limit: 1 }
    }
  });
  assert.equal(await invoke(['graph', 'source', '--limit', '2']), 0);
  assert.deepEqual(calls[1], { action: 'graph', sessionId: 'source', limit: 2 });
  assert.equal(JSON.parse(output).truncated, true);
  assert.equal(
    await invoke(['start', '--runner', 'codex', '-m', 'task'], {
      ...env,
      MAR_CTL_SESSION_ID: undefined
    }),
    0
  );
  assert.equal(Object.hasOwn(calls[2].command.input, 'parentSessionId'), false);
  assert.equal(Object.hasOwn(calls[2].command.input, 'sourceSessionId'), false);
  assert.equal(await invoke(['send', 'existing', '--steer', '-m', 'task']), 0);
  assert.equal(Object.hasOwn(calls[3].command.input, 'parentSessionId'), false);
  assert.equal(Object.hasOwn(calls[3].command.input, 'sourceSessionId'), false);
  assert.equal(await invoke(['start', '--runner', 'codex', '-m', 'new task']), 0);
  assert.equal(Object.hasOwn(calls[4].command.input, 'parentSessionId'), false);
  assert.equal(Object.hasOwn(calls[4].command.input, 'sourceSessionId'), false);
  assert.equal(await invoke(['send', 'existing', '--queue', '-m', 'later']), 0);
  assert.equal(Object.hasOwn(calls[5].command.input, 'sourceSessionId'), false);
  assert.equal(await invoke(['goal', 'set', 'existing', '-m', 'objective']), 0);
  assert.equal(Object.hasOwn(calls[6], 'sourceSessionId'), false);
});
test('forwards title searches and preserves nearby Session hints in JSON and text errors', async () => {
  const calls = [];
  let output = '';
  const client = {
    sessionCommand: async (body) => {
      calls.push(body);
      return { sessions: [] };
    }
  };
  assert.equal(
    await main(['agents', 'list', '--query', 'fixer#42', '--json'], {
      env,
      client,
      stdout: {
        write: (value) => {
          output += value;
        }
      }
    }),
    0
  );
  assert.deepEqual(calls, [
    {
      action: 'network',
      command: {
        operation: 'list',
        input: { query: 'fixer#42' }
      }
    }
  ]);
  const details = 'Similar Sessions (suggestions only):\nsession-id fixer#42 Fix totals';
  for (const json of [true, false]) {
    output = '';
    const target = {
      write: (value) => {
        output += value;
      }
    };
    const code = await main(['agents', 'show', 'mistyped-id', ...(json ? ['--json'] : [])], {
      env,
      client: {
        sessionCommand: async () => {
          throw new MarctlError('The Session was not found.', {
            code: 'SESSION_NOT_FOUND',
            details
          });
        }
      },
      stdout: target,
      stderr: target
    });
    assert.equal(code, 1);
    if (json) assert.equal(JSON.parse(output).error.details, details);
    else assert.ok(output.includes(details));
  }
});
test('wait reports a rejected WebSocket credential as authorization failure', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  server.on('connection', (socket) => socket.close(1008, 'UNAUTHENTICATED'));
  const transport = new MarctlClient({
    serverUrl: 'http://127.0.0.1:' + server.address().port,
    key: 'fixture-token'
  });
  const client = {
    openWorkbenchWebSocket: () => transport.openWorkbenchWebSocket(WebSocket),
    sessionCommand: () => assert.fail('Rejected connection must not register a Watch')
  };
  let output = '';
  try {
    const code = await main(
      ['agents', 'wait', 's', '--run', 'r', '--timeout', '1s', '--until', 'approval', '--json'],
      {
        env,
        client,
        stdout: { write: (value) => (output += value) }
      }
    );
    assert.equal(code, 3);
    assert.equal(JSON.parse(output).error.code, 'UNAUTHENTICATED');
  } finally {
    for (const socket of server.clients) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
  }
});
test('wait preserves authorization failure and request IDs when its Watch renewal is rejected', async () => {
  class Socket extends EventEmitter {
    send() {
      setImmediate(() =>
        this.emit(
          'message',
          JSON.stringify({ type: 'workbench.ready', workbenchConnectionId: 'connection' })
        )
      );
    }
    close() {
      this.closed = true;
    }
  }
  const socket = new Socket();
  const calls = [];
  let output = '';
  const client = {
    openWorkbenchWebSocket: () => {
      setImmediate(() => socket.emit('open'));
      return socket;
    },
    sessionCommand: async (body) => {
      calls.push(body.mode);
      if (body.mode === 'initial')
        socket.emit(
          'message',
          watchEnvelope({
            type: 'watch.session.snapshot',
            watchId: body.watchId,
            payload: {
              session: { id: 's' },
              progress: { runId: 'r', pendingApprovals: [] },
              runs: [{ id: 'r', sessionId: 's', status: 'RUNNING' }]
            },
            expiresAt: Date.now() + 100
          })
        );
      if (body.mode === 'renew')
        throw new MarctlError('Access denied.', {
          code: 'RESOURCE_ACCESS_DENIED',
          statusCode: 403,
          requestId: 'renew-request',
          upstreamRequestId: 'node-renew-request'
        });
      return { accepted: true };
    }
  };
  const code = await main(
    ['agents', 'wait', 's', '--run', 'r', '--timeout', '1s', '--until', 'approval', '--json'],
    {
      env,
      client,
      stdout: { write: (value) => (output += value) }
    }
  );
  assert.equal(code, 3);
  assert.deepEqual(JSON.parse(output).error, {
    code: 'RESOURCE_ACCESS_DENIED',
    message: 'Access denied.',
    requestId: 'renew-request',
    upstreamRequestId: 'node-renew-request',
    sessionId: 's',
    runId: 'r',
    stage: 'renew'
  });
  assert.deepEqual(calls, ['initial', 'renew', 'stop']);
  assert.equal(socket.closed, true);
});
