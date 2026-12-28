import { effectScope, ref } from 'vue';
import {
  readWorkspaceFileObjectUrl,
  revokeWorkspaceDirectObjectUrl
} from '../../src/service/workspace-direct-object-url-service.js';
import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  setViewingTransfers,
  mountMobileTransfers,
  canShareFile,
  shareTransfer,
  sharePreviewFile,
  mobileTransfers,
  transferProgress,
  setMobileTransfers,
  clearTransfers,
  dismissTransfer
} from '../../src/service/mobile-file-transfer.js';
import { showMessage } from '../../src/service/message-feedback-service.js';
import { translate } from '../../src/service/locale-preference-service.js';
import { startFileDownload, type Deliver } from '../../src/service/file-download-action.js';
vi.mock('../../src/service/message-feedback-service.js', () => ({ showMessage: vi.fn() }));
vi.mock('../../src/service/workspace-direct-object-url-service.js', () => ({
  readWorkspaceFileObjectUrl: vi.fn(async () => 'blob:staged'),
  stagedFile: () => new Blob(['pdf']),
  revokeWorkspaceDirectObjectUrl: vi.fn()
}));
describe('Mobile file transfers', () => {
  afterEach(() => {
    setViewingTransfers(false);
    vi.mocked(showMessage).mockClear();
    vi.mocked(revokeWorkspaceDirectObjectUrl).mockClear();
    clearTransfers();
    setMobileTransfers(false);
    vi.unstubAllGlobals();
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
    setMobileTransfers(true);
    const gate = Promise.withResolvers<'COMPLETED'>();
    const run = startFileDownload(
      ['a'],
      async (_, signal) => {
        expect(signal).toBe(mobileTransfers.value[0]!.controller.signal);
        return gate.promise;
      },
      { name: 'notes.pdf' }
    );
    const task = mobileTransfers.value[0]!;
    expect(task.receivedBytes).toBe(0);
    expect(await startFileDownload(['a'], async () => 'COMPLETED', { name: 'notes.pdf' })).toBe(
      'DUPLICATE'
    );
    dismissTransfer(task);
    expect(task.controller.signal.aborted).toBe(true);
    gate.reject(new Error('late'));
    expect(await run).toBe('CANCELLED');
    expect(mobileTransfers.value).toHaveLength(0);
  });
  it('retries a failed target once and clears page state', async () => {
    setMobileTransfers(true);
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
    expect(mobileTransfers.value[0]?.status).toBe('failed');
    await mobileTransfers.value[0]!.retry();
    expect(attempts).toBe(2);
    expect(mobileTransfers.value.map((t) => t.status)).toEqual(['done']);
  });
  it('gates sharing by file type and keeps a cancelled native sheet ready for another tap', async () => {
    const sharePreview = Symbol();
    const share = vi
      .fn()
      .mockRejectedValueOnce(new DOMException('cancelled', 'AbortError'))
      .mockResolvedValueOnce(undefined);
    vi.stubGlobal('navigator', {
      share,
      canShare: ({ files }: { files: File[] }) => files[0]?.type === 'application/pdf'
    });
    expect(canShareFile('paper.pdf')).toBe(false);
    setMobileTransfers(true);
    expect(canShareFile('paper.pdf')).toBe(true);
    expect(canShareFile('sample.zip')).toBe(false);
    const prepare = vi.fn((deliver: Deliver) =>
      deliver({ fileName: 'paper.pdf', size: 3, download: vi.fn() })
    );
    await startFileDownload(['s'], prepare, { name: 'paper.pdf', sharePreview });
    const task = mobileTransfers.value[0]!;
    expect(share).not.toHaveBeenCalled();
    await shareTransfer(task);
    expect(task.status).toBe('ready');
    await startFileDownload(['s'], prepare, { name: 'paper.pdf', sharePreview });
    expect(prepare).toHaveBeenCalledOnce();
    expect(share).toHaveBeenCalledTimes(2);
    expect(mobileTransfers.value).toHaveLength(0);
  });
  it('does not send a previously staged version after reopening the same path', async () => {
    const share = vi.fn();
    vi.stubGlobal('navigator', { share, canShare: () => true });
    setMobileTransfers(true);
    const prepare = vi.fn((deliver: Deliver) =>
      deliver({ fileName: 'paper.pdf', size: 3, download: vi.fn() })
    );
    for (let i = 0; i < 2; i++)
      await startFileDownload(['paper'], prepare, { name: 'paper.pdf', sharePreview: Symbol() });
    expect(share).not.toHaveBeenCalled();
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(mobileTransfers.value).toHaveLength(1);
  });
  it('clears tasks on a direct account switch and releases a late share snapshot', async () => {
    const account = ref('a'),
      scope = effectScope();
    scope.run(() => mountMobileTransfers(account, ref(true)));
    const gate = Promise.withResolvers<string>();
    vi.mocked(readWorkspaceFileObjectUrl).mockReturnValueOnce(gate.promise);
    const run = startFileDownload(
      ['paper'],
      (deliver) => deliver({ fileName: 'paper.pdf', size: 3, download: vi.fn() }),
      { name: 'paper.pdf', sharePreview: Symbol() }
    );
    const task = mobileTransfers.value[0]!;
    account.value = 'b';
    expect(task.controller.signal.aborted).toBe(true);
    expect(mobileTransfers.value).toHaveLength(0);
    gate.resolve('blob:late');
    expect(await run).toBe('CANCELLED');
    expect(revokeWorkspaceDirectObjectUrl).toHaveBeenCalledWith('blob:late');
    scope.stop();
  });
  it('can start again while a cancelled stream unwinds without losing the new reservation', async () => {
    setMobileTransfers(true);
    const old = Promise.withResolvers<'COMPLETED'>(),
      next = Promise.withResolvers<'COMPLETED'>();
    const start = (promise: Promise<'COMPLETED'>) =>
      startFileDownload(['same'], () => promise, { name: 'same.pdf' });
    const first = start(old.promise);
    dismissTransfer(mobileTransfers.value[0]!);
    const second = start(next.promise);
    old.resolve('COMPLETED');
    expect(await first).toBe('CANCELLED');
    expect(await start(old.promise)).toBe('DUPLICATE');
    next.resolve('COMPLETED');
    expect(await second).toBe('COMPLETED');
  });
  it('keeps a failed mobile transfer owned by the notification when retrying after rotation', async () => {
    setMobileTransfers(true);
    let attempts = 0;
    const transfer = async () => {
      if (++attempts < 3) throw new Error('connection lost');
      return 'COMPLETED' as const;
    };
    await startFileDownload(['rotate'], transfer, { name: 'notes.txt' });
    const original = mobileTransfers.value[0]!;
    setMobileTransfers(false);
    await original.retry();
    await original.retry();
    expect(attempts).toBe(2);
    expect(mobileTransfers.value.map((t) => t.status)).toEqual(['failed']);
    await mobileTransfers.value[0]!.retry();
    expect(mobileTransfers.value.map((t) => t.status)).toEqual(['done']);
    await startFileDownload(['new-desktop'], transfer, { name: 'desktop.txt' });
    expect(mobileTransfers.value.map((t) => t.name)).toEqual(['notes.txt']);
  });
  it('probes plain text with its actual MIME type rather than generic binary data', () => {
    setMobileTransfers(true);
    vi.stubGlobal('navigator', {
      share: vi.fn(),
      canShare: ({ files }: ShareData) => files?.[0]?.type === 'text/plain'
    });
    expect(canShareFile('folder/notes.TXT')).toBe(true);
    expect(canShareFile('notes.bin')).toBe(false);
  });
  it('does not leave a permanently unshareable file ready when the actual bytes are refused', async () => {
    setMobileTransfers(true);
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
    expect(mobileTransfers.value).toHaveLength(0);
  });
  it('confirms handoff once on mobile, without repeating visible task results or confirming cancellation', async () => {
    setMobileTransfers(true);
    const save = (result: 'COMPLETED' | 'CANCELLED') =>
      startFileDownload(['report'], async () => result, { name: 'report.pdf' });
    await save('CANCELLED');
    expect(showMessage).not.toHaveBeenCalled();
    await save('COMPLETED');
    expect(showMessage).toHaveBeenCalledExactlyOnceWith(
      translate('activityCenter.downloadComplete', { name: 'report.pdf' }),
      'success'
    );
    setViewingTransfers(true);
    await save('COMPLETED');
    expect(showMessage).toHaveBeenCalledOnce();
  });
  it.each(['Chrome/131.0 Mobile Safari/537.36', 'Chrome/131.0 Mobile Safari/537.36 EdgA/131.0'])(
    'checks Android file types before trusting %s',
    async (browser) => {
      setMobileTransfers(true);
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
    setMobileTransfers(true);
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
    setMobileTransfers(true);
    const share = vi.fn(),
      canShare = vi.fn(() => true);
    vi.stubGlobal('navigator', { share, canShare });
    await startFileDownload(
      ['changed'],
      (deliver) => deliver({ fileName: 'paper.pdf', size: 3, download: vi.fn() }),
      { name: 'paper.pdf', sharePreview: Symbol() }
    );
    const task = mobileTransfers.value[0]!;
    expect(task.status).toBe('ready');
    canShare.mockReturnValue(false);
    await shareTransfer(task);
    expect(share).not.toHaveBeenCalled();
    expect(mobileTransfers.value).toHaveLength(0);
  });
  it('isolates a pending native share and its late rejection across account switches', async () => {
    const old = Promise.withResolvers<void>(),
      current = Promise.withResolvers<void>();
    const share = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    vi.stubGlobal('navigator', { share, canShare: () => true });
    const scope = effectScope(),
      account = ref('old');
    scope.run(() => mountMobileTransfers(account, ref(true)));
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
});
