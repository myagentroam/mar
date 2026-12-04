import { z } from 'zod';
import { BuiltinMcpEndpoint } from './builtin-endpoint.js';
import { McpCapabilityToken } from './capability-token.js';
import { NODE_MCP } from './naming.js';
import { marctlDescription, marctlInstructions } from '../marctl-guidance.js';

const scopeSchema = z.object({
  userId: z.number().int().positive(),
  workspaceId: z.string(),
  sessionId: z.string()
});
type Scope = z.infer<typeof scopeSchema>;
const description =
  marctlDescription +
  ' This tool only returns guidance; use your native shell tool to run marctl. Reuse loaded guidance while it remains in context.';

/** Serves the same read-only CLI guide to any Runner without exposing CLI credentials. */
export class MarctlGuideMcp {
  readonly #tokens = new McpCapabilityToken(NODE_MCP.cli.name, scopeSchema);
  readonly #endpoint = new BuiltinMcpEndpoint({
    name: NODE_MCP.cli.name,
    instructions: description,
    callers: { [NODE_MCP.cli.tools.load]: ['direct', 'programmatic'] },
    verify: (token) => this.#tokens.verify(token),
    register: (server, context) => {
      server.registerTool(
        NODE_MCP.cli.tools.load,
        {
          description,
          inputSchema: {},
          annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false
          }
        },
        async () => {
          if (!this.isCurrent(context().claims)) throw new Error('MARCTL_GUIDE_CAPABILITY_STALE');
          return { content: [{ type: 'text', text: marctlInstructions }] };
        }
      );
    }
  });

  constructor(private readonly isCurrent: (scope: Scope) => boolean) {}

  prepare(scope: Scope) {
    // The guide is static, so its credentials don't need an Execution or a clock.
    return this.#endpoint.descriptor(this.#tokens.sign(scope));
  }

  close() {
    return this.#endpoint.close();
  }
}
