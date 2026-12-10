export type SessionReferenceTarget = {
  readonly nodeId: string;
  readonly workspaceId: string;
  readonly sessionId: string;
} & (
  | { readonly messageRef: string; readonly segmentId?: never; readonly itemId?: never }
  | { readonly segmentId: string; readonly itemId: string; readonly messageRef?: never }
  | { readonly messageRef?: never; readonly segmentId?: never; readonly itemId?: never }
);

export type SessionReference = SessionReferenceTarget & { readonly title: string };

export type OpenSessionReference = (target: SessionReferenceTarget) => void | Promise<void>;

const fields = new Set([
  'title',
  'nodeId',
  'workspaceId',
  'sessionId',
  'messageRef',
  'segmentId',
  'itemId'
]);

function boundedText(value: unknown, maximum: number): value is string {
  return (
    typeof value === 'string' &&
    value.length <= maximum &&
    value.trim() !== '' &&
    !/[\u0000-\u001F\u007F]/u.test(value)
  );
}

/** Describes a navigation intent, never an authorization or a verified message preview. */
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
  const { title, nodeId, workspaceId, sessionId, messageRef, segmentId, itemId } = value as Record<
    string,
    unknown
  >;
  if (
    !boundedText(title, 256) ||
    !boundedText(nodeId, 128) ||
    !boundedText(workspaceId, 128) ||
    !boundedText(sessionId, 128)
  )
    return undefined;
  const target = { title, nodeId, workspaceId, sessionId };
  if (messageRef !== undefined) {
    if (
      typeof messageRef !== 'string' ||
      !/^[A-Za-z0-9_-]{1,2048}$/u.test(messageRef) ||
      segmentId !== undefined ||
      itemId !== undefined
    )
      return undefined;
    return { ...target, messageRef };
  }
  if (segmentId === undefined && itemId === undefined) return target;
  if (!boundedText(segmentId, 256) || !boundedText(itemId, 128)) return undefined;
  return { ...target, segmentId, itemId };
}
