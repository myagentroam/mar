import { workspacePreviewSchema, workspacePreviewReadSchema } from '@myagentroam/protocol';
import { HtmlPreviewSite, HtmlPreviewSlot } from '../service/html-preview-site.js';
import { resolveRegisteredWorkspaceRoot, resolveWorkspaceEntryMetadata } from './path-access.js';
import { readOpenedFileRange } from './files.js';
import type { WorkspaceWatchService } from './workspace-watch-service.js';
import type { NodeWorkspace } from './contracts.js';

/** A Workspace site is scoped to the existing authenticated Watch. Only the
 * workspace resolver may turn a relative request into a physical file. */
export function workspaceHtmlOperations(options: {
  watch: WorkspaceWatchService;
  requireWorkspace: (id: string) => NodeWorkspace;
  nodeId: () => string;
  emitWatchEvent: (event: Record<string, unknown>) => void;
}) {
  function owner(input: Record<string, unknown>, workspaceId: string, watchId: string) {
    const watch = options.watch.existing(workspaceId, options.watch.key(input));
    if (!watch || watch.watchId !== watchId || watch.userId !== input.__requestUserId)
      throw new Error('WORKSPACE_WATCH_NOT_FOUND');
    return watch;
  }
  return {
    'workspace.html.preview': (raw: unknown) => {
      const data = workspacePreviewSchema.parse(raw);
      const watch = owner(raw as Record<string, unknown>, data.workspaceId, data.watchId);
      const slot = (watch.preview ??= new HtmlPreviewSlot());
      if (data.action === 'close') return slot.close(data.previewId);
      const workspace = options.requireWorkspace(data.workspaceId);
      return slot.open(
        data.path,
        (changed) =>
          new HtmlPreviewSite(
            data.previewId,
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
          ),
        (previewId) => {
          if (options.watch.isCurrent(watch))
            options.emitWatchEvent({
              type: 'watch.workspace.html.changed',
              nodeId: options.nodeId(),
              nodeGeneration: watch.nodeGeneration,
              workspaceId: watch.workspaceId,
              watchId: watch.watchId,
              workbenchConnectionId: watch.workbenchConnectionId,
              previewId
            });
        }
      );
    },
    'workspace.html.read': (raw: unknown) => {
      const data = workspacePreviewReadSchema.parse(raw);
      const watch = owner(raw as Record<string, unknown>, data.workspaceId, data.watchId);
      if (!watch.preview) throw new Error('FILE_PREVIEW_UNAVAILABLE');
      return watch.preview.get(data.previewId).read(data.path, data.offset, data.limit);
    }
  };
}
