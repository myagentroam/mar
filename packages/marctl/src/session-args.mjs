import { parseArgs } from 'node:util';
import { MarctlError } from './errors.mjs';
import { createTranslator } from './i18n/index.mjs';
import { sessionTarget } from './session-target.mjs';

const commands = {
  current: [],
  list: ['scope', 'query', 'limit'],
  graph: ['limit'],
  show: [],
  view: [],
  history: ['cursor', 'limit', 'message-ref', 'segment-id', 'item-id', 'query'],
  start: [
    'runner',
    'model-id',
    'effort',
    'title',
    'message',
    'message-file',
    'client-message-id',
    'relation',
    'parent',
    'goal',
    'clear-goal'
  ],
  config: ['model-id', 'effort'],
  rename: ['title'],
  'prompt.get': [],
  'prompt.set': ['message', 'message-file'],
  'prompt.clear': [],
  'approval.decide': ['run', 'approval', 'decision'],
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
  send: [
    'message',
    'message-file',
    'steer',
    'queue',
    'client-message-id',
    'goal',
    'clear-goal',
    'approval',
    'decision'
  ],
  stop: [],
  'goal.get': [],
  'goal.set': ['message', 'message-file'],
  'goal.clear': [],
  wait: ['timeout', 'wait-for', 'mode', 'agent', 'run', 'until']
};
const fieldNames = {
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
  const input = [...argv];
  let action = input.shift();
  if (action === 'automation') action = 'schedule';
  if (['goal', 'schedule', 'prompt', 'approval'].includes(action)) action += '.' + input.shift();
  if (!Object.hasOwn(commands, action)) throw invalid();
  const args = { command: 'agents', action };
  if (sessionTarget[action] !== 'workspace') {
    if (
      (input[0] === undefined || input[0].startsWith('-')) &&
      sessionTarget[action] === 'explicit'
    )
      throw invalid();
    if (input[0] !== undefined && !input[0].startsWith('-')) {
      const sessionId = input.shift();
      if (!sessionId || sessionId.length > 512) throw invalid();
      args.sessionId = sessionId;
    }
  }
  while (input.length > 0) {
    const rawFlag = input.shift();
    const flag = rawFlag === '-m' ? '--message' : rawFlag;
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
    if (flag === '--clear-goal' && ['start', 'send'].includes(action)) {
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
      !commands[action].includes(name) ||
      (!(name === 'agent' && action === 'wait') && Object.hasOwn(args, key))
    )
      throw invalid();
    const value = inlineQuery ?? input.shift();
    if (
      value === undefined ||
      (value === '' && name !== 'effort') ||
      (name !== 'message' && inlineQuery === undefined && value.startsWith('--'))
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
