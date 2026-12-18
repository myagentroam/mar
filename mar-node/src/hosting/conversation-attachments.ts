import { conversationAttachmentPath } from '@myagentroam/protocol';
import type { ConversationUploads } from './conversation-uploads.js';
import { openRegularFile } from './conversation-file-identity.js';
import { readBoundedFileBytes } from '../util/bounded-file-read.js';
import {
  isRunnerImageMime,
  withAttachmentFiles,
  MAX_COMPOSER_ATTACHMENT_BYTES,
  MAX_COMPOSER_ATTACHMENTS_BYTES
} from '../session/attachments.js';

/** Resolve once for both new runs and steering. Public receipts contain only
 * resource IDs; only the model sees sandbox paths. Inline limits never hide files. */
export async function prepareConversationAttachments(
  uploads: ConversationUploads,
  userId: number,
  conversationId: string,
  ids: readonly string[],
  acceptsImages: boolean
) {
  const files = await Promise.all(
    ids.map((id) => uploads.requireAttachment(userId, conversationId, id))
  );
  const display = files.map((file) => ({
    name: file.displayName,
    mime: file.mimeType.length <= 128 ? file.mimeType : 'application/octet-stream',
    path: conversationAttachmentPath(file.id)
  }));
  const runner = files.map((file, i) => ({
    ...display[i]!,
    workspacePath: display[i]!.path,
    path: `${file.category === 'ATTACHMENT' ? '/tmp/attachments' : '/workspace/files'}/${file.relativePath}`
  }));
  const images: import('@myagentroam/agent').RunInputImage[] = [];
  let remaining = MAX_COMPOSER_ATTACHMENTS_BYTES;
  for (const file of files) {
    if (isRunnerImageMime(file.mimeType)) {
      if (
        !acceptsImages ||
        images.length >= 5 ||
        file.size === 0 ||
        file.size > Math.min(remaining, MAX_COMPOSER_ATTACHMENT_BYTES)
      )
        continue;
      const { handle } = await openRegularFile(uploads.attachmentPath(userId, file));
      try {
        const bytes = await readBoundedFileBytes(handle, file.size, 'CONVERSATION_FILE_INVALID');
        if (bytes.length !== file.size) throw new Error('CONVERSATION_FILE_INVALID');
        remaining -= bytes.length;
        images.push({
          name: file.displayName,
          mimeType: file.mimeType,
          dataBase64: bytes.toString('base64')
        });
      } finally {
        await handle.close();
      }
    }
  }
  return {
    displayText: (prompt: string) => withAttachmentFiles(prompt, display),
    modelText: (prompt: string) => withAttachmentFiles(prompt, runner),
    inline: images.length ? { images } : {}
  };
}
