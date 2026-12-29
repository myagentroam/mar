import {
  historyMarkerText,
  decodeMarkupText,
  markupAttributes,
  markupText,
  parseMarkupAttributes
} from './markup.js';

export interface ParsedReadContextItem {
  readonly index: number;
  readonly path: string;
  readonly pathTruncated: boolean;
  readonly content: string;
  readonly history?: true;
  readonly metadata: Record<string, unknown>;
  readonly unknownMetadata?: Record<string, string>;
  readonly blockStart: number;
  readonly blockEnd: number;
  readonly contentStart: number;
  readonly contentEnd: number;
}

export interface ParsedReadContextOutput {
  readonly items: readonly ParsedReadContextItem[];
  readonly errors?: readonly {
    index: number;
    path?: string;
    error: { code: string; message: string };
    pathTruncated?: boolean;
    detailsTruncated?: boolean;
  }[];
}

export function formatReadContextItem(
  index: number,
  metadata: Record<string, unknown>,
  content: string,
  unknownMetadata?: Record<string, string>
): string {
  const { oversizedLine, ...values } = metadata;
  const attributes =
    markupAttributes(values) + (unknownMetadata ? markupAttributes(unknownMetadata) : '');
  const header = `<mar_read_result${markupAttributes({ index, path: metadata.path, pathTruncated: metadata.pathTruncated })}>`;
  const info =
    oversizedLine && typeof oversizedLine === 'object'
      ? `<metadata${attributes}>\n    <oversized_line${markupAttributes(oversizedLine)} />\n  </metadata>`
      : `<metadata${attributes} />`;
  return [header, '  ' + markupText('content', content), '  ' + info, '</mar_read_result>'].join(
    '\n'
  );
}

function metadataValues(values: Record<string, string>, mode: ReadMode) {
  let unknownMetadata: Record<string, string> | undefined;
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    if (key === 'path') result[key] = value;
    else if (key === 'encoding' || key === 'newline') {
      const allowed = key === 'encoding' ? ['utf-8', 'utf-16le', 'utf-16be'] : ['lf', 'crlf'];
      if (!allowed.includes(value)) throw new Error('MAR_AGENT_MARKUP_INVALID');
      result[key] = value;
    } else if (['pathTruncated', 'eof', 'truncated', 'previewComplete'].includes(key)) {
      if (value !== 'true' && value !== 'false') throw new Error('MAR_AGENT_MARKUP_INVALID');
      result[key] = value === 'true';
    } else if (['startLine', 'endLine', 'nextOffset'].includes(key)) {
      if (!/^[0-9]+$/u.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1)
        throw new Error('MAR_AGENT_MARKUP_INVALID');
      result[key] = Number(value);
    } else if (mode === 'evidence') throw new Error('MAR_AGENT_MARKUP_INVALID');
    // Re-bounding must not turn an unknown schema into GC-valid evidence. Keep
    // extensions separate so they can never populate a recognized model field.
    else (unknownMetadata ??= {})[key] = value;
  }
  return { metadata: result, unknownMetadata };
}

// Only a structural marker can replace <content>. Decoded file text is never a marker.
function isReadHistory(body: string): boolean {
  const current = /^<mar_history([^<>]*)>\s*<note>([^<]+)<\/note>\s*<\/mar_history>$/u.exec(body);
  if (current) {
    const attrs = parseMarkupAttributes(current[1]!);
    if (
      attrs.type !== 'read' ||
      !/^[0-9]+$/u.test(attrs.originalBytes ?? '') ||
      !Number.isSafeInteger(Number(attrs.originalBytes))
    )
      return false;
    decodeMarkupText(current[2]!);
    if (attrs.status === 'superseded') return Object.keys(attrs).length === 3;
    return (
      attrs.status === 'outdated' &&
      Object.keys(attrs).length === 4 &&
      ['modified', 'deleted', 'moved'].includes(attrs.operation ?? '')
    );
  }
  // Older checkpoints replay their saved text verbatim.
  const legacy =
    /^<mar_context_gc([^<>]*)>\s*<instruction>([^<]*)<\/instruction>\s*<\/mar_context_gc>$/u.exec(
      body
    );
  if (!legacy || parseMarkupAttributes(legacy[1]!).kind !== 'stale_read') return false;
  decodeMarkupText(legacy[2]!);
  return true;
}

