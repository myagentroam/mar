import { startFileDownload, type FileTransferIntent } from './file-download-action.js';
import {
  isComposerAttachmentResourcePath,
  type DirectTransferDescriptor,
  type DirectTransferResource
} from '@myagentroam/protocol';
import type { createWorkspaceFileStreamClient } from './workspace-file-stream-client.js';
import { readBinaryPreview } from './workspace-binary-preview-service.js';
import { sha256 } from '../util/sha256.js';
import type { createWorkspaceDirectTransferService } from './workspace-direct-transfer-service.js';
import type { WorkspaceDownloadSink } from './workspace-download-stream.js';

import type {
  WorkspaceDirectFileIdentity,
  WorkspaceDirectFileRange
} from '../model/workspace-direct-file.js';

type MetadataRequest = (path: string, init?: RequestInit) => Promise<unknown>;

function requestMetadata(request: MetadataRequest, path: string, signal?: AbortSignal) {
  return signal === undefined ? request(path) : request(path, { signal });
}

function metadataIdentity(body: unknown): WorkspaceDirectFileIdentity | undefined {
  const file = (body as { readonly file?: { size?: unknown; revision?: unknown } }).file;
  return typeof file?.size === 'number' && typeof file.revision === 'string'
    ? { size: file.size, revision: file.revision }
    : undefined;
}

export async function readWorkspaceDirectFileMetadata(input: {
  readonly request: MetadataRequest;
  readonly nodeId: string;
  readonly resource: Extract<DirectTransferResource, { kind: 'WORKSPACE_FILE' }>;
  readonly signal?: AbortSignal;
}): Promise<WorkspaceDirectFileIdentity | undefined> {
  const { resource } = input;
  const parameters = new URLSearchParams({ nodeId: input.nodeId, path: resource.path });
  if (resource.repositoryPath !== undefined)
    parameters.set('repositoryPath', resource.repositoryPath);
  if (resource.worktreePath !== undefined) parameters.set('worktreePath', resource.worktreePath);
  return metadataIdentity(
    await requestMetadata(
      input.request,
      `/api/workspaces/${encodeURIComponent(resource.workspaceId)}/files/direct-metadata?${parameters}`,
      input.signal
    )
  );
}

export async function readGitDirectFileMetadata(input: {
  readonly request: MetadataRequest;
  readonly nodeId: string;
  readonly resource: Extract<DirectTransferResource, { kind: 'GIT_COMMIT_BLOB' }>;
  readonly refs: readonly string[];
  readonly signal?: AbortSignal;
}): Promise<WorkspaceDirectFileIdentity | undefined> {
  const { resource } = input;
  const parameters = new URLSearchParams({ nodeId: input.nodeId, path: resource.path });
  if (resource.repositoryPath !== undefined && resource.repositoryPath.length > 0)
    parameters.set('repositoryPath', resource.repositoryPath);
  for (const ref of input.refs) parameters.append('refs', ref);
  return metadataIdentity(
    await requestMetadata(
      input.request,
      `/api/workspaces/${encodeURIComponent(resource.workspaceId)}/git/commits/${encodeURIComponent(resource.commit)}/files/direct-metadata?${parameters}`,
      input.signal
    )
  );
}

/** The editor uses the same content revision as the relayed file read and Node write. */
export async function directFileContentRevision(
  file: WorkspaceDirectFileRange
): Promise<string | undefined> {
  if (file.offset !== 0 || file.nextOffset !== null || file.bytes.byteLength !== file.size)
    return undefined;
  return sha256(file.bytes);
}

