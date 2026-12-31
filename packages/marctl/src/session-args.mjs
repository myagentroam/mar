import { parseArgs } from 'node:util';
import { MarctlError } from './errors.mjs';
import { createTranslator } from './i18n/index.mjs';
import { sessionTarget } from './session-target.mjs';

const messageOptions = ['message', 'message-file'];
const dispatchOptions = [...messageOptions, 'client-message-id', 'request-id'];
export const workTarget = ['node', 'workspace'];
// Common session operations own their options here. Workspace-only controls require
// a local caller; the hosted relay adds exact receipt and one-shot follow-up selectors.
const sessionOperations = {
  list: ['scope', 'query', 'limit'],
  view: [],
  start: ['runner', 'model-id', 'effort', 'title', ...dispatchOptions],
  send: [...dispatchOptions, 'steer', 'queue'],
  stop: [],
  wait: ['timeout', 'wait-for', 'mode'],
  'goal.get': [],
  'goal.set': messageOptions,
  'goal.clear': [],
  'approval.decide': ['run', 'approval', 'decision'],
  history: ['cursor', 'message-ref']
};
const commands = {
  ...sessionOperations,
  current: [],
  graph: ['limit'],
  show: [],
  history: [...sessionOperations.history, 'limit', 'segment-id', 'item-id', 'query'],
  start: [...sessionOperations.start, 'relation', 'parent', 'goal', 'clear-goal'],
  config: ['model-id', 'effort'],
  rename: ['title'],
  'prompt.get': [],
  'prompt.set': ['message', 'message-file'],
  'prompt.clear': [],
  'schedule.list': ['cursor', 'limit', 'session'],
  'schedule.get': ['task'],
  'schedule.runs': ['task', 'page'],
  'schedule.create': [
    'name',
    'triggers-file',
    'session',
    'runner',
    'model-id',
    'effort',
    'message',
    'message-file'
  ],
  'schedule.update': [
    'task',
    'name',
    'triggers-file',
    'message',
    'message-file',
    'expected-revision'
  ],
  send: [...sessionOperations.send, 'goal', 'clear-goal', 'approval', 'decision'],
  wait: [...sessionOperations.wait, 'agent', 'run', 'until']
};
const relayExtensions = {
  list: ['cursor', 'all'],
  view: ['questions'],
  start: ['reason', 'wake'],
  send: ['reason', 'wake'],
  stop: ['run'],
  history: ['page', 'turn', 'input'],
  search: ['query', 'all'],
  'approval.show': ['run', 'approval'],
  'question.answer': ['run', 'question', ...messageOptions]
};

// Shared command path and positional parsing. The relay has no implicit Workspace or Session.
export function sessionArguments(input, invalid, hosted = false) {
  let action = input.shift();
  if (!action || action.includes('.')) throw invalid();
  if (action === 'automation') action = 'schedule';
  if (['goal', 'schedule', 'prompt', 'approval', 'question'].includes(action))
    action += '.' + input.shift();
  const common = Object.hasOwn(sessionOperations, action);
  if (
    hosted ? !common && !Object.hasOwn(relayExtensions, action) : !Object.hasOwn(commands, action)
  )
    throw hosted
      ? invalid(
          'This action requires a Workspace context or is unavailable. Use marctl agents --help for explicit targets.'
        )
      : invalid();
  const args = { action };
  const session = sessionTarget[action] !== 'workspace';
  if (session && input[0] && !input[0].startsWith('-')) {
    const value = input.shift();
    if (value.length > 512) throw invalid();
    args[action === 'search' ? 'query' : 'sessionId'] = value;
  }
  if (!hosted && sessionTarget[action] === 'explicit' && !args.sessionId) throw invalid();
  const options = hosted
    ? [
        ...(sessionOperations[action] ?? []),
        ...(relayExtensions[action] ?? []),
        ...workTarget,
        ...(session ? ['session'] : [])
      ]
    : common
      ? [...commands[action], ...workTarget]
      : commands[action];
  readOptions(input, args, options, invalid, hosted);
  return { args, options };
}
const fieldNames = {
  node: 'nodeId',
  workspace: 'workspaceId',
  'request-id': 'clientMessageId',
  input: 'clientMessageId',
  turn: 'turnId',
  question: 'requestId',
  subscription: 'subscriptionId',
  'model-id': 'modelId',
  parent: 'parentSessionId',
  'expected-revision': 'expectedRevision',
  'triggers-file': 'triggersFile',
  task: 'taskId',
  session: 'sessionId',
  'message-ref': 'messageRef',
  'segment-id': 'segmentId',
  'item-id': 'itemId',
  'message-file': 'messageFile',
  'client-message-id': 'clientMessageId',
  run: 'runId',
  approval: 'approvalId',
  timeout: 'timeoutMs',
  'wait-for': 'waitFor',
  'clear-goal': 'clearGoal'
};

