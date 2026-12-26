import { nodeCapabilitiesSchema, nodeMetadataSchema } from '@myagentroam/protocol';
import { z } from 'zod';

const publicCapabilityFields = z.object(nodeCapabilitiesSchema.shape).pick({
  codex: true,
  claudeCode: true,
  openCode: true,
  marAgent: true,
  marAgentRuntimeCredentials: true,
  chatgptLogin: true,
  promptCompletion: true,
  conversationHosting: true,
  computerUse: true,
  remoteDesktop: true,
  automationExecution: true
}).shape;
const publicMetadataFields = nodeMetadataSchema
  .unwrap()
  .omit({
    codex: true,
    claudeCode: true,
    openCode: true,
    marAgent: true
  })
  .extend({ ownerType: z.enum(['PERSONAL', 'ORGANIZATION']) }).shape;

// Stored snapshots are display data, not a fresh report. An invalid or absent field must not hide
// other valid facts, and only parsed fields may be published.
function projectStoredFields<Shape extends Record<string, z.ZodType>>(
  fields: Shape,
  stored: Record<string, unknown>
): Partial<z.output<z.ZodObject<Shape>>> {
  return Object.fromEntries(
    Object.entries(fields).flatMap(([key, schema]) => {
      if (!Object.hasOwn(stored, key)) return [];
      const parsed = schema.safeParse(stored[key]);
      return parsed.success ? [[key, parsed.data]] : [];
    })
  ) as Partial<z.output<z.ZodObject<Shape>>>;
}

export function publicNode<
  T extends {
    readonly id: string;
    readonly metadata: string;
    readonly connected: boolean;
    readonly disabled: boolean;
    readonly lastHeartbeatAt: number | null;
  }
>(node: T) {
  let stored: Record<string, unknown> = {};
  try {
    const parsedMetadata: unknown = JSON.parse(node.metadata);
    if (
      typeof parsedMetadata === 'object' &&
      parsedMetadata !== null &&
      !Array.isArray(parsedMetadata)
    )
      stored = parsedMetadata as Record<string, unknown>;
  } catch {
    // Corrupt persisted metadata does not leak an internal database error.
  }
  const info = projectStoredFields(publicMetadataFields, stored);
  const capabilities = projectStoredFields(publicCapabilityFields, stored);
  return {
    ...node,
    platform: info.platform ?? 'unknown',
    architecture: info.architecture ?? 'unknown',
    nodeAppVersion: info.nodeAppVersion ?? 'unknown',
    nodeVersion: info.nodeVersion ?? 'unknown',
    capabilities,
    metadata: { ...info, ...capabilities }
  };
}
