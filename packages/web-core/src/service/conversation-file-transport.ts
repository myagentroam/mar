import { conversationFileUrl } from '../util/conversation-file-reference.js';
import type { ScopedHttpService } from './scoped-http-service.js';
import type { WorkbenchStreamRequest } from './workbench-node-connection-service.js';

export type ConversationStreamRequest = Extract<
  WorkbenchStreamRequest,
  { kind: 'conversation-file-upload' | 'conversation-file-download' }
>;

/** Discover only the selected Chat's carrier, never the host's Workspace manifest. */
export async function conversationGeneration(
  request: ScopedHttpService['request'],
  nodeId: string,
  conversationId: string
) {
  const result = await request<{ nodeGeneration?: string }>(
    `/api/nodes/${encodeURIComponent(nodeId)}/conversations/${encodeURIComponent(conversationId)}/direct-transport`
  );
  return result.nodeGeneration;
}

/** A fallback attempt must issue a fresh ticket with the exact same business request. */
export async function issueConversationFileTicket(
  http: ScopedHttpService['request'],
  nodeId: string,
  request: ConversationStreamRequest,
  signal: AbortSignal
) {
  let url: string;
  let input: object;
  const { kind } = request;
  if (kind === 'conversation-file-upload') {
    const { conversationId, uploadId } = request;
    url = `/api/nodes/${encodeURIComponent(nodeId)}/conversations/${encodeURIComponent(conversationId)}/uploads/${encodeURIComponent(uploadId)}/stream-ticket`;
    input = {};
  } else {
    const descriptor = request.descriptor;
    url = conversationFileUrl({ nodeId, ...descriptor }, 'stream-ticket');
    input = {
      range: descriptor.range,
      ...('path' in descriptor ? { path: descriptor.path } : {})
    };
  }
  const { ticket } = await http<{ ticket: string }>(url, {
    method: 'POST',
    body: JSON.stringify(input),
    signal
  });
  signal.throwIfAborted();
  return ticket;
}
