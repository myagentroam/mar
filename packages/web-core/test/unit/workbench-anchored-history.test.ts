import { describe, expect, it, vi } from 'vitest';
import { effectScope, ref } from 'vue';
import type { SessionHistoryWindow } from '@myagentroam/protocol';
import { createWorkbenchAnchoredHistory } from '../../src/service/workbench-anchored-history-service.js';
import { ApiError } from '../../src/util/api-error.js';

const hit = { segmentId: 'segment-8', itemId: 'item-8' };
const workspace = { nodeId: 'node', workspaceId: 'workspace' };

function window(
  ids: number[],
  beforeCursor: string | null = null,
  afterCursor: string | null = null
): SessionHistoryWindow {
  return {
    beforeCursor,
    afterCursor,
    segments: ids.map((index) => ({
      id: `segment-${index}`,
      sessionId: 'session',
      turnId: `turn-${index}`,
      runId: null,
      index: 0,
      status: 'SUCCEEDED',
      startedAt: 1,
      completedAt: 2,
      items: [
        {
          kind: 'assistant_message',
          status: 'COMPLETED',
          id: `item-${index}`,
          sessionId: 'session',
          turnId: `turn-${index}`,
          runId: null,
          parentItemId: null,
          sourceSequence: null,
          revision: 1,
          startedAt: 1,
          completedAt: 2,
          payload: { text: `Message ${index}`, format: 'markdown', model: null }
        }
      ]
    }))
  };
}

function fixture() {
  const scope = effectScope();
  const request = vi.fn();
  const restoreAnchor = vi.fn();
  const scroll = {
    setHistoryReading: vi.fn(),
    revealHistoryItem: vi.fn(),
    captureHistoryPosition: vi.fn(() => ({ scrollTop: 123 })),
    restoreHistoryPosition: vi.fn(),
    capturePrependAnchor: vi.fn(() => restoreAnchor),
    scrollToLatestAfterLayout: vi.fn(async () => undefined)
  };
  const refreshLatest = vi.fn(async () => undefined);
  const sessionId = ref('session');
  const service = scope.run(() =>
    createWorkbenchAnchoredHistory({
      workspaceTarget: ref(workspace),
      sessionId,
      request,
      sessionPathId: encodeURIComponent,
      scroll,
      clearCachedReading: vi.fn(),
      refreshLatest,
      errorMessage: (error) => String(error)
    })
  )!;
  return {
    service,
    request,
    refreshLatest,
    restoreAnchor,
    scroll,
    sessionId,
    close: () => scope.stop()
  };
}

