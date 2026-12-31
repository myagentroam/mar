import { prepareAgentNetworkRequest } from './session-prepare.mjs';
import { readOptions, workTarget as address } from './session-args.mjs';
import { messageContent } from './session-input.mjs';
import { MarctlError } from './errors.mjs';
import { createTranslator } from './i18n/index.mjs';
// Explicit work selectors are independent of the current Agent Network session.
const usage = `marctl nodes [--query ID_OR_NAME]
marctl computer HOST OUTPUT_DIRECTORY < SCRIPT
marctl agents config SESSION --node N --workspace W [--model-id ID] [--effort VALUE]
marctl agents rename SESSION --node N --workspace W --title TEXT
marctl agents prompt get SESSION --node N --workspace W
marctl agents prompt set SESSION --node N --workspace W --stdin
marctl agents prompt clear SESSION --node N --workspace W
marctl agents graph SESSION --node N --workspace W
marctl agents show SESSION --node N --workspace W
marctl agents schedule list --node N --workspace W [--session S] [--cursor C] [--limit NUM]
marctl agents schedule get --node N --workspace W --task ID
marctl agents schedule runs --node N --workspace W --task ID [--page NUM]
marctl agents schedule create --node N --workspace W --name TEXT --triggers-file FILE (--session S | --new-session --runner NAME (--default-model | --model-id ID) [--effort LEVEL]) -m TASK
marctl agents schedule update --node N --workspace W --task ID --expected-revision NUM [--name TEXT] [--triggers-file FILE] [-m TASK]
marctl overview
marctl runs list [--active | --attention | --failed] [--since ISO_TIME] [--limit 1-20] [--cursor CURSOR]
marctl notifications list [--unread] [--since ISO_TIME] [--limit 1-20] [--cursor CURSOR]
marctl notifications list --id ID
marctl ssh HOST [COMMAND ...]
marctl scp [-pq] SOURCE DESTINATION
marctl subscribe --node ID --workspace ID --session ID --turn ID [--reason TEXT]
marctl subscriptions
marctl unsubscribe --subscription ID
marctl workspaces [--node ID] [--query NAME]
marctl agents start --node ID --workspace ID --runner NAME [--title TEXT] [--model-id ID] [--effort LEVEL] [--client-message-id ID] [--wake [--reason TEXT]] (-m TEXT | --message-file PATH | --stdin)
marctl agents send --node ID --workspace ID --session ID [--client-message-id ID] [--queue [--wake [--reason TEXT]] | --steer] (-m TEXT | --message-file PATH | --stdin)
marctl agents stop SESSION --node ID --workspace ID [--run ID]
marctl agents wait SESSION --node ID --workspace ID [--timeout 30s] [--wait-for message|completion]
marctl agents goal get --node ID --workspace ID --session ID
marctl agents goal set --node ID --workspace ID --session ID (-m TEXT | --message-file PATH | --stdin)
marctl agents goal clear --node ID --workspace ID --session ID
marctl agents list --node ID --workspace ID [--scope active] [--query NAME] [--limit 1-100]
marctl agents list --node ID --workspace ID --all [--query NAME] [--limit 1-20] [--cursor CURSOR]
marctl agents list --all [--query TEXT] [--limit 1-20]
marctl agents view --node ID --workspace ID --session ID [--questions]
marctl agents question answer --node ID --workspace ID --session ID --run ID --question ID (-m TEXT | --message-file PATH | --stdin)
marctl agents search TEXT --node ID --workspace ID (--session ID | --all)
marctl agents history --node ID --workspace ID --session ID [--cursor CURSOR | --message-ref REF | --turn ID | --input CLIENT_MESSAGE_ID]
marctl agents approval show --node ID --workspace ID --session ID --run ID --approval ID
marctl agents approval decide --node ID --workspace ID --session ID --run ID --approval ID --decision approve|reject
`
  .trim()
  .split('\n');
