import { NodeConnector } from '../../../src/connector.js';

export function operation(
  connector: NodeConnector,
  operation: string,
  data: unknown
): Promise<unknown> {
  const input = data as Record<string, unknown>;
  const requestData =
    operation.startsWith('session.') && operation.includes('watch')
      ? {
          workbenchConnectionId: 'test-workbench-connection',
          watchId: 'test-session-watch',
          ...input
        }
      : data;
  return (
    connector as unknown as {
      executeNodeOperation(operation: string, data: unknown): Promise<unknown>;
    }
  ).executeNodeOperation(operation, requestData);
}
