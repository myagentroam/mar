import { fileDeliverySchema } from '@myagentroam/protocol';

/** Called only by the adapter that recognized the built-in deliver tool. No transcript text matching. */
export function deliveryReceipt(value: unknown): {
  toolPresentation?: {
    kind: 'EXTENSION';
    name: 'file_delivery';
    data: import('@myagentroam/protocol').FileDelivery;
  };
} {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  if (Array.isArray(value) && value.length === 1) value = value[0];
  if (!value || typeof value !== 'object') return {};
  const result = value as Record<string, unknown>;
  if (result.structuredContent || result.content || result.type === 'text') {
    if (result.isError) return {};
    return deliveryReceipt(result.structuredContent ?? result.content ?? result.text);
  }
  return structuredDeliveryReceipt(result);
}

/** Public event data has one authoritative field; never unwrap adjacent display text. */
export function structuredDeliveryReceipt(
  result: Record<string, unknown> | undefined
): ReturnType<typeof deliveryReceipt> {
  if (!result || result.isError) return {};
  const delivered = fileDeliverySchema.safeParse(result.delivered);
  return delivered.success
    ? { toolPresentation: { kind: 'EXTENSION', name: 'file_delivery', data: delivered.data } }
    : {};
}
