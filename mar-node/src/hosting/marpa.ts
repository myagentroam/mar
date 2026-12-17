import { z } from 'zod';
import { AgentError } from '@myagentroam/agent';
import {
  personalAgentCommandSchema,
  type PersonalAgentCommand,
  type PersonalAgentRequest
} from '@myagentroam/protocol';
export type PersonalAgentRelay = (
  request: PersonalAgentRequest,
  signal: AbortSignal
) => Promise<unknown>;
export type Marpa = (command: PersonalAgentCommand, signal: AbortSignal) => Promise<unknown>;
const usage = `marpa nodes [--query ID_OR_NAME]
marpa overview
marpa runs list [--active | --attention | --failed] [--since ISO_TIME] [--limit 1-20] [--cursor CURSOR]
marpa notifications list [--unread] [--since ISO_TIME] [--limit 1-20] [--cursor CURSOR]
marpa notifications list --id ID
marpa ssh HOST [COMMAND ...]
marpa scp [-pq] SOURCE DESTINATION
marpa subscribe --node ID --workspace ID --session ID --turn ID [--reason TEXT]
marpa subscriptions
marpa unsubscribe --subscription ID
marpa workspaces [--node ID] [--query NAME]
marpa agents start --node ID --workspace ID --runner NAME --request-id ID [--wake [--reason TEXT]] --stdin
marpa agents send --node ID --workspace ID --session ID --request-id ID [--queue | --steer] [--wake [--reason TEXT]] --stdin
marpa agents stop --node ID --workspace ID --session ID --run ID
marpa agents goal get --node ID --workspace ID --session ID
marpa agents goal set --node ID --workspace ID --session ID --stdin
marpa agents goal clear --node ID --workspace ID --session ID
marpa agents list --node ID --workspace ID [--query NAME] [--cursor CURSOR]
marpa agents list --all [--query TEXT] [--limit 1-20]
marpa agents view --node ID --workspace ID --session ID [--questions]
marpa agents question answer --node ID --workspace ID --session ID --run ID --question ID --stdin
marpa agents search --node ID --workspace ID [--session ID] --query TEXT
marpa agents history --node ID --workspace ID --session ID (--page [--cursor CURSOR] | --message REF | --turn ID | --input CLIENT_MESSAGE_ID)
marpa agents approval show --node ID --workspace ID --session ID --run ID --approval ID
marpa agents approval decide --node ID --workspace ID --session ID --run ID --approval ID --decision approve|reject
`
  .trim()
  .split('\n');