/** Full live reads carry only the authorized target. Git and private attachments stay bound. */
export function workspaceFileReader(options: {
  nodeId: string;
  files: Pick<ReturnType<typeof createWorkspaceFileStreamClient>, 'download'>;
  activeWorker?: (() => Promise<ServiceWorker | undefined>) | undefined;
}) {
  type Source = {
    resource: DirectTransferResource;
    metadata: (signal?: AbortSignal) => Promise<WorkspaceDirectFileIdentity | undefined>;
    signal: AbortSignal;
  };
  async function requiredMetadata(source: Source) {
    const identity = await source.metadata(source.signal);
    source.signal.throwIfAborted();
    if (!identity) throw new Error('NODE_RESPONSE_INVALID');
    return identity;
  }
  async function fullFile(source: Source, known?: WorkspaceDirectFileIdentity) {
    const { resource } = source;
    const fileName = resource.path.split('/').at(-1) ?? 'file';
    if (resource.kind === 'WORKSPACE_FILE' && !isComposerAttachmentResourcePath(resource.path))
      return { direction: 'DOWNLOAD', resource, fileName, size: null } as const;
    const identity = known ?? (await requiredMetadata(source));
    return { direction: 'DOWNLOAD', resource, fileName, ...identity } as const;
  }
  async function preview(source: Source) {
    const identity = await requiredMetadata(source);
    const { signal } = source;
    const descriptor = await fullFile(source, identity);
    const result = await readBinaryPreview(
      descriptor.fileName,
      identity.size,
      signal,
      (sink) => options.files.download({ nodeId: options.nodeId, descriptor, sink, signal }),
      'FILE_TOO_LARGE'
    );
    return { ...identity, ...result };
  }
  async function download(source: Source, intent?: FileTransferIntent) {
    const { signal } = source;
    signal.throwIfAborted();
    const file = source.resource;
    // Refs constrain admission, not the identity of a blob at a given commit.
    return startFileDownload(
      [
        file.kind,
        options.nodeId,
        file.workspaceId,
        // Git spells the workspace root explicitly; Files omits it. Keep the grant target intact.
        file.repositoryPath ?? '',
        file.worktreePath ?? '',
        file.path,
        file.kind === 'GIT_COMMIT_BLOB' ? file.commit : undefined
      ],
      async (deliver, taskSignal) => {
        const descriptor = await fullFile(taskSignal ? { ...source, signal: taskSignal } : source);
        return deliver({
          fileName: descriptor.fileName,
          signal,
          size: descriptor.size,
          ...(options.activeWorker ? { activeWorker: options.activeWorker } : {}),
          download: (sink, cancel) =>
            options.files.download({
              nodeId: options.nodeId,
              descriptor,
              sink,
              signal: cancel ?? signal
            })
        });
      },
      { name: file.path.split('/').at(-1) ?? 'file', ...intent }
    );
  }
  return { preview, download };
}

type FileRangeInput = {
  readonly resource: DirectTransferResource;
  readonly fileName: string;
  readonly offset: number;
  readonly length: number;
  readonly identity?: WorkspaceDirectFileIdentity;
  readonly metadata: () => Promise<WorkspaceDirectFileIdentity | undefined>;
  readonly signal?: AbortSignal;
};

export function readWorkspaceDirectFileRange(
  input: FileRangeInput & {
    readonly direct: Pick<ReturnType<typeof createWorkspaceDirectTransferService>, 'download'>;
    readonly nodeId: string;
    readonly nodeGeneration: string;
  }
): Promise<WorkspaceDirectFileRange> {
  return readWorkspaceFileRange(input, (transfer) =>
    input.direct.download({
      ...transfer,
      nodeId: input.nodeId,
      nodeGeneration: input.nodeGeneration
    })
  );
}

/** Assembles only the requested preview range; transport selection belongs to the caller. */
export async function readWorkspaceFileRange(
  input: FileRangeInput,
  download: (transfer: {
    readonly descriptor: Extract<DirectTransferDescriptor, { direction: 'DOWNLOAD' }>;
    readonly sink: WorkspaceDownloadSink;
    readonly signal?: AbortSignal;
  }) => Promise<void>
): Promise<WorkspaceDirectFileRange> {
  const identity = input.identity ?? (await input.metadata());
  if (identity === undefined) throw new Error('DIRECT_METADATA_UNAVAILABLE');
  input.signal?.throwIfAborted();
  const length = Math.min(input.length, identity.size - input.offset);
  if (length <= 0)
    return {
      ...identity,
      offset: input.offset,
      bytes: new Uint8Array(),
      nextOffset: null
    };
  const range = { offset: input.offset, length };

  const bytes = new Uint8Array(length);
  let received = 0;
  const descriptor = {
    direction: 'DOWNLOAD',
    resource: input.resource,
    fileName: input.fileName,
    revision: identity.revision,
    size: identity.size,
    range
  } as const;
  await download({
    descriptor,
    sink: {
      async write(chunk) {
        if (received + chunk.byteLength > length) throw new Error('DIRECT_INTEGRITY_FAILED');
        bytes.set(chunk, received);
        received += chunk.byteLength;
      },
      async close() {},
      async abort() {
        received = 0;
      }
    },
    ...(input.signal === undefined ? {} : { signal: input.signal })
  });
  if (received !== length) throw new Error('DIRECT_INTEGRITY_FAILED');
  return {
    ...identity,
    offset: input.offset,
    bytes,
    nextOffset: input.offset + length < identity.size ? input.offset + length : null
  };
}
