import { z } from 'zod';
import {
  composerMarkupEnd,
  escapeMarkup,
  markupAttributes,
  parseComposerMarkup
} from './composer-markup.js';

const path = z.string().min(1).max(4096);
const name = z.string().min(1).max(512);
const MAX_COMPOSER_TAG_BYTES = 128 * 1024;
export const MAX_COMPOSER_QUOTE_CHARACTERS = 8000;
export const MAX_COMPOSER_MESSAGE_CHARACTERS = 100_000;
const quoteFields = {
  type: z.literal('quote'),
  id: z.string().min(1).max(128),
  label: name,
  note: z.string().min(1).max(2000).optional(),
  text: z
    .string()
    .min(1)
    .max(MAX_COMPOSER_QUOTE_CHARACTERS)
    .refine((value) => value.trim().length > 0)
};
const quoteLine = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
// One-based UTF-16 columns. The end is exclusive on the last selected row.
const quoteLocation = {
  startColumn: quoteLine.optional(),
  endColumn: quoteLine.optional(),
  // An explicit empty Git root is distinct from ordinary workspace access.
  repositoryPath: z.string().max(4096).optional(),
  worktreePath: path.optional()
};
const browserQuoteFields = {
  pageTitle: z.string().min(1).max(160).optional(),
  origin: z
    .string()
    .max(512)
    .refine((value) => {
      const url = URL.parse(value);
      return !!url && ['http:', 'https:'].includes(url.protocol) && url.origin === value;
    })
    .optional(),
  element: z.string().regex(/^[a-z][a-z0-9._:-]{0,79}$/u),
  locatorHint: z.string().min(1).max(160).optional()
};
export const browserQuoteSnapshotSchema = z.strictObject({
  ...browserQuoteFields,
  label: name.max(120),
  text: z
    .string()
    .min(1)
    .max(1024)
    .refine((value) => value.trim().length > 0)
});
export type BrowserQuoteSnapshot = z.infer<typeof browserQuoteSnapshotSchema>;
/** Explicit snapshots describe a source; they never grant access to a live resource. */
export const composerQuoteSchema = z
  .discriminatedUnion('source', [
    z
      .object({
        ...quoteFields,
        source: z.literal('file'),
        ...quoteLocation,
        path,
        origin: z.enum(['WORKING_TREE', 'HISTORY']),
        startLine: quoteLine,
        endLine: quoteLine,
        revision: name.optional(),
        unsaved: z.boolean().optional()
      })
      .strict(),
    z
      .object({
        ...quoteFields,
        source: z.literal('diff'),
        previousPath: path.optional(),
        ...quoteLocation,
        path,
        origin: z.enum(['WORKING_TREE', 'HISTORY', 'TOOL_CHANGE']),
        revision: name.optional(),
        side: z.enum(['old', 'new', 'mixed']).optional(),
        startLine: quoteLine.optional(),
        endLine: quoteLine.optional(),
        oldStartLine: quoteLine.optional(),
        oldEndLine: quoteLine.optional()
      })
      .strict(),
    z
      .object({
        ...quoteFields,
        source: z.literal('assistant'),
        textOffset: quoteLine.optional(),
        messageId: z.string().min(1).max(512),
        timestamp: name.optional(),
        streaming: z.boolean().optional()
      })
      .strict(),
    browserQuoteSnapshotSchema.extend({
      type: quoteFields.type,
      id: quoteFields.id,
      source: z.literal('browser')
    })
  ])
  .refine((quote) => {
    if (quote.source === 'assistant' || quote.source === 'browser') return true;
    if ((quote.startColumn === undefined) !== (quote.endColumn === undefined)) return false;
    if ((quote.startLine === undefined) !== (quote.endLine === undefined)) return false;
    if (quote.startLine !== undefined && quote.endLine! < quote.startLine) return false;
    return (
      quote.source !== 'diff' ||
      ((quote.oldStartLine === undefined) === (quote.oldEndLine === undefined) &&
        (quote.oldStartLine === undefined || quote.oldEndLine! >= quote.oldStartLine))
    );
  });
