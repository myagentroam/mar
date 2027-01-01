import {
  clientMessageIdSchema,
  workReasonSchema,
  runnerNameSchema,
  workListFields,
  workWaitFields,
  workStartFields,
  workWaitMsSchema,
  workModelNameSchema
} from '@myagentroam/protocol/work-input';
import { parseArgs } from 'node:util';
import { MarctlError } from './errors.mjs';
import { createTranslator } from './i18n/index.mjs';
import { commands, workTarget } from './session-commands.mjs';

function sessionArguments(input, invalid) {
  let action = input.shift();
  if (!action || action.includes('.')) throw invalid();
  if (action === 'automation') action = 'schedule';
  if (['goal', 'schedule', 'prompt', 'approval', 'question'].includes(action))
    action += '.' + input.shift();
  if (!Object.hasOwn(commands, action)) throw invalid();
  const args = { action };
  const session = commands[action].target !== 'workspace';
  if (session && input[0] && !input[0].startsWith('-')) {
    const value = input.shift();
    if (value.length > 512) throw invalid();
    args[action === 'search' ? 'query' : 'sessionId'] = value;
  }
  const options = [...commands[action].options, ...workTarget, ...(session ? ['session'] : [])];
  readOptions(input, args, options, invalid);
  if (commands[action].target === 'explicit' && !args.sessionId)
    throw invalid(undefined, 'Supply a Session ID after the action or use --session ID.');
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
  cite: { type: 'string' },
  excerpt: { type: 'boolean' },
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
    throw invalid(
      undefined,
      'Supply --node ID --workspace ID and choose --session ID or --all for search.'
    );
  const query = historyQuery(positionals[0]);
  const limit = values.limit === undefined ? undefined : positiveInteger(values.limit, 100);
  const cite = values.cite === undefined ? undefined : positiveInteger(values.cite, limit ?? 20);
  if ((values.cite !== undefined && !cite) || (values.excerpt && !cite))
    throw invalid(
      undefined,
      'Use --cite N within the search limit; add --excerpt only for safe snippets.'
    );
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
    ...(cite ? { cite, excerpt: values.excerpt } : {}),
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
  if (
    args.clientMessageId !== undefined &&
    !clientMessageIdSchema.safeParse(args.clientMessageId).success
  )
    throw invalid(undefined, 'Provide a valid nonblank client message ID.');
  const { action } = args;
  if (action === 'history' && args.cite !== undefined) {
    const anchored = !!(args.messageRef || args.segmentId);
    if (
      args.page ||
      args.turnId ||
      args.clientMessageId ||
      (anchored
        ? args.cite !== 'anchor'
        : args.cite === 'session'
          ? args.cursor || args.limit
          : !positiveInteger(args.cite))
    )
      throw invalid(
        undefined,
        'Use --cite N on a history page, --cite anchor with a message selector, or --cite session alone.'
      );
  }
  if (
    action === 'history' &&
    args.runner &&
    (!args.clientMessageId || args.sessionId || !args.nodeId)
  )
    throw invalid(
      undefined,
      'Use history --node N --workspace W --runner NAME --input ID for a start receipt.'
    );
  if (args.nodeId !== undefined || args.workspaceId !== undefined) {
    if (!args.nodeId || !args.workspaceId)
      throw invalid(undefined, 'Specify both --node and --workspace.');
    if (action === 'start' && (!args.runner || args.parentSessionId || args.relation === 'child'))
      throw invalid(
        undefined,
        'Cross-workspace start requires --runner and creates an independent session.'
      );
    if (action === 'wait' && (args.runId || (!args.agentIds && !args.sessionId)))
      throw invalid(
        undefined,
        'Use wait SESSION or --agent ID for an explicit Workspace. --run requires a local Run watch.'
      );

    if (args.scope === 'tree')
      throw new MarctlError('No current agent tree. Use --scope active or --all.', {
        code: 'MARCTL_SESSION_INPUT_INVALID'
      });
    if (action === 'current' || args.current) throw invalid();
    if (
      commands[action].target === 'current' &&
      !args.sessionId &&
      !(action === 'history' && args.runner && args.clientMessageId)
    )
      throw invalid(
        undefined,
        action === 'history' && args.clientMessageId
          ? 'For start supply the original --runner NAME; for send supply --session ID.'
          : 'An explicit target has no current Session. Supply a positional ID or --session ID.'
      );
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
  if (action === 'list') {
    if (args.cursor && !args.target) throw invalid();
    if ((args.all || args.cursor) && args.scope)
      throw invalid(undefined, 'Choose an active scope or the full directory, not both.');
    if ((args.all || args.cursor) && args.limit > 20)
      throw invalid(undefined, 'The directory supports --limit 1-20.');
  }
  if (
    action === 'history' &&
    args.page &&
    (args.messageRef || args.itemId || args.segmentId || args.limit)
  )
    throw invalid();
  if (args.wake && action === 'send' && !args.queue)
    throw new MarctlError('Steer can merge with an active turn. Use --queue --wake.', {
      code: 'MARCTL_SESSION_INPUT_INVALID'
    });
  if (args.wake && (args.goal !== undefined || args.clearGoal || args.approvalId || args.relation))
    throw invalid(
      undefined,
      'Use --wake with an independent message, not a parent, Goal or approval.'
    );
  if (args.reason && !args.wake) throw invalid();
  if (
    action === 'history' &&
    (args.turnId || args.clientMessageId) &&
    [
      args.turnId,
      args.clientMessageId,
      args.cursor,
      args.limit,
      args.messageRef,
      args.segmentId,
      args.itemId,
      args.page,
      args.query
    ].filter((x) => x !== undefined).length !== 1
  )
    throw invalid(
      undefined,
      'Use --input ID or --turn ID alone, without pagination or another anchor.'
    );
  if (action === 'question.answer' && (!args.runId || !args.requestId)) throw invalid();
  if (action === 'approval.show' && (!args.runId || !args.approvalId))
    throw invalid(undefined, 'Use approval show SESSION --run ID --approval ID.');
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
    ['start', 'send', 'goal.set', 'schedule.create', 'prompt.set', 'question.answer'].includes(
      action
    ) &&
    args.messageFile === undefined &&
    args.message === undefined &&
    !(
      action === 'send' &&
      (args.goal !== undefined || args.clearGoal || args.approvalId !== undefined)
    )
  )
    throw new MarctlError('Provide exactly one message: -m TEXT, --message-file PATH or --stdin.', {
      code: 'MARCTL_SESSION_INPUT_INVALID'
    });
  if (args.runner !== undefined && !runnerNameSchema.safeParse(args.runner).success)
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
  if (args.waitFor !== undefined && !workWaitFields.waitFor.safeParse(args.waitFor).success)
    throw invalid();
  if (args.mode !== undefined && !workWaitFields.mode.safeParse(args.mode).success) throw invalid();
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
  if (args.title !== undefined && !workStartFields.title.safeParse(args.title).success)
    throw invalid();
  const scheduleTarget = action === 'schedule.create';
  if (
    args.modelId !== undefined &&
    (!args.modelId.trim() ||
      (scheduleTarget
        ? args.modelId.length > 256
        : !workModelNameSchema.safeParse(args.modelId).success))
  )
    throw invalid();
  if (
    args.effort !== undefined &&
    (scheduleTarget
      ? !args.effort.trim() || args.effort.length > 32
      : !workStartFields.effort.safeParse(args.effort).success)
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
  if (
    action === 'list' &&
    args.query !== undefined &&
    !workListFields.query.safeParse(args.query).success
  )
    throw invalid();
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
      action === 'history' && rawFlag === '--message'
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
      !(flag === '--page' && action === 'schedule.runs') &&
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
    } else if (name === 'reason') {
      const reason = workReasonSchema.safeParse(value);
      if (!reason.success) throw invalid();
      args[key] = reason.data;
    } else if (name === 'timeout') {
      const match = /^(0|[1-9][0-9]*)(ms|s|m)$/u.exec(value);
      const ms = match === null ? 0 : Number(match[1]) * { ms: 1, s: 1000, m: 60000 }[match[2]];
      if (match === null || !Number.isSafeInteger(ms) || !workWaitMsSchema.safeParse(ms).success)
        throw invalid();
      args[key] = ms;
    } else args[key] = value;
  }
}