const searchOptions = {
  node: { type: 'string' },
  workspace: { type: 'string' },
  all: { type: 'boolean' },
  session: { type: 'string' },
  limit: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' }
};

function positiveInteger(value, maximum = Number.MAX_SAFE_INTEGER) {
  const number = Number(value);
  return /^[1-9][0-9]*$/u.test(value) && Number.isSafeInteger(number) && number <= maximum
    ? number
    : undefined;
}

function historyQuery(value) {
  const query = value?.trim();
  return query && query.length <= 256 && !/[\r\n]/u.test(query) ? query : undefined;
}

function parseSearchArgs(argv, invalid) {
  const config = { args: argv, options: searchOptions, allowPositionals: true, tokens: true };
  let parsed;
  try {
    parsed = parseArgs(config);
  } catch {
    // Recover only the output format. With no value-taking options, recovery cannot
    // consume the terminator or a subsequent --json as a missing option value.
    const { tokens } = parseArgs({ ...config, options: {}, strict: false });
    throw Object.assign(invalid(), {
      json: tokens.some(
        ({ kind, name, value }) => kind === 'option' && name === 'json' && value === undefined
      )
    });
  }
  const { values, positionals, tokens } = parsed;
  if (values.help) return { command: 'agents', help: true };
  const target = values.node !== undefined || values.workspace !== undefined;
  if (target && (!values.node || !values.workspace || (!values.session && !values.all)))
    throw invalid();
  const query = historyQuery(positionals[0]);
  const limit = values.limit === undefined ? undefined : positiveInteger(values.limit, 100);
  const optionNames = tokens.filter(({ kind }) => kind === 'option').map(({ name }) => name);
  if (
    new Set(optionNames).size !== optionNames.length ||
    positionals.length !== 1 ||
    !query ||
    (values.limit !== undefined && limit === undefined) ||
    (values.session !== undefined && (!values.session || values.session.length > 128 || values.all))
  )
    throw Object.assign(invalid(), { json: values.json === true });
  return {
    command: 'agents',
    action: 'search',
    ...(target ? { target: { nodeId: values.node, workspaceId: values.workspace } } : {}),
    query,
    ...(values.session === undefined ? {} : { sessionId: values.session }),
    ...(values.all === undefined ? {} : { all: values.all }),
    ...(values.json === undefined ? {} : { json: values.json }),
    ...(limit === undefined ? {} : { limit })
  };
}