export function parseReadContextOutput(value: string): ParsedReadContextOutput | undefined {
  return parseRead(value, 'evidence');
}

// Only the model view can discard unknown metadata. GC and checkpoint validation
// must never treat a newer evidence schema as proof of complete coverage.
type ReadMode = 'model' | 'evidence';
function parseRead(value: string, mode: ReadMode): ParsedReadContextOutput | undefined {
  try {
    if (!value.startsWith('<mar_read_')) return undefined;
    const items: ParsedReadContextItem[] = [];
    const errors: NonNullable<ParsedReadContextOutput['errors']>[number][] = [];
    const indexes = new Set<number>();
    let offset = 0;
    while (offset < value.length) {
      const header = /^<mar_read_(result|error)([^<>]*)>/.exec(value.slice(offset));
      if (!header) return undefined;
      const attrs = parseMarkupAttributes(header[2]!);
      const index = Number(attrs.index);
      if (!/^[0-9]+$/u.test(attrs.index ?? '') || !Number.isSafeInteger(index)) return undefined;
      if (indexes.has(index)) return undefined;
      indexes.add(index);
      if (header[1] === 'error') {
        if (
          !attrs.code ||
          Object.keys(attrs).some(
            (key) => !['index', 'path', 'pathTruncated', 'code', 'detailsTruncated'].includes(key)
          )
        )
          return undefined;
        if (
          ['pathTruncated', 'detailsTruncated'].some(
            (key) => attrs[key] !== undefined && attrs[key] !== 'true' && attrs[key] !== 'false'
          )
        )
          return undefined;
        const end = value.indexOf('</mar_read_error>', offset + header[0].length);
        if (end < 0) return undefined;
        const body = value.slice(offset + header[0].length, end).trim();
        let message = '';
        if (body !== '<message />') {
          if (!body.startsWith('<message>') || !body.endsWith('</message>')) return undefined;
          message = decodeMarkupText(body.slice(9, -10));
        }
        errors.push({
          index,
          ...(attrs.path ? { path: attrs.path } : {}),
          error: { code: attrs.code, message },
          ...(attrs.pathTruncated === 'true' ? { pathTruncated: true } : {}),
          ...(attrs.detailsTruncated === 'true' ? { detailsTruncated: true } : {})
        });
        offset = end + '</mar_read_error>'.length;
      } else {
        if (
          !attrs.path ||
          Object.keys(attrs).some((key) => !['index', 'path', 'pathTruncated'].includes(key)) ||
          (attrs.pathTruncated !== undefined &&
            attrs.pathTruncated !== 'true' &&
            attrs.pathTruncated !== 'false')
        )
          return undefined;
        const contentStart = offset + header[0].length + 3;
        if (value.slice(contentStart - 3, contentStart) !== '\n  ') return undefined;
        const contentEnd = value.indexOf('\n  ' + '<metadata', contentStart);
        if (contentEnd < 0) return undefined;
        const body = value.slice(contentStart, contentEnd);
        let content: string;
        let history = false;
        if (body === '<content />') content = '';
        else if (body.startsWith('<content>') && body.endsWith('</content>'))
          content = decodeMarkupText(body.slice(9, -10));
        else {
          if (!isReadHistory(body)) return undefined;
          history = true;
          content = body;
        }
        const end = value.indexOf('\n' + '</mar_read_result>', contentEnd);
        if (end < 0) return undefined;
        const info = value.slice(contentEnd + 3, end);
        const meta =
          /^<metadata([^<>]*?)(?: \/>|>\s*<oversized_line([^<>]*) \/>\s*<\/metadata>)$/u.exec(info);
        if (!meta) return undefined;
        const { metadata, unknownMetadata } = metadataValues(parseMarkupAttributes(meta[1]!), mode);
        if (
          metadata.path !== attrs.path ||
          (metadata.pathTruncated === true) !== (attrs.pathTruncated === 'true')
        )
          return undefined;
        if (meta[2] !== undefined) {
          const oversized = parseMarkupAttributes(meta[2]);
          if (
            Object.keys(oversized).length !== 4 ||
            Object.keys(oversized).some(
              (key) => !['line', 'bytes', 'shownBytes', 'omittedBytes'].includes(key)
            ) ||
            Object.values(oversized).some(
              (number) => !/^[0-9]+$/u.test(number) || !Number.isSafeInteger(Number(number))
            )
          )
            return undefined;
          metadata.oversizedLine = Object.fromEntries(
            Object.entries(oversized).map(([key, number]) => [key, Number(number)])
          );
        }
        items.push({
          index,
          path: attrs.path,
          pathTruncated: attrs.pathTruncated === 'true',
          content,
          ...(history ? { history: true as const } : {}),
          metadata,
          ...(unknownMetadata && { unknownMetadata }),
          blockStart: offset,
          blockEnd: end + 1 + '</mar_read_result>'.length,
          contentStart,
          contentEnd
        });
        offset = end + 1 + '</mar_read_result>'.length;
      }
      if (offset < value.length) {
        if (value[offset] !== '\n') return undefined;
        offset++;
      }
    }
    return { items, ...(errors.length ? { errors } : {}) };
  } catch {
    return undefined;
  }
}

