import { z } from 'zod';
const id = z.string().min(1).max(256);
export const preparedMemorySchema = z
  .object({
    summary: z.string().max(16000),
    progressId: z.string().uuid(),
    recallId: z.string().uuid()
  })
  .strict();
export type PreparedMemory = z.infer<typeof preparedMemorySchema>;
export const memorySettlementSchema = preparedMemorySchema
  .omit({ summary: true })
  .extend({ clientMessageId: id });
export const memoryRecallSchema = z
  .object({
    keywords: z.array(z.string().trim().min(1).max(96)).min(1).max(15),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional()
  })
  .strict();
const memoryRangeSchema = z
  .object({
    id,
    start: z.number().int().nonnegative(),
    end: z.number().int().positive()
  })
  .refine(({ start, end }) => end > start && end - start <= 1200);
export type MemoryRange = z.infer<typeof memoryRangeSchema>;
// Hosted client IDs can contain colons but not '#'. SDK record IDs are opaque.
export function memoryPartPosition(offset: number, recordId: string, clientId?: string) {
  return `#part:${offset}:${clientId ? '#' + clientId + '#' : ''}${recordId}`;
}

export function parseMemoryPart(position: string) {
  // Persisted positions from before the admission anchor only carry the record ID.
  const match = /^#part:(\d+):(?:#([^#]+)#)?(.+)$/u.exec(position);
  if (!match) return undefined;
  return { offset: Number(match[1]), clientId: match[2], recordId: match[3]! };
}

export const memoryReadSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('learn'),
      conversationId: id,
      position: z.string().max(512),
      upper: id
    })
    .strict(),
  z.object({
    kind: z.literal('recall'),
    conversationId: id,
    refs: z.array(id).min(1).max(12),
    ranges: z.array(memoryRangeSchema).max(12).optional()
  })
]);
export type MemoryRead = z.infer<typeof memoryReadSchema>;
export const memoryPageSchema = z
  .object({
    position: z.string().max(512),
    messages: z
      .array(
        z
          .object({
            id,
            role: z.enum(['user', 'assistant']),
            text: z.string().max(24000),
            time: z.number().int().nonnegative()
          })
          .strict()
      )
      .max(80)
  })
  .strict()
  .refine((p) => p.messages.reduce((n, m) => n + m.text.length, 0) <= 24000);
export type MemoryPage = z.infer<typeof memoryPageSchema>;