export function parseSessionArgs(argv, translate = createTranslator()) {
  const invalid = (key = 'errors.invalidArguments', details) =>
    new MarctlError(translate(key), {
      code: 'MARCTL_SESSION_INPUT_INVALID',
      details:
        details ??
        (argv[0] === 'prompt'
          ? 'Use prompt get|clear [session-id], or prompt set [session-id] with exactly one of -m/--message or --message-file.'
          : argv[0] === 'approval'
            ? 'Use approval decide <session-id> --run <run-id> --approval <approval-id> --decision approve|reject.'
            : undefined)
    });
  if (argv[0] === 'search') return parseSearchArgs(argv.slice(1), invalid);
  if (
    argv.length === 0 ||
    argv.some(
      (value, index) =>
        (value === '--help' || value === '-h') && !['-m', '--message'].includes(argv[index - 1])
    )
  )
    return { command: 'agents', help: true };
  const { args } = sessionArguments([...argv], invalid);
  args.command = 'agents';
  const { action } = args;
  if (args.nodeId !== undefined || args.workspaceId !== undefined) {
    if (!args.nodeId || !args.workspaceId)
      throw invalid(undefined, 'Specify both --node and --workspace.');
    if (action === 'start' && (!args.runner || args.parentSessionId || args.relation === 'child'))
      throw invalid(
        undefined,
        'Cross-workspace start requires --runner and creates an independent session.'
      );
    if (action === 'wait' && (args.runId || (!args.agentIds && !args.sessionId))) throw invalid();
    if (['view', 'history'].includes(action) && !args.sessionId) throw invalid();
    if (args.scope === 'tree') throw invalid();
    args.target = { nodeId: args.nodeId, workspaceId: args.workspaceId };
    delete args.nodeId;
    delete args.workspaceId;
  }
  if (
    action === 'history' &&
    [args.messageRef, args.segmentId, args.itemId, args.query].some(Boolean)
  ) {
    if (
      args.cursor !== undefined ||
      args.limit !== undefined ||
      (args.messageRef !== undefined
        ? args.segmentId !== undefined ||
          args.itemId !== undefined ||
          !/^[A-Za-z0-9_-]{1,2048}$/u.test(args.messageRef)
        : !args.segmentId ||
          !args.itemId ||
          args.segmentId.length > 256 ||
          args.itemId.length > 128)
    )
      throw invalid();
  }
  if (action === 'send' && args.steer === true && args.queue === true)
    throw invalid('errors.sessionDeliveryRequired');
  if (
    action === 'send' &&
    ((args.approvalId === undefined) !== (args.decision === undefined) ||
      (args.decision !== undefined && !['approve', 'reject'].includes(args.decision)))
  )
    throw invalid();
  if (args.goal !== undefined && (args.clearGoal || !args.goal.trim() || args.goal.length > 20000))
    throw invalid();
  if (args.message !== undefined && args.messageFile !== undefined) throw invalid();
  if (
    ['start', 'send', 'goal.set', 'schedule.create', 'prompt.set'].includes(action) &&
    args.messageFile === undefined &&
    args.message === undefined &&
    !(
      action === 'send' &&
      (args.goal !== undefined || args.clearGoal || args.approvalId !== undefined)
    )
  )
    throw invalid();
  if (
    args.runner !== undefined &&
    !['mar-agent', 'codex', 'claude-code', 'opencode'].includes(args.runner)
  )
    throw invalid();
  if (action === 'wait' && args.sessionId && args.agentIds?.length) throw invalid();
  if (
    args.until !== undefined &&
    (args.until !== 'approval' ||
      !args.sessionId ||
      !args.runId ||
      !args.timeoutMs ||
      args.agentIds?.length)
  )
    throw invalid();
  if (
    action === 'wait' &&
    args.runId !== undefined &&
    (!args.sessionId ||
      args.timeoutMs === 0 ||
      args.agentIds?.length ||
      args.mode !== undefined ||
      args.waitFor !== undefined)
  )
    throw invalid();
  if (args.waitFor !== undefined && !['message', 'completion'].includes(args.waitFor))
    throw invalid();
  if (args.mode !== undefined && !['any', 'all'].includes(args.mode)) throw invalid();
  if (args.scope !== undefined && !['tree', 'active'].includes(args.scope)) throw invalid();
  if (
    action === 'approval.decide' &&
    (!args.runId || !args.approvalId || !['approve', 'reject'].includes(args.decision))
  )
    throw invalid(
      undefined,
      'Approval decisions require --run, --approval and --decision approve|reject.'
    );
  if (action === 'rename' && args.title !== undefined) args.title = args.title.trim();
  if (args.title !== undefined && args.title.length > 160) throw invalid();
  const scheduleTarget = action === 'schedule.create';
  if (
    args.modelId !== undefined &&
    (!args.modelId.trim() || args.modelId.length > (scheduleTarget ? 256 : 120))
  )
    throw invalid();
  if (
    args.effort !== undefined &&
    (scheduleTarget ? !args.effort.trim() || args.effort.length > 32 : args.effort.length > 120)
  )
    throw invalid();
  if (action === 'config' && args.modelId === undefined && args.effort === undefined)
    throw invalid();
  if (action === 'rename') {
    if (args.title === undefined || args.title.trim().length === 0) throw invalid();
  }
  if (args.name !== undefined && (!args.name.trim() || args.name.length > 160)) throw invalid();
  if (args.taskId !== undefined && (!args.taskId.trim() || args.taskId.length > 512))
    throw invalid();
  if (args.current && args.sessionId !== undefined) throw invalid();
  if (
    action.startsWith('schedule.') &&
    ((args.sessionId !== undefined && (!args.sessionId.trim() || args.sessionId.length > 512)) ||
      (args.triggersFile === '-' && args.messageFile === '-'))
  )
    throw invalid();
  if (['schedule.get', 'schedule.update', 'schedule.runs'].includes(action) && !args.taskId)
    throw invalid();
  if (scheduleTarget) {
    if (!args.name || !args.triggersFile?.trim()) throw invalid();
    if (args.newSession) {
      if (args.sessionId || !args.runner || Boolean(args.defaultModel) === Boolean(args.modelId))
        throw invalid();
    } else if (args.runner || args.modelId || args.defaultModel || args.effort !== undefined) {
      throw invalid();
    }
  }
  if (
    action === 'schedule.update' &&
    (!args.expectedRevision ||
      (args.triggersFile !== undefined && !args.triggersFile.trim()) ||
      (!args.name &&
        !args.triggersFile &&
        args.message === undefined &&
        args.messageFile === undefined))
  )
    throw invalid();
  if (action === 'list' && args.query !== undefined && args.query.length > 160) throw invalid();
  if (args.parentSessionId !== undefined && args.parentSessionId.length > 512) throw invalid();
  if (
    (args.relation !== undefined && !['child', 'peer'].includes(args.relation)) ||
    (args.relation === 'peer' && args.parentSessionId !== undefined)
  )
    throw invalid();
  return args;
}