function help(args: string[]) {
  if (args.at(-1) !== '--help' || args.slice(0, -1).some((arg) => arg.startsWith('--'))) return;
  const path = args.slice(0, -1).join(' ');
  const lines = usage.filter(
    (line) => !path || line === 'marpa ' + path || line.startsWith('marpa ' + path + ' ')
  );
  if (lines.length) return lines.join('\n');
}
const input = z.strictObject({
  argv: z.array(z.string().max(4096)).min(1).max(32),
  stdin: z.string().optional()
});
const flags = new Map([
  ['--id', 'id'],
  ['--limit', 'limit'],
  ['--since', 'since'],
  ['--question', 'requestId'],
  ['--subscription', 'subscriptionId'],
  ['--runner', 'runner'],
  ['--reason', 'reason'],
  ['--request-id', 'clientMessageId'],
  ['--node', 'nodeId'],
  ['--workspace', 'workspaceId'],
  ['--session', 'sessionId'],
  ['--cursor', 'cursor'],
  ['--query', 'query'],
  ['--message', 'messageRef'],
  ['--turn', 'turnId'],
  ['--input', 'clientMessageId'],
  ['--run', 'runId'],
  ['--approval', 'approvalId'],
  ['--decision', 'decision']
]);
export function parseMarpa(args: string[], stdin?: string): PersonalAgentCommand | undefined {
  const agent = args[0] === 'agents';
  const grouped = agent && ['approval', 'goal', 'question'].includes(args[1] ?? '');
  const listing = args[0] === 'runs' || args[0] === 'notifications';
  if (listing && args[1] !== 'list') return;
  const action = grouped ? args[1] + '.' + args[2] : args[agent ? 1 : 0];
  if (
    !action ||
    agent ===
      [
        'nodes',
        'overview',
        'runs',
        'notifications',
        'workspaces',
        'subscribe',
        'subscriptions',
        'unsubscribe'
      ].includes(action)
  )
    return;
  if (
    !grouped &&
    (action.includes('.') || action === 'questions' || action === 'recent' || action === 'terminal')
  )
    return;
  const command: Record<string, unknown> = { action };

  for (let i = grouped ? 3 : agent || listing ? 2 : 1; i < args.length;) {
    const option = args[i++]!;
    if (action === 'list' && option === '--all' && command.action === 'list') {
      command.action = 'recent';
      continue;
    }
    if (action === 'view' && option === '--questions' && command.action === 'view') {
      command.action = 'questions';
      continue;
    }
    if (
      ['--unread', '--active', '--attention', '--failed'].includes(option) &&
      !command[option.slice(2)]
    ) {
      command[option.slice(2)] = true;
      continue;
    }
    if (option === '--stdin' && stdin !== undefined && command.content === undefined) {
      command.content = stdin;
      continue;
    }
    if ((option === '--queue' || option === '--steer') && !command.deliveryIntent) {
      command.deliveryIntent = option === '--steer' ? 'SEND' : 'QUEUE';
      continue;
    }
    if ((option === '--page' || option === '--wake') && !command[option.slice(2)]) {
      command[option.slice(2)] = true;
      continue;
    }
    if (
      (option === '--input' && action !== 'history') ||
      (option === '--request-id' && action !== 'start' && action !== 'send')
    )
      return;
    const flag = flags.get(option);
    const value = args[i++];
    if (!flag || !value || flag in command) return;
    if (flag === 'limit' && !/^[1-9]\d?$/.test(value)) return;
    command[flag] = flag === 'limit' ? Number(value) : value;
  }
  if (stdin !== undefined && command.content === undefined) return;
  if (action === 'question.answer') {
    if (typeof command.content !== 'string' || command.content.length > 100000) return;
    try {
      command.answers = JSON.parse(command.content);
    } catch {
      return;
    }
    delete command.content;
  }
  if (action === 'send') command.deliveryIntent ??= 'QUEUE';
  return personalAgentCommandSchema.safeParse(command).data;
}
/** A single command boundary for every process in the Agent Run. */
export function createMarpa(invoke: Marpa) {
  const attempts = new Map<string, 'inspected' | 'attempted'>();
  return async (request: unknown, signal: AbortSignal) => {
    signal.throwIfAborted();
    const parsed = input.safeParse(request).data;
    const args = parsed?.argv;
    const instructions = args && help(args);
    if (instructions) return instructions;
    const command = args && parseMarpa(args, parsed?.stdin);
    if (!command)
      throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', 'Invalid marpa arguments. Use --help.');
    if (
      command.action === 'questions' ||
      command.action === 'question.answer' ||
      command.action === 'approval.show' ||
      command.action === 'approval.decide'
    ) {
      const key = (kind: string, runId: string, id: string) =>
        JSON.stringify([kind, command.nodeId, command.workspaceId, command.sessionId, runId, id]);
      const inspect = (id: string) => {
        if (!attempts.has(id)) attempts.set(id, 'inspected');
      };
      let answerKey: string | undefined;
      if (command.action === 'question.answer' || command.action === 'approval.decide') {
        const question = command.action === 'question.answer';
        const id = question
          ? key('question', command.runId, command.requestId)
          : key('approval', command.runId, command.approvalId);
        const state = attempts.get(id);
        if (state !== 'inspected')
          throw new AgentError(
            'MAR_AGENT_TOOL_INPUT_INVALID',
            state === 'attempted'
              ? 'Decision already attempted. Check work history instead of retrying.'
              : question
                ? 'Inspect this request with agents view --questions first.'
                : 'Inspect this pending approval with agents approval show first.'
          );
        // Losing the response does not mean that the target did not execute the write.
        if (question) answerKey = id;
        attempts.set(id, 'attempted');
      }
      let result: unknown;
      try {
        result = await invoke(command, signal);
      } catch (error) {
        // Only a structured validation rejection establishes that no answer was consumed.
        if (answerKey && error instanceof AgentError && error.code === 'USER_INPUT_INVALID')
          attempts.set(answerKey, 'inspected');
        throw error;
      }
      if (command.action === 'approval.show')
        inspect(key('approval', command.runId, command.approvalId));
      if (command.action === 'questions') {
        const page = z
          .object({
            workspaceId: z.literal(command.workspaceId),
            sessionId: z.literal(command.sessionId),
            runId: z.string(),
            requests: z.array(z.object({ requestId: z.string() }))
          })
          .safeParse(result).data;
        if (page) for (const r of page.requests) inspect(key('question', page.runId, r.requestId));
      }
      return JSON.stringify(result);
    }
    return JSON.stringify(await invoke(command, signal));
  };
}
