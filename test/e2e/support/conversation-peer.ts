import { createWorkbenchDirectTransportCoordinator } from '../../../packages/web-core/src/service/workbench-direct-transport-coordinator.js';
import { createScopedHttpService } from '../../../packages/web-core/src/service/scoped-http-service.js';
import { createWorkbenchNodeConnectionService } from '../../../packages/web-core/src/service/workbench-node-connection-service.js';
import { sendFileUploadBody } from '../../../packages/web-core/src/service/workspace-upload-stream.js';
import type { DirectServerMessage } from '../../../packages/protocol/src/index.js';

/** Run the production Chat transport against the fixture's authenticated Workbench socket. */
export async function exercise(
  nodeId: string,
  conversationId: string,
  connectionId: string,
  csrf: string
) {
  const socket = (globalThis as typeof globalThis & { __marConversationWatchSocket: WebSocket })
    .__marConversationWatchSocket;
  const http = createScopedHttpService({ csrfToken: () => csrf });
  const signal = AbortSignal.timeout(15000);
  const ready = Promise.withResolvers<void>();
  const peer = createWorkbenchDirectTransportCoordinator({
    nodes: () => [],
    selectedNode: () => undefined,
    conversation: () => ({ nodeId, conversationId }),
    http: http.request,
    discover: async () => {
      throw new Error('Unexpected Workspace discovery');
    },
    sendDirect: (message) => {
      socket.send(JSON.stringify(message));
      return true;
    },
    sendTerminalDirect: () => false,
    onDirectReady: () => ready.resolve()
  });
  const connections = createWorkbenchNodeConnectionService({
    http,
    connectDirect: peer.connectNodePath,
    isNodeActive: peer.isNodeActive
  });
  const receive = (event: MessageEvent) => {
    const frame = JSON.parse(String(event.data)) as DirectServerMessage;
    if (frame.type.startsWith('direct.')) {
      peer.handleDirect(frame);
    }
  };
  socket.addEventListener('message', receive);
  const base = '/api/nodes/' + nodeId + '/conversations/' + conversationId;
  const post = (url: string, data: object) =>
    http.request<{ upload: { uploadId: string; file: { id: string } } }>(base + url, {
      method: 'POST',
      body: JSON.stringify(data),
      signal
    });
  try {
    signal.addEventListener('abort', () => ready.reject(new Error('Chat peer timed out')), {
      once: true
    });
    peer.connectionReady(connectionId, false);
    await ready.promise;
    if (!peer.workspaceDirectAvailable(nodeId)) throw new Error('No direct indicator');
    const bytes = Uint8Array.from({ length: 310107 }, (_, index) => index % 251);
    const file = new File([bytes], 'peer.bin', { type: 'application/octet-stream' });
    const {
      upload: { uploadId }
    } = await post('/uploads', {
      name: file.name,
      mimeType: file.type,
      size: file.size,
      clientRequestId: 'hosted-direct-body'
    });
    const upload = await connections.openRoutedStream(
      nodeId,
      { kind: 'conversation-file-upload', conversationId, uploadId },
      signal
    );
    await sendFileUploadBody(upload.stream, file, signal);
    const {
      upload: {
        file: { id: fileId }
      }
    } = await post('/uploads/' + uploadId + '/complete', {});
    const paths = [upload.transport];
    for (const range of [undefined, { offset: 19, length: 80000 }]) {
      const download = await connections.openRoutedStream(
        nodeId,
        {
          kind: 'conversation-file-download',
          descriptor: { conversationId, fileId, ...(range && { range }) }
        },
        signal
      );
      paths.push(download.transport);
      let offset = range?.offset ?? 0;
      for await (const chunk of download.stream) {
        for (const byte of chunk)
          if (byte !== bytes[offset++]) throw new Error('Chat bytes changed');
      }
      await download.stream.endWrite();
      if (offset !== (range ? range.offset + range.length : bytes.length))
        throw new Error('Incomplete Chat download');
    }
    return paths;
  } finally {
    connections.reset();
    peer.dispose();
    socket.removeEventListener('message', receive);
  }
}
