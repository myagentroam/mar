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
const usage = `marpa nodes
marpa exec --node ID --workspace ID --stdin
marpa upload --node ID --workspace ID --path PATH [--overwrite]
marpa download --node ID --workspace ID --path PATH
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
marpa agents view --node ID --workspace ID --session ID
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
  stdin: z.string().optional(),
  part: z.unknown().optional()
});
const flags = new Map([
  ['--subscription', 'subscriptionId'],
  ['--runner', 'runner'],
  ['--reason', 'reason'],
  ['--request-id', 'clientMessageId'],
  ['--path', 'path'],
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
export function parseMarpa(
  args: string[],
  stdin?: string,
  part?: unknown
): PersonalAgentCommand | undefined {
  const agent = args[0] === 'agents';
  const grouped = agent && (args[1] === 'approval' || args[1] === 'goal');
  const action = grouped ? args[1] + '.' + args[2] : args[agent ? 1 : 0];
  if (
    !action ||
    agent ===
      [
        'nodes',
        'workspaces',
        'subscribe',
        'subscriptions',
        'unsubscribe',
        'exec',
        'upload',
        'download'
      ].includes(action)
  )
    return;
  if (!grouped && action.includes('.')) return;
  const command: Record<string, string | true> = { action };
  let overwrite = false;
  for (let i = grouped ? 3 : agent ? 2 : 1; i < args.length;) {
    const option = args[i++]!;
    if (action === 'upload' && option === '--overwrite' && !overwrite) {
      overwrite = true;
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
    command[flag] = value;
  }
  if (stdin !== undefined && command.content === undefined) return;
  if (action === 'send') command.deliveryIntent ??= 'QUEUE';
  // Interpret overwrite only as a standalone option, never by scanning flag values.
  if (
    action === 'upload' &&
    part &&
    typeof part === 'object' &&
    'kind' in part &&
    part.kind === 'create'
  )
    part = { ...part, overwrite };
  return personalAgentCommandSchema.safeParse(part === undefined ? command : { ...command, part })
    .data;
}
/** A single command boundary for every process in the Agent Run. */
export function createMarpa(invoke: Marpa) {
  const approvals = new Map<string, 'inspected' | 'attempted'>();
  return async (request: unknown, signal: AbortSignal) => {
    signal.throwIfAborted();
    const parsed = input.safeParse(request).data;
    const args = parsed?.argv;
    const instructions = args && help(args);
    if (instructions) return instructions;
    const command = args && parseMarpa(args, parsed?.stdin, parsed?.part);
    if (!command)
      throw new AgentError('MAR_AGENT_TOOL_INPUT_INVALID', 'Invalid marpa arguments. Use --help.');
    if (command.action === 'approval.show' || command.action === 'approval.decide') {
      const key = JSON.stringify([
        command.nodeId,
        command.workspaceId,
        command.sessionId,
        command.runId,
        command.approvalId
      ]);
      if (command.action === 'approval.decide') {
        const state = approvals.get(key);
        if (state !== 'inspected')
          throw new AgentError(
            'MAR_AGENT_TOOL_INPUT_INVALID',
            state === 'attempted'
              ? 'Decision already attempted. Check work history instead of retrying.'
              : 'Inspect this pending approval with agents approval show first.'
          );
        // A lost response is not evidence that the target did not execute the decision.
        approvals.set(key, 'attempted');
      }
      const result = await invoke(command, signal);
      if (command.action === 'approval.show' && !approvals.has(key))
        approvals.set(key, 'inspected');
      return JSON.stringify(result);
    }
    return JSON.stringify(await invoke(command, signal));
  };
}