const localExamples = {
  'agents list': 'marctl agents list',
  'agents start': 'marctl agents start -m TASK',
  'agents send': 'marctl agents send S -m TEXT',
  'agents wait': 'marctl agents wait S',
  'agents search': 'marctl agents search TEXT [--session S | --all]',
  'agents schedule': 'marctl agents schedule list'
};
export function workHelp(args, currentWorkspace = false) {
  if (args[0] === 'help') args = [...args.slice(1), '--help'];
  if (args[0] === 'agents' && args[1] === 'automation')
    args = ['agents', 'schedule', ...args.slice(2)];
  if (['-m', '--message'].includes(args.at(-2))) return;
  if (
    !['--help', '-h'].includes(args.at(-1)) ||
    args.slice(0, -1).some((arg) => arg.startsWith('--'))
  )
    return;
  const path = args.slice(0, -1).join(' ');
  if (path === 'agents current' && !currentWorkspace)
    return 'No current Workspace. Use marctl workspaces, then marctl agents list --node N --workspace W.';
  const lines = usage.filter(
    (line) => !path || line === 'marctl ' + path || line.startsWith('marctl ' + path + ' ')
  );
  if (!lines.length) return;
  const tips = [];
  if (currentWorkspace && path.startsWith('agents ')) {
    const example = localExamples[path];
    lines.unshift(
      example
        ? 'In the current Workspace: ' + example
        : 'For current Workspace options see marctl help agents.',
      'Explicit target syntax:'
    );
  }
  if (['agents schedule', 'agents schedule create', 'agents schedule update'].includes(path))
    tips.push(
      'Use --triggers-file - for JSON on stdin, e.g. [{"kind":"daily","time":"09:00"}]. Use -m for the task when stdin carries triggers. New tasks use the target Node time zone.'
    );
  if (path === 'agents view' || path === 'subscribe')
    tips.push(
      'Read activeTurnId from marctl agents view S --node N --workspace W (without --questions). If null, there is no current turn. Otherwise use that turn ID as T in marctl subscribe --node N --workspace W --session S --turn T. Only bound:true confirms a watch.'
    );
  if (path === 'agents history')
    tips.push(
      'Choose one exact selector (--input, --turn, --message-ref) or page with --cursor and --limit. Never substitute the latest reply for a missing result.'
    );
  if (!path || path === 'agents')
    tips.push(
      'For explicit targets find IDs with marctl workspaces --query NAME. Agent results are JSON. With --json, read error.code and error.message on stdout. Use a positional Session ID or --session.'
    );
  if (path === 'agents start')
    tips.push(
      'Choose mar-agent, codex, claude-code or opencode. An explicit start has no parent. Add --wake for a completion receipt.'
    );
  if (!path || path === 'agents' || path === 'agents send')
    tips.push(
      'Send defaults to --steer and may interrupt active work. Use --queue --wake for a separate result.'
    );
  if (['agents start', 'agents send'].includes(path))
    tips.push(
      'Choose a unique --client-message-id before dispatch. Acceptance is not completion. If uncertain, check history --input; do not resend.'
    );
  if (path === 'agents wait')
    tips.push('Use --timeout 0ms for a snapshot. Waiting does not subscribe to later results.');
  if (path.startsWith('agents approval'))
    tips.push(
      'Inspect the exact approval with approval show in this execution before deciding. Check user authorization.'
    );
  if (path === 'agents question answer')
    tips.push(
      'First inspect view --questions. Supply a JSON object mapping question IDs to arrays of strings.'
    );
  if (path === 'agents stop')
    tips.push('Stop clears the Goal. Use --run ID to cancel only that exact run.');
  return [...lines, ...tips]
    .map((line) =>
      line
        .split(' ')
        .reduce(
          (words, word) => {
            if (words.at(-1).length + word.length > 78) words.push('   ');
            words[words.length - 1] += (words.at(-1) ? ' ' : '') + word;
            return words;
          },
          ['']
        )
        .join('\n')
    )
    .join('\n');
}

