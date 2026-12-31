import { deliveryIntent, messageId } from './session-prepare.mjs';
import { sessionArguments, readOptions, workTarget as address } from './session-args.mjs';
import { messageContent } from './session-input.mjs';
import { MarctlError } from './errors.mjs';
import { createTranslator } from './i18n/index.mjs';
// Explicit work selectors are independent of the current Agent Network session.
const usage = `marctl nodes [--query ID_OR_NAME]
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
marctl agents list --node ID --workspace ID --all [--query NAME] [--cursor CURSOR]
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
export function workHelp(args) {
  if (args[0] === 'help') args = [...args.slice(1), '--help'];
  if (['-m', '--message'].includes(args.at(-2))) return;
  if (
    !['--help', '-h'].includes(args.at(-1)) ||
    args.slice(0, -1).some((arg) => arg.startsWith('--'))
  )
    return;
  const path = args.slice(0, -1).join(' ');
  const lines = usage.filter(
    (line) => !path || line === 'marctl ' + path || line.startsWith('marctl ' + path + ' ')
  );
  if (!lines.length) return;
  const tips = [];
  if (!path || path === 'agents')
    tips.push(
      'No current workspace. Find IDs with marctl workspaces --query NAME. Agent results are JSON. With --json, read error.code and error.message on stdout. Use a positional Session ID or --session.'
    );
  if (path === 'agents start')
    tips.push(
      'Choose mar-agent, codex, claude-code or opencode. A new session has no parent. Add --wake for a completion receipt.'
    );
  if (!path || path === 'agents' || path === 'agents send')
    tips.push(
      'Send defaults to --steer and may interrupt active work. Use --queue --wake for a separate result.'
    );
  if (['agents start', 'agents send'].includes(path))
    tips.push(
      'Choose a unique --client-message-id before dispatch. Acceptance is not completion. Check history --input before retrying.'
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
  return [...lines, ...tips].join('\n');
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
export function parseWorkArgs(argv) {
  const input = [...argv];
  const domain = input.shift();
  if (domain !== 'agents') {
    if (!Object.hasOwn(workOptions, domain))
      throw new MarctlError(
        'Command unavailable in this sandbox. Use marctl --help for supported operations.',
        { code: 'MARCTL_SESSION_INPUT_INVALID' }
      );
    if (['runs', 'notifications'].includes(domain) && input.shift() !== 'list') throw invalid();
    const args = { action: domain };
    readOptions(input, args, workOptions[domain], invalid, true);
    if (
      domain === 'subscribe' &&
      (!args.nodeId || !args.workspaceId || !args.sessionId || !args.turnId)
    )
      throw invalid('Provide --node ID --workspace ID --session ID --turn ID to watch a turn.');
    if (domain === 'unsubscribe' && !args.subscriptionId)
      throw invalid('Provide --subscription ID from marctl subscriptions.');
    return args;
  }
  const { args, options } = sessionArguments(input, invalid, true);
  const { action } = args;
  if (args.scope && args.scope !== 'active')
    throw invalid('No current agent tree. Use --scope active or --all for the directory.');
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
  if (action === 'send') {
    if (args.queue && args.steer) throw invalid('Choose either --queue or --steer, not both.');
    if (!args.queue && args.wake)
      throw new MarctlError(
        'Steer may join an existing turn. Use --queue --wake for an independent result, or subscribe to that turn.',
        { code: 'MARCTL_SESSION_INPUT_INVALID' }
      );
    args.deliveryIntent = deliveryIntent(args);
    delete args.queue;
    delete args.steer;
  }
  if (
    options.includes('workspace') &&
    args.action !== 'recent' &&
    (!args.nodeId || !args.workspaceId)
  )
    throw invalid(
      'Supply both --node ID and --workspace ID. Find IDs with marctl workspaces --query NAME.'
    );
  if (
    options.includes('message') &&
    (args.message === undefined) === (args.messageFile === undefined)
  )
    throw invalid('Provide exactly one message: -m TEXT, --message-file PATH or --stdin.');
  if (options.includes('session') && !args.sessionId && action !== 'search')
    throw new MarctlError('Provide the target session ID or --session ID.', {
      code: 'MARCTL_SESSION_INPUT_INVALID'
    });
  if (action === 'start' && !args.runner)
    throw new MarctlError('New sessions require --runner.', {
      code: 'MARCTL_SESSION_INPUT_INVALID'
    });
  return args;
}
// Only the CLI can read caller files. The relay accepts a typed command, not shell arguments.
export async function prepareWorkCommand(args, stdin) {
  const { message, messageFile, json, ...command } = args;
  if (['start', 'send'].includes(args.action)) command.clientMessageId = messageId(args);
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
