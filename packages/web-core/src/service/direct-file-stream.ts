import {
  issueConversationFileTicket,
  type ConversationStreamRequest
} from './conversation-file-transport.js';
import type { NodeStream } from '@myagentroam/protocol/node-stream';
import type { NodeStreamOpen } from '@myagentroam/protocol/node-stream-mux';
import { ApiError } from '../util/api-error.js';
import type { WorkbenchHttpService } from './workbench-http-service.js';
import type { BrowserFileStreamRequest } from './workbench-node-connection-service.js';

/** Redeems a file ticket for the chosen ICE carrier; HTTP never carries file bytes. */
export async function openDirectFile(
  request: WorkbenchHttpService['request'],
  path: {
    readonly closed: boolean;
    openStream(open: NodeStreamOpen, signal: AbortSignal): Promise<NodeStream | undefined>;
  },
  nodeId: string,
  transportId: string,
  input: BrowserFileStreamRequest | ConversationStreamRequest,
  signal: AbortSignal,
  connectionId?: string
): Promise<NodeStream | undefined> {
  const { kind } = input;
  const browser = 'issueTicket' in input;
  if (!browser && !connectionId) return undefined;
  const ticket = browser
    ? await input.issueTicket(signal)
    : await issueConversationFileTicket(request, nodeId, input, signal);
  signal.throwIfAborted();
  if (path.closed) return undefined;
  const url = browser
    ? '/api/browser/direct-file-streams'
    : '/api/conversations/direct-file-streams';
  const release = () => {
    void request(url, { method: 'DELETE', body: JSON.stringify({ ticket }) }).catch(
      () => undefined
    );
  };
  try {
    const grant = await request<{ grant: string } | { available: false }>(url, {
      method: 'POST',
      body: JSON.stringify({
        kind,
        ticket,
        nodeId,
        transportId,
        ...(!browser && { connectionId })
      }),
      signal
    }).then(
      (prepared) => ('grant' in prepared ? prepared.grant : undefined),
      (error: unknown) => {
        if (browser && error instanceof ApiError && error.code === 'BROWSER_ICE_UNAVAILABLE')
          return undefined;
        throw error;
      }
    );
    signal.throwIfAborted();
    if (grant === undefined) return undefined;
    const stream = await path.openStream({ kind, grant }, signal);
    // Release the old grant before the alternate path requests a fresh ticket.
    if (stream === undefined) release();
    else void stream.finished.then(release, release);
    return stream;
  } catch (error) {
    release();
    throw error;
  }
}