export type ComposerQuote = z.infer<typeof composerQuoteSchema>;
export type ComposerQuoteDraft = ComposerQuote extends infer Q
  ? Q extends ComposerQuote
    ? Omit<Q, 'id'>
    : never
  : never;
export const channelDisplayNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((value) =>
    Array.from(value).every(
      (character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127
    )
  );
export const channelOriginSchema = z
  .object({
    source: z.literal('WEB_SHARE'),
    channelId: z.string().min(1).max(128),
    senderId: z.string().min(1).max(128),
    name: channelDisplayNameSchema
  })
  .strict();
export type ChannelOrigin = z.infer<typeof channelOriginSchema>;
export const sessionMessageOriginSchema = z
  .object({
    sessionId: z.string().min(1).max(512).optional(),
    name: name.optional(),
    sendId: z.guid().optional(),
    delivery: z.enum(['start', 'continue']).optional(),
    relation: z.enum(['parent', 'child', 'descendant', 'other']).optional()
  })
  .strict()
  .refine((value) => value.delivery === undefined || value.sendId !== undefined)
  .refine((value) => (value.sessionId === undefined) === (value.name === undefined))
  .refine(
    (value) =>
      value.sessionId !== undefined || (value.relation === undefined && value.sendId === undefined)
  );
export type SessionMessageOrigin = z.infer<typeof sessionMessageOriginSchema>;
const relativePath = path.refine((value) => !/^(?:[\\/]|[A-Za-z]:)/u.test(value));
const workspacePath = relativePath.refine((value) => !value.split(/[\\/]/u).includes('..'));
export function isComposerAttachmentResourcePath(value: string): boolean {
  return (
    /^mar-attachment:\/\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\/[^/\\\0]+$/u.test(
      value
    ) && !value.split('/').includes('..')
  );
}
// Hosted files are scoped by the selected conversation, never by a filesystem path.
const conversationAttachmentPrefix = 'mar-attachment://conversation/';
export function conversationAttachmentPath(fileId: string) {
  return conversationAttachmentPrefix + fileId;
}
export function conversationAttachmentId(path: string): string | undefined {
  if (!path.startsWith(conversationAttachmentPrefix)) return;
  const id = path.slice(conversationAttachmentPrefix.length);
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u.test(id) ? id : undefined;
}
export const attachmentFilesPerTag = 5;
const attachment = z
  .object({
    name,
    mime: z.string().min(1).max(128),
    path,
    workspacePath: workspacePath.optional()
  })
  .strict()
  .refine((value) => {
    const target = value.workspacePath ?? value.path;
    return (
      isComposerAttachmentResourcePath(target) ||
      (conversationAttachmentId(target) !== undefined &&
        (value.path === target ||
          (/^\/(?:tmp\/attachments|workspace\/files)\//u.test(value.path) &&
            !value.path.split('/').includes('..')))) ||
      (relativePath.safeParse(value.path).success &&
        workspacePath.safeParse(target).success &&
        target.startsWith('.mar/temp-files/'))
    );
  });

export const composerTagSchemas = {
  mar_steer: z.object({ message: z.string().max(100_000) }).strict(),
  mar_channel: channelOriginSchema,
  mar_session_origin: sessionMessageOriginSchema,
  mar_goal_start: z
    .object({ objective: z.string().max(100_000), instruction: z.string().max(100_000).optional() })
    .strict(),
  mar_goal_continue: z
    .object({
      objective: z.string().max(100_000).optional(),
      instruction: z.string().max(100_000).optional()
    })
    .strict(),
  mar_restart: z.object({}).strict(),
  mar_attachments: z
    .object({
      files: z.array(attachment).min(1).max(attachmentFilesPerTag),
      instruction: z.string().min(1).max(512).optional()
    })
    .strict(),
  mar_automation: z
    .object({
      webhook_context: z.string().max(1024).optional(),
      objective: z.string().min(1).max(100_000)
    })
    .strict(),
  mar_schedule: z.object({ objective: z.string().min(1).max(100_000) }).strict(),
  mar_skills: z
    .object({
      action: z.literal('use'),
      instruction: z.string().min(1).max(512),
      skills: z
        .array(z.object({ name, source: z.enum(['NODE_HOME', 'WORKSPACE']), path }).strict())
        .min(1)
        .max(128)
    })
    .strict(),
  mar_references: z
    .object({
      references: z
        .array(
          z.union([
            z
              .object({
                type: z.enum(['file', 'directory']),
                path: workspacePath,
                label: name,
                runnerPath: relativePath.optional()
              })
              .strict(),
            z
              .object({
                type: z.literal('session'),
                sessionId: z.string().min(1).max(512),
                label: name
              })
              .strict(),
            z.strictObject({
              type: z.literal('secret'),
              name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u),
              temporaryId: z.guid().optional()
            }),
            composerQuoteSchema
          ])
        )
        .min(1)
        .max(128)
    })
    .strict()
} as const;

