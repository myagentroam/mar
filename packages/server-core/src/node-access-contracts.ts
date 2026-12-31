import type { PreparedExecution } from '@myagentroam/protocol';

export interface NodeResourceScope {
  readonly nodeId: string;
  readonly workspaceId?: string;
}

export interface NodeOperationScope extends Partial<NodeResourceScope> {
  readonly userId?: number;
}

/** Select affected operations, not carriers. A Node change also covers its Workspaces. */
export function matchesNodeOperation(
  scope: NodeOperationScope,
  target: NodeResourceScope & { readonly userId: number }
): boolean {
  return (
    (scope.userId === undefined || scope.userId === target.userId) &&
    (scope.nodeId === undefined || scope.nodeId === target.nodeId) &&
    (scope.workspaceId === undefined || scope.workspaceId === target.workspaceId)
  );
}

export interface UserNodeAuthorization {
  /** Server-prepared resources for this dispatch, separate from its operation data. */
  readonly preparedExecution?: PreparedExecution;
  readonly userId: number;
  readonly sessionHash: string;
  /** Set only on authenticated marctl Workbench connections. */
  readonly cliTerminal?: true;
  /** Server-only context; never forwarded as a Node credential field. */
  readonly workspaceId?: string;
  /** Server-verified marctl caller; never derived from a request body or environment. */
  readonly marctlCaller?:
    | { readonly type: 'terminal' }
    | { readonly type: 'workspace' }
    | { readonly type: 'execution'; readonly sessionId: string; readonly executionId: string }
    | { readonly type: 'execution'; readonly sessionId: string; readonly bindingId: string };
}

export type NodeRequestAuthorization = (
  userId: number,
  nodeId: string,
  operation: string,
  data: unknown,
  workspaceId?: string
) => boolean | Promise<boolean>;
