import type { MemoryRange } from '@myagentroam/protocol';
import { MemoryExtractionError } from './memory-error.js';
import { z } from 'zod';

export const cueLimit = 2000;
const rotation = 3;
export const cueLimits = {
  review: rotation + 12,
  changes: 30,
  content: 500,
  keywords: 10,
  messages: 5
} as const;
export interface MemoryCue {
  id: string;
  nodeId: string;
  conversationId: string;
  content: string;
  keywords: string[];
  messages: string[];
  ranges?: MemoryRange[] | null;
  occurredAt: number;
  reviewedAt: number;
}
export interface MemoryCueChanges {
  create: Pick<MemoryCue, 'content' | 'keywords' | 'messages' | 'ranges' | 'occurredAt'>[];
  update: MemoryCue[];
  retire: string[];
}
export interface MemoryDreamBatch {
  messages: readonly {
    id: string;
    role: 'user' | 'assistant';
    text: string;
    time: number;
    offset?: number;
  }[];
  candidates: readonly MemoryCue[];
  remaining: number;
}
function normalize(value: string) {
  return value.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
}
export function keywords(values: readonly string[]) {
  return [...new Set(values.map(normalize).filter(Boolean))];
}

/** The caller supplies the complete authorized, time-filtered corpus, not just hits. */
export function rankCues<T extends Pick<MemoryCue, 'keywords' | 'occurredAt' | 'id'>>(
  corpus: readonly T[],
  terms: readonly string[]
): T[] {
  const query = new Set(keywords(terms));
  const df = new Map<string, number>();
  let length = 0;
  for (const cue of corpus) {
    length += cue.keywords.length;
    for (const word of cue.keywords) if (query.has(word)) df.set(word, (df.get(word) ?? 0) + 1);
  }
  if (!df.size) return [];
  const avg = length / corpus.length;
  return corpus
    .map((cue) => {
      const weight = 2.2 / (1 + 1.2 * (0.25 + (0.75 * cue.keywords.length) / avg));
      let score = 0;
      for (const word of cue.keywords) {
        const count = df.get(word);
        if (count) score += weight * Math.log1p((corpus.length - count + 0.5) / (count + 0.5));
      }
      return { cue, score };
    })
    .filter((x) => x.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score || b.cue.occurredAt - a.cue.occurredAt || a.cue.id.localeCompare(b.cue.id)
    )
    .map((x) => x.cue);
}

/** Rotate reviews within an incremental call. Age never determines eviction. */
export function reviewCandidates<T extends Pick<MemoryCue, 'keywords' | 'reviewedAt' | 'id'>>(
  corpus: readonly T[],
  input: string
) {
  const text = normalize(input);
  const oldest = corpus.toSorted((a, b) => a.reviewedAt - b.reviewedAt || a.id.localeCompare(b.id));
  const matches = oldest
    .slice(rotation)
    .filter((c) => c.keywords.some((word) => text.includes(word)));
  return [...oldest.slice(0, rotation), ...matches].slice(0, cueLimits.review);
}

const index = z.number().refine(Number.isInteger).positive();
const details = {
  content: z.string().trim().min(1).max(cueLimits.content),
  keywords: z
    .array(z.string().min(1).max(96))
    .min(1)
    .max(cueLimits.keywords)
    .transform(keywords)
    .pipe(z.array(z.string().max(96)).min(1))
};
const dreamResult = z
  .object({
    cues: z
      .array(
        z.union([
          z
            .object({
              ...details,
              messages: z.array(index).min(1).max(cueLimits.messages)
            })
            .strict(),
          z.object({ ...details, candidate: index }).strict()
        ])
      )
      .max(cueLimits.changes),
    retire: z.array(index).max(cueLimits.review)
  })
  .strict();