export type ComposerTagName = keyof typeof composerTagSchemas;
export type ComposerTagPayloads = {
  [K in ComposerTagName]: z.infer<(typeof composerTagSchemas)[K]>;
};
export type ComposerAttachmentFile = ComposerTagPayloads['mar_attachments']['files'][number];
export type ComposerReference = ComposerTagPayloads['mar_references']['references'][number];
export type ComposerFileReference = Extract<ComposerReference, { type: 'file' | 'directory' }>;
export type ComposerTagPart =
  | { readonly kind: 'text'; readonly text: string }
  | {
      [K in ComposerTagName]: {
        readonly kind: K;
        readonly payload: ComposerTagPayloads[K];
        readonly raw: string;
      };
    }[ComposerTagName];

export const COMPOSER_SKILL_INSTRUCTION =
  'Use the selected skills for this task; load them through the available skill mechanism.';
const STEER_INSTRUCTION =
  'Additional information received while you were working. Continue the current task and consider it where relevant.';

export function steerComposerMessage(text: string): string {
  const parts = parseComposerTags(text);
  const message = parts
    .map((part) => (part.kind === 'text' ? part.text : part.kind === 'mar_steer' ? part.raw : ''))
    .join('')
    .trim();
  const tags = parts
    .filter((part) => part.kind !== 'text' && part.kind !== 'mar_steer')
    .map((part) => part.raw);
  return [serializeComposerTag('mar_steer', { message }), ...tags].join('\n');
}

export function serializeComposerTag<K extends ComposerTagName>(
  kind: K,
  payload: ComposerTagPayloads[K]
): string {
  const parsed = composerTagSchemas[kind].safeParse(payload);
  if (!parsed.success) throw new Error('COMPOSER_TAG_INVALID');
  const value = parsed.data as Record<string, unknown>;
  const children: string[] = [];
  const attributes: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue;
    if (kind === 'mar_channel' || kind === 'mar_session_origin' || key === 'action')
      attributes[key] = item;
    else if (Array.isArray(item)) {
      const leaf = key === 'files' ? 'file' : key === 'skills' ? 'skill' : 'reference';
      for (const entry of item) {
        if (kind === 'mar_references' && entry.type === 'quote') {
          const { text, ...attributes } = entry;
          children.push(
            `  <${leaf}${markupAttributes(attributes)}>${escapeMarkup(text)}</${leaf}>`
          );
        } else children.push(`  <${leaf}${markupAttributes(entry)} />`);
      }
    } else
      children.push(
        item === '' ? `  <${key} />` : `  <${key}>${escapeMarkup(String(item))}</${key}>`
      );
  }
  if (kind === 'mar_steer') children.unshift(`  <instruction>${STEER_INSTRUCTION}</instruction>`);
  if (kind === 'mar_session_origin')
    children.push(
      `  <instruction>${value.sessionId === undefined ? 'Message sent via marctl.' : value.relation === 'parent' ? 'Message from the parent session.' : value.relation === 'child' ? 'Message from a child session.' : value.relation === 'descendant' ? 'Message from a descendant session.' : value.relation === 'other' ? 'Message from another session.' : 'Message from a session.'}</instruction>`
    );
  const opening = `<${kind}${markupAttributes(attributes)}`;
  const encoded = children.length
    ? `${opening}>
${children.join('\n')}
</${kind}>`
    : `${opening} />`;
  if (new TextEncoder().encode(encoded).byteLength > MAX_COMPOSER_TAG_BYTES)
    throw new Error('COMPOSER_TAG_INVALID');
  return encoded;
}

