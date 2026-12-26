import { createFileAccessFixture } from '../../support/file-access-fixture.js';
import { vi } from 'vitest';
import { createScopedHttpService } from '../../../src/service/scoped-http-service.js';
import { createWorkspaceFileWorkbenchController } from '../../../src/service/workspace-file-workbench-controller.js';

export function createQuotePaneWorkbench(
  comparison: Parameters<
    typeof createWorkspaceFileWorkbenchController
  >[0]['comparison'] = async () => undefined
) {
  const target = { nodeId: 'node', workspaceId: 'workspace' };
  const http = createScopedHttpService();
  const bytes = new TextEncoder().encode('const value = 1;\n');
  const read = async () => ({
    bytes,
    size: bytes.length,
    offset: 0,
    nextOffset: null,
    revision: 'revision-1'
  });
  return createWorkspaceFileWorkbenchController({
    externalTarget: () => target,
    fileWriteEnabled: () => false,
    onPopupBlocked: vi.fn(),
    target: () => target,
    page: () => undefined,
    prewarmEnabled: () => false,
    resolveRepositoryPath: () => undefined,
    reveal: async () => {},
    onOpenFailure: vi.fn(),
    onRevealFailure: vi.fn(),
    comparison,
    access: createFileAccessFixture({
      http,
      transfers: () => ({ readPreviewRange: read })
    }),
    preview: { onWritten: vi.fn() },
    navigation: { http, onFileTarget: vi.fn(), onFailure: vi.fn() }
  });
}
