import type { openNodeRelayPath } from '@myagentroam/protocol/node-relay-path';
export function connectCliNodeRelay(
  input: { serverUrl: string; nodeId: string; terminalTicket: string },
  signal: AbortSignal
): ReturnType<typeof openNodeRelayPath>;
