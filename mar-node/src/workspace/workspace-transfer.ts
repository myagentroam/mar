import { posix } from 'node:path';
import type { PersonalAgentRemote } from '@myagentroam/protocol';
import type { WorkspaceUploadService } from './workspace-upload-service.js';
import type { NodeWorkspace } from './contracts.js';
import { readWorkspaceFileContentRange } from './files.js';
/** The workspace owns path resolution, range revisions, staged writes and atomic publication. */
export async function workspaceTransfer(
  workspace: NodeWorkspace,
  uploads: WorkspaceUploadService,
  command: Exclude<PersonalAgentRemote, { action: 'exec' }>,
  signal?: AbortSignal
): Promise<
  | { uploadId: string; receivedBytes: number }
  | { bytes: string; next: number | null; revision: string }
> {
  signal?.throwIfAborted();
  const { path } = command;
  if (command.action === 'download') {
    const { offset, revision } = command.part;
    const result = await readWorkspaceFileContentRange(
      workspace.path,
      path,
      offset,
      128 * 1024,
      'transfer'
    );
    if (offset > 0 && result.sourceRevision !== revision) throw new Error('FILE_CHANGED');
    return {
      bytes: Buffer.from(result.bytes).toString('base64'),
      next: result.nextOffset,
      revision: result.sourceRevision
    };
  }
  const part = command.part;
  if (part.kind === 'create')
    return uploads.create(workspace, {
      name: posix.basename(path),
      directory: posix.dirname(path),
      size: part.size,
      overwrite: part.overwrite
    });
  const status = uploads.status(part.uploadId, workspace.id);
  if (status.path !== path) throw new Error('UPLOAD_NOT_FOUND');
  if (part.kind === 'cancel') {
    await uploads.cancel(part.uploadId, workspace.id);
    return status;
  }
  if (part.kind === 'complete') return uploads.complete(part.uploadId, signal);
  return uploads.write({
    uploadId: part.uploadId,
    offset: part.offset,
    bytes: Buffer.from(part.bytes, 'base64')
  });
}
