import type {
  NativeTranscriptMessage,
  NativeTranscriptUnknown
} from './native-transcript-model.js';
import { isPlainRecord } from './util/records.js';

// Read the shared JSONL envelope only. Adapters own event ordering, special records,
// tool semantics and any stronger identity or visibility rules.
export function workspacePath(record: Record<string, unknown>): string | undefined {
  return (
    firstString(record, ['cwd', 'working_directory', 'workspacePath']) ??
    nestedString(record, ['payload', 'cwd']) ??
    nestedString(record, ['message', 'cwd'])
  );
}

export function fallbackSessionId(record: Record<string, unknown>): string | undefined {
  return (
    firstString(record, ['sessionId', 'session_id', 'thread_id', 'conversationId']) ??
    nestedString(record, ['payload', 'id']) ??
    nestedString(record, ['payload', 'session_id']) ??
    nestedString(record, ['payload', 'thread_id'])
  );
}

export function timestampOf(record: Record<string, unknown>): number | null {
  const raw = record['timestamp'] ?? record['created_at'] ?? record['createdAt'];
  if (typeof raw === 'number' && Number.isFinite(raw))
    return raw < 10_000_000_000 ? raw * 1_000 : raw;
  if (typeof raw === 'string') {
    const value = Date.parse(raw);
    return Number.isNaN(value) ? null : value;
  }
  return null;
}

export function firstString(
  value: Record<string, unknown>,
  keys: readonly string[]
): string | undefined {
  for (const key of keys)
    if (typeof value[key] === 'string' && (value[key] as string).length > 0)
      return value[key] as string;
  return undefined;
}

export function nestedString(
  value: Record<string, unknown>,
  keys: readonly string[]
): string | undefined {
  let current: unknown = value;
  for (const key of keys) {
    if (!isPlainRecord(current)) return undefined;
    current = current[key];
  }
  return typeof current === 'string' && current.length > 0 ? current : undefined;
}

export function compact(value: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, 16_000);
}

export function messageText(record: Record<string, unknown>): string {
  return (textOf(record) ?? '').trim().slice(0, 16_000);
}

export function roleOf(
  record: Record<string, unknown>
): NativeTranscriptMessage['role'] | undefined {
  const candidates = [
    firstString(record, ['role']),
    nestedString(record, ['message', 'role']),
    nestedString(record, ['payload', 'role']),
    firstString(record, ['type']),
    nestedString(record, ['payload', 'type'])
  ];
  if (candidates.some((value) => value === 'user' || value === 'human' || value === 'input'))
    return 'USER';
  if (candidates.some((value) => value === 'assistant' || value === 'agent' || value === 'output'))
    return 'ASSISTANT';
  return undefined;
}

export function textOf(record: Record<string, unknown>): string | undefined {
  return (
    firstString(record, ['content', 'text']) ??
    nestedText(record['message']) ??
    nestedText(record['payload'])
  );
}

function nestedText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!isPlainRecord(value)) return undefined;
  const direct = firstString(value, ['content', 'text', 'message']);
  if (direct !== undefined) return direct;
  if (Array.isArray(value['content'])) {
    const parts = value['content'].flatMap((part) => {
      if (typeof part === 'string') return [part];
      if (!isPlainRecord(part)) return [];
      return [firstString(part, ['text', 'content'])].filter(
        (text): text is string => text !== undefined
      );
    });
    return parts.join('\n');
  }
  return undefined;
}

export function contentBlocks(record: Record<string, unknown>): readonly Record<string, unknown>[] {
  const values = [record['message'], record['payload']];
  for (const value of values)
    if (isPlainRecord(value) && Array.isArray(value['content']))
      return value['content'].filter(isPlainRecord);
  return [];
}

export function isHiddenTranscriptRecord(record: Record<string, unknown>): boolean {
  if (contentBlocks(record).some((block) => block['type'] === 'tool_result')) return false;
  if (
    record['interruptedByShutdown'] === true ||
    record['isMeta'] === true ||
    record['isVisibleInTranscriptOnly'] === true ||
    record['isCompactSummary'] === true
  )
    return true;
  const text = textOf(record)?.trim() ?? '';
  return (
    text.startsWith('<local-command-') ||
    text.startsWith('<command-name>') ||
    text.startsWith('<command-message>')
  );
}

export function unsupportedTranscriptItems(
  record: Record<string, unknown>,
  createdAt: number | null
): readonly NativeTranscriptUnknown[] {
  return contentBlocks(record).flatMap((block) => {
    const type = typeof block.type === 'string' ? block.type : undefined;
    if (
      type === undefined ||
      type === 'text' ||
      type === 'input_text' ||
      type === 'output_text' ||
      type === 'image' ||
      type === 'input_image' ||
      type === 'thinking' ||
      type === 'redacted_thinking' ||
      type === 'encrypted_thinking' ||
      type === 'tool_use' ||
      type === 'tool_result'
    )
      return [];
    return [
      {
        kind: 'unknown' as const,
        sourceEventType: `transcript:${type}`,
        label: `Agent ${compact(type).slice(0, 128)}`,
        createdAt
      }
    ];
  });
}
