import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isPlainRecord } from '../util/records.js';
import { BuiltinMcpDispatch } from './builtin-dispatch.js';
import type { ResolvedMcpServer } from './model.js';
import { NODE_MCP_VERSION } from './naming.js';

/** Owns a loopback MCP service for the Node lifetime. Request adapters hold no execution state. */
export class BuiltinMcpEndpoint<Claims extends object> {
  #listener?: Promise<{ server: Server; url: string }>;
  readonly #dispatch = new BuiltinMcpDispatch<Claims>();
  readonly #mcp: McpServer;

  constructor(
    private readonly options: {
      readonly name: string;
      readonly exposure?: ResolvedMcpServer['exposure'];
      readonly instructions?: string;
      readonly callers: NonNullable<ResolvedMcpServer['allowedToolCallers']>;
      readonly verify: (token: unknown) => Claims | undefined;
      readonly register: (
        server: McpServer,
        context: () => { claims: Claims; signal: AbortSignal }
      ) => void;
    }
  ) {
    this.#mcp = new McpServer(
      { name: options.name, version: NODE_MCP_VERSION },
      options.instructions === undefined ? undefined : { instructions: options.instructions }
    );
    options.register(this.#mcp, () => this.#dispatch.context());
  }

  async descriptor(token: string): Promise<ResolvedMcpServer> {
    this.#listener ??= this.#mcp.connect(this.#dispatch).then(
      () =>
        new Promise((resolve, reject) => {
          const server = createServer((req, res) => {
            void this.#serve(req, res).catch(() => {
              if (res.headersSent) res.destroy();
              else res.writeHead(500).end();
            });
          });
          server.once('error', reject);
          server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            if (address === null || typeof address === 'string')
              throw new Error('MCP_LISTENER_UNAVAILABLE');
            resolve({ server, url: `http://127.0.0.1:${address.port}/mcp` });
          });
        })
    );
    const { url } = await this.#listener;
    return {
      name: this.options.name,
      origin: 'BUILTIN',
      lifecycle: 'EXECUTION',
      transport: 'HTTP',
      url,
      headers: { Authorization: `Bearer ${token}` },
      requestScopedHeaders: true,
      exposure: this.options.exposure ?? 'direct',
      defaultToolCallers: ['direct'],
      allowedToolCallers: this.options.callers
    };
  }

  async #serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.host !== `127.0.0.1:${req.socket.localPort}`) {
      res.writeHead(403).end();
      return;
    }
    if (req.url !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' }).end();
      return;
    }
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== `http://127.0.0.1:${req.socket.localPort}`) {
      res.writeHead(403).end();
      return;
    }
    const token = req.headers.authorization;
    const claims = this.options.verify(token?.startsWith('Bearer ') ? token.slice(7) : undefined);
    if (claims === undefined) {
      res.writeHead(401).end();
      return;
    }
    const lifetime = new AbortController();
    res.once('close', () => lifetime.abort());
    const body = await readRequestBody(req, res);
    if (body === undefined || lifetime.signal.aborted) return;
    // The SDK HTTP adapter is per request; tool registration and protocol dispatch are not.
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    this.#dispatch.bind(transport as Transport, claims, lifetime.signal);
    await transport.handleRequest(req, res, body);
  }

  async close(): Promise<void> {
    const listener = await this.#listener;
    if (!listener) return;
    await new Promise<void>((resolve, reject) => {
      listener.server.close((error) => (error ? reject(error) : resolve()));
      listener.server.closeAllConnections();
    });
    await this.#mcp.close();
  }
}

export function mcpResult(value: unknown) {
  // MCP structuredContent is an object; text-only clients still receive the same JSON.
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    ...(isPlainRecord(value) ? { structuredContent: value } : {})
  };
}

async function readRequestBody(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > 256_000) {
      res.writeHead(413, { Connection: 'close' }).end();
      return;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) ?? null;
  } catch {
    res.writeHead(400).end();
  }
}
