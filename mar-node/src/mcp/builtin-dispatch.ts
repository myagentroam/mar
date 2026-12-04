import { AsyncLocalStorage } from 'node:async_hooks';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  isJSONRPCRequest,
  type JSONRPCMessage,
  type RequestId
} from '@modelcontextprotocol/sdk/types.js';

interface RequestContext<Claims> {
  readonly claims: Claims;
  readonly signal: AbortSignal;
  readonly reply: (message: JSONRPCMessage) => Promise<void>;
}

/** Shares the tool-only MCP protocol across stateless HTTP exchanges, not across MCP sessions. */
export class BuiltinMcpDispatch<Claims> implements Transport {
  readonly #request = new AsyncLocalStorage<RequestContext<Claims>>();
  #nextId = 0;
  onmessage?: NonNullable<Transport['onmessage']>;
  onclose?: NonNullable<Transport['onclose']>;

  context(): Pick<RequestContext<Claims>, 'claims' | 'signal'> {
    const { claims, signal } = this.#request.getStore()!;
    signal.throwIfAborted();
    return { claims, signal };
  }

  bind(http: Transport, claims: Claims, signal: AbortSignal): void {
    http.onmessage = (incoming) => {
      // These servers don't send requests or hold client state. Notifications cannot
      // target another HTTP exchange; closing this exchange cancels its own requests.
      if (!isJSONRPCRequest(incoming)) return;
      const id = ++this.#nextId;
      const originalId: RequestId = incoming.id;
      const cancel = () =>
        this.onmessage?.({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: id }
        });
      if (signal.aborted) return;
      signal.addEventListener('abort', cancel, { once: true });
      this.#request.run(
        {
          claims,
          signal,
          reply: async (reply) => {
            if (!('id' in reply) || reply.id !== id || signal.aborted) return;
            signal.removeEventListener('abort', cancel);
            await http.send({ ...reply, id: originalId });
          }
        },
        () => this.onmessage?.({ ...incoming, id })
      );
    };
  }

  async send(message: JSONRPCMessage): Promise<void> {
    await this.#request.getStore()?.reply(message);
  }

  async start(): Promise<void> {}

  async close(): Promise<void> {
    this.onclose?.();
  }
}