function parseComposerPayload(raw: string): ComposerTagPart | undefined {
  try {
    if (new TextEncoder().encode(raw).byteLength > MAX_COMPOSER_TAG_BYTES) return undefined;
    const root = parseComposerMarkup(raw);
    if (!Object.hasOwn(composerTagSchemas, root.name)) return undefined;
    const kind = root.name as ComposerTagName;
    const payload: Record<string, unknown> = { ...root.attributes };
    const list =
      kind === 'mar_attachments'
        ? ['file', 'files']
        : kind === 'mar_skills'
          ? ['skill', 'skills']
          : kind === 'mar_references'
            ? ['reference', 'references']
            : undefined;
    const scalar =
      kind === 'mar_steer'
        ? ['instruction', 'message']
        : kind === 'mar_goal_start' || kind === 'mar_goal_continue'
          ? ['objective', 'instruction']
          : kind === 'mar_automation'
            ? ['objective', 'webhook_context']
            : kind === 'mar_schedule'
              ? ['objective']
              : kind === 'mar_skills' || kind === 'mar_session_origin' || kind === 'mar_attachments'
                ? ['instruction']
                : [];
    for (const field of root.fields) {
      if (list && field.name === list[0]) {
        const quote = kind === 'mar_references' && field.attributes.type === 'quote';
        if (!quote && field.text !== '') return undefined;
        const values = (payload[list[1]!] ??= []);
        if (!Array.isArray(values)) return undefined;
        const entry: Record<string, unknown> = { ...field.attributes };
        if (quote) {
          entry.text = field.text;
          for (const key of [
            'startLine',
            'endLine',
            'oldStartLine',
            'oldEndLine',
            'startColumn',
            'endColumn',
            'textOffset'
          ]) {
            if (typeof entry[key] === 'string' && /^[1-9]\d*$/u.test(entry[key]))
              entry[key] = Number(entry[key]);
          }
          for (const key of ['unsaved', 'streaming']) {
            if (entry[key] === 'true' || entry[key] === 'false') entry[key] = entry[key] === 'true';
          }
        }
        values.push(entry);
      } else {
        if (
          !scalar.includes(field.name) ||
          Object.keys(field.attributes).length ||
          Object.hasOwn(payload, field.name)
        )
          return undefined;
        payload[field.name] = field.text;
      }
    }
    if (
      kind !== 'mar_channel' &&
      kind !== 'mar_session_origin' &&
      Object.keys(root.attributes).some((key) => kind !== 'mar_skills' || key !== 'action')
    )
      return undefined;
    if (kind === 'mar_steer' || kind === 'mar_session_origin') {
      if (
        Object.hasOwn(root.attributes, 'instruction') ||
        typeof payload.instruction !== 'string' ||
        payload.instruction.length === 0 ||
        payload.instruction.length > 512
      )
        return undefined;
      delete payload.instruction;
    }
    const result = composerTagSchemas[kind].safeParse(payload);
    return result.success ? ({ kind, payload: result.data, raw } as ComposerTagPart) : undefined;
  } catch {
    return undefined;
  }
}

