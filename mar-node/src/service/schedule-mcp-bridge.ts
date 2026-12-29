import { scheduleModelResult } from './builtin-tool-results.js';
import { AgentError } from '@myagentroam/agent';
import { z } from 'zod';
import { scheduleToolInputs, type AutomationToolRequest } from '@myagentroam/protocol';
import { BuiltinMcpEndpoint, mcpResult } from '../mcp/builtin-endpoint.js';
import { NODE_MCP } from '../mcp/naming.js';
import { McpCapabilityToken } from '../mcp/capability-token.js';
import { scheduleToolDescriptions } from './builtin-tool-contracts.js';

const capabilitySchema = z.object({
  executionId: z.string(),
  sessionId: z.string(),
  workspaceId: z.string(),
  actorUserId: z.number().int().positive()
});
type Capability = z.infer<typeof capabilitySchema>;

type Action = AutomationToolRequest['command']['action'];

const scope =
  'In this MAR-managed Workspace conversation, this tool only manages its MAR automations and their time rules, not system cron, CI, or other projects. ';
/** Serializes calls for the same Execution so later reads observe earlier writes. */
export class ScheduleMcpBridge {
  readonly #tokens = new McpCapabilityToken(NODE_MCP.schedule.name, capabilitySchema);
  readonly #pending = new Map<string, Promise<unknown>>();
  readonly #endpoint = new BuiltinMcpEndpoint({
    name: NODE_MCP.schedule.name,
    // Keep scheduling schemas behind Tool Search without changing either caller path.
    exposure: 'deferred',
    instructions:
      'Create, list, inspect and update scheduled tasks in this conversation and view their run history.',
    callers: Object.fromEntries(
      Object.values(NODE_MCP.schedule.tools).map((tool) => [tool, ['direct', 'programmatic']])
    ),
    verify: (token) => this.#tokens.verify(token),
    register: (server, context) => {
      for (const key of Object.keys(scheduleToolInputs) as (keyof typeof scheduleToolInputs)[]) {
        const tool = NODE_MCP.schedule.tools[key];
        server.registerTool<z.ZodType, z.ZodType>(
          tool,
          {
            description: scope + scheduleToolDescriptions[key],
            inputSchema: scheduleToolInputs[key]
          },
          async (args, extra) => {
            const { claims, signal } = context();
            const result = await this.#dispatch(
              claims,
              key,
              args,
              AbortSignal.any([signal, extra.signal])
            );
            return mcpResult(scheduleModelResult(key, result));
          }
        );
      }
    }
  });

  constructor(
    private readonly resolveExecution: (capability: Capability) => Promise<string | undefined>,
    private readonly invoke: (
      scope: Pick<Capability, 'sessionId' | 'workspaceId' | 'actorUserId'>,
      action: Action,
      payload: unknown,
      signal: AbortSignal
    ) => Promise<unknown>
  ) {}

  prepare(capability: Capability) {
    return this.#endpoint.descriptor(this.#tokens.sign(capability));
  }
  close() {
    return this.#endpoint.close();
  }

  async #dispatch(claims: Capability, action: Action, args: unknown, signal: AbortSignal) {
    const key = claims.executionId;
    const prior = this.#pending.get(key);
    const cancelled = Promise.withResolvers<never>();
    const abort = () => cancelled.reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    const task = (async () => {
      await prior?.catch(() => undefined);
      signal.throwIfAborted();
      const sessionId = await this.resolveExecution(claims);
      if (sessionId === undefined) throw new Error('SCHEDULE_CAPABILITY_STALE');
      signal.throwIfAborted();
      // From here the controller owns creation cancellation and can identify a lost receipt.
      if (action === 'create') signal.removeEventListener('abort', abort);
      try {
        return await this.invoke(
          { sessionId, workspaceId: claims.workspaceId, actorUserId: claims.actorUserId },
          action,
          args,
          signal
        );
      } catch (error) {
        if (error instanceof AgentError && error.code === 'SCHEDULE_OUTCOME_UNKNOWN') throw error;
        if (error instanceof Error && /^[A-Z][A-Z0-9_]{0,127}$/u.test(error.message)) throw error;
        throw new Error('SCHEDULE_EXECUTION_FAILED');
      }
    })();
    // A lost reply never replays the operation. Release dispatch ordering after a disconnect;
    // the domain remains authoritative for any write already in progress.
    const reply = Promise.race([task, cancelled.promise]);
    const tail = prior ? prior.catch(() => undefined).then(() => reply) : reply;
    this.#pending.set(key, tail);
    const clear = () => {
      if (this.#pending.get(key) === tail) this.#pending.delete(key);
    };
    void tail.then(clear, clear);
    try {
      return await reply;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }
}
