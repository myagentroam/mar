import { effectScope, ref } from 'vue';
import {
  readWorkspaceFileObjectUrl,
  revokeWorkspaceDirectObjectUrl
} from '../../src/service/workspace-direct-object-url-service.js';
import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  mountMobileTransfers,
  canShareFile,
  shareTransfer,
  mobileTransfers,
  transferProgress,
  setMobileTransfers,
  clearTransfers,
  dismissTransfer
} from '../../src/service/mobile-file-transfer.js';
import { startFileDownload, type Deliver } from '../../src/service/file-download-action.js';
vi.mock('../../src/service/message-feedback-service.js', () => ({ showMessage: vi.fn() }));
vi.mock('../../src/service/workspace-direct-object-url-service.js', () => ({
  readWorkspaceFileObjectUrl: vi.fn(async () => 'blob:staged'),
  stagedFile: () => new Blob(['pdf']),
  revokeWorkspaceDirectObjectUrl: vi.fn()
}));
describe('Mobile file transfers', () => {
  afterEach(() => {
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
    const task = mobileTransfers.value[0]!;
    await shareTransfer(task);
    expect(share).not.toHaveBeenCalled();
    expect(mobileTransfers.value).toHaveLength(0);
  });
});