export function parseComposerTags(text: string): readonly ComposerTagPart[] {
  const parts: ComposerTagPart[] = [];
  const pattern = /(^ {0,3}(`{3,}|~{3,})([^\n]*)(?:\n|$))|<mar_/gmu;
  let fence: string | undefined;
  let offset = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    if (match[1] !== undefined) {
      const marker = match[2]!;
      if (fence === undefined) {
        if (marker[0] !== '`' || !match[3]!.includes('`')) fence = marker;
      } else if (
        marker[0] === fence[0] &&
        marker.length >= fence.length &&
        /^[ \t\r]*$/u.test(match[3]!)
      )
        fence = undefined;
      continue;
    }
    if (fence !== undefined) continue;
    const end = composerMarkupEnd(text, match.index);
    pattern.lastIndex = end;
    const parsed = parseComposerPayload(text.slice(match.index, end));
    if (!parsed) continue;
    if (match.index > offset) parts.push({ kind: 'text', text: text.slice(offset, match.index) });
    parts.push(parsed);
    offset = end;
  }
  if (offset < text.length) parts.push({ kind: 'text', text: text.slice(offset) });
  return parts;
}

// Model-only markup is not a restorable product tag. Keep the original prompt for history.
export function projectModelQuotes(input: string): string {
  if (!input.includes('<mar_references')) return input;
  return parseComposerTags(input)
    .map((part) => {
      if (part.kind === 'text') return part.text;
      if (
        part.kind !== 'mar_references' ||
        !part.payload.references.some((ref) => ref.type === 'quote')
      )
        return part.raw;
      const children = part.payload.references.map((ref) => {
        if (ref.type !== 'quote') return `  <reference${markupAttributes(ref)} />`;
        return `  <reference${markupAttributes(modelQuoteAttributes(ref))}>${escapeMarkup(ref.text)}</reference>`;
      });
      return ['<mar_references>', ...children, '</mar_references>'].join('\n');
    })
    .join('');
}

function modelQuoteAttributes(ref: Extract<ComposerReference, { type: 'quote' }>) {
  const { source } = ref;
  if (source === 'assistant')
    return { source, streaming: ref.streaming || undefined, note: ref.note };
  if (source === 'browser') {
    const separator = ' — ';
    const index = ref.text.indexOf(separator);
    const caption = index < 0 ? ref.text : ref.text.slice(index + separator.length);
    return {
      source,
      element: ref.element,
      // An accessible name can identify an icon even when the snapshot only shows a glyph.
      label: caption === ref.label ? undefined : ref.label,
      pageTitle: ref.pageTitle,
      origin: ref.origin,
      locatorHint: ref.locatorHint
    };
  }
  return {
    source,
    path: ref.path,
    repositoryPath: ref.repositoryPath,
    worktreePath: ref.worktreePath,
    origin: ref.origin === 'WORKING_TREE' ? undefined : ref.origin,
    revision: ref.origin === 'HISTORY' ? ref.revision : undefined,
    startLine: ref.startLine,
    endLine: ref.endLine,
    startColumn: ref.startColumn,
    endColumn: ref.endColumn,
    ...(source === 'file'
      ? { unsaved: ref.unsaved || undefined }
      : {
          previousPath: ref.previousPath,
          side: ref.side,
          oldStartLine: ref.oldStartLine,
          oldEndLine: ref.oldEndLine
        }),
    note: ref.note
  };
}

export function composerVisibleText(text: string): string {
  return parseComposerTags(text)
    .map((part) => {
      if (part.kind === 'text') return part.text;
      if (part.kind === 'mar_steer') return part.payload.message;
      if (part.kind === 'mar_goal_start') return part.payload.objective;
      if (part.kind === 'mar_automation' || part.kind === 'mar_schedule')
        return part.payload.objective;
      return '';
    })
    .join('')
    .trim();
}