// Preserve only UTF-16 coordinates within the learned page, never source text.
// A paraphrase without a unique literal anchor is a cue, not a quotation.
function evidenceRange(
  { id, text, offset = 0 }: MemoryDreamBatch['messages'][number],
  content: string,
  terms: string[]
): MemoryRange | null {
  if (text.length <= 1200) return { id, start: offset, end: offset + text.length };
  for (const term of [content, ...terms.toSorted((a, b) => b.length - a.length)]) {
    const pattern = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
    const match = pattern.exec(text);
    if (!match || pattern.exec(text)) continue;
    let start = Math.max(0, Math.min(text.length - 1200, match.index - 350));
    let end = start + 1200;
    if (/[\uDC00-\uDFFF]/u.test(text[start]!)) start++;
    if (/[\uD800-\uDBFF]/u.test(text[end - 1]!)) end--;
    return { id, start: offset + start, end: offset + end };
  }
  return null;
}

/** Resolve model-local indices against immutable input; no database IDs come from the model. */
export function resolveCueEdit(
  value: unknown,
  batch: MemoryDreamBatch,
  scope: 'personal' | 'project' = 'personal'
) {
  const parsed = dreamResult.safeParse(value);
  if (!parsed.success) {
    const [group, index] = parsed.error.issues[0]!.path;
    throw new MemoryExtractionError('MEMORY_EXTRACT_SCHEMA', {
      scope,
      group: group === 'cues' || group === 'retire' ? group : 'input',
      ...(typeof index === 'number' ? { position: index + 1 } : {})
    });
  }
  const result = parsed.data;
  const seen = new Set<number>();
  function existing(i: number, operation: string, position: number) {
    const cue = batch.candidates[i - 1];
    if (!cue || seen.has(i))
      throw new MemoryExtractionError('MEMORY_EXTRACT_CANDIDATE', {
        scope,
        operation,
        position,
        target: i,
        reason: cue ? 'duplicate' : 'not_found'
      });
    seen.add(i);
    return cue;
  }
  const retire = result.retire.map((i, index) => existing(i, 'retire', index + 1).id);
  const update: MemoryCueChanges['update'] = [];
  const create: MemoryCueChanges['create'] = [];
  const accepted: typeof result.cues = [];
  const slots = batch.remaining + retire.length;
  let skipped = 0;
  for (const [index, cue] of result.cues.entries()) {
    const position = index + 1;
    const { content, keywords } = cue;
    if ('candidate' in cue) {
      update.push({ ...existing(cue.candidate, 'rewrite', position), content, keywords });
      accepted.push(cue);
      continue;
    }
    const messages = [...new Set(cue.messages)];
    const refs = messages.map((i) => {
      const msg = batch.messages[i - 1];
      if (!msg)
        throw new MemoryExtractionError('MEMORY_EXTRACT_MESSAGE', { scope, position, target: i });
      return msg;
    });
    const user = refs.find((msg) => msg.role === 'user');
    if (!user) throw new MemoryExtractionError('MEMORY_EXTRACT_EVIDENCE', { scope, position });
    // Keep local references for the model and durable references for settlement.
    if (create.length >= slots) {
      skipped++;
      continue;
    }
    accepted.push({ ...cue, messages });
    // Keep the ID-only request for complete short messages, including on older Nodes.
    const byMessage = Map.groupBy(refs, (msg) => msg.id);
    const ranges = [...byMessage.values()]
      .filter(
        (parts) =>
          parts.length > 1 || parts[0]!.offset !== undefined || parts[0]!.text.length > 1200
      )
      .map((parts) => {
        if (parts.length === 1) return evidenceRange(parts[0]!, content, keywords);
        // The wire supports one window per message. Never drop a qualifying sentence
        // or include an uncited gap just to make multiple citations fit.
        parts.sort((a, b) => a.offset! - b.offset!);
        const { id, offset: start } = parts[0]!;
        if (start === undefined) return null;
        let end = start;
        for (const part of parts) {
          if (part.offset !== end) return null;
          end += part.text.length;
        }
        return end - start <= 1200 ? { id, start, end } : null;
      });
    create.push({
      content,
      keywords,
      messages: [...byMessage.keys()],
      occurredAt: user.time,
      ...(ranges.length ? { ranges: ranges.every((r) => r !== null) ? ranges : null } : {})
    });
  }
  return {
    requested: result.cues.length,
    change: { create, update, retire },
    preview: {
      cues: accepted,
      retire: result.retire,
      ...(skipped ? { skippedForCapacity: skipped } : {})
    }
  };
}
