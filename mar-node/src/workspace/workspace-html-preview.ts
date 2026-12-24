import { workspacePreviewSchema, workspacePreviewReadSchema } from '@myagentroam/protocol';
import { HtmlPreviewSite, type HtmlPreviewPages } from '../service/html-preview-site.js';
import { resolveRegisteredWorkspaceRoot, resolveWorkspaceEntryMetadata } from './path-access.js';
import { readOpenedFileRange } from './files.js';
import type { NodeWorkspace } from './contracts.js';

function createSite(workspace: NodeWorkspace, id: string, changed: () => void) {
  return new HtmlPreviewSite(
    id,
    async (path) => {
      const root = await resolveRegisteredWorkspaceRoot(workspace.path);
      const { path: target, metadata } = await resolveWorkspaceEntryMetadata(root, path);
      if (!metadata.isFile()) throw new Error('FILE_NOT_REGULAR');
      return {
        target,
        size: metadata.size,
        read: async (offset, limit) => {
          const chunk = await readOpenedFileRange(target, offset, limit, {
            previewSource: metadata
          });
          return { bytes: chunk.bytes, revision: Math.trunc(metadata.mtimeMs) };
        }
      };
    },
    changed,
    'FILE_TOO_LARGE'
  );
}

export function workspaceHtmlOperations(
  options: {
    requireWorkspace: (id: string) => NodeWorkspace;
  },
  pages: HtmlPreviewPages
) {
  function actor(raw: unknown) {
    const userId = (raw as Record<string, unknown>).__requestUserId;
    if (typeof userId !== 'number') throw new Error('UNAUTHENTICATED');
    return userId;
  }
  return {
    'workspace.html.preview': (raw: unknown) => {
      const { workspaceId, previewId, close } = workspacePreviewSchema.parse(raw);
      options.requireWorkspace(workspaceId);
      return pages.wait(workspaceId, actor(raw), previewId, close);
    },
    'workspace.html.read': (raw: unknown) => {
      const { workspaceId, previewId, path, offset, limit } = workspacePreviewReadSchema.parse(raw);
      const workspace = options.requireWorkspace(workspaceId);
      return pages
        .open(workspaceId, actor(raw), previewId, (changed) =>
          createSite(workspace, previewId, changed)
        )
        .read(path, offset, limit);
    }
  };
}
