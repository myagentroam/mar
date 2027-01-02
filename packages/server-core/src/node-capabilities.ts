import {
  nodeCapabilitiesSchema,
  nodeMetadataSchema,
  type NodeCapabilities
} from '@myagentroam/protocol';
import type { z } from 'zod';

/** A declaration is atomic: never salvage individual flags from an unsupported capability. */
export function projectNodeFields<Shape extends Record<string, z.ZodType>>(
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Keep wire validation strict. Only the Server decides how to degrade an incompatible report. */
export function parseNodeCapabilities(value: unknown): NodeCapabilities | undefined {
  const full = nodeCapabilitiesSchema.safeParse(value);
  if (full.success) return full.data;
  if (!isRecord(value)) return undefined;
  const fields = projectNodeFields(nodeCapabilitiesSchema.shape, value);
  if (isRecord(value.metadata))
    fields.metadata = projectNodeFields(nodeMetadataSchema.unwrap().shape, value.metadata);
  // The required runner slots have a closed unavailable state. Never borrow a previous report.
  fields.codex ??= { available: false };
  fields.claudeCode ??= { available: false };
  // Preserve the protocol's platform and MAR Agent constraints on dependent hosting.
  const projected = nodeCapabilitiesSchema.safeParse(fields);
  if (projected.success) return projected.data;
  if (!fields.conversationHosting) return undefined;
  delete fields.conversationHosting;
  return nodeCapabilitiesSchema.safeParse(fields).data;
}
