import { effectScope, ref } from 'vue';
import {
  mountFileTransfers,
  downloads,
  clearTransfers
} from '../../src/service/mobile-file-transfer.js';
import { workspaceFileReader } from '../../src/service/workspace-direct-file-read-service.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { startFileDownload, type Deliver } from '../../src/service/file-download-action.js';
import { showMessage, showPendingMessage } from '../../src/service/message-feedback-service.js';
import { translate } from '../../src/service/locale-preference-service.js';
import { createConversationFileDownloadService } from '../../src/service/conversation-file-download-service.js';
import { downloadWorkspaceFileToBrowser } from '../../src/service/workspace-direct-download-stream-service.js';
import { createScopedHttpService } from '../../src/service/scoped-http-service.js';

vi.mock('../../src/service/message-feedback-service.js', () => ({
  showMessage: vi.fn(),
  showPendingMessage: vi.fn()
}));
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
      deliver({ fileName: 'demo.zip', size: 3, download: vi.fn() })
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
      http: {
        ...createScopedHttpService(),
        request: vi.fn().mockResolvedValue({
          logicalPath: 'demo.zip',
          id: 'file-1',
          conversationId: 'chat',
          category: 'OUTPUT',
          relativePath: 'demo.zip',
          displayName: 'demo.zip',
          mimeType: 'application/zip',
          size: 3,
          createdAt: 1,
          updatedAt: 1
        })
      },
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
      metadata: vi.fn(async () => ({ size: 3, revision: 'a'.repeat(64) }))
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
  it.each(['quick', 'preparing', 'streaming'])(
    'uses the same desktop feedback while %s',
    async (phase) => {
      vi.useFakeTimers();
      const scope = effectScope(),
        record = vi.fn();
      scope.run(() =>
        mountFileTransfers(ref('active'), ref(false), {
          recordDownload: record,
          notifications: ref([])
        })
      );
      try {
        const gate = Promise.withResolvers<'COMPLETED'>();
        vi.mocked(downloadWorkspaceFileToBrowser).mockImplementationOnce(async (input) => {
          await input.download({
            write: async () => {},
            close: async () => {},
            abort: async () => {}
          });
          input.onStarted!();
          return gate.promise;
        });
        const run = startFileDownload(
          ['desktop', phase],
          async (deliver) =>
            phase === 'streaming'
              ? deliver({
                  fileName: 'actual.pdf',
                  size: 3,
                  download: async (sink) => sink.write(new Uint8Array([1]))
                })
              : gate.promise,
          { name: 'preview.pdf' }
        );
        await vi.advanceTimersByTimeAsync(999);
        expect(showPendingMessage).not.toHaveBeenCalled();
        if (phase !== 'quick') {
          await vi.advanceTimersByTimeAsync(1);
          expect(showPendingMessage).not.toHaveBeenCalled();
          expect(downloads.value[0]?.receivedBytes).toBe(phase === 'streaming' ? 1 : 0);
        }
        expect(showMessage).not.toHaveBeenCalled();
        gate.resolve('COMPLETED');
        await run;
        await vi.advanceTimersByTimeAsync(2000);
        expect(record).toHaveBeenLastCalledWith(
          expect.objectContaining({
            name: phase === 'streaming' ? 'actual.pdf' : 'preview.pdf',
            status: 'done'
          })
        );
        expect(showMessage).not.toHaveBeenCalled();
        expect(showPendingMessage).not.toHaveBeenCalled();
      } finally {
        scope.stop();
        vi.useRealTimers();
      }
    }
  );
  it('releases desktop reservations on account change and ignores errors from the old stream', async () => {
    const old = Promise.withResolvers<'COMPLETED'>(),
      current = Promise.withResolvers<'COMPLETED'>();
    const key = ['workspace', 'same.pdf'];
    vi.mocked(downloadWorkspaceFileToBrowser).mockImplementationOnce(async (input) => {
      input.onStarted!();
      return old.promise;
    });
    await expect(
      startFileDownload(key, (deliver) =>
        deliver({ fileName: 'same.pdf', size: 3, download: vi.fn() })
      )
    ).resolves.toBe('STARTED');
    const previousSignal = vi.mocked(downloadWorkspaceFileToBrowser).mock.calls[0]![0].signal;
    clearTransfers();
    const next = vi.fn(() => current.promise);
    const run = startFileDownload(key, next);
    try {
      old.reject(new Error('old failure'));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(previousSignal?.aborted).toBe(true);
      expect(showMessage).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledOnce();
      await expect(startFileDownload(key, next)).resolves.toBe('DUPLICATE');
    } finally {
      current.resolve('COMPLETED');
      await run;
    }
  });
});
