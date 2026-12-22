import type { ConversationFileProjection } from '@myagentroam/protocol';
import { HtmlPreviewSite } from '../service/html-preview-site.js';
import { withConversationFileSource } from './conversation-file-reader.js';

/** Hosted links must resolve back to the projected site path, never an attachment. */
export class ConversationHtmlPreview extends HtmlPreviewSite {
  constructor(
    id: string,
    resolve: (path: string) => Promise<{ file: ConversationFileProjection; path: string }>,
    changed: () => void
  ) {
    super(
      id,
      async (path) => {
        const { file, path: target } = await resolve(path);
        if (file.sitePath !== path) throw new Error('CONVERSATION_FILE_NOT_FOUND');
        return {
          target,
          size: file.size,
          read: (offset, limit) =>
            withConversationFileSource(target, file, async (source) => {
              if (source.file.size !== file.size) throw new Error('CONVERSATION_FILE_CONFLICT');
              return { bytes: await source.read(offset, limit), revision: source.file.updatedAt };
            })
        };
      },
      changed,
      'CONVERSATION_FILE_TOO_LARGE'
    );
  }
}
