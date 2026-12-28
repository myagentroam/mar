import { workspaceFileReader } from '../../src/service/workspace-direct-file-read-service.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { startFileDownload, type Deliver } from '../../src/service/file-download-action.js';
import { showMessage } from '../../src/service/message-feedback-service.js';
import { translate } from '../../src/service/locale-preference-service.js';
import { createConversationFileDownloadService } from '../../src/service/conversation-file-download-service.js';
import { downloadWorkspaceFileToBrowser } from '../../src/service/workspace-direct-download-stream-service.js';
import { createScopedHttpService } from '../../src/service/scoped-http-service.js';

vi.mock('../../src/service/message-feedback-service.js', () => ({ showMessage: vi.fn() }));
vi.mock('../../src/service/workspace-direct-download-stream-service.js', () => ({
  downloadWorkspaceFileToBrowser: vi.fn()
}));

describe('Page file downloads', () => {
  beforeEach(() => {
    vi.mocked(showMessage).mockClear();
    vi.mocked(downloadWorkspaceFileToBrowser).mockReset();
  });
  it('reserves the source before preparation, releases the UI at handoff and allows retry after a late failure', async () => {
    const file = ['workspace', 'a', 'demo.zip'];
    const other = ['workspace', 'b', 'demo.zip'];
    const gate = Promise.withResolvers<'COMPLETED'>();
    vi.mocked(downloadWorkspaceFileToBrowser).mockReturnValueOnce(gate.promise);
    const transfer = vi.fn((deliver: Deliver) =>
      deliver({ fileName: 'demo.zip', size: null, download: vi.fn() })
    );
    const first = startFileDownload(file, transfer);
    expect(showMessage).not.toHaveBeenCalled();
    await expect(startFileDownload([...file], transfer)).resolves.toBe('DUPLICATE');
    expect(showMessage).toHaveBeenCalledWith(translate('filePreview.downloadInProgress'), 'info');
    vi.mocked(downloadWorkspaceFileToBrowser).mock.calls[0]![0].onStarted!();
    await expect(first).resolves.toBe('STARTED');
    expect(showMessage).toHaveBeenCalledTimes(1);
    await expect(startFileDownload(file, transfer)).resolves.toBe('DUPLICATE');
    expect(transfer).toHaveBeenCalledOnce();
    await expect(startFileDownload(other, async () => 'COMPLETED')).resolves.toBe('COMPLETED');
    expect(showMessage).toHaveBeenCalledTimes(2);
    const failure = new Error('stream failed');
    gate.reject(failure);
    await vi.waitFor(() =>
      expect(showMessage).toHaveBeenCalledWith(
        translate('filePreview.downloadInterrupted'),
        'error',
        failure
      )
    );
    await expect(startFileDownload(file, async () => 'CANCELLED')).resolves.toBe('CANCELLED');
    await expect(
      startFileDownload(file, async () => {
        throw failure;
      })
    ).rejects.toBe(failure);
    await expect(startFileDownload(file, async () => 'COMPLETED')).resolves.toBe('COMPLETED');
  });

  it('retains an admitted conversation transfer when its preview closes and releases it on cancellation', async () => {
    const close = new AbortController();
    const finish = Promise.withResolvers<'CANCELLED'>();
    const release = vi.fn();
    vi.mocked(downloadWorkspaceFileToBrowser).mockImplementationOnce(async (input) => {
      input.onStarted!();
      return finish.promise;
    });
    const files = createConversationFileDownloadService({
      http: createScopedHttpService(),
      openStream: vi.fn(),
      retainDownload: () => release
    });
    const target = { nodeId: 'node', conversationId: 'chat', path: 'demo.zip' };
    await files.download(target, close.signal);
    close.abort();
    expect(vi.mocked(downloadWorkspaceFileToBrowser).mock.calls[0]![0].signal!.aborted).toBe(false);
    await files.download(target, new AbortController().signal);
    expect(downloadWorkspaceFileToBrowser).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
    finish.resolve('CANCELLED');
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
  });
  it('shares a root file reservation across Files and Git but not a linked worktree', async () => {
    const reader = () => workspaceFileReader({ nodeId: 'node', files: { download: vi.fn() } });
    const source = {
      resource: { kind: 'WORKSPACE_FILE' as const, workspaceId: 'ws', path: 'same.zip' },
      signal: new AbortController().signal,
      metadata: vi.fn()
    };
    const finish = Promise.withResolvers<'COMPLETED'>();
    const bridge = vi.mocked(downloadWorkspaceFileToBrowser);
    bridge.mockImplementationOnce(async (input) => {
      input.onStarted!();
      return finish.promise;
    });
    bridge.mockResolvedValue('COMPLETED');
    await expect(reader().download(source)).resolves.toBe('STARTED');
    try {
      await expect(
        reader().download({
          ...source,
          resource: { ...source.resource, repositoryPath: '', worktreePath: '/linked' }
        })
      ).resolves.toBe('COMPLETED');
      await expect(
        reader().download({ ...source, resource: { ...source.resource, repositoryPath: '' } })
      ).resolves.toBe('DUPLICATE');
    } finally {
      finish.resolve('COMPLETED');
    }
  });
});
