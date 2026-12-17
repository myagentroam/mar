import type { TerminalCopy } from '@myagentroam/protocol';
import type { UserNodeAuthorization } from './node-access-contracts.js';
import type { MarctlUserCredentials, MarctlServerUrlForNode } from './marctl-user-credentials.js';
import type { TerminalRelayOptions } from './terminal-relay-service.js';

interface CliTerminalDependencies {
  readonly nodeControl: Pick<TerminalRelayOptions, 'requestNode'>;
  readonly secrets: {
    resolve(
      userId: number,
      nodeId: string
    ): Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>;
  };
  readonly userCredentials: Pick<MarctlUserCredentials, 'environment'>;
  readonly publicOrigin: string | undefined;
  readonly marctlServerUrlForNode?: MarctlServerUrlForNode;
}

/** Both CLI identities use the same target environment and terminal operations. Copy never gets a shell environment. */
export async function openCliTerminal(
  input: CliTerminalDependencies,
  user: UserNodeAuthorization,
  target: {
    nodeId: string;
    rows?: number;
    cols?: number;
    command?: string | undefined;
    copy?: TerminalCopy | undefined;
  }
) {
  const { nodeId, rows, cols, command, copy } = target;
  const result = await input.nodeControl.requestNode(
    nodeId,
    copy ? 'terminal.copy.open' : command === undefined ? 'terminal.open' : 'terminal.command.open',
    copy
      ? { copy }
      : {
          rows,
          cols,
          ...(command === undefined ? {} : { command }),
          secretEnvironment: {
            ...(await input.secrets.resolve(user.userId, nodeId)),
            ...(await input.userCredentials.environment(
              user,
              (await input.marctlServerUrlForNode?.(nodeId)) ?? input.publicOrigin
            ))
          }
        },
    user
  );
  const terminalId = (result as { terminal?: { id?: unknown } } | null)?.terminal?.id;
  if (typeof terminalId !== 'string' || !terminalId)
    throw new Error('TERMINAL_OPEN_RESPONSE_INVALID');
  return terminalId;
}
