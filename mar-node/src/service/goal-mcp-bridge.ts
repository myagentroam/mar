import { goalModelResult, goalToolDescriptions } from './builtin-tool-results.js';
import { z } from 'zod';
import { BuiltinMcpEndpoint, mcpResult } from '../mcp/builtin-endpoint.js';
import { McpCapabilityToken } from '../mcp/capability-token.js';
import { NODE_MCP } from '../mcp/naming.js';
import type { GoalRuntime } from './goal-runtime.js';

const capabilitySchema = z.object({
  executionId: z.string(),
  sessionId: z.string(),
  workspaceId: z.string(),
  userId: z.number().int().positive().optional(),
  goalId: z.string(),
  revision: z.number().int().nonnegative()
});
type GoalCapability = z.infer<typeof capabilitySchema>;

/** Owns signed Goal scope and revision checks; the HTTP endpoint owns transport. */
export class GoalMcpBridge {
  private readonly tokens = new McpCapabilityToken(NODE_MCP.goal.name, capabilitySchema);
  private readonly endpoint = new BuiltinMcpEndpoint({
    name: NODE_MCP.goal.name,
    callers: {
      [NODE_MCP.goal.tools.get]: ['direct', 'programmatic'],
      [NODE_MCP.goal.tools.update]: ['direct', 'programmatic']
    },
    verify: (token) => this.tokens.verify(token),
    register: (server, context) => {
      server.registerTool(
        NODE_MCP.goal.tools.get,
        {
          description: goalToolDescriptions.get
        },
        async () => {
          const goal = this.current(this.scope(context().claims));
          return mcpResult(goalModelResult(goal));
        }
      );
      server.registerTool(
        NODE_MCP.goal.tools.update,
        {
          description: goalToolDescriptions.update,
          inputSchema: {
            status: z.enum(['completed', 'blocked']),
            newBlocker: z.boolean().optional().describe(goalToolDescriptions.newBlocker)
          }
        },
        async ({ status, newBlocker }) => {
          const capability = this.scope(context().claims);
          this.current(capability);
          const goal = this.goals.update(
            capability.sessionId,
            capability.goalId,
            capability.revision,
            status,
            newBlocker
          );
          this.changed(capability.sessionId);
          const result =
            goal.status === 'active'
              ? goal
              : { ...goal, elapsedWallMs: this.goals.elapsedWallMs(goal) };
          return mcpResult(goalModelResult(result, 'update'));
        }
      );
    }
  });

  constructor(
    private readonly goals: GoalRuntime,
    private readonly changed: (sessionId: string) => void,
    private readonly resolveExecution: (capability: GoalCapability) => string | undefined
  ) {}

  prepare(capability: GoalCapability) {
    return this.endpoint.descriptor(this.tokens.sign(capability));
  }
  close() {
    return this.endpoint.close();
  }

  private scope(claims: GoalCapability): GoalCapability {
    const sessionId = this.resolveExecution(claims);
    if (sessionId === undefined) throw new Error('GOAL_CAPABILITY_STALE');
    return { ...claims, sessionId };
  }

  private current(capability: GoalCapability) {
    const goal = this.goals.get(capability.sessionId);
    if (
      goal === undefined ||
      goal.id !== capability.goalId ||
      goal.revision !== capability.revision
    )
      throw new Error('GOAL_CAPABILITY_STALE');
    return goal;
  }
}
