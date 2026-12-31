import type { ConversationFileProjection, ConversationFileSource } from '@myagentroam/protocol';

export type ConversationFileTarget = { readonly nodeId: string } & ConversationFileSource;
export type ConversationFileReference = string | { readonly path: string };

export function fileReference(file: ConversationFileProjection): ConversationFileReference {
  return file.logicalPath === undefined ? file.id : { path: file.logicalPath };
}
export function fileTarget(
  context: { nodeId: string; conversationId: string },
  reference: ConversationFileReference
): ConversationFileTarget {
  const { nodeId, conversationId } = context;
  return typeof reference === 'string'
    ? { nodeId, conversationId, fileId: reference }
    : { nodeId, conversationId, path: reference.path };
}
/** URLs are stable references. Only the receiving Node resolves logical mounts. */
export function conversationFileUrl(
  target: ConversationFileTarget,
  action: 'content' | 'metadata' | 'stream-ticket'
) {
  const root = `/api/nodes/${encodeURIComponent(target.nodeId)}/conversations/${encodeURIComponent(target.conversationId)}/files`;
  if ('fileId' in target) return `${root}/${encodeURIComponent(target.fileId)}/${action}`;
  return (
    `${root}/${action}` +
    (action === 'stream-ticket' ? '' : '?' + new URLSearchParams({ path: target.path }))
  );
}

/** Listed files are relative to the persistent root. Logical links may resolve
 * to temporary mounts, so only Node's sitePath can map those links. */
export function conversationSitePath(file: ConversationFileProjection): string | undefined {
  return file.logicalPath === undefined && file.category === 'FILE'
    ? file.relativePath
    : file.sitePath;
}
