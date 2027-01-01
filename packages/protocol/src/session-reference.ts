export type SessionReferenceTarget = {
  readonly nodeId: string;
  readonly workspaceId: string;
  readonly sessionId: string;
} & (
  | { readonly messageRef: string; readonly segmentId?: never; readonly itemId?: never }
  | { readonly segmentId: string; readonly itemId: string; readonly messageRef?: never }
  | { readonly messageRef?: never; readonly segmentId?: never; readonly itemId?: never }
);

export interface SessionReference {
  readonly title: string;
  readonly target: SessionReferenceTarget;
  readonly excerpt?: string;
  readonly timestamp?: number;
}

const fields = new Set([
  'title',
  'nodeId',
  'workspaceId',
  'sessionId',
  'messageRef',
  'segmentId',
  'itemId',
  'excerpt',
  'timestamp'
]);

function boundedText(value: unknown, maximum: number): value is string {
  return (
    typeof value === 'string' &&
    value.length <= maximum &&
    value.trim() !== '' &&
    !/[\u0000-\u001F\u007F]/u.test(value)
  );
}

/** Parses display-only text and time separately from the authorized navigation target. */
export function parseSessionReference(source: string): SessionReference | undefined {
  if (source.length > 8192) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  if (Object.keys(value).some((key) => !fields.has(key))) return undefined;
  const {
    title,
    nodeId,
    workspaceId,
    sessionId,
    messageRef,
    segmentId,
    itemId,
    excerpt,
    timestamp
  } = value as Record<string, unknown>;
  if (
    !boundedText(title, 256) ||
    !boundedText(nodeId, 128) ||
    !boundedText(workspaceId, 128) ||
    !boundedText(sessionId, 128)
  )
    return undefined;
  const ids = { nodeId, workspaceId, sessionId };
  let target: SessionReferenceTarget;
  if (messageRef !== undefined) {
    if (
      typeof messageRef !== 'string' ||
      !/^[A-Za-z0-9_-]{1,2048}$/u.test(messageRef) ||
      segmentId !== undefined ||
      itemId !== undefined
    )
      return undefined;
    target = { ...ids, messageRef };
  } else if (segmentId === undefined && itemId === undefined) {
    return excerpt === undefined && timestamp === undefined ? { title, target: ids } : undefined;
  } else {
    if (!boundedText(segmentId, 256) || !boundedText(itemId, 128)) return undefined;
    target = { ...ids, segmentId, itemId };
  }
  if (
    excerpt !== undefined &&
    (typeof excerpt !== 'string' ||
      excerpt.length > 420 ||
      excerpt.trim() === '' ||
      /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(excerpt))
  )
    return undefined;
  // Use the four-digit calendar range for the HTML time element.
  if (
    timestamp !== undefined &&
    (typeof timestamp !== 'number' ||
      !Number.isInteger(timestamp) ||
      timestamp < 0 ||
      timestamp > 253_402_300_799_999)
  )
    return undefined;
  return {
    title,
    target,
    ...(excerpt === undefined ? {} : { excerpt }),
    ...(timestamp === undefined ? {} : { timestamp })
  };
}

// Build a flat card, never forwarding the enclosing search result or history payload.
function display(value: string, limit: number) {
  const text = value
    .replace(/[\u0000-\u001f\u007f\s]+/gu, ' ')
    .trim()
    .slice(0, limit);
  return text.replace(/[\ud800-\udbff]$/u, '');
}
export function sessionReference(
  target: SessionReferenceTarget,
  title: string,
  timestamp?: number | null,
  excerpt?: string
) {
  const { nodeId, workspaceId, sessionId, messageRef, segmentId, itemId } = target;
  const text = excerpt && display(excerpt, 420);
  const card = {
    title: display(title, 256) || sessionId,
    nodeId,
    workspaceId,
    sessionId,
    ...(messageRef === undefined
      ? segmentId === undefined
        ? {}
        : { segmentId, itemId }
      : { messageRef }),
    ...(timestamp == null ? {} : { timestamp }),
    ...(text ? { excerpt: text } : {})
  };
  return parseSessionReference(JSON.stringify(card)) ? card : undefined;
}
