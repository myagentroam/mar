import {
  conversationProjectionFixture,
  pagingAnchor
} from './support/conversation-paging-fixture.js';
import { ref } from 'vue';
import { workspaceTargetRef } from './support/workspace-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_CONVERSATION_ITEM_TEXT_CHARACTERS,
  initialConversationRenderItemCount,
  latestConversationItems,
  reconcileOptimisticConversationTurns,
  limitConversationHistory
} from '../../src/util/conversation-history.js';
import { conversationWorkProcessProjection } from '../../src/util/conversation-work-process.js';
import { createWorkbenchConversationPagingService } from '../../src/service/workbench-conversation-paging-service.js';
import { createWorkbenchConversationComposition } from '../../src/service/workbench-conversation-composition.js';
import { createConversationProjectionState } from '../../src/service/conversation-projection-service.js';
import { ApiError } from '../../src/util/api-error.js';
import type {
  ConversationItem,
  ConversationTurn,
  ConversationTurnPage
} from '../../src/model/workbench.js';

function turn(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    sessionId: 'session-1',
    runId: null,
    status: 'RUNNING',
    items: [],
    ...overrides
  };
}

function segmentPage(turns: ReturnType<typeof turn>[], nextCursor: string | null) {
  return {
    unit: 'SEGMENT' as const,
    segments: turns.map((entry, index) => ({
      ...entry,
      turnId: entry.id,
      index,
      status: entry.status
    })),
    nextCursor
  };
}

function cursorRecoveryFixture(prunedAt?: 'recovery' | 'retry') {
  const onPrunedHistory = vi.fn();
  const workspaceTarget = ref({ nodeId: 'node-1', workspaceId: 'workspace-1' });
  const selectedSessionId = ref('session-1');
  const loadingOlder = ref(false);
  const { turns, nextCursor, projection } = createConversationProjectionState({
    limitHistory: limitConversationHistory,
    onRecentWindowOverflow: vi.fn(),
    // Hold frame-batched text until the projection explicitly reconciles it.
    scheduleTextDeltaFlush: () => () => undefined
  });
  const earlier = {
    ...turn('cached-earlier'),
    turnId: 'live-turn',
    segmentIndex: 0,
    runId: 'run-1'
  };
  const reply = (text: string) => ({
    ...earlier,
    id: 'live-segment',
    segmentIndex: 2,
    items: [{ id: 'reply', kind: 'assistant_message', status: 'IN_PROGRESS', payload: { text } }]
  });
  projection.replaceAuthoritative({
    turns: [earlier, reply('initial')],
    nextCursor: 'expired',
    snapshotSequence: 10
  });
  const recoveryPage = {
    ...(prunedAt === 'recovery' ? { pruned: true } : {}),
    unit: 'SEGMENT',
    segments: [
      { ...earlier, index: 0, startedAt: 1000 },
      { ...earlier, id: 'recovery-only', index: 1 },
      { ...reply('one'), index: 2 }
    ],
    nextCursor: prunedAt === 'recovery' ? null : 'recovered',
    snapshotSequence: 10
  };
  const recoveryStarted = Promise.withResolvers<void>();
  const recovery = Promise.withResolvers<typeof recoveryPage>();
  const request = vi.fn(async (path: string) => {
    const cursor = new URL(path, 'https://fixture.invalid').searchParams.get('cursor');
    if (cursor === 'expired') throw new ApiError('EVENT_CURSOR_INVALID', 'Cursor expired');
    if (cursor === null) {
      recoveryStarted.resolve();
      return recovery.promise;
    }
    return {
      ...segmentPage(
        [turn('retry-earlier'), turn('cached-earlier')],
        prunedAt === 'retry' ? null : 'more'
      ),
      ...(prunedAt === 'retry' ? { pruned: true } : {})
    };
  });
  const scrollElement = {
    scrollTop: 45,
    get scrollHeight() {
      return turns.value.length * 100;
    }
  };
  const capturePrependAnchor = vi.fn(
    pagingAnchor(
      scrollElement,
      () => turns.value.findIndex(({ id }) => id === 'cached-earlier') * 100
    )
  );
  const composition = createWorkbenchConversationComposition({
    workspaceTarget,
    selectedSessionId,
    nextCursor,
    turns,
    projection,
    loadingOlder,
    capturePrependAnchor,
    pageSize: 3,
    recentSegmentWindowSize: 6,
    onPrunedHistory,
    commitCached: vi.fn(),
    request: async (path) => (await request(path)) as never,
    sessionPathId: (value) => value,
    notice: vi.fn(),
    errorMessage: String
  });
  return {
    ...composition,
    onPrunedHistory,
    workspaceTarget,
    selectedSessionId,
    turns,
    nextCursor,
    loadingOlder,
    projection,
    capturePrependAnchor,
    scrollElement,
    request,
    recoveryStarted: recoveryStarted.promise,
    finishRecovery: (snapshotSequence = recoveryPage.snapshotSequence) =>
      recovery.resolve({ ...recoveryPage, snapshotSequence })
  };
}

