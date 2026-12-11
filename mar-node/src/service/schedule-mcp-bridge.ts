import { z } from 'zod';
import type { ZodTypeAny } from 'zod/v3';
import { scheduleToolInputs, type AutomationToolRequest } from '@myagentroam/protocol';
import { BuiltinMcpEndpoint, mcpResult } from '../mcp/builtin-endpoint.js';
import { NODE_MCP } from '../mcp/naming.js';
import { McpCapabilityToken } from '../mcp/capability-token.js';
import { scheduleTimeGuidance } from '../schedule-guidance.js';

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
const descriptions: Record<keyof typeof scheduleToolInputs, string> = {
  list: 'List automations for this conversation, including their time triggers.',
  get: 'Read one automation in this conversation, including its instructions and time triggers.',
  create:
    'Create a separate timed automation in the current conversation. The objective is what to do at each trigger, not how to schedule it. After creation, tell the user the next trigger and time zone from the receipt. If the outcome is uncertain, list tasks before trying again. ' +
    scheduleTimeGuidance,
  update:
    'Change only the selected automation. Read its current revision and time zone first. The objective is what to do at each trigger. Omit triggers when only the name or objective changes; if supplied, triggers replaces the full schedule. A once trigger requires an explicit date. A proposal is not applied until approved. On a revision conflict, read again before editing.',
  runs: 'List execution records for this automation in this conversation, newest first.'
};

/** Serializes calls for the same Execution so later reads observe earlier writes. */
export class ScheduleMcpBridge {
  readonly #tokens = new McpCapabilityToken(NODE_MCP.schedule.name, capabilitySchema);
  readonly #pending = new Map<string, Promise<unknown>>();
  readonly #endpoint = new BuiltinMcpEndpoint({
    name: NODE_MCP.schedule.name,
    callers: Object.fromEntries(
      Object.values(NODE_MCP.schedule.tools).map((tool) => [tool, ['direct', 'programmatic']])
    ),
    verify: (token) => this.#tokens.verify(token),
    register: (server, context) => {
      for (const key of Object.keys(scheduleToolInputs) as (keyof typeof scheduleToolInputs)[]) {
        const tool = NODE_MCP.schedule.tools[key];
        server.registerTool<ZodTypeAny, ZodTypeAny>(
          tool,
          {
            description: scope + descriptions[key],
            inputSchema: scheduleToolInputs[key] as unknown as ZodTypeAny
          },
          async (args, extra) => {
            const { claims, signal } = context();
            return mcpResult(
              await this.#dispatch(claims, key, args, AbortSignal.any([signal, extra.signal]))
            );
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
    const task = (async () => {
      await prior?.catch(() => undefined);
      signal.throwIfAborted();
      const sessionId = await this.resolveExecution(claims);
      if (sessionId === undefined) throw new Error('SCHEDULE_CAPABILITY_STALE');
      signal.throwIfAborted();
      try {
        return await this.invoke(
          { sessionId, workspaceId: claims.workspaceId, actorUserId: claims.actorUserId },
          action,
          args,
          signal
        );
      } catch (error) {
        if (error instanceof Error && /^[A-Z][A-Z0-9_]{0,127}$/u.test(error.message)) throw error;
        throw new Error('SCHEDULE_EXECUTION_FAILED');
      }
    })();
    // A lost reply never replays the operation. Release dispatch ordering after a disconnect;
    // the domain remains authoritative for any write already in progress.
    const cancelled = Promise.withResolvers<never>();
    const abort = () => cancelled.reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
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
