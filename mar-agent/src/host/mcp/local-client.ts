import { AgentError } from '../../error.js';
import type { McpToolCallContext, McpToolCatalog, ToolCall } from '../../tools/contracts.js';
import type { McpServerConfiguration } from './configuration.js';
import {
  MarAgentMcpClientCache,
  type MarAgentMcpClientLease,
  type MarAgentMcpProcessOptions
} from './mcp-client-pool.js';

/** Owns one Host's lazy MCP leases; the cache owns connections shared across Hosts. */
export class LocalMcpClient {
  readonly #cache: MarAgentMcpClientCache;
  #lease: Promise<readonly MarAgentMcpClientLease[]> | undefined;
  #active: readonly MarAgentMcpClientLease[] = [];
  #closed = false;

  constructor(
    private readonly options: {
      readonly servers: readonly McpServerConfiguration[];
      readonly cwd: string;
      readonly clientCache?: MarAgentMcpClientCache;
      readonly connection?: Omit<MarAgentMcpProcessOptions, 'signal'>;
    }
  ) {
    this.#cache = options.clientCache ?? new MarAgentMcpClientCache();
  }

  async prepare(signal: AbortSignal): Promise<void> {
    if (this.#closed) throw new AgentError('MAR_AGENT_MCP_FAILED', 'MCP client is closed.');
    if (!this.#lease) {
      this.#lease = this.#acquire(signal).then(
        (leases) => (this.#active = leases),
        (error: unknown) => {
          this.#lease = undefined;
          throw error;
        }
      );
    }
    const leases = await this.#lease;
    await Promise.all(
      leases.map((lease) => {
        const refresh = () => lease.pool.refreshForExecution(signal);
        return lease.withRequestHeaders?.(refresh) ?? refresh();
      })
    );
  }

  async #acquire(signal: AbortSignal): Promise<readonly MarAgentMcpClientLease[]> {
    const { servers, clientCache, connection, cwd } = this.options;
    const { processExecutor, owner, ...sharedConnection } = connection ?? {};
    const acquire = (
      group: readonly McpServerConfiguration[],
      reusable: boolean,
      acquisitionSignal = signal
    ) =>
      this.#cache.acquire(group, cwd, {
        ...(reusable ? sharedConnection : connection),
        reusable,
        signal: acquisitionSignal
      });
    if (!clientCache) return [await acquire(servers, false)];

    // An execution-bound process or credential must not evict its reusable neighbours.
    const isolated = servers.filter(
      (server) =>
        (server.transport === 'STDIO' && processExecutor !== undefined) ||
        (server.lifecycle === 'EXECUTION' && !server.requestScopedHeaders)
    );
    if (isolated.length === 0) return [await acquire(servers, true)];
    if (isolated.length === servers.length) return [await acquire(servers, false)];
    const lifetime = new AbortController();
    const acquisitionSignal = AbortSignal.any([signal, lifetime.signal]);
    const acquisitions = [
      acquire(
        servers.filter((server) => !isolated.includes(server)),
        true,
        acquisitionSignal
      ),
      acquire(isolated, false, acquisitionSignal)
    ];
    try {
      return await Promise.all(acquisitions);
    } catch (error) {
      lifetime.abort();
      await Promise.allSettled(
        acquisitions.map(async (acquisition) => (await acquisition).release())
      );
      throw error;
    }
  }

  catalog(): McpToolCatalog {
    if (this.#active.length === 1) return this.#active[0]!.pool.catalog();
    const catalogs = this.#active.map((lease) => lease.pool.catalog());
    const tools = catalogs.flatMap((catalog) => catalog.tools);
    if (new Set(tools.map(({ definition }) => definition.name)).size !== tools.length)
      throw new AgentError('MAR_AGENT_MCP_FAILED', 'MCP tool names conflict.');
    return {
      revision: catalogs.map((catalog) => catalog.revision).join(':'),
      servers: catalogs.flatMap((catalog) => catalog.servers),
      tools
    };
  }

  call(call: ToolCall, signal: AbortSignal, context?: McpToolCallContext) {
    if (this.#active.length === 0 || this.#closed)
      throw new AgentError('MAR_AGENT_MCP_FAILED', 'MCP client is unavailable.');
    const [first, second] = this.#active;
    let lease = first!;
    if (second?.pool.hasTool(call.name)) {
      if (lease.pool.hasTool(call.name))
        throw new AgentError('MAR_AGENT_MCP_FAILED', 'MCP tool names conflict.');
      lease = second;
    }
    const invoke = () =>
      lease.pool.call(call.name, call.arguments, signal, context?.expectedTool, context?.caller);
    return lease.withRequestHeaders?.(invoke) ?? invoke();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const leases = await this.#lease?.catch(() => undefined);
    await Promise.all(leases?.map((lease) => lease.release()) ?? []);
  }
}
