import { ApiError } from '../../src/util/api-error.js';
import { createWorkbenchNotificationService } from '../../src/service/workbench-notification-service.js';
import {
  previewShare,
  sharePreviewFile,
  resumePreviewShare,
  cancelPreviewShare
} from '../../src/service/preview-file-share.js';
import { effectScope, ref } from 'vue';
import {
  readWorkspaceFileObjectUrl,
  revokeWorkspaceDirectObjectUrl
} from '../../src/service/workspace-direct-object-url-service.js';
import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  mountFileTransfers,
  canShareFile,
  downloads,
  transferProgress,
  clearTransfers,
  dismissTransfer
} from '../../src/service/mobile-file-transfer.js';
import { showMessage, showPendingMessage } from '../../src/service/message-feedback-service.js';
import { translate } from '../../src/service/locale-preference-service.js';
import { startFileDownload, type Deliver } from '../../src/service/file-download-action.js';
vi.mock('../../src/service/message-feedback-service.js', () => ({
  showMessage: vi.fn(),
  showPendingMessage: vi.fn()
}));
vi.mock('../../src/service/workspace-direct-object-url-service.js', () => ({
  readWorkspaceFileObjectUrl: vi.fn(async () => 'blob:staged'),
  stagedFile: () => new Blob(['pdf']),
  revokeWorkspaceDirectObjectUrl: vi.fn()
}));
describe('Workbench file transfers', () => {
  const record = vi.fn();
  let mounted: ReturnType<typeof effectScope> | undefined;
  const narrow = ref(true);
  function mount() {
    mounted = effectScope();
    narrow.value = true;
    mounted.run(() =>
      mountFileTransfers(ref('active'), narrow, { recordDownload: record, notifications: ref([]) })
    );
  }

  afterEach(() => {
    vi.mocked(showMessage).mockClear();
    vi.mocked(revokeWorkspaceDirectObjectUrl).mockClear();
    mounted?.stop();
    mounted = undefined;
    record.mockClear();
    clearTransfers();
    vi.unstubAllGlobals();
    vi.mocked(showPendingMessage).mockReset();
    vi.useRealTimers();
  });
  it('keeps the failure reason and retires retry controls when the notification expires', async () => {
    vi.useFakeTimers();
    const account = ref('active');
    const service = createWorkbenchNotificationService(account);
    mounted = effectScope();
    mounted.run(() => mountFileTransfers(account, narrow, service));
    try {
      await service.start();
      const transfer = vi.fn(async () => {
        throw new ApiError('FILE_NOT_FOUND', 'Missing', {}, undefined, 'req-42');
      });
      await startFileDownload(['missing'], transfer, { name: 'missing.pdf' });
      const failed = downloads.value[0]!;
      expect.soft(failed.error).toContain(translate('errors.FILE_NOT_FOUND'));
      expect(failed.error).toContain('req-42');
      const gate = Promise.withResolvers<'COMPLETED'>();
      const run = startFileDownload(['slow'], () => gate.promise, { name: 'slow.pdf' });
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
      expect.soft(service.notifications.value.map((n) => n.id)).toEqual([downloads.value[0]!.id]);
      expect.soft(downloads.value.map((t) => t.name)).toEqual(['slow.pdf']);
      await failed.retry();
      expect.soft(transfer).toHaveBeenCalledOnce();
      gate.resolve('COMPLETED');
      await run;
      expect(service.notificationRevision.value).toBe(2);
    } finally {
      service.dispose();
    }
  });
  it('weights bytes and never invents a total for a live stream', () => {
    expect(transferProgress([])).toBeUndefined();
    expect(
      transferProgress([
        { receivedBytes: 50, size: 100 },
        { receivedBytes: 10, size: 200 }
      ])
    ).toBe(20);
    expect(transferProgress([{ receivedBytes: 10, size: null }])).toBeNull();
    expect(transferProgress([{ receivedBytes: 0, size: 0 }])).toBeNull();
  });
  it('cancels the individual stream, drops late failures and allows a new transfer', async () => {
    mount();
    const gate = Promise.withResolvers<'COMPLETED'>();
    const run = startFileDownload(
      ['a'],
      async (_, signal) => {
        expect(signal).toBe(downloads.value[0]!.controller.signal);
        return gate.promise;
      },
      { name: 'notes.pdf' }
    );
    const task = downloads.value[0]!;
    expect(task.receivedBytes).toBe(0);
    expect(await startFileDownload(['a'], async () => 'COMPLETED', { name: 'notes.pdf' })).toBe(
      'DUPLICATE'
    );
    expect(showMessage).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledOnce();
    dismissTransfer(task);
    expect(task.controller.signal.aborted).toBe(true);
    gate.reject(new Error('late'));
    expect(await run).toBe('CANCELLED');
    expect(downloads.value).toHaveLength(0);
  });
  it('retries a failed target once and clears page state', async () => {
    mount();
    let attempts = 0;
    const result = await startFileDownload(
      ['retry'],
      async () => {
        if (++attempts === 1) throw new Error('interrupted');
        return 'COMPLETED';
      },
      { name: 'notes.pdf' }
    );
    expect(result).toBe('FAILED');
    expect(downloads.value[0]?.status).toBe('failed');
    await downloads.value[0]!.retry();
    expect(attempts).toBe(2);
    expect(downloads.value).toHaveLength(0);
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'done' }));
  });
  it('gates sharing by file type and releases the copy on native cancellation', async () => {
    const sharePreview = Symbol();
    const share = vi
      .fn()
      .mockRejectedValueOnce(new DOMException('cancelled', 'AbortError'))
      .mockResolvedValueOnce(undefined);
    vi.stubGlobal('navigator', {
      share,
      userActivation: { isActive: false },
      canShare: ({ files }: { files: File[] }) => files[0]?.type === 'application/pdf'
    });
    expect(canShareFile('paper.pdf')).toBe(false);
    mount();
    expect(canShareFile('paper.pdf')).toBe(true);
    expect(canShareFile('sample.zip')).toBe(false);
    const prepare = vi.fn((deliver: Deliver) =>
      deliver({ fileName: 'paper.pdf', size: 3, download: vi.fn() })
    );
    await startFileDownload(['s'], prepare, { name: 'paper.pdf', sharePreview });
    expect(downloads.value).toHaveLength(0);
    expect(previewShare.value?.phase).toBe('ready');
    expect(share).not.toHaveBeenCalled();
    await resumePreviewShare();
    expect(previewShare.value).toBeUndefined();
    expect(revokeWorkspaceDirectObjectUrl).toHaveBeenCalledOnce();
    await startFileDownload(['s'], prepare, { name: 'paper.pdf', sharePreview });
    await resumePreviewShare();
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(share).toHaveBeenCalledTimes(2);
    expect(downloads.value).toHaveLength(0);
  });
  it('does not send a previously staged version after reopening the same path', async () => {
    const share = vi.fn();
    vi.stubGlobal('navigator', {
      share,
      canShare: () => true,
      userActivation: { isActive: false }
    });
    mount();
    const prepare = vi.fn((deliver: Deliver) =>
      deliver({ fileName: 'paper.pdf', size: 3, download: vi.fn() })
    );
    for (let i = 0; i < 2; i++) {
      cancelPreviewShare();
      await startFileDownload(['paper'], prepare, { name: 'paper.pdf', sharePreview: Symbol() });
    }
    expect(share).not.toHaveBeenCalled();
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(downloads.value).toHaveLength(0);
    expect(previewShare.value?.phase).toBe('ready');
  });
  it('clears tasks on a direct account switch and releases a late share snapshot', async () => {
    vi.stubGlobal('navigator', { share: vi.fn(), canShare: () => true });
    const account = ref('a'),
      scope = effectScope();
    scope.run(() =>
      mountFileTransfers(account, ref(true), { recordDownload: record, notifications: ref([]) })
    );
    const gate = Promise.withResolvers<string>();
    vi.mocked(readWorkspaceFileObjectUrl).mockReturnValueOnce(gate.promise);
    const run = startFileDownload(
      ['paper'],
      (deliver) => deliver({ fileName: 'paper.pdf', size: 3, download: vi.fn() }),
      { name: 'paper.pdf', sharePreview: Symbol() }
    );
    const task = previewShare.value!;
    account.value = 'b';
    expect(task.controller.signal.aborted).toBe(true);
    expect(downloads.value).toHaveLength(0);
    gate.resolve('blob:late');
    expect(await run).toBe('CANCELLED');
    expect(revokeWorkspaceDirectObjectUrl).toHaveBeenCalledWith('blob:late');
    scope.stop();
  });
  it('can start again while a cancelled stream unwinds without losing the new reservation', async () => {
    mount();
    const old = Promise.withResolvers<'COMPLETED'>(),
      next = Promise.withResolvers<'COMPLETED'>();
    const start = (promise: Promise<'COMPLETED'>) =>
      startFileDownload(['same'], () => promise, { name: 'same.pdf' });
    const first = start(old.promise);
    dismissTransfer(downloads.value[0]!);
    const second = start(next.promise);
    old.resolve('COMPLETED');
    expect(await first).toBe('CANCELLED');
    expect(await start(old.promise)).toBe('DUPLICATE');
    next.resolve('COMPLETED');
    expect(await second).toBe('COMPLETED');
  });
  it('keeps a failed mobile transfer owned by the notification when retrying after rotation', async () => {
    mount();
    let attempts = 0;
    const transfer = async () => {
      if (++attempts < 3) throw new Error('connection lost');
      return 'COMPLETED' as const;
    };
    await startFileDownload(['rotate'], transfer, { name: 'notes.txt' });
    const original = downloads.value[0]!;
    narrow.value = false;
    await original.retry();
    expect(downloads.value[0]?.id).toBe(original.id);
    await original.retry();
    expect(attempts).toBe(2);
    expect(downloads.value.map((t) => t.status)).toEqual(['failed']);
    await downloads.value[0]!.retry();
    expect(downloads.value).toHaveLength(0);
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'done' }));
    await startFileDownload(['new-desktop'], transfer, { name: 'desktop.txt' });
    expect(downloads.value).toHaveLength(0);
    expect(record).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'done', name: 'desktop.txt' })
    );
  });
  it('probes plain text with its actual MIME type rather than generic binary data', () => {
    mount();
    vi.stubGlobal('navigator', {
      share: vi.fn(),
      canShare: ({ files }: ShareData) => files?.[0]?.type === 'text/plain'
    });
    expect(canShareFile('folder/notes.TXT')).toBe(true);
    expect(canShareFile('notes.bin')).toBe(false);
  });
  it('does not leave a permanently unshareable file ready when the actual bytes are refused', async () => {
    mount();
    const share = vi.fn();
    vi.stubGlobal('navigator', {
      share,
      canShare: ({ files }: ShareData) => files?.[0]?.size === 0
    });
    expect(canShareFile('paper.pdf')).toBe(true);
    await startFileDownload(
      ['refused'],
      (deliver) => deliver({ fileName: 'paper.pdf', size: 3, download: vi.fn() }),
      { name: 'paper.pdf', sharePreview: Symbol() }
    );
    expect(showMessage).not.toHaveBeenCalledWith(
      translate('activityCenter.shareReady'),
      'info',
      undefined
    );
    expect(revokeWorkspaceDirectObjectUrl).toHaveBeenCalledWith('blob:staged');
    expect(share).not.toHaveBeenCalled();
    expect(downloads.value).toHaveLength(0);
  });
  it('hands results to local notifications and never duplicates a toast', async () => {
    mount();
    const save = (result: 'COMPLETED' | 'CANCELLED') =>
      startFileDownload(['report'], async () => result, { name: 'report.pdf' });
    await save('CANCELLED');
    await save('COMPLETED');
    expect(record.mock.calls.map(([item]) => item.status)).toEqual([
      'running',
      'cancelled',
      'running',
      'done'
    ]);
    expect(record.mock.calls[0]![0].id).toBe(record.mock.calls[1]![0].id);
    expect(record.mock.calls[2]![0].id).not.toBe(record.mock.calls[0]![0].id);
    expect(downloads.value).toHaveLength(0);
    expect(showMessage).not.toHaveBeenCalled();
  });
  it.each(['Chrome/131.0 Mobile Safari/537.36', 'Chrome/131.0 Mobile Safari/537.36 EdgA/131.0'])(
    'checks Android file types before trusting %s',
    async (browser) => {
      mount();
      const share = vi.fn();
      vi.stubGlobal('navigator', {
        userAgent: 'Mozilla/5.0 (Linux; Android 14) ' + browser,
        share,
        canShare: () => true
      });
      for (const ext of ['docx', 'xlsx', 'pptx', 'zip', 'md', 'aac', 'mov', 'bin'])
        expect(canShareFile('report.' + ext)).toBe(false);
      for (const ext of ['PDF', 'png', 'jpg', 'txt', 'csv', 'webm', 'mp3', 'm4a'])
        expect(canShareFile('report.' + ext)).toBe(true);
      expect(canShareFile('file.pdf', 50 * 1024 * 1024)).toBe(true);
      expect(canShareFile('file.pdf', 50 * 1024 * 1024 + 1)).toBe(false);
      sharePreviewFile('blob:preview', 'file.docx');
      expect(share).not.toHaveBeenCalled();
      sharePreviewFile('blob:preview', 'file.m4a');
      expect(share.mock.calls[0]![0].files[0].type).toBe('audio/x-m4a');
    }
  );
  it('respects Safari file capability without Android restrictions', () => {
    mount();
    const share = vi.fn();
    const canShare = vi.fn(() => true);
    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 Version/18.4 Mobile/15E148 Safari/604.1',
      share,
      canShare
    });
    expect(canShareFile('报告.DOCX')).toBe(true);
    sharePreviewFile('blob:preview', '报告.DOCX');
    expect(share.mock.calls[0]![0].files[0].type).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    );
    canShare.mockReturnValue(false);
    expect(canShareFile('报告.DOCX')).toBe(false);
  });
  it('opens only one native sheet while a preview share is pending and lets the user retry', async () => {
    const gate = Promise.withResolvers<void>();
    const share = vi.fn().mockReturnValueOnce(gate.promise).mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { share, canShare: () => true });
    expect(sharePreviewFile('blob:preview', 'file.pdf')).toBe(true);
    expect(sharePreviewFile('blob:preview', 'file.pdf')).toBe(true);
    expect(share).toHaveBeenCalledOnce();
    gate.reject(new DOMException('Cancelled', 'AbortError'));
    await gate.promise.catch(() => {});
    sharePreviewFile('blob:preview', 'file.pdf');
    expect(share).toHaveBeenCalledTimes(2);
    expect(showMessage).not.toHaveBeenCalled();
  });
  it('rechecks the actual file on tap even when the preparation check passed', async () => {
    mount();
    const share = vi.fn(),
      canShare = vi.fn(() => true);
    vi.stubGlobal('navigator', { share, canShare, userActivation: { isActive: false } });
    await startFileDownload(
      ['changed'],
      (deliver) => deliver({ fileName: 'paper.pdf', size: 3, download: vi.fn() }),
      { name: 'paper.pdf', sharePreview: Symbol() }
    );
    expect(previewShare.value?.phase).toBe('ready');
    canShare.mockReturnValue(false);
    await resumePreviewShare();
    expect(previewShare.value).toBeUndefined();
    expect(share).not.toHaveBeenCalled();
    expect(downloads.value).toHaveLength(0);
  });
  it('isolates a pending native share and its late rejection across account switches', async () => {
    const old = Promise.withResolvers<void>(),
      current = Promise.withResolvers<void>();
    const share = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    vi.stubGlobal('navigator', { share, canShare: () => true });
    const scope = effectScope(),
      account = ref('old');
    scope.run(() =>
      mountFileTransfers(account, ref(true), { recordDownload: record, notifications: ref([]) })
    );
    try {
      sharePreviewFile('blob:old', 'old.pdf');
      account.value = 'current';
      sharePreviewFile('blob:current', 'new.pdf');
      expect(share).toHaveBeenCalledTimes(2);
      old.reject(new DOMException('Permission denied', 'NotAllowedError'));
      await old.promise.catch(() => {});
      expect(showMessage).not.toHaveBeenCalled();
      sharePreviewFile('blob:current', 'new.pdf');
      expect(share).toHaveBeenCalledTimes(2);
    } finally {
      old.resolve();
      current.resolve();
      scope.stop();
    }
  });
  it.each(['success', 'failure', 'cancel'])(
    'uses only the notification on: %s',
    async (outcome) => {
      vi.useFakeTimers();
      mount();
      const gate = Promise.withResolvers<'COMPLETED'>();
      const run = startFileDownload(['slow'], () => gate.promise, { name: 'report.pdf' });
      const task = downloads.value[0]!;
      vi.advanceTimersByTime(2000);
      expect(task.status).toBe('running');
      if (outcome === 'cancel') dismissTransfer(task);
      if (outcome === 'failure') gate.reject(new Error('DIRECT_DOWNLOAD_STREAM_CLOSED'));
      else gate.resolve('COMPLETED');
      await run;
      expect(downloads.value.map((t) => t.status)).toEqual(outcome === 'failure' ? ['failed'] : []);
      expect(record).toHaveBeenLastCalledWith(
        expect.objectContaining({
          id: task.id,
          status: outcome === 'failure' ? 'failed' : outcome === 'success' ? 'done' : 'cancelled'
        })
      );
      if (outcome === 'failure')
        expect(task.error).toBe(translate('filePreview.downloadInterrupted'));
      expect(showMessage).not.toHaveBeenCalled();
      expect(showPendingMessage).not.toHaveBeenCalled();
    }
  );
  it('keeps quick and parallel mobile operations free of start notices', async () => {
    vi.useFakeTimers();
    mount();
    await startFileDownload(['quick'], async () => 'COMPLETED', { name: 'quick.pdf' });
    const gate = Promise.withResolvers<'CANCELLED'>();
    const share = startFileDownload(['share'], () => gate.promise, {
      name: 'share.pdf',
      sharePreview: Symbol()
    });
    vi.advanceTimersByTime(1200);
    const visible = startFileDownload(['visible'], () => gate.promise, { name: 'visible.pdf' });
    vi.advanceTimersByTime(1200);
    vi.advanceTimersByTime(1200);
    gate.resolve('CANCELLED');
    await Promise.all([share, visible]);
    expect(showPendingMessage).not.toHaveBeenCalled();
  });
  it('does not display a previous desktop account’s pending or completed file name', async () => {
    vi.useFakeTimers();
    const gate = Promise.withResolvers<'COMPLETED'>();
    const run = startFileDownload(['old'], () => gate.promise, { name: 'old.pdf' });
    clearTransfers();
    vi.advanceTimersByTime(1000);
    gate.resolve('COMPLETED');
    await run;
    expect(showPendingMessage).not.toHaveBeenCalled();
    expect(showMessage).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    'attempts a direct share, with activation rejection: %s',
    async (denied) => {
      const share = vi.fn().mockResolvedValue(undefined);
      if (denied) share.mockRejectedValueOnce(new DOMException('expired', 'NotAllowedError'));
      vi.stubGlobal('navigator', {
        share,
        canShare: () => true,
        userActivation: { isActive: true }
      });
      const prepare = vi.fn((deliver: Deliver) =>
        deliver({ fileName: 'clip.mp4', size: 3, download: vi.fn() })
      );
      await startFileDownload(['video'], prepare, { name: 'clip.mp4', sharePreview: Symbol() });
      expect(share).toHaveBeenCalledOnce();
      expect(downloads.value).toHaveLength(0);
      if (denied) {
        expect(previewShare.value?.phase).toBe('ready');
        await resumePreviewShare();
        expect(share).toHaveBeenCalledTimes(2);
      }
      expect(prepare).toHaveBeenCalledOnce();
      expect(previewShare.value).toBeUndefined();
      expect(showMessage).not.toHaveBeenCalled();
      expect(revokeWorkspaceDirectObjectUrl).toHaveBeenCalledOnce();
    }
  );
  it('rejects an oversized Android video on fresh metadata before staging its body', async () => {
    vi.stubGlobal('navigator', {
      userAgent: 'Android Chrome/132.0',
      share: vi.fn(),
      canShare: () => true
    });
    vi.mocked(readWorkspaceFileObjectUrl).mockClear();
    await startFileDownload(
      ['video'],
      (deliver) => deliver({ fileName: 'clip.mp4', size: 50 * 1024 * 1024 + 1, download: vi.fn() }),
      { name: 'clip.mp4', sharePreview: Symbol() }
    );
    expect(readWorkspaceFileObjectUrl).not.toHaveBeenCalled();
    expect(previewShare.value).toBeUndefined();
    expect(showMessage).toHaveBeenCalledExactlyOnceWith(
      translate('activityCenter.shareUnavailable'),
      'info'
    );
  });
  it('does not report a stale preview size while awaiting the current file metadata', async () => {
    mount();
    const gate = Promise.withResolvers<'CANCELLED'>();
    const download = startFileDownload(['file'], () => gate.promise, { name: 'clip.mp4', size: 3 });
    const share = startFileDownload(['file'], () => gate.promise, {
      name: 'clip.mp4',
      size: 3,
      sharePreview: Symbol()
    });
    try {
      expect([downloads.value[0]?.size, previewShare.value?.size]).toEqual([null, null]);
    } finally {
      gate.resolve('CANCELLED');
      await Promise.all([download, share]);
    }
  });
});