const session = [...address, 'session'];
const workOptions = {
  nodes: ['query'],
  workspaces: ['node', 'query'],
  overview: [],
  runs: ['active', 'attention', 'failed', 'since', 'limit', 'cursor'],
  notifications: ['id', 'unread', 'since', 'limit', 'cursor'],
  subscribe: [...session, 'turn', 'reason'],
  subscriptions: [],
  unsubscribe: ['subscription']
};
const invalid = (message = 'Invalid arguments. Run marctl --help for supported commands.') =>
  new MarctlError(message, { code: 'MARCTL_SESSION_INPUT_INVALID' });
export function parseDirectoryArgs(argv) {
  const input = [...argv];
  const domain = input.shift();
  if (!Object.hasOwn(workOptions, domain)) return;
  {
    if (['runs', 'notifications'].includes(domain) && input.shift() !== 'list') throw invalid();
    const args = { action: domain };
    readOptions(input, args, workOptions[domain], invalid, true);
    if (
      domain === 'subscribe' &&
      (!args.nodeId || !args.workspaceId || !args.sessionId || !args.turnId)
    )
      throw invalid('Provide --node ID --workspace ID --session ID --turn ID to watch a turn.');
    if (args.limit > 20) throw invalid('Use --limit 1-20.');
    if (domain === 'runs' && [args.active, args.attention, args.failed].filter(Boolean).length > 1)
      throw invalid('Choose at most one of --active, --attention or --failed.');
    if (
      domain === 'notifications' &&
      args.id &&
      (args.unread || args.since || args.limit || args.cursor)
    )
      throw invalid('Use --id alone, without list filters or pagination.');
    if (domain === 'unsubscribe' && !args.subscriptionId)
      throw invalid('Provide --subscription ID from marctl subscriptions.');
    return args;
  }
}
// A session with an explicit address needs no ambient Workspace or Session.
export function collaborationRequest(args) {
  return (
    args.wake ||
    args.questions ||
    args.turnId ||
    (args.action === 'history' && (args.page || args.clientMessageId)) ||
    (args.action === 'list' && (args.all || args.cursor)) ||
    ['approval.show', 'question.answer'].includes(args.action) ||
    (args.action === 'stop' && args.runId)
  );
}
export async function prepareWorkCommand(parsed, stdin) {
  const { target, command: domain, json, ...args } = parsed;
  const { action } = args;
  if (!domain) return args;
  if (!target && !(action === 'list' && args.all))
    throw invalid(
      'Supply both --node ID and --workspace ID. Find IDs with marctl workspaces --query NAME.'
    );
  if (args.wake) {
    const {
      command: { input }
    } = await prepareAgentNetworkRequest({
      args,
      stdin,
      sessionId: args.sessionId,
      translate: createTranslator()
    });
    const { agentId, ...body } = input;
    return {
      action,
      ...target,
      ...body,
      ...(agentId ? { sessionId: agentId } : {}),
      wake: true,
      ...(args.reason ? { reason: args.reason } : {})
    };
  }
  Object.assign(args, target);
  if (action === 'list') {
    if (args.all && !args.nodeId && !args.workspaceId) args.action = 'recent';
    else if (!args.all && !args.cursor) args.action = 'active';
    delete args.all;
  }
  if (action === 'search') {
    if (!args.query || Boolean(args.sessionId) === Boolean(args.all))
      throw invalid('Provide search TEXT and select either --session ID or --all.');
    delete args.all;
  }
  if (action === 'history' && !args.messageRef && !args.clientMessageId && !args.turnId)
    args.page = true;
  if (args.questions) {
    delete args.questions;
    args.action = 'questions';
  }
  const { message, messageFile, ...command } = args;

  if (message !== undefined || messageFile !== undefined) {
    const content = await messageContent(
      { message, messageFile },
      stdin,
      100000,
      createTranslator()
    );
    if (command.action === 'question.answer') {
      try {
        command.answers = JSON.parse(content);
      } catch {
        throw invalid('Expected JSON answers, for example {"question-id":["answer"]}.');
      }
    } else command.content = content;
  }
  return command;
}
