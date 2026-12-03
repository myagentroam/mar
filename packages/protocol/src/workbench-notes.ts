import { z } from 'zod';

export const WORKBENCH_NOTES_PATH = '/api/workbench/notes';
export const scratchpadId = 'scratchpad';
export const workbenchNoteLimits = { count: 24, title: 80, body: 4000 } as const;

const bodySchema = z.string().max(workbenchNoteLimits.body);
const noteSchema = z.strictObject({
  id: z.string().uuid(),
  title: z.string().trim().max(workbenchNoteLimits.title),
  body: bodySchema
});

// The fixed Scratchpad is structural, so even an untrusted client cannot remove or move it.
export const workbenchNotesSchema = z.strictObject({
  revision: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER - 1),
  scratchpad: bodySchema,
  notes: z
    .array(noteSchema)
    .max(workbenchNoteLimits.count)
    .refine((notes) => new Set(notes.map(({ id }) => id)).size === notes.length)
});

export type WorkbenchNotes = z.infer<typeof workbenchNotesSchema>;
export const emptyWorkbenchNotes: WorkbenchNotes = { revision: 0, scratchpad: '', notes: [] };
