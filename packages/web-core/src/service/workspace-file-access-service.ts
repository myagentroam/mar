/**
 * Workspace-bound file protocol and transport access for file tools and conversation attachments.
 * Captures full resource identity; attachment checks intentionally use uncached relay reads.
 * Preview UI/generations, file tab state and subscription lifetimes remain with their callers.
 */
import type { FileTransferIntent } from './file-download-action.js';
import type { WorkspaceTarget } from '../model/workbench.js';
import type { WorkspaceDirectFileIdentity } from '../model/workspace-direct-file.js';
import type { WorkspaceFilePreviewTarget } from '../model/workspace-file-preview.js';
import type { ScopedHttpService } from './scoped-http-service.js';
import type { createWorkspaceFileStreamClient } from './workspace-file-stream-client.js';
import {
  workspaceFileReader,
  readWorkspaceDirectFileMetadata,
  readGitDirectFileMetadata,
  readWorkspaceFileRange
} from './workspace-direct-file-read-service.js';

export interface WorkspaceFileAttachmentAccess {
  download(path: string): Promise<void>;
  revalidate(file: { readonly path: string }): Promise<unknown>;
  sourceUrl(file: { readonly path: string }, revision?: number): string;
}

function workspaceFilePreviewUrl(target: WorkspaceFilePreviewTarget): string {
  const parameters = new URLSearchParams({ nodeId: target.nodeId, path: target.path });
  const history = target.history;
  const repositoryPath = history?.repositoryPath ?? target.repositoryPath;
  if (repositoryPath !== undefined && (history === undefined || repositoryPath !== ''))
    parameters.set('repositoryPath', repositoryPath);
  if (target.worktreePath !== undefined) parameters.set('worktreePath', target.worktreePath);
  for (const name of history?.refs ?? []) parameters.append('refs', name);
  const base = `/api/workspaces/${encodeURIComponent(target.workspaceId)}`;
  return `${base}${history === undefined ? '/files/content' : `/git/commits/${encodeURIComponent(history.commit)}/files/content`}?${parameters}`;
}

export function createWorkspaceFileAccessService(input: {
  request: (path: string, init?: RequestInit) => Promise<unknown>;
  http: ScopedHttpService;
  fetchContent?: typeof fetch;
  downloads: Pick<ReturnType<typeof createWorkspaceFileStreamClient>, 'download'>;
  activeWorker?: () => Promise<ServiceWorker | undefined>;
}) {
  function forWorkspace(source: WorkspaceTarget) {
    const workspace = { nodeId: source.nodeId, workspaceId: source.workspaceId };
    type FileSource = Omit<WorkspaceFilePreviewTarget, 'nodeId' | 'workspaceId'>;
    function contentUrl(file: FileSource): string {
      return workspaceFilePreviewUrl({ ...file, ...workspace });
    }
    function readUrl(file: FileSource, limit: number): string {
      const parameters = new URLSearchParams({
        nodeId: workspace.nodeId,
        path: file.path,
        offset: '0',
        limit: String(limit)
      });
      if (file.repositoryPath !== undefined) parameters.set('repositoryPath', file.repositoryPath);
      if (file.worktreePath !== undefined) parameters.set('worktreePath', file.worktreePath);
      return `/api/workspaces/${encodeURIComponent(workspace.workspaceId)}/files/read?${parameters}`;
    }
    function read(file: FileSource, limit: number, signal?: AbortSignal): Promise<unknown> {
      const path = readUrl(file, limit);
      return signal === undefined ? input.http.request(path) : input.http.request(path, { signal });
    }
    const attachments: WorkspaceFileAttachmentAccess = {
      download: async (path) => {
        await directWorkspaceFileDownload(path);
      },
      revalidate: (file) => input.request(readUrl(file, 1), { cache: 'no-store' }),
      sourceUrl: (file, revision) => {
        const url = contentUrl(file);
        return revision === undefined ? url : `${url}&preview=${encodeURIComponent(revision)}`;
      }
    };
    function write(path: string, content: string, expectedRevision: string) {
      return input.http.request<{
        readonly file?: { readonly revision?: unknown; readonly size?: unknown };
      }>(`/api/workspaces/${encodeURIComponent(workspace.workspaceId)}/files/write`, {
        method: 'PUT',
        body: JSON.stringify({ nodeId: workspace.nodeId, path, content, expectedRevision })
      });
    }
    function fetchFile(file: FileSource, init: RequestInit): Promise<Response> {
      return (input.fetchContent ?? fetch)(contentUrl(file), {
        credentials: 'same-origin',
        ...init
      });
    }
    function previewResource(file: FileSource) {
      const { path, history, worktreePath, repositoryPath } = file;
      const { workspaceId } = workspace;
      const resource =
        history === undefined
          ? {
              kind: 'WORKSPACE_FILE' as const,
              path,
              workspaceId,
              ...(worktreePath === undefined ? {} : { worktreePath }),
              ...(repositoryPath === undefined ? {} : { repositoryPath })
            }
          : {
              kind: 'GIT_COMMIT_BLOB' as const,
              path,
              workspaceId,
              commit: history.commit,
              refs: [...history.refs],
              ...(history.repositoryPath === '' ? {} : { repositoryPath: history.repositoryPath })
            };
      return resource;
    }
    function previewMetadata(resource: ReturnType<typeof previewResource>, signal: AbortSignal) {
      const { nodeId } = workspace;
      const request = input.request;
      return resource.kind === 'GIT_COMMIT_BLOB'
        ? readGitDirectFileMetadata({ request, nodeId, resource, refs: resource.refs, signal })
        : readWorkspaceDirectFileMetadata({ request, nodeId, resource, signal });
    }
    function readPreviewRange(
      file: FileSource,
      length: number,
      identity: WorkspaceDirectFileIdentity | undefined,
      signal: AbortSignal
    ) {
      const resource = previewResource(file);
      const { nodeId } = workspace;
      return readWorkspaceFileRange(
        {
          resource,
          length,
          offset: 0,
          fileName: file.path.split('/').at(-1) ?? 'file',
          ...(identity === undefined ? {} : { identity }),
          signal,
          metadata: () => previewMetadata(resource, signal)
        },
        (transfer) => input.downloads.download({ ...transfer, nodeId })
      );
    }
    const reader = workspaceFileReader({
      nodeId: workspace.nodeId,
      files: input.downloads,
      activeWorker: input.activeWorker
    });
    function fileSource(file: FileSource, signal = new AbortController().signal) {
      const resource = previewResource(file);
      return { resource, signal, metadata: (owner = signal) => previewMetadata(resource, owner) };
    }
    function readPreviewObject(file: FileSource, signal: AbortSignal) {
      return reader.preview(fileSource(file, signal));
    }
    function directWorkspaceFileDownload(
      path: string,
      worktreePath?: string,
      repositoryPath?: string,
      intent?: FileTransferIntent
    ) {
      return reader.download(
        fileSource({
          path,
          ...(worktreePath === undefined ? {} : { worktreePath }),
          ...(repositoryPath === undefined ? {} : { repositoryPath })
        }),
        intent
      );
    }
    function directGitFileDownload(
      commit: string,
      path: string,
      repositoryPath: string,
      refs: readonly string[],
      intent?: FileTransferIntent
    ) {
      return reader.download(
        fileSource({ path, history: { commit, repositoryPath, refs } }),
        intent
      );
    }

    return {
      attachments,
      contentUrl,
      read,
      readPreviewRange,
      readPreviewObject,
      write,
      fetchFile,
      directFileDownload: directWorkspaceFileDownload,
      directGitFileDownload
    };
  }
  return { forWorkspace };
}
