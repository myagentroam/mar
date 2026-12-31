import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs } from '../../src/command-args.mjs';
import { prepareAgentNetworkRequest } from '../../src/session-prepare.mjs';
import { prepareWorkCommand } from '../../src/work-args.mjs';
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
    const command = await prepareWorkCommand(
      parseArgs(argv, undefined, { currentWorkspace: false })
    );
    const { agentId, ...message } = input;
    assert.equal(message.deliveryIntent, flags[0] === '--queue' ? 'QUEUE' : 'REPLACE_CURRENT');
    assert.deepEqual(command, { ...args.target, action: 'send', sessionId: agentId, ...message });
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
  assert.deepEqual(
    await prepareWorkCommand(parseArgs(argv, undefined, { currentWorkspace: false })),
    { action: 'start', ...args.target, ...input }
  );
  for (const currentWorkspace of [true, false])
    for (const missing of [target.slice(0, 2), target.slice(2)]) {
      assert.throws(
        () => parseArgs(['agents', 'list', ...missing], undefined, { currentWorkspace }),
        { code: 'MARCTL_SESSION_INPUT_INVALID' }
      );
    }
});