describe('Anchored Workspace history', () => {
  it.each(['session', 'other'])(
    'scopes invalidation of a prepared hit to the reset session (%s)',
    async (resetSession) => {
      const f = fixture();
      try {
        f.request.mockResolvedValueOnce(window([8]));
        const reveal = await f.service.prepare(workspace, 'session', hit);
        f.sessionId.value = resetSession;
        f.service.discard();
        f.sessionId.value = 'session';

        if (resetSession === 'session') {
          await expect(reveal(() => true)).rejects.toMatchObject({
            code: 'SESSION_HISTORY_ANCHOR_NOT_FOUND'
          });
          expect(f.service.reading.value).toBe(false);
          expect(f.scroll.revealHistoryItem).not.toHaveBeenCalled();
        } else {
          await reveal(() => true);
          expect(f.service.reading.value).toBe(true);
          expect(f.scroll.revealHistoryItem).toHaveBeenCalledWith(hit);
        }
      } finally {
        f.close();
      }
    }
  );

  it('rejects a hit invalidated before its window response arrives', async () => {
    const f = fixture();
    try {
      let deliver!: (page: SessionHistoryWindow) => void;
      f.request.mockImplementationOnce(() => new Promise((resolve) => (deliver = resolve)));
      const prepared = f.service.prepare(workspace, 'session', hit);
      f.service.discard();
      deliver(window([8]));
      await expect(prepared).rejects.toMatchObject({ code: 'SESSION_HISTORY_ANCHOR_NOT_FOUND' });
      expect(f.service.reading.value).toBe(false);
    } finally {
      f.close();
    }
  });

  it('does not fall back to a superseded hit when the latest preparation is invalidated', async () => {
    const f = fixture();
    try {
      f.request.mockResolvedValueOnce(window([8])).mockResolvedValueOnce(window([8]));
      const superseded = await f.service.prepare(workspace, 'session', hit);
      const latest = await f.service.prepare(workspace, 'session', hit);
      f.service.discard();
      await expect(latest(() => true)).rejects.toMatchObject({
        code: 'SESSION_HISTORY_ANCHOR_NOT_FOUND'
      });
      await superseded(() => true);
      expect(f.service.reading.value).toBe(false);
    } finally {
      f.close();
    }
  });

  it('restores the paged window and its viewport without focusing the search hit again', async () => {
    const f = fixture();
    try {
      f.request.mockResolvedValueOnce(window([7, 8, 9], 'before', 'after'));
      await (
        await f.service.prepare(workspace, 'session', hit, 'needle')
      )(() => true);
      expect(f.service.anchor.value).toEqual({ ...hit, match: 'needle' });
      expect(f.request.mock.calls[0]?.[0]).not.toContain('needle');
      f.request.mockResolvedValueOnce(window([4, 5, 6], 'earlier'));
      await f.service.loadOlder();
      const snapshot = f.service.capture()!;
      f.sessionId.value = 'other';
      expect(f.service.capture()).toBeUndefined();
      f.sessionId.value = 'session';
      const position = f.service.restore(snapshot);
      expect(f.service.anchor.value?.match).toBe('needle');
      expect(f.service.turns.value?.map(({ id }) => id)).toEqual(
        [4, 5, 6, 7, 8, 9].map((id) => `segment-${id}`)
      );
      expect(f.service.hasOlder.value).toBe(true);
      expect(f.service.hasNewer.value).toBe(true);
      position();
      expect(f.scroll.restoreHistoryPosition).toHaveBeenCalledExactlyOnceWith({ scrollTop: 123 });
      expect(f.scroll.revealHistoryItem).toHaveBeenCalledOnce();

      f.sessionId.value = 'other';
      position();
      expect(f.scroll.restoreHistoryPosition).toHaveBeenCalledOnce();
      expect(f.request).toHaveBeenCalledTimes(2);
    } finally {
      f.close();
    }
  });

  it('leaves an invalidated history window instead of retrying a stale cursor', async () => {
    const f = fixture();
    try {
      f.request.mockResolvedValueOnce(window([8], 'stale'));
      await (
        await f.service.prepare(workspace, 'session', hit)
      )(() => true);
      f.request.mockRejectedValueOnce(new ApiError('EVENT_CURSOR_INVALID', 'Stale cursor'));
      await f.service.loadOlder();
      expect(f.service.capture()).toBeUndefined();
      expect(f.service.olderError.value).toBe('');
      expect(f.refreshLatest).toHaveBeenCalledOnce();
    } finally {
      f.close();
    }
  });
  it('resolves a persisted message reference before revealing its canonical item', async () => {
    const f = fixture();
    try {
      f.request.mockResolvedValueOnce({ ...window([7, 8, 9]), anchor: hit });
      const reveal = await f.service.prepare(workspace, 'session', { messageRef: 'message-ref' });
      expect(f.request).toHaveBeenCalledWith(
        expect.stringContaining('&messageRef=message-ref'),
        undefined
      );
      await reveal(() => true);
      expect(f.scroll.revealHistoryItem).toHaveBeenCalledWith(hit);
    } finally {
      f.close();
    }
  });
  it('uses the independent history window and preserves the reading anchor while prepending a page', async () => {
    const f = fixture();
    f.request.mockResolvedValueOnce(window([7, 8, 9], 'previous', 'next'));
    const reveal = await f.service.prepare(workspace, 'session', hit);
    expect(f.service.reading.value).toBe(false);
    await reveal(() => true);
    expect(f.request).toHaveBeenCalledWith(
      '/api/agent-sessions/session/history/window?nodeId=node&workspaceId=workspace&segmentId=segment-8&itemId=item-8',
      undefined
    );
    expect(f.scroll.revealHistoryItem).toHaveBeenCalledWith(hit);
    expect(f.scroll.scrollToLatestAfterLayout).not.toHaveBeenCalled();

    f.request.mockRejectedValueOnce(new Error('Unavailable'));
    await f.service.loadNewer();
    expect(f.service.newerError.value).toContain('Unavailable');
    expect(f.service.hasNewer.value).toBe(true);
    f.request.mockResolvedValueOnce(window([5, 6])).mockResolvedValueOnce(window([10, 11]));
    await f.service.loadOlder();
    expect(f.restoreAnchor).toHaveBeenCalledTimes(1);
    await f.service.loadNewer();
    expect(f.service.turns.value?.map((turn) => turn.id)).toEqual(
      [5, 6, 7, 8, 9, 10, 11].map((id) => `segment-${id}`)
    );
    expect(f.service.hasNewer.value).toBe(false);
    expect(f.service.newerError.value).toBe('');
    expect(f.scroll.revealHistoryItem).toHaveBeenCalledTimes(1);
    f.close();
  });

  it('does not open an unrelated window when the matched item is missing', async () => {
    const f = fixture();
    f.request.mockResolvedValueOnce(window([7, 9]));
    await expect(f.service.prepare(workspace, 'session', hit)).rejects.toMatchObject({
      code: 'SESSION_HISTORY_ANCHOR_NOT_FOUND'
    });
    expect(f.service.reading.value).toBe(false);
    expect(f.scroll.revealHistoryItem).not.toHaveBeenCalled();
    f.close();
  });

  it('merges independently pending boundary pages regardless of completion order', async () => {
    const f = fixture();
    f.request.mockResolvedValueOnce(window([7, 8, 9], 'before', 'after'));
    await (
      await f.service.prepare(workspace, 'session', hit)
    )(() => true);
    let resolveOlder!: (page: SessionHistoryWindow) => void;
    f.request
      .mockImplementationOnce(
        () =>
          new Promise<SessionHistoryWindow>((done) => {
            resolveOlder = done;
          })
      )
      .mockResolvedValueOnce(window([10], null, 'still-newer'));
    const older = f.service.loadOlder();
    const newer = f.service.loadNewer();
    expect(f.service.loadingOlder.value).toBe(true);
    expect(f.service.loadingNewer.value).toBe(true);
    await newer;
    expect(f.service.loadingOlder.value).toBe(true);
    resolveOlder(window([6]));
    await older;
    expect(f.service.turns.value?.map(({ id }) => id)).toEqual(
      [6, 7, 8, 9, 10].map((id) => `segment-${id}`)
    );
    expect(f.service.hasOlder.value).toBe(false);
    expect(f.service.hasNewer.value).toBe(true);
    expect(f.restoreAnchor).toHaveBeenCalledOnce();
    f.close();
  });

  it('refreshes latest only while the accepted action still owns the original reading window', async () => {
    const f = fixture();
    f.request.mockResolvedValue(window([8]));
    await (
      await f.service.prepare(workspace, 'session', hit)
    )(() => true);
    const stale = f.service.captureReturnToLatest();
    f.sessionId.value = 'other';
    f.sessionId.value = 'session';
    await (
      await f.service.prepare(workspace, 'session', hit)
    )(() => true);
    stale?.();
    expect(f.service.reading.value).toBe(true);
    expect(f.refreshLatest).not.toHaveBeenCalled();

    f.service.captureReturnToLatest()?.();
    expect(f.service.reading.value).toBe(false);
    expect(f.scroll.setHistoryReading).toHaveBeenLastCalledWith(false);
    expect(f.refreshLatest).toHaveBeenCalledTimes(1);
    expect(f.scroll.scrollToLatestAfterLayout).toHaveBeenCalledTimes(1);
    f.close();
  });
});
