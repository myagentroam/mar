import { createUuid } from '../util/uuid.js';
import type { createConversationFileService } from './conversation-file-service.js';

export type UploadConversationFile = ReturnType<typeof createConversationFileService>['uploadFile'];

export interface ConversationAttachment {
  readonly id: string;
  file: File;
  previewUrl: string | null;
  name: string;
  clientRequestId: string;
  readonly controller: AbortController;
  fileId?: string;
  receivedBytes: number;
  status: 'PENDING' | 'UPLOADING' | 'COMPLETED' | 'FAILED';
  error?: string;
}

export function createConversationAttachment(file: File): ConversationAttachment {
  return {
    id: createUuid(),
    file,
    name: file.name,
    previewUrl: file.type.startsWith('image/') ? URL.createObjectURL(file) : null,
    clientRequestId: createUuid(),
    controller: new AbortController(),
    receivedBytes: 0,
    status: 'PENDING'
  };
}

/** Draft and existing messages share one upload intent. Only a confirmed cancellation
 * retires its request ID; an ambiguous failure must recover the original receipt. */
export async function uploadConversationAttachment(
  attachment: ConversationAttachment,
  uploadFile: UploadConversationFile
): Promise<void> {
  const result = await uploadFile(
    attachment.file,
    attachment.clientRequestId,
    (upload) => {
      if (upload.status === 'CANCELLED') {
        attachment.clientRequestId = createUuid();
        attachment.receivedBytes = 0;
        return;
      }
      attachment.receivedBytes = upload.receivedBytes;
      attachment.name = upload.name;
    },
    attachment.controller.signal,
    'MESSAGE_ATTACHMENT'
  );
  attachment.receivedBytes = result.receivedBytes;
  attachment.name = result.name;
  if (result.file !== undefined) attachment.fileId = result.file.id;
  attachment.status = 'COMPLETED';
  delete attachment.error;
}