describe('Conversation History Pagination', () => {
  it('does not restore an old paging anchor after a synchronous session switch', async () => {
    const selectedSessionId = ref('session-1');
    const turns = ref<ConversationTurn[]>([turn('current') as ConversationTurn]);
    const nextCursor = ref<string | null>('cursor');
    const projection = conversationProjectionFixture(turns, nextCursor);
    const restore = vi.fn();
    const service = createWorkbenchConversationPagingService({
      workspaceTarget: ref({ nodeId: 'node-1', workspaceId: 'workspace-1' }),
      selectedSessionId,
      nextCursor,
      loadingOlder: ref(false),
      capturePrependAnchor: () => restore,
      pageSize: 10,
      recentSegmentWindowSize: 30,
      ...projection,
      mergeOlderPage: (page) => {
        projection.mergeOlderPage(page);
        selectedSessionId.value = 'session-2';
      },
      replaceRecent: vi.fn(),
      request: async () => segmentPage([turn('older')], null) as never,
      sessionPathId: (value) => value,
      notice: vi.fn(),
      errorMessage: String
    });
    await service.loadOlderConversationTurns();
    expect(restore).not.toHaveBeenCalled();
  });

  it('does not merge a first-generation A page after A to B to A', async () => {
    const workspaceTarget = ref({ nodeId: 'node-1', workspaceId: 'workspace-1' });
    const turns = ref([turn('current')]);
    const nextCursor = ref<string | null>('cursor');
    const loadingOlder = ref(false);
    let finish!: (page: unknown) => void;
    const service = createWorkbenchConversationPagingService({
      workspaceTarget,
      selectedSessionId: ref('session-1'),
      ...conversationProjectionFixture(turns, nextCursor),
      nextCursor,
      loadingOlder,
      capturePrependAnchor: pagingAnchor(),
      pageSize: 10,
      recentSegmentWindowSize: 30,
      replaceRecent: vi.fn(),
      request: () =>
        new Promise((resolve) => {
          finish = resolve;
        }) as never,
      sessionPathId: (value) => value,
      notice: vi.fn(),
      errorMessage: String
    });
    const pending = service.loadOlderConversationTurns();
    workspaceTarget.value = { nodeId: 'node-1', workspaceId: 'workspace-2' };
    workspaceTarget.value = { nodeId: 'node-1', workspaceId: 'workspace-1' };
    finish({ turns: [turn('stale')], nextCursor: null });
    await pending;
    expect(turns.value.map((value) => value.id)).toEqual(['current']);
    expect(nextCursor.value).toBe('cursor');
    expect(loadingOlder.value).toBe(false);
  });

  it('Discards success or failure from an in-flight page request when the authoritative window has replaced its cursor', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      const turns = { value: [turn('current')] };
      const nextCursor = { value: 'runtime-cursor' as string | null };
      const notice = vi.fn();
      let resolveRequest!: (value: unknown) => void;
      let rejectRequest!: (error: Error) => void;
      const service = createWorkbenchConversationPagingService({
        workspaceTarget: workspaceTargetRef({ value: 'node-1' }),
        selectedSessionId: ref('session-1'),
        nextCursor: nextCursor as never,
        loadingOlder: { value: false } as never,
        ...conversationProjectionFixture(turns, nextCursor),
        capturePrependAnchor: pagingAnchor(),
        pageSize: 10,
        recentSegmentWindowSize: 30,
        replaceRecent: vi.fn(),
        request: () =>
          new Promise((resolve, reject) => {
            resolveRequest = resolve;
            rejectRequest = reject;
          }) as never,
        sessionPathId: (value) => value,
        notice,
        errorMessage: String
      });

      const pending = service.loadOlderConversationTurns();
      await Promise.resolve();
      nextCursor.value = 'official-cursor';
      if (outcome === 'resolve')
        resolveRequest({
          unit: 'SEGMENT',
          segments: [turn('stale')],
          nextCursor: null
        });
      else rejectRequest(new Error('EVENT_CURSOR_INVALID'));
      await pending;

      expect(turns.value.map((candidate) => candidate.id)).toEqual(['current']);
      expect(nextCursor.value).toBe('official-cursor');
      expect(notice).not.toHaveBeenCalled();
    }
  });

  it('Keeps displayed history when the page cursor expires and retries once with the latest cursor', async () => {
    const turns = { value: [turn('already-loaded'), turn('current')] };
    const nextCursor = { value: 'expired-cursor' as string | null };
    const notice = vi.fn();
    const requests: string[] = [];
    const scrollElement = {
      scrollTop: 50,
      get scrollHeight() {
        return turns.value.length * 100;
      }
    };
    const service = createWorkbenchConversationPagingService({
      workspaceTarget: workspaceTargetRef({ value: 'node-1' }),
      selectedSessionId: ref('session-1'),
      nextCursor: nextCursor as never,
      loadingOlder: { value: false } as never,
      ...conversationProjectionFixture(turns, nextCursor),
      capturePrependAnchor: pagingAnchor(
        scrollElement,
        () => turns.value.findIndex(({ id }) => id === 'already-loaded') * 100
      ),
      pageSize: 10,
      recentSegmentWindowSize: 15,
      replaceRecent: vi.fn(),
      request: async (path) => {
        requests.push(path);
        if (path.includes('cursor=expired-cursor'))
          throw new ApiError('EVENT_CURSOR_INVALID', 'The request failed (EVENT_CURSOR_INVALID).');
        if (!path.includes('cursor='))
          return segmentPage([turn('current'), turn('latest')], 'recovered-cursor') as never;
        return segmentPage([turn('older'), turn('already-loaded')], null) as never;
      },
      sessionPathId: (value) => value,
      notice,
      errorMessage: String
    });

    await service.loadOlderConversationTurns();

    expect(requests).toHaveLength(3);
    expect(requests[1]).toContain('limit=15&unit=SEGMENT');
    expect(requests[1]).not.toContain('cursor=');
    expect(requests[2]).toContain('limit=10&cursor=recovered-cursor');
    expect(turns.value.map((candidate) => candidate.id)).toEqual([
      'older',
      'already-loaded',
      'current',
      'latest'
    ]);
    expect(nextCursor.value).toBeNull();
    expect(notice).not.toHaveBeenCalled();
    expect(scrollElement.scrollTop).toBe(150);
  });

  it.each(['fresh', 'stale'] as const)(
    'keeps pagination ordered when cursor recovery gets a disjoint %s recent window',
    async (freshness) => {
      const cached = {
        ...turn('old-cache'),
        turnId: 'old-cache',
        segmentIndex: 0
      };
      const turns = ref<ConversationTurn[]>([cached]);
      const nextCursor = ref<string | null>('expired');
      const projection = conversationProjectionFixture(turns, nextCursor);
      projection.replaceAuthoritative({
        turns: [cached],
        nextCursor: 'expired',
        snapshotSequence: 10
      });
      const request = vi.fn(async (path: string) => {
        const cursor = new URL(path, 'https://fixture.invalid').searchParams.get('cursor');
        if (cursor === 'expired') throw new ApiError('EVENT_CURSOR_INVALID', 'Cursor expired');
        if (cursor === null)
          return {
            ...segmentPage([turn('recent-1'), turn('recent-2')], 'recovered'),
            snapshotSequence: freshness === 'fresh' ? 11 : 9
          };
        return segmentPage([turn('direct-predecessor')], 'before-predecessor');
      });
      const service = createWorkbenchConversationPagingService({
        workspaceTarget: workspaceTargetRef({ value: 'node-1' }),
        selectedSessionId: ref('session-1'),
        nextCursor,
        loadingOlder: ref(false),
        ...projection,
        capturePrependAnchor: pagingAnchor(),
        pageSize: 3,
        recentSegmentWindowSize: 6,
        request: async (path) => (await request(path)) as never,
        sessionPathId: (value) => value,
        notice: vi.fn(),
        errorMessage: String
      });

      await service.loadOlderConversationTurns();

      if (freshness === 'fresh') {
        expect(turns.value.map(({ id }) => id)).toEqual([
          'direct-predecessor',
          'recent-1',
          'recent-2'
        ]);
        expect(nextCursor.value).toBe('before-predecessor');
        expect(request).toHaveBeenCalledTimes(3);
        expect(service.olderHistoryError.value).toBe('');
      } else {
        expect(turns.value).toEqual([cached]);
        expect(nextCursor.value).toBe('expired');
        expect(request).toHaveBeenCalledTimes(2);
        expect(service.olderHistoryError.value).toContain('out of date');
      }
    }
  );

  it('uses the shared Segment to place recovered older history without replacing cached content', async () => {
    const cached = turn('shared', { status: 'SUCCEEDED' });
    const turns = ref([cached, turn('current')]);
    const nextCursor = ref<string | null>('expired');
    const service = createWorkbenchConversationPagingService({
      workspaceTarget: workspaceTargetRef({ value: 'node-1' }),
      selectedSessionId: ref('session-1'),
      nextCursor,
      loadingOlder: ref(false),
      ...conversationProjectionFixture(turns, nextCursor),
      capturePrependAnchor: pagingAnchor(),
      pageSize: 3,
      recentSegmentWindowSize: 6,
      request: async (path) => {
        const cursor = new URL(path, 'https://fixture.invalid').searchParams.get('cursor');
        if (cursor === 'expired') throw new ApiError('EVENT_CURSOR_INVALID', 'Cursor expired');
        if (cursor === null) return segmentPage([turn('current')], 'recovered') as never;
        return segmentPage([turn('shared'), turn('between')], 'before-shared') as never;
      },
      sessionPathId: (value) => value,
      notice: vi.fn(),
      errorMessage: String
    });

    await service.loadOlderConversationTurns();

    expect(turns.value.map(({ id }) => id)).toEqual(['shared', 'between', 'current']);
    expect(turns.value[0]?.status).toBe('SUCCEEDED');
    expect(nextCursor.value).toBe('before-shared');
  });

  it('replaces an unverified cached prefix when a retry starts before an interior boundary', () => {
    const shared = turn('shared', { status: 'SUCCEEDED' });
    const turns = ref([turn('obsolete-prefix'), shared, turn('boundary'), turn('tail')]);
    const nextCursor = ref<string | null>('expired');
    const projection = conversationProjectionFixture(turns, nextCursor);

    const retry = projection.recoverWindow({
      turns: [turn('boundary'), turn('tail')],
      nextCursor: 'before-boundary'
    });
    expect(retry.outcome).toBe('retry');
    if (retry.outcome !== 'retry')
      throw new Error('Expected a retry bound to the interior Segment');
    retry.applyPage({ turns: [turn('earlier'), turn('shared')], nextCursor: 'before-earlier' });

    expect(turns.value.map(({ id }) => id)).toEqual(['earlier', 'shared', 'boundary', 'tail']);
    expect(turns.value[1]?.status).toBe('SUCCEEDED');
    expect(nextCursor.value).toBe('before-earlier');
  });

  it('does not retry a recovered cursor whose head cannot fit in the visible window', async () => {
    const current = { ...turn('current'), turnId: 'current', segmentIndex: 0 };
    const { projection, turns, nextCursor } = createConversationProjectionState({
      limitHistory: (values) => values.slice(-1),
      onRecentWindowOverflow: vi.fn()
    });
    projection.restoreWindow([current], 'expired');
    const request = vi.fn(async (path: string) => {
      if (path.includes('cursor=expired'))
        throw new ApiError('EVENT_CURSOR_INVALID', 'Cursor expired');
      if (!path.includes('cursor='))
        return segmentPage([turn('too-old'), current], 'before-too-old');
      throw new Error('Unexpected retry past the retained head');
    });
    const { paging } = createWorkbenchConversationComposition({
      workspaceTarget: ref({ nodeId: 'node-1', workspaceId: 'workspace-1' }),
      selectedSessionId: ref('session-1'),
      nextCursor,
      turns,
      projection,
      loadingOlder: ref(false),
      capturePrependAnchor: pagingAnchor(),
      pageSize: 3,
      recentSegmentWindowSize: 6,
      commitCached: vi.fn(),
      request: async (path) => (await request(path)) as never,
      sessionPathId: (value) => value,
      notice: vi.fn(),
      errorMessage: String
    });

    await paging.loadOlderConversationTurns();

    expect(request).toHaveBeenCalledTimes(2);
    expect(turns.value.map(({ id }) => id)).toEqual(['current']);
    expect(nextCursor.value).toBeNull();
    expect(paging.olderHistoryError.value).toBe('');
  });

  it.each([
    ['empty response', 'removed boundary'],
    ['request failure', 'removed boundary'],
    ['nonempty response', 'inserted segment'],
    ['nonempty response', 'unchanged prefix']
  ] as const)(
    'applies a retry %s only if its recovery prefix still matches: %s',
    async (result, change) => {
      const head = { ...turn('head'), turnId: 'head', segmentIndex: 0 };
      const interior = { ...head, id: 'interior', turnId: 'interior' };
      const tail = { ...head, id: 'tail', turnId: 'tail' };
      const { projection, turns, nextCursor } = createConversationProjectionState({
        limitHistory: limitConversationHistory,
        onRecentWindowOverflow: vi.fn()
      });
      projection.restoreWindow([head, interior, tail], 'before-head');
      const retryStarted = Promise.withResolvers<void>();
      const retry = Promise.withResolvers<ReturnType<typeof segmentPage>>();
      const loadingOlder = ref(false);
      const { applySnapshot, paging } = createWorkbenchConversationComposition({
        workspaceTarget: ref({ nodeId: 'node-1', workspaceId: 'workspace-1' }),
        selectedSessionId: ref('session-1'),
        nextCursor,
        turns,
        projection,
        loadingOlder,
        capturePrependAnchor: pagingAnchor(),
        pageSize: 3,
        recentSegmentWindowSize: 6,
        commitCached: vi.fn(),
        request: async (path) => {
          if (path.includes('cursor=before-head'))
            throw new ApiError('EVENT_CURSOR_INVALID', 'Cursor expired');
          if (!path.includes('cursor='))
            return segmentPage([interior, tail], 'before-interior') as never;
          retryStarted.resolve();
          return (await retry.promise) as never;
        },
        sessionPathId: (value) => value,
        notice: vi.fn(),
        errorMessage: String
      });
      const read = paging.loadOlderConversationTurns();
      await retryStarted.promise;
      // Insertion before the recovery boundary is significant even if both the visible
      // head and the recovery Segment survive the authoritative update.
      const fresh = { ...head, id: 'fresh', turnId: 'fresh' };
      const updatedHead = { ...head, status: 'SUCCEEDED' };
      const accepted =
        change === 'removed boundary'
          ? [head, tail]
          : change === 'inserted segment'
            ? [head, fresh, interior, tail]
            : [updatedHead, interior, tail, fresh];
      applySnapshot('session-1', { turns: accepted, nextCursor: 'before-head' });
      const earlier = turn('earlier');
      if (result === 'nonempty response')
        retry.resolve(segmentPage([earlier, head], 'before-earlier'));
      else if (result === 'empty response') retry.resolve(segmentPage([], null));
      else retry.reject(new Error('Retry failed'));
      await read;

      const applied = change === 'unchanged prefix';
      expect(turns.value.map(({ id }) => id)).toEqual(
        (applied ? [earlier, ...accepted] : accepted).map(({ id }) => id)
      );
      if (applied) expect(turns.value[1]).toBe(updatedHead);
      expect(nextCursor.value).toBe(applied ? 'before-earlier' : 'before-head');
      expect(loadingOlder.value).toBe(false);
      expect(paging.olderHistoryError.value).toBe('');
    }
  );

  it.each([
    ['applied Watch update', 10, 'one two'],
    ['buffered Watch delta', 10, 'initial two'],
    ['no Watch update', 10, 'one'],
    ['Watch update covered by newer recovery', 12, 'one']
  ] as const)(
    'repairs the cursor without discarding history or regressing the live Segment: %s',
    async (update, snapshotSequence, expectedText) => {
      const fixture = cursorRecoveryFixture();
      const pending = fixture.paging.loadOlderConversationTurns();
      await fixture.recoveryStarted;
      const item = {
        itemId: 'reply',
        turnId: 'live-turn',
        segmentId: 'live-segment',
        segmentIndex: 2
      };
      // An accepted Watch update can reach the projection before the HTTP page arrives.
      if (
        update === 'applied Watch update' ||
        update === 'Watch update covered by newer recovery'
      ) {
        expect(
          fixture.projection.mergeItem(
            'run-1',
            {
              ...item,
              kind: 'assistant_message',
              status: 'IN_PROGRESS',
              payload: { text: 'one two' }
            },
            11
          )
        ).toBe(true);
      } else if (update === 'buffered Watch delta') {
        // The frame-batched append must use the currently displayed text, not the older HTTP text.
        expect(fixture.projection.mergeTextDelta('run-1', { ...item, text: ' two' }, 11)).toBe(
          true
        );
      }
      fixture.finishRecovery(snapshotSequence);
      await pending;
      fixture.projection.flushPendingTextDeltas();

      const base = '/api/agent-sessions/session-1/turns?nodeId=node-1';
      expect(fixture.request.mock.calls).toEqual([
        [`${base}&limit=3&cursor=expired&unit=SEGMENT`],
        [`${base}&limit=6&unit=SEGMENT`],
        [`${base}&limit=3&cursor=recovered&unit=SEGMENT`]
      ]);
      expect(fixture.turns.value.map(({ id }) => id)).toEqual([
        'retry-earlier',
        'cached-earlier',
        'recovery-only',
        'live-segment'
      ]);
      expect(fixture.turns.value[1]?.startedAt).toBe(1000);
      expect(fixture.turns.value.at(-1)?.items[0]?.payload).toMatchObject({ text: expectedText });
      expect(fixture.nextCursor.value).toBe('more');
      expect(fixture.scrollElement.scrollTop).toBe(145);
      expect(fixture.loadingOlder.value).toBe(false);
      expect(fixture.paging.olderHistoryError.value).toBe('');
    }
  );

  it.each([9, 11])(
    'applies pruning only with an accepted recent snapshot (%i)',
    async (sequence) => {
      const fixture = cursorRecoveryFixture('recovery');
      const pending = fixture.paging.refreshRecentConversationTurns();
      await fixture.recoveryStarted;
      fixture.finishRecovery(sequence);
      await pending;
      expect(fixture.nextCursor.value).toBe(sequence === 9 ? 'expired' : null);
      expect(fixture.onPrunedHistory.mock.calls).toEqual(sequence === 9 ? [] : [[true]]);
    }
  );

  it.each(['recovery', 'retry'] as const)(
    'records pruning from an accepted %s page after cursor expiry',
    async (page) => {
      const fixture = cursorRecoveryFixture(page);
      const pending = fixture.paging.loadOlderConversationTurns();
      await fixture.recoveryStarted;
      fixture.finishRecovery();
      await pending;
      expect(fixture.onPrunedHistory).toHaveBeenCalledExactlyOnceWith(true);
      expect(fixture.nextCursor.value).toBeNull();
      await fixture.paging.loadOlderConversationTurns();
      expect(fixture.request).toHaveBeenCalledTimes(page === 'recovery' ? 2 : 3);
    }
  );

  it.each(['Workspace', 'Session', 'window'] as const)(
    'rejects a late cursor recovery after a %s change even when the cursor matches again',
    async (changed) => {
      const fixture = cursorRecoveryFixture('recovery');
      const pending = fixture.paging.loadOlderConversationTurns();
      await fixture.recoveryStarted;
      switch (changed) {
        case 'Workspace': {
          const original = fixture.workspaceTarget.value;
          fixture.workspaceTarget.value = { ...original, workspaceId: 'workspace-2' };
          fixture.workspaceTarget.value = original;
          break;
        }
        case 'Session':
          fixture.selectedSessionId.value = 'session-2';
          fixture.selectedSessionId.value = 'session-1';
          break;
      }
      const current = { turns: [turn('new-window')], nextCursor: 'expired', snapshotSequence: 10 };
      if (changed === 'window') fixture.applySnapshot('session-1', current, 'reset');
      else fixture.projection.replaceAuthoritative(current);
      fixture.finishRecovery();
      await pending;

      expect(fixture.onPrunedHistory).not.toHaveBeenCalledWith(true);
      expect(fixture.request).toHaveBeenCalledTimes(2);
      expect(fixture.turns.value.map(({ id }) => id)).toEqual(['new-window']);
      expect(fixture.nextCursor.value).toBe('expired');
      expect(fixture.capturePrependAnchor).not.toHaveBeenCalled();
      expect(fixture.loadingOlder.value).toBe(false);
      expect(fixture.paging.olderHistoryError.value).toBe('');
    }
  );

  it('does not append a late Watch delta already included in the recovered Segment', async () => {
    const fixture = cursorRecoveryFixture();
    const pending = fixture.paging.loadOlderConversationTurns();
    await fixture.recoveryStarted;
    fixture.finishRecovery(12);
    await pending;

    // A pending Watch can confirm shortly after HTTP with an older copy of the same Segment.
    const recovered = fixture.turns.value.at(-1)!;
    fixture.applySnapshot('session-1', {
      turns: [{ ...recovered, items: [] }],
      nextCursor: 'initial-cursor',
      snapshotSequence: 11
    });

    const reply = {
      itemId: 'reply',
      turnId: 'live-turn',
      segmentId: 'live-segment',
      segmentIndex: 2
    };
    expect(fixture.projection.mergeTextDelta('run-1', { ...reply, text: 'one' }, 12)).toBe(false);
    expect(fixture.projection.mergeTextDelta('run-1', { ...reply, text: ' two' }, 13)).toBe(true);
    fixture.projection.flushPendingTextDeltas();

    expect(fixture.turns.value.at(-1)?.items[0]?.payload).toMatchObject({ text: 'one two' });
    expect(fixture.nextCursor.value).toBe('more');
  });

  it.each(['overlap', 'disjoint'] as const)(
    'keeps the recovered newer window when an older initial snapshot arrives: %s',
    async (relationship) => {
      const fixture = cursorRecoveryFixture();
      const pending = fixture.paging.loadOlderConversationTurns();
      await fixture.recoveryStarted;
      fixture.finishRecovery(12);
      await pending;

      const current = fixture.turns.value;
      const shared = current.find(({ id }) => id === 'cached-earlier')!;
      const page = {
        turns: [relationship === 'overlap' ? shared : { ...shared, id: 'obsolete' }],
        nextCursor: 'obsolete-cursor',
        snapshotSequence: 11
      };

      expect(fixture.applySnapshot('session-1', page)).toBe(false);
      expect(fixture.projection.replaceRecent(page)).toBe(false);
      expect(fixture.turns.value).toBe(current);
      expect(fixture.nextCursor.value).toBe('more');

      fixture.rebaseConversation();
      expect(fixture.applySnapshot('session-1', { ...page, snapshotSequence: 1 })).toBe(true);
      expect(fixture.turns.value.at(-1)?.id).toBe(page.turns[0]?.id);
    }
  );

  it.each([false, true])(
    'preserves the viewport when recovery exhausts history without clearing another session: switch=%s',
    async (switchSession) => {
      const selectedSessionId = ref('session-1');
      const turns = ref([turn('already-loaded'), turn('current')]);
      const nextCursor = ref<string | null>('expired-cursor');
      const projection = conversationProjectionFixture(turns, nextCursor);
      const element = {
        scrollTop: 100,
        get scrollHeight() {
          return turns.value.length * 100 + (nextCursor.value === null ? 0 : 38);
        }
      };
      const restore = vi.fn();
      const captureAnchor = pagingAnchor(
        element,
        () =>
          turns.value.findIndex(({ id }) => id === 'current') * 100 +
          (nextCursor.value === null ? 0 : 38)
      );
      const capture = () => {
        const apply = captureAnchor();
        return () => {
          restore();
          apply();
        };
      };
      const request = vi.fn(async (path: string) => {
        if (path.includes('cursor=')) throw new ApiError('EVENT_CURSOR_INVALID', 'Cursor expired');
        return segmentPage([turn('current'), turn('latest')], null) as never;
      });
      const service = createWorkbenchConversationPagingService({
        workspaceTarget: ref({ nodeId: 'node-1', workspaceId: 'workspace-1' }),
        selectedSessionId,
        nextCursor,
        loadingOlder: ref(false),
        ...projection,
        recoverWindow: (page) => {
          const accepted = projection.recoverWindow(page);
          if (switchSession) {
            selectedSessionId.value = 'session-2';
            nextCursor.value = 'session-2-cursor';
          }
          return accepted;
        },
        capturePrependAnchor: capture,
        pageSize: 3,
        recentSegmentWindowSize: 15,
        replaceRecent: vi.fn(),
        request,
        sessionPathId: (value) => value,
        notice: vi.fn(),
        errorMessage: String
      });

      await service.loadOlderConversationTurns();

      expect(request).toHaveBeenCalledTimes(2);
      expect(nextCursor.value).toBe(switchSession ? 'session-2-cursor' : null);
      expect(element.scrollTop).toBe(switchSession ? 100 : 62);
      expect(restore).toHaveBeenCalledTimes(switchSession ? 0 : 1);
    }
  );

  it('Reports cursor-repair failure until a later explicit load retries successfully', async () => {
    const turns = { value: [turn('current')] };
    const nextCursor = { value: 'expired-cursor' as string | null };
    const notice = vi.fn();
    const requests: string[] = [];
    const service = createWorkbenchConversationPagingService({
      workspaceTarget: workspaceTargetRef({ value: 'node-1' }),
      selectedSessionId: ref('session-1'),
      nextCursor: nextCursor as never,
      loadingOlder: { value: false } as never,
      ...conversationProjectionFixture(turns, nextCursor),
      capturePrependAnchor: pagingAnchor(),
      pageSize: 10,
      recentSegmentWindowSize: 15,
      replaceRecent: vi.fn(),
      request: async (path) => {
        requests.push(path);
        if (requests.length <= 3) throw new Error('EVENT_CURSOR_INVALID');
        if (requests.length === 4)
          return segmentPage([turn('current'), turn('latest')], 'manual-recovered-cursor') as never;
        return segmentPage([turn('older')], null) as never;
      },
      sessionPathId: (value) => value,
      notice,
      errorMessage: String
    });

    await service.loadOlderConversationTurns();

    expect(requests).toHaveLength(2);
    expect(turns.value.map((candidate) => candidate.id)).toEqual(['current']);
    expect(nextCursor.value).toBe('expired-cursor');
    expect(service.olderHistoryError.value).toContain('EVENT_CURSOR_INVALID');
    expect(notice).not.toHaveBeenCalled();

    await service.loadOlderConversationTurns();

    expect(requests).toHaveLength(5);
    expect(turns.value.map((candidate) => candidate.id)).toEqual(['older', 'current', 'latest']);
    expect(nextCursor.value).toBeNull();
    expect(service.olderHistoryError.value).toBe('');
  });

  it('Clears older loading when a recent refresh invalidates its in-flight page', async () => {
    const workspaceTarget = ref({ nodeId: 'node-1', workspaceId: 'workspace-1' });
    const turns = ref<ConversationTurn[]>([turn('current')]);
    const nextCursor = ref<string | null>('older-cursor');
    const loadingOlder = ref(false);
    let resolveOlder!: (value: unknown) => void;
    let resolveRecent!: (value: unknown) => void;
    const olderPage = new Promise<unknown>((resolve) => {
      resolveOlder = resolve;
    });
    const recentPage = new Promise<unknown>((resolve) => {
      resolveRecent = resolve;
    });
    const service = createWorkbenchConversationPagingService({
      workspaceTarget,
      selectedSessionId: ref('session-1'),
      ...conversationProjectionFixture(turns, nextCursor),
      nextCursor,
      loadingOlder,
      capturePrependAnchor: pagingAnchor(),
      pageSize: 10,
      recentSegmentWindowSize: 30,
      replaceRecent: (page) => {
        turns.value = page.turns;
        nextCursor.value = page.nextCursor;
      },
      request: (path) => (path.includes('cursor=older-cursor') ? olderPage : recentPage) as never,
      sessionPathId: (value) => value,
      notice: vi.fn(),
      errorMessage: String
    });

    const loading = service.loadOlderConversationTurns();
    expect(loadingOlder.value).toBe(true);
    const refreshing = service.refreshRecentConversationTurns();
    resolveRecent(segmentPage([turn('latest')], 'fresh-cursor'));
    await refreshing;
    resolveOlder(segmentPage([turn('stale-older')], null));
    await loading;

    expect(turns.value.map((value) => value.id)).toEqual(['latest']);
    expect(nextCursor.value).toBe('fresh-cursor');
    expect(loadingOlder.value).toBe(false);
  });

  it('Discards a late recent refresh after the selected target changes A to B to A', async () => {
    const workspaceTarget = ref({ nodeId: 'node-1', workspaceId: 'workspace-1' });
    const turns = ref<ConversationTurn[]>([turn('current')]);
    const nextCursor = ref<string | null>('current-cursor');
    let resolveRecent!: (value: unknown) => void;
    const recentPage = new Promise<unknown>((resolve) => {
      resolveRecent = resolve;
    });
    const replaceRecent = vi.fn((page: ConversationTurnPage) => {
      turns.value = page.turns;
      nextCursor.value = page.nextCursor;
    });
    const service = createWorkbenchConversationPagingService({
      workspaceTarget,
      selectedSessionId: ref('session-1'),
      ...conversationProjectionFixture(turns, nextCursor),
      nextCursor,
      loadingOlder: ref(false),
      capturePrependAnchor: pagingAnchor(),
      pageSize: 10,
      recentSegmentWindowSize: 30,
      replaceRecent,
      request: () => recentPage as never,
      sessionPathId: (value) => value,
      notice: vi.fn(),
      errorMessage: String
    });

    const refreshing = service.refreshRecentConversationTurns();
    workspaceTarget.value = { nodeId: 'node-1', workspaceId: 'workspace-2' };
    workspaceTarget.value = { nodeId: 'node-1', workspaceId: 'workspace-1' };
    resolveRecent(segmentPage([turn('stale-refresh')], 'stale-cursor'));
    await refreshing;

    expect(replaceRecent).not.toHaveBeenCalled();
    expect(turns.value.map((value) => value.id)).toEqual(['current']);
    expect(nextCursor.value).toBe('current-cursor');
  });

  it.each(['new-cursor', null])(
    'uses the initial page cursor at the same Segment boundary and invalidates an older read: %s',
    async (cursor) => {
      const head = { ...turn('head'), turnId: 'head', segmentIndex: 0 };
      const { turns, nextCursor, projection } = createConversationProjectionState({
        limitHistory: limitConversationHistory,
        onRecentWindowOverflow: vi.fn()
      });
      projection.restoreWindow([head], 'old-cursor');
      const loadingOlder = ref(false);
      const oldPage = Promise.withResolvers<ReturnType<typeof segmentPage>>();
      const restoreAnchor = vi.fn();
      const save = vi.fn();
      const window = createWorkbenchConversationComposition({
        workspaceTarget: ref({ nodeId: 'node-1', workspaceId: 'workspace-1' }),
        selectedSessionId: ref('session-1'),
        turns,
        nextCursor,
        loadingOlder,
        projection,
        commitCached: save,
        capturePrependAnchor: () => restoreAnchor,
        pageSize: 3,
        recentSegmentWindowSize: 15,
        request: () => oldPage.promise as never,
        sessionPathId: (id) => id,
        notice: vi.fn(),
        errorMessage: String
      });

      const pending = window.paging.loadOlderConversationTurns();
      expect(loadingOlder.value).toBe(true);
      const previous = turns.value;
      expect(window.applySnapshot('session-1', { turns: [head], nextCursor: cursor })).toBe(false);
      expect(turns.value).toBe(previous);
      expect(nextCursor.value).toBe(cursor);
      expect(loadingOlder.value).toBe(false);
      expect(save).toHaveBeenLastCalledWith('session-1', { turns: previous, nextCursor: cursor });

      oldPage.resolve(segmentPage([turn('stale-older')], 'stale-next'));
      await pending;
      expect(turns.value).toBe(previous);
      expect(nextCursor.value).toBe(cursor);
      expect(restoreAnchor).not.toHaveBeenCalled();
    }
  );

  it('Invalidates old recovery when the authoritative window changes during cursor repair', async () => {
    const turns = { value: [turn('current')] };
    const nextCursor = { value: 'expired-cursor' as string | null };
    const notice = vi.fn();
    const requests: string[] = [];
    let resolveRecovery!: (value: unknown) => void;
    const service = createWorkbenchConversationPagingService({
      workspaceTarget: workspaceTargetRef({ value: 'node-1' }),
      selectedSessionId: ref('session-1'),
      nextCursor: nextCursor as never,
      loadingOlder: { value: false } as never,
      ...conversationProjectionFixture(turns, nextCursor),
      capturePrependAnchor: pagingAnchor(),
      pageSize: 10,
      recentSegmentWindowSize: 15,
      replaceRecent: vi.fn(),
      request: (path) => {
        requests.push(path);
        if (path.includes('cursor=')) return Promise.reject(new Error('EVENT_CURSOR_INVALID'));
        return new Promise((resolve) => {
          resolveRecovery = resolve;
        }) as never;
      },
      sessionPathId: (value) => value,
      notice,
      errorMessage: String
    });

    const pending = service.loadOlderConversationTurns();
    await Promise.resolve();
    await Promise.resolve();
    nextCursor.value = 'authoritative-cursor';
    resolveRecovery(segmentPage([turn('current')], 'stale-recovered-cursor'));
    await pending;

    expect(requests).toHaveLength(2);
    expect(nextCursor.value).toBe('authoritative-cursor');
    expect(turns.value.map((candidate) => candidate.id)).toEqual(['current']);
    expect(notice).not.toHaveBeenCalled();
  });

  it('Do not fold missing runId historical Segment errors into the same Turn', () => {
    const turns = reconcileOptimisticConversationTurns([
      turn('turn-1', {
        items: [
          { id: 'item-1', kind: 'assistant_message', status: 'COMPLETED', payload: { text: 'one' } }
        ]
      }),
      turn('turn-2', {
        items: [
          { id: 'item-2', kind: 'assistant_message', status: 'COMPLETED', payload: { text: 'two' } }
        ]
      })
    ]);

    expect(turns.map((item) => item.id)).toEqual(['turn-1', 'turn-2']);
  });

  it('Preserves distinct Node-owned Turns even when clientMessageId matches', () => {
    const turns = reconcileOptimisticConversationTurns([
      turn('official', {
        items: [
          {
            id: 'user',
            kind: 'user_message',
            status: 'COMPLETED',
            payload: { clientMessageId: 'message-1' }
          }
        ]
      }),
      turn('runtime', {
        runId: 'run-1',
        items: [
          {
            id: 'user',
            kind: 'user_message',
            status: 'COMPLETED',
            payload: { clientMessageId: 'message-1' }
          },
          {
            id: 'assistant',
            kind: 'assistant_message',
            status: 'IN_PROGRESS',
            payload: { text: 'Processing...' }
          }
        ]
      })
    ]);

    expect(turns.map((entry) => entry.id)).toEqual(['official', 'runtime']);
  });

  it('Keeps multiple Segments from the same Turn separate instead of collapsing them by shared runId', () => {
    const segments = reconcileOptimisticConversationTurns([
      turn('turn-1:segment:0', {
        turnId: 'turn-1',
        segmentIndex: 0,
        runId: 'run-1',
        items: [
          {
            id: 'user-1',
            kind: 'user_message',
            status: 'COMPLETED',
            payload: { clientMessageId: 'client-1', text: 'Start' }
          }
        ]
      }),
      turn('turn-1:segment:1', {
        turnId: 'turn-1',
        segmentIndex: 1,
        runId: 'run-1',
        items: []
      }),
      turn('turn-1:segment:2', {
        turnId: 'turn-1',
        segmentIndex: 2,
        runId: 'run-1',
        items: []
      })
    ]);

    expect(segments.map((segment) => segment.id)).toEqual([
      'turn-1:segment:0',
      'turn-1:segment:1',
      'turn-1:segment:2'
    ]);
  });

  it('Preserves Node-owned question identities without merging their request payloads', () => {
    const input = ['old', 'new'].map((id) =>
      turn(id, {
        items: [
          {
            id: `${id}-question`,
            kind: 'user_input_request',
            status: 'PENDING',
            payload: { requestId: 'shared-request' }
          }
        ]
      })
    );
    const retained = limitConversationHistory(input);
    expect(retained.map((entry) => entry.id)).toEqual(['old', 'new']);
    expect(retained.map((entry) => entry.items[0]?.id)).toEqual(['old-question', 'new-question']);
  });

  it('Evicts from the oldest Turn when the memory window is exceeded while retaining contiguous newer records', () => {
    const newest = turn('newest', {
      items: [
        {
          id: 'newest-message',
          kind: 'assistant_message',
          status: 'COMPLETED',
          payload: { text: 'New'.repeat(100) }
        }
      ]
    });
    const middle = turn('middle', {
      items: [
        {
          id: 'middle-message',
          kind: 'assistant_message',
          status: 'COMPLETED',
          payload: { text: 'Medium'.repeat(100) }
        }
      ]
    });
    const oldest = turn('oldest', {
      items: [
        {
          id: 'oldest-message',
          kind: 'assistant_message',
          status: 'COMPLETED',
          payload: { text: 'Old'.repeat(100) }
        }
      ]
    });
    const twoTurnBytes =
      new TextEncoder().encode(JSON.stringify(newest)).byteLength +
      new TextEncoder().encode(JSON.stringify(middle)).byteLength +
      3;

    expect(
      limitConversationHistory([oldest, middle, newest], twoTurnBytes).map((item) => item.id)
    ).toEqual(['middle', 'newest']);
  });

  it('keeps exact UTF-8 history budgets after immutable Item and Segment metadata replacements', () => {
    const older: ConversationTurn = {
      ...turn('older'),
      items: [
        {
          id: 'old-item',
          kind: 'assistant_message',
          status: 'COMPLETED',
          payload: { text: 'old'.repeat(40) }
        }
      ]
    };
    const latest: ConversationTurn = {
      ...turn('latest'),
      turnId: 'turn-1',
      segmentIndex: 2,
      startedAt: null,
      items: [
        {
          id: 'exec',
          kind: 'tool_call',
          status: 'IN_PROGRESS',
          payload: { output: { blocks: [{ channel: 'STDOUT', text: '😀中文\n"\\\ud800' }] } }
        },
        {
          id: 'assistant',
          kind: 'assistant_message',
          status: 'IN_PROGRESS',
          payload: { text: 'latest', extra: [null, undefined, '😀'] }
        }
      ]
    };
    const replacements: ConversationTurn[] = [
      latest,
      { ...latest, rewind: { before: null, after: 'native-😀' }, completedAt: 123 },
      {
        ...latest,
        items: [
          latest.items[0]!,
          { ...latest.items[1]!, status: 'COMPLETED', payload: { text: 'new\n"\\😀'.repeat(40) } }
        ]
      },
      { ...latest, items: [latest.items[1]!] },
      { ...latest, items: [] }
    ];

    for (const replacement of replacements) {
      const window = [older, replacement];
      const exactBytes = new TextEncoder().encode(JSON.stringify(window)).byteLength;
      const retained = limitConversationHistory(window, exactBytes);
      expect(retained).toHaveLength(2);
      expect(retained[0]).toBe(older);
      expect(retained[1]).toBe(replacement);
      expect(limitConversationHistory(window, exactBytes - 1)).toEqual([replacement]);
      expect(new TextEncoder().encode(JSON.stringify(retained)).byteLength).toBe(exactBytes);
    }
  });

  it('When a single newest Turn exceeds the limit, removes large payloads while preserving the local truncation notice', () => {
    const oversized = turn('newest', {
      items: [
        {
          id: 'assistant',
          kind: 'assistant_message',
          status: 'COMPLETED',
          payload: { text: 'Content'.repeat(10_000), metadata: 'additional data '.repeat(10_000) }
        }
      ]
    });

    const limited = limitConversationHistory([oversized], 2_048);
    const bytes = new TextEncoder().encode(JSON.stringify(limited)).byteLength;
    const payloads = limited[0]?.items.map((item) => item.payload) ?? [];

    expect(bytes).toBeLessThanOrEqual(2_048);
    expect(payloads).toEqual(
      expect.arrayContaining([expect.objectContaining({ truncated: true })])
    );
    expect(JSON.stringify(payloads)).not.toContain('additional data');
  });

  it.each([
    { tailCount: 2, noticeFits: true },
    { tailCount: 1, noticeFits: false }
  ])(
    'preserves the newest record with a history notice when it fits: $noticeFits',
    ({ tailCount, noticeFits }) => {
      const items = ['first', 'middle', 'last'].map((id) => ({
        id,
        kind: 'assistant_message',
        status: 'COMPLETED',
        payload: { text: `${id}: ${'早'.repeat(500)}` }
      }));
      const oversized = turn('newest', { items });
      const budget = new TextEncoder().encode(
        JSON.stringify([{ ...oversized, items: items.slice(-tailCount) }])
      ).byteLength;

      const limited = limitConversationHistory([oversized], budget);

      expect(limited[0]?.items).toEqual(
        noticeFits
          ? [
              expect.objectContaining({
                kind: 'warning',
                payload: { message: expect.stringContaining('this segment') }
              }),
              items[2]
            ]
          : [items[2]]
      );
      expect(new TextEncoder().encode(JSON.stringify(limited)).byteLength).toBeLessThanOrEqual(
        budget
      );
    }
  );

  it('Even within the total window limit, bounds a single message body to prevent terminal history from expanding the page again', () => {
    const limited = limitConversationHistory([
      turn('long-message', {
        items: [
          {
            id: 'assistant',
            kind: 'assistant_message',
            status: 'COMPLETED',
            payload: { text: `${'older '.repeat(80_000)}latest content` }
          }
        ]
      })
    ]);
    const payload = limited[0]?.items[0]?.payload as {
      text?: string;
      truncated?: boolean;
    };

    expect(payload.truncated).toBe(true);
    expect(payload.text?.length).toBeLessThanOrEqual(MAX_CONVERSATION_ITEM_TEXT_CHARACTERS);
    expect(payload.text).toMatch(/latest content$/u);
  });

  it('Bounds output fields appended by tools so a long Run cannot grow one tool item without limit', () => {
    const limited = limitConversationHistory([
      turn('long-tool-output', {
        items: [
          {
            id: 'tool',
            kind: 'tool_call',
            status: 'IN_PROGRESS',
            payload: {
              outputPreview: `${'older '.repeat(80_000)}latest preview`,
              outputSummary: `${'older '.repeat(80_000)}latest summary`
            }
          }
        ]
      })
    ]);
    const payload = limited[0]?.items[0]?.payload as {
      outputPreview?: string;
      outputSummary?: string;
      truncated?: boolean;
    };

    expect(payload.truncated).toBe(true);
    expect(payload.outputPreview?.length).toBeLessThanOrEqual(
      MAX_CONVERSATION_ITEM_TEXT_CHARACTERS
    );
    expect(payload.outputSummary?.length).toBeLessThanOrEqual(
      MAX_CONVERSATION_ITEM_TEXT_CHARACTERS
    );
    expect(payload.outputPreview).toMatch(/latest preview$/u);
    expect(payload.outputSummary).toMatch(/latest summary$/u);
  });

  it('keeps every record in a long Segment and reports a complete process before its start mounts', () => {
    const { turns, projection } = createConversationProjectionState({
      limitHistory: limitConversationHistory,
      onRecentWindowOverflow: vi.fn()
    });
    const items: ConversationItem[] = [
      { id: 'user', kind: 'user_message', status: 'COMPLETED', payload: { text: 'Task' } },
      ...Array.from({ length: 319 }, (_, index): ConversationItem => ({
        id: `tool-${index}`,
        kind: 'command_execution',
        status: 'COMPLETED',
        payload: { text: `Tool call ${index}` },
        processGroup: { id: 'long-process', ...(index === 0 ? { isStart: true } : {}) }
      }))
    ];
    projection.applySnapshot(
      { turns: [{ ...turn('long-run'), segmentIndex: 0, items }], nextCursor: null },
      'initial'
    );

    expect(turns.value[0]?.items).toEqual(items);
    const rendered = latestConversationItems(
      turns.value,
      initialConversationRenderItemCount(turns.value)
    );
    expect(rendered[0]?.items.some((item) => item.processGroup?.isStart)).toBe(false);
    const { blocks } = conversationWorkProcessProjection(turns.value, rendered);
    expect(blocks.find((block) => block.groupId === 'long-process')?.partial).toBe(false);
  });

  it('Reuses Turn-body normalization and byte estimation when limiting an unchanged long Run', () => {
    let serializations = 0;
    const payload = {
      outputSummary: 'result '.repeat(10_000),
      toJSON() {
        serializations += 1;
        return { outputSummary: this.outputSummary };
      }
    };
    const item = {
      id: 'tool',
      kind: 'tool_call',
      status: 'IN_PROGRESS',
      payload
    };
    const source = turn('active-run', { items: [item] });

    const first = limitConversationHistory([source]);
    const serializationsAfterFirstLimit = serializations;
    const second = limitConversationHistory(first);

    expect(second[0]).toBe(first[0]);
    expect(serializationsAfterFirstLimit).toBeGreaterThan(0);
    expect(serializations).toBe(serializationsAfterFirstLimit);
  });
});
