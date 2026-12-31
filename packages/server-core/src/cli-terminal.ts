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

export interface TerminalTicketIssuer {
  createTerminalTicket(input: {
    readonly nodeId: string;
    readonly terminalId: string;
    readonly user: UserNodeAuthorization;
    readonly afterSequence?: number;
    readonly computer?: boolean;
    readonly delegated?: boolean;
    readonly cli?: boolean;
  }): { readonly ticket: string };
}
export function createNodeAccess(input: {
  nodeControl: CliTerminalDependencies['nodeControl'] & TerminalTicketIssuer;
  listNodes: () => Promise<readonly { id: string; disabled: boolean }[]>;
  canUseNode: (userId: number, nodeId: string) => Promise<boolean>;
}) {
  const { nodeControl } = input;
  const authorizedNode = async (user: UserNodeAuthorization, nodeId: string) =>
    (await input.canUseNode(user.userId, nodeId)) &&
    (await input.listNodes()).some((node) => node.id === nodeId && !node.disabled);

  async function openComputer(
    user: UserNodeAuthorization,
    nodeId: string,
    apiVersion: 2 | undefined,
    delegated: boolean
  ) {
    let terminalId: string | undefined;
    try {
      if (!(await authorizedNode(user, nodeId))) throw new Error('RESOURCE_ACCESS_DENIED');
      const opened = await nodeControl.requestNode(
        nodeId,
        'computer.use.open',
        apiVersion === undefined ? {} : { apiVersion },
        user
      );
      const terminal = (opened as { terminal?: { id?: unknown } } | null)?.terminal;
      if (typeof terminal?.id !== 'string') throw new Error('TERMINAL_OPEN_RESPONSE_INVALID');
      // v2 clients must not send v2 actions to a v1 (PyAutoGUI) Node. Their
      // frames cannot be polyfilled, so refuse before a ticket is issued.
      const openedVersion = (opened as { apiVersion?: unknown } | null)?.apiVersion;
      if (apiVersion === 2 && openedVersion !== 2) {
        await nodeControl
          .requestNode(nodeId, 'terminal.close', { terminalId: terminal.id }, user)
          .catch(() => undefined);
        terminalId = undefined;
        throw new Error('COMPUTER_USE_NODE_VERSION_UNSUPPORTED');
      }
      terminalId = terminal.id;
      const { ticket } = nodeControl.createTerminalTicket({
        nodeId,
        terminalId,
        user,
        computer: true,
        cli: true,
        ...(delegated ? { delegated: true } : {})
      });
      return { terminalId, ticket };
    } catch (error) {
      if (terminalId !== undefined && user !== undefined && typeof nodeId === 'string')
        await nodeControl
          .requestNode(nodeId, 'terminal.close', { terminalId }, user)
          .catch(() => undefined);
      throw error;
    }
  }
  return { authorizedNode, openComputer };
}
