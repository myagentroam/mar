import { randomBytes } from 'node:crypto';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type {
  ConnectorCredentialRequest,
  ConnectorCredentialResponse
} from '@myagentroam/protocol';

export type ConnectorCredentialResolver = (
  request: ConnectorCredentialRequest,
  signal: AbortSignal
) => Promise<ConnectorCredentialResponse>;
export interface ConnectorCredentialIpcRegistration {
  readonly config: Readonly<Record<string, string | boolean>>;
  readonly allowedNames: readonly string[];
  resolve(name: string, signal: AbortSignal): Promise<ConnectorCredentialResponse>;
}
interface Registration extends ConnectorCredentialIpcRegistration {
  readonly lifetime: AbortController;
}

/** One lazy Node-owned loopback listener. Each script binding owns one registration;
 * credentials are resolved on demand, never retained by the HTTP layer. */
export class ConnectorCredentialIpcService {
  readonly #registrations = new Map<string, Registration>();
  #server?: Server;
  #starting: Promise<string> | undefined;
  #endpoint: string | undefined;
  #closed = false;

  get endpoint() {
    return this.#endpoint;
  }

  async register(input: ConnectorCredentialIpcRegistration) {
    const endpoint = await this.start();
    if (this.#closed) throw new Error('CONNECTOR_CREDENTIAL_SERVICE_CLOSED');
    const handle = randomBytes(24).toString('base64url');
    const lifetime = new AbortController();
    this.#registrations.set(handle, { ...input, lifetime });
    return {
      endpoint,
      handle,
      release: async () => {
        this.#registrations.delete(handle);
        lifetime.abort();
      }
    };
  }

  async start(): Promise<string> {
    if (this.#closed) throw new Error('CONNECTOR_CREDENTIAL_SERVICE_CLOSED');
    if (this.#endpoint) return this.#endpoint;
    return (this.#starting ??= this.#listen().finally(() => {
      this.#starting = undefined;
    }));
  }

  async #listen() {
    const server = createServer((request, reply) => {
      reply.setHeader('Cache-Control', 'private, no-store');
      const auth = request.headers.authorization;
      const registration = auth?.startsWith('Bearer ')
        ? this.#registrations.get(auth.slice(7))
        : undefined;
      if (!registration) {
        reply.writeHead(401).end();
        return;
      }
      if (request.method !== 'GET') {
        reply.writeHead(405).end();
        return;
      }
      if (request.url === '/config') {
        reply
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify(registration.config));
        return;
      }
      const name = /^\/credentials\/([A-Za-z][A-Za-z0-9_-]*)$/u.exec(request.url ?? '')?.[1];
      if (!name || !registration.allowedNames.includes(name)) {
        reply.writeHead(404).end();
        return;
      }
      void this.#read(registration, name, reply);
    });
    this.#server = server;
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('CONNECTOR_CONTEXT_UNAVAILABLE');
    this.#endpoint = `http://127.0.0.1:${address.port}`;
    return this.#endpoint;
  }

  async #read(registration: Registration, name: string, reply: ServerResponse) {
    const disconnected = new AbortController();
    reply.once('close', () => disconnected.abort());
    const signal = AbortSignal.any([
      registration.lifetime.signal,
      disconnected.signal,
      AbortSignal.timeout(15000)
    ]);
    const cancel = () => {
      if (!reply.destroyed && !reply.writableEnded) reply.writeHead(403).end();
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const { value } = await registration.resolve(name, signal);
      if (!signal.aborted)
        reply.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end(value);
    } catch {
      cancel();
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    for (const { lifetime } of this.#registrations.values()) lifetime.abort();
    this.#registrations.clear();
    await this.#starting?.catch(() => undefined);
    this.#endpoint = undefined;
    const server = this.#server;
    if (server?.listening) {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
  }
}