// Both explicit work targets and implicit Workspace sessions consume one option grammar.
export function readOptions(input, args, options, invalid, explicit = false) {
  const { action } = args;
  while (input.length > 0) {
    const rawFlag = input.shift();
    const flag =
      explicit && action === 'history' && rawFlag === '--message'
        ? '--message-ref'
        : rawFlag === '-m'
          ? '--message'
          : rawFlag;
    if (flag === '--stdin' && options.includes('message-file')) {
      if (args.messageFile !== undefined) throw invalid();
      args.messageFile = '-';
      continue;
    }
    if (
      explicit &&
      [
        '--page',
        '--wake',
        '--unread',
        '--active',
        '--attention',
        '--failed',
        '--questions',
        '--all'
      ].includes(flag)
    ) {
      const key = flag.slice(2);
      if (!options.includes(key) || Object.hasOwn(args, key)) throw invalid();
      args[key] = true;
      continue;
    }
    if (flag === '--json' && args.json === undefined) {
      args.json = true;
      continue;
    }
    if (action === 'send' && (flag === '--steer' || flag === '--queue')) {
      const key = flag.slice(2);
      if (Object.hasOwn(args, key)) throw invalid();
      args[key] = true;
      continue;
    }
    if (action === 'schedule.create' && ['--new-session', '--default-model'].includes(flag)) {
      const key = flag === '--new-session' ? 'newSession' : 'defaultModel';
      if (args[key]) throw invalid();
      args[key] = true;
      continue;
    }
    if (action === 'schedule.list' && flag === '--current') {
      if (args.current) throw invalid();
      args.current = true;
      continue;
    }
    if (!explicit && flag === '--clear-goal' && ['start', 'send'].includes(action)) {
      const key = 'clearGoal';
      if (Object.hasOwn(args, key)) throw invalid();
      args[key] = true;
      continue;
    }
    const inlineQuery =
      action === 'history' && flag.startsWith('--query=') ? flag.slice(8) : undefined;
    const name = inlineQuery !== undefined ? 'query' : flag.startsWith('--') ? flag.slice(2) : '';
    const key = fieldNames[name] ?? name;
    if (
      !options.includes(name) ||
      (!(name === 'agent' && action === 'wait') && Object.hasOwn(args, key))
    )
      throw invalid();
    const value = inlineQuery ?? input.shift();
    if (
      value === undefined ||
      (value === '' && name !== 'effort') ||
      (name !== 'message' &&
        !(explicit && ['query', 'cursor'].includes(name)) &&
        inlineQuery === undefined &&
        value.startsWith('--'))
    )
      throw invalid();
    if (name === 'agent' && action === 'wait') {
      (args.agentIds ??= []).push(value);
      if (args.agentIds.length > 8) throw invalid();
    } else if (name === 'limit' || name === 'expected-revision' || name === 'page') {
      const number = positiveInteger(value, name === 'limit' ? 100 : undefined);
      if (number === undefined) throw invalid();
      args[key] = number;
    } else if (action === 'history' && name === 'query') {
      args.query = historyQuery(value);
      if (args.query === undefined) throw invalid();
    } else if (name === 'timeout') {
      const match = /^(0|[1-9][0-9]*)(ms|s|m)$/u.exec(value);
      const ms = match === null ? 0 : Number(match[1]) * { ms: 1, s: 1000, m: 60000 }[match[2]];
      if (match === null || !Number.isSafeInteger(ms) || ms > 300000) throw invalid();
      args[key] = ms;
    } else args[key] = value;
  }
}