export function replaceReadContextItems(
  value: string,
  replacements: readonly { readonly index: number; readonly replacement: string }[]
): string {
  const parsed = parseReadContextOutput(value);
  if (!parsed) return value;
  const byIndex = new Map(replacements.map((replacement) => [replacement.index, replacement]));
  const selected = parsed.items
    .flatMap((item) => {
      const replacement = byIndex.get(item.index);
      return replacement ? [{ item, replacement: replacement.replacement }] : [];
    })
    .sort((left, right) => right.item.contentStart - left.item.contentStart);
  let result = value;
  for (const { item, replacement } of selected)
    result = `${result.slice(0, item.contentStart)}${replacement}${result.slice(item.contentEnd)}`;
  return result;
}

/** Render only validated host spans. Error blocks and escaped file bytes stay untouched. */
export function readModelText(value: string) {
  return readModelResult(value).content;
}

export function readModelResult(value: string, raw?: unknown) {
  const parsed = parseRead(value, 'model');
  if (!parsed)
    return {
      content: 'Read result unavailable: unrecognized evidence. Read again.',
      data: undefined
    };
  let cursor = 0;
  const parts: string[] = [];
  const results: unknown[] = [];
  for (const error of parsed.errors ?? []) results[error.index] = error;
  const source =
    raw && typeof raw === 'object' && 'results' in raw && Array.isArray(raw.results)
      ? raw.results
      : undefined;
  for (const item of parsed.items) {
    const m = item.metadata;

    const body = value.slice(item.contentStart, item.contentEnd);
    const fields = {
      index: item.index,
      path: item.path,
      pathTruncated: item.pathTruncated || undefined,
      encoding: m.encoding === 'utf-8' ? undefined : m.encoding,
      newline: m.newline === 'lf' ? undefined : m.newline,
      startLine: item.history || !item.content ? m.startLine : undefined,
      endLine: item.history ? m.endLine : undefined,
      nextOffset: item.history ? undefined : m.nextOffset,
      ...(item.history
        ? {}
        : m.oversizedLine
          ? { oversizedLine: m.startLine }
          : m.previewComplete === false || (m.truncated && !m.nextOffset)
            ? { incomplete: true }
            : {})
    };
    const attributes = markupAttributes(fields);
    const original = source?.[item.index];
    if (original && !item.history) {
      const text = m.oversizedLine ? undefined : visibleSourceText(item, original.text);
      results[item.index] = { ...fields, content: item.content, text };
    }
    parts.push(
      value.slice(cursor, item.blockStart),
      `<mar_read_result${attributes}>\n  `,
      item.history ? historyMarkerText(body) : body,
      '\n</mar_read_result>'
    );
    cursor = item.blockEnd;
  }
  return { content: parts.join('') + value.slice(cursor), data: { results } };
}

// Retain actual line endings only for lines proven by the visible numbered text.
function visibleSourceText(item: ParsedReadContextItem, source: unknown) {
  if (typeof source !== 'string') return undefined;
  if (!item.content) return '';
  const lines = item.content.split('\n');
  const original = source.split(/(?<=\n)/u, lines.length);
  if (original.length !== lines.length || typeof item.metadata.startLine !== 'number')
    return undefined;
  for (const [index, line] of original.entries()) {
    const text = line.replace(/\r?\n$|\r$/u, '');
    if (lines[index] !== `${item.metadata.startLine + index}\t${text}`) return undefined;
  }
  return original.join('');
}

