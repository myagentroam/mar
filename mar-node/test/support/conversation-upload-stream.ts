import { readUploadOffsets } from '@myagentroam/protocol/file-upload-stream';
import { NodeStreamMux } from '@myagentroam/protocol/node-stream-mux';
import type { ConversationNodeService } from '../../src/hosting/conversation-node-service.js';

export async function openConversationUploadBody(
  service: ConversationNodeService,
  target: unknown
) {
  const { grant } = (await service.operations()[
    'conversation.runtime.files.upload.stream.prepare'
  ]!(target)) as { grant: string };
  const transfer = await openConversationFileStream(service, 'conversation-file-upload', grant);
  return { ...transfer, offsets: readUploadOffsets(transfer.body), grant };
}

export async function openConversationFileStream(
  service: ConversationNodeService,
  kind: 'conversation-file-upload' | 'conversation-file-download',
  grant: string
) {
  const done = Promise.withResolvers<void>();
  const client = new NodeStreamMux({
    maxStreams: 1,
    async send(bytes) {
      receiver.receive(bytes);
    }
  });
  const receiver = new NodeStreamMux({
    maxStreams: 1,
    async send(bytes) {
      client.receive(bytes);
    },
    accept: async ({ kind, grant: value }) => {
      const handler = service.consumeFileStream(kind, value);
      return handler === undefined
        ? undefined
        : (stream, signal) => handler(stream, signal).finally(() => done.resolve());
    }
  });
  const body = await client.openStream({ kind, grant });
  if (body === undefined) throw new Error('Expected Hosted file stream');
  return { body, client, receiver, done: done.promise };
}

export async function sendConversationUploadBody(
  service: ConversationNodeService,
  target: unknown,
  bytes: Uint8Array
): Promise<void> {
  const transfer = await openConversationUploadBody(service, target);
  await transfer.offsets.next();
  await transfer.body.write(bytes);
  await transfer.body.endWrite();
  for await (const _offset of transfer.offsets) {
    /* Drain persisted offsets through FIN. */
  }
  await transfer.done;
}
