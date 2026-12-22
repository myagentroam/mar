import type { WorkspaceDirectFileIdentity } from '../model/workspace-direct-file.js';
import type { ScopedHttpService } from './scoped-http-service.js';
import { createWorkspaceFileStreamClient } from './workspace-file-stream-client.js';
import {
  workspaceFileReader,
  readWorkspaceDirectFileMetadata,
  readWorkspaceFileRange
} from './workspace-direct-file-read-service.js';

import { createStandaloneFileConnection } from './standalone-file-connection.js';

/** Owns the independent window's transport and download lifetime, not its preview state. */
export function createStandaloneWorkspaceDirectTransferService(input: {
  readonly nodeId: string;
  readonly workspaceId: string;
  readonly repositoryPath?: string;
  readonly worktreePath?: string;
  readonly activeDownloadWorker?: () => Promise<ServiceWorker | undefined>;
  readonly http: ScopedHttpService;
  readonly fileStreams?: ReturnType<typeof createWorkspaceFileStreamClient>;
}) {
  function fileResource(path: string) {
    return {
      kind: 'WORKSPACE_FILE' as const,
      workspaceId: input.workspaceId,
      path,
      ...(input.repositoryPath === undefined ? {} : { repositoryPath: input.repositoryPath }),
      ...(input.worktreePath === undefined ? {} : { worktreePath: input.worktreePath })
    };
  }
  const { http } = input;
  const {
    connections,
    close,
    signal: windowSignal
  } = createStandaloneFileConnection({
    nodeId: input.nodeId,
    http,
    relayOnly: input.fileStreams !== undefined
  });
  const files = input.fileStreams ?? createWorkspaceFileStreamClient(connections.openRoutedStream);

  async function readRange(
    path: string,
    offset: number,
    length: number,
    identity?: WorkspaceDirectFileIdentity
  ) {
    const resource = fileResource(path);
    // All non-native reads share the download carrier; a stream failure is not an HTTP retry.
    return readWorkspaceFileRange(
      {
        resource,
        fileName: path.split('/').at(-1) ?? 'file',
        offset,
        length,
        ...(identity === undefined ? {} : { identity }),
        signal: windowSignal,
        metadata: () => metadata(resource)
      },
      (transfer) => files.download({ ...transfer, nodeId: input.nodeId })
    );
  }

  const reader = workspaceFileReader({
    nodeId: input.nodeId,
    files,
    activeWorker: input.activeDownloadWorker
  });
  function source(path: string) {
    const resource = fileResource(path);
    return { resource, signal: windowSignal, metadata: () => metadata(resource) };
  }
  function objectUrl(path: string) {
    return reader.preview(source(path));
  }

  async function metadata(resource: ReturnType<typeof fileResource>) {
    const signal = windowSignal;
    signal.throwIfAborted();
    const identity = await readWorkspaceDirectFileMetadata({
      request: http.request,
      nodeId: input.nodeId,
      resource,
      signal
    });
    signal.throwIfAborted();
    if (identity === undefined) throw new Error('NODE_RESPONSE_INVALID');
    return identity;
  }

  function download(path: string) {
    return reader.download(source(path));
  }

  return { objectUrl, readRange, download, close };
}