export function oversizedLinePreview(
  value: string,
  retainedBytes: number,
  lineNumber: number,
  previous?: { bytes: number; shownBytes: number }
): {
  value: string;
  shownBytes: number;
  omittedBytes: number;
} {
  const bytes = Buffer.from(value, 'utf8');
  if (previous) {
    // Each half was rounded down by at most three UTF-8 continuation bytes.
    // Use the smaller guaranteed share on both ends to avoid the old marker.
    const safeHalf = Math.max(0, Math.floor(previous.shownBytes / 2) - 3);
    retainedBytes = Math.min(retainedBytes, 2 * safeHalf);
  }
  if (retainedBytes >= bytes.length) return { value, shownBytes: bytes.length, omittedBytes: 0 };
  const headTarget = Math.floor(retainedBytes / 2);
  const tailTarget = retainedBytes - headTarget;
  let head = Math.min(headTarget, bytes.length);
  while (head > 0 && isUtf8ContinuationByte(bytes[head])) head--;
  let tail = Math.max(head, bytes.length - tailTarget);
  while (tail < bytes.length && isUtf8ContinuationByte(bytes[tail])) tail++;
  const shownBytes = head + bytes.length - tail;
  const omittedBytes = (previous?.bytes ?? bytes.length) - shownBytes;
  const marker = `...[${omittedBytes} bytes omitted from line ${lineNumber}]...`;
  return {
    value: `${bytes.toString('utf8', 0, head)}${marker}${bytes.toString('utf8', tail)}`,
    shownBytes,
    omittedBytes
  };
}

function isUtf8ContinuationByte(value: number | undefined): boolean {
  return value !== undefined && (value & 0xc0) === 0x80;
}

/** A Cell can have less room than the original batch. Keep complete numbered lines,
 * errors and item boundaries; a cut must never become evidence for full coverage. */
export function boundReadEvidence(value: string, maximumBytes: number): string | undefined {
  const parsed = parseRead(value, 'model');
  if (!parsed) return undefined;
  const entries = parsed.items.map((item) => ({ item, lines: item.content.split('\n') }));
  const render = (limit: number, previewBytes = 0) => {
    const blocks: string[] = [];
    let cursor = 0;
    for (const { item, lines } of entries) {
      const start = item.metadata.startLine;
      if (item.history || !item.content || typeof start !== 'number') continue;
      const count = Math.min(lines.length, limit);
      limit -= count;
      if (count === lines.length) continue;
      const { oversizedLine, ...metadata } = item.metadata;
      // The original preview is not a pageable line. Keep its identity and never
      // count the first omission marker as file bytes when shortening it again.
      if (oversizedLine) {
        const { bytes, shownBytes } = oversizedLine as { bytes: number; shownBytes: number };
        const prefix = start + '\t';
        const preview = oversizedLinePreview(
          item.content.slice(prefix.length),
          previewBytes,
          start,
          { bytes, shownBytes }
        );
        blocks.push(
          value.slice(cursor, item.blockStart),
          formatReadContextItem(
            item.index,
            {
              ...metadata,
              oversizedLine: {
                line: start,
                bytes,
                shownBytes: preview.shownBytes,
                omittedBytes: preview.omittedBytes
              }
            },
            prefix + preview.value,
            item.unknownMetadata
          )
        );
        cursor = item.blockEnd;
        continue;
      }
      blocks.push(
        value.slice(cursor, item.blockStart),
        formatReadContextItem(
          item.index,
          {
            ...metadata,
            endLine: count ? start + count - 1 : undefined,
            nextOffset: start + count,
            eof: false,
            truncated: true,
            previewComplete: false
          },
          lines.slice(0, count).join('\n'),
          item.unknownMetadata
        )
      );
      cursor = item.blockEnd;
    }
    return blocks.join('') + value.slice(cursor);
  };
  let low = 0,
    high = entries.reduce((n, entry) => n + entry.lines.length, 0);
  if (Buffer.byteLength(render(0)) > maximumBytes) return undefined;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(render(mid)) <= maximumBytes) low = mid;
    else high = mid - 1;
  }
  if (!entries.some(({ item }) => item.metadata.oversizedLine)) return render(low);
  let retained = 0;
  high = maximumBytes;
  while (retained < high) {
    const mid = Math.ceil((retained + high) / 2);
    if (Buffer.byteLength(render(low, mid)) <= maximumBytes) retained = mid;
    else high = mid - 1;
  }
  return render(low, retained);
}
