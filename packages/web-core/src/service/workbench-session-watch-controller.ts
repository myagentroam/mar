import { createUuid } from '../util/uuid.js';
import { isPublicErrorCode } from '@myagentroam/protocol';
import type { WorkspaceTarget } from '../model/workbench.js';
import { ApiError, errorCode } from '../util/api-error.js';
import { conversationPayload } from '../util/conversation-history.js';
import { shallowRef, type Ref } from 'vue';
import type { ConversationSegmentPage, ConversationTurnPage, Session } from '../model/workbench.js';
import { sessionActivity } from '../util/session-presentation.js';
import {
  parseConversationSegmentPage,
  segmentPageAsTurnPage
} from '../util/conversation-segments.js';
import { createSessionWatchService } from './session-watch-service.js';
import type { WorkbenchLiveEvent } from './workbench-live-service.js';
import type { WorkspaceQueueSnapshotSource } from './workspace-queue-projection-service.js';
import type {
  ConversationSnapshotMode,
  ConversationSnapshotResult
} from './conversation-projection-service.js';

/** Owns one pane's Session Watch and its same-resource handoff until the replacement initial. */
export function createWorkbenchSessionWatchController(options: {
  readonly workspaceTarget: Readonly<Ref<WorkspaceTarget | undefined>>;
  readonly selectedSessionId: Ref<string | undefined>;
  readonly followConversation: Ref<boolean>;
  readonly heartbeatMs: number;
  readonly enabled?: () => boolean;
  readonly position?: 'secondary';
  readonly workbenchConnectionId?: () => string | undefined;
  readonly requestTimeoutMs: number;
  readonly confirmationTimeoutMs: number;
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly sessionPathId: (sessionId: string) => string;
  readonly applyRunsSnapshot?: (runs: readonly unknown[]) => void;
  readonly applySnapshot: (
    sessionId: string,
    page: ConversationTurnPage,
    mode?: ConversationSnapshotMode
  ) => ConversationSnapshotResult;
  readonly rebaseConversation?: () => void;
  readonly applyEvent?: (event: WorkbenchLiveEvent, source?: WorkspaceQueueSnapshotSource) => void;
  readonly scrollAfterLayout: () => Promise<void>;
  readonly refreshSnapshot: () => void;
  readonly openSession: (sessionId: string) => Promise<void>;
}) {
  const connectionId = () =>
    options.workbenchConnectionId === undefined
      ? 'local-test-connection'
      : options.workbenchConnectionId();
  const enabled = () =>
    options.position === 'secondary' ? options.enabled?.() === true : options.enabled?.() !== false;
  let watchId: string | undefined;
  let watchedSessionId: string | undefined;
  let watchedNodeId: string | undefined;
  let watchedWorkspaceId: string | undefined;
  let watchedConnectionId: string | undefined;
  const paused = shallowRef(false);
  let nodeGeneration: string | undefined;
  let previousWatch: { readonly id: string; readonly generation: string } | undefined;
  let initialBaseline:
    (WorkspaceTarget & { readonly sessionId: string; readonly generation: string }) | undefined;
  const appliedInitialSnapshot = shallowRef<{
    readonly watchId: string;
    readonly nodeId: string;
    readonly workspaceId: string;
    readonly sessionId: string;
    readonly connectionId: string;
  }>();
  let failureRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let failureRetries = 0;
  let pendingInitial:
    | {
        readonly sessionId: string;
        readonly watchId: string;
        readonly resolve: () => void;
        readonly reject: (error: Error) => void;
        readonly removeAbortListener: () => void;
        readonly events: Array<{
          readonly event: WorkbenchLiveEvent;
          readonly generation: string;
          readonly predecessor: boolean;
        }>;
      }
    | undefined;

  function cancelPendingInitial(
    error: Error = new ApiError('WATCH_CANCELLED', 'The watch was stopped or replaced.')
  ): void {
    const pending = pendingInitial;
    if (pending === undefined) return;
    pendingInitial = undefined;
    previousWatch = undefined;
    pending.removeAbortListener();
    pending.reject(error);
  }

  function waitForInitialSnapshot(
    sessionId: string,
    currentWatchId: string,
    signal?: AbortSignal
  ): Promise<void> {
    cancelPendingInitial();
    return new Promise((resolve, reject) => {
      const abort = () => {
        if (pendingInitial?.watchId !== currentWatchId) return;
        cancelPendingInitial(
          signal?.reason instanceof Error
            ? signal.reason
            : new ApiError('WATCH_CANCELLED', 'The watch was stopped or replaced.')
        );
      };
      signal?.addEventListener('abort', abort, { once: true });
      pendingInitial = {
        sessionId,
        watchId: currentWatchId,
        resolve,
        reject,
        removeAbortListener: () => signal?.removeEventListener('abort', abort),
        events: []
      };
      if (signal?.aborted === true) abort();
    });
  }
  function eligible(sessionId: string): boolean {
    return enabled() && options.selectedSessionId.value === sessionId && canWatchId(sessionId);
  }

  function canWatch(session: Pick<Session, 'id'>): boolean {
    return canWatchId(session.id);
  }

  function canWatchId(sessionId: string): boolean {
    return (
      !sessionId.startsWith('draft:') &&
      (typeof document === 'undefined' || document.visibilityState === 'visible')
    );
  }

  async function requestWatch(
    sessionId: string,
    signal?: AbortSignal,
    mode: 'initial' | 'renew' = 'renew'
  ): Promise<void> {
    if (!enabled()) return;
    const nodeId = options.workspaceTarget.value?.nodeId;
    const workspaceId = options.workspaceTarget.value?.workspaceId;
    const currentConnectionId = connectionId();
    if (
      nodeId === undefined ||
      workspaceId === undefined ||
      currentConnectionId === undefined ||
      options.selectedSessionId.value !== sessionId
    )
      return;
    if (mode === 'initial') {
      appliedInitialSnapshot.value = undefined;
      watchId = createUuid().replace(/-/g, '');
      nodeGeneration = undefined;
      watchedSessionId = sessionId;
      watchedNodeId = nodeId;
      watchedWorkspaceId = workspaceId;
    } else watchId ??= createUuid().replace(/-/g, '');
    const currentWatchId = watchId;
    const initialSnapshot =
      mode === 'initial' ? waitForInitialSnapshot(sessionId, currentWatchId, signal) : undefined;
    void initialSnapshot?.catch(() => undefined);
    let acknowledged = false;
    let accepted: { readonly nodeGeneration?: string } | undefined;
    try {
      accepted = await options.request<{ readonly nodeGeneration?: string } | undefined>(
        `/api/agent-sessions/${options.sessionPathId(sessionId)}/watch`,
        {
          method: 'POST',
          body: JSON.stringify({
            nodeId,
            workspaceId,
            workbenchConnectionId: currentConnectionId,
            watchId: currentWatchId,
            mode,
            ...(options.position === undefined ? {} : { position: options.position }),
            unit: 'SEGMENT'
          }),
          ...(signal === undefined ? {} : { signal })
        }
      );
      acknowledged = true;
      if (
        options.workspaceTarget.value?.nodeId !== nodeId ||
        options.workspaceTarget.value?.workspaceId !== workspaceId ||
        options.selectedSessionId.value !== sessionId ||
        connectionId() !== currentConnectionId ||
        watchId !== currentWatchId
      ) {
        if (pendingInitial?.watchId === currentWatchId) cancelPendingInitial();
        await initialSnapshot?.catch(() => undefined);
        return undefined;
      }
      if (typeof accepted?.nodeGeneration === 'string' && watchedSessionId === sessionId)
        nodeGeneration = accepted.nodeGeneration;
      await initialSnapshot;
    } catch (error) {
      if (pendingInitial?.watchId === currentWatchId) cancelPendingInitial();
      await initialSnapshot?.catch(() => undefined);
      if (acknowledged && errorCode(error) === 'WATCH_REQUEST_TIMEOUT')
        throw new ApiError(
          'SESSION_WATCH_SNAPSHOT_TIMEOUT',
          'The initial session snapshot did not arrive before the watch deadline.'
        );
      throw error;
    }
  }

  const lifecycle = createSessionWatchService({
    heartbeatMs: options.heartbeatMs,
    requestTimeoutMs: options.requestTimeoutMs,
    confirmationTimeoutMs: options.confirmationTimeoutMs,
    maxFailures: 3,
    eligible,
    renew: (sessionId, signal, mode) => requestWatch(sessionId, signal, mode),
    onExpired: () => {
      // Release the failed lease before the pane reopens, even on the same connection.
      // Otherwise its loader can reuse the renewal instead of requesting an initial snapshot.
      stop();
      options.refreshSnapshot();
    }
  });

  function begin(
    sessionId: string,
    input: { readonly skipImmediateRenew?: boolean; readonly preserveFailures?: boolean } = {}
  ): Promise<void> | undefined {
    if (!enabled()) return undefined;
    const currentConnectionId = connectionId();
    if (currentConnectionId === undefined) return undefined;
    // Resuming the same logical connection does not replay missed Conversation frames.
    if (
      paused.value ||
      (watchedSessionId === sessionId && watchedConnectionId !== currentConnectionId)
    )
      return restart(sessionId, input.preserveFailures !== true);
    // Lifecycle.start returns the existing in-flight promise for the same target.
    // All callers must await snapshot confirmation, not just the first caller.
    if (watchedSessionId !== sessionId) {
      watchId = createUuid().replace(/-/g, '');
      nodeGeneration = undefined;
      if (input.preserveFailures !== true) failureRetries = 0;
      watchedSessionId = sessionId;
      watchedNodeId = options.workspaceTarget.value?.nodeId;
      watchedWorkspaceId = options.workspaceTarget.value?.workspaceId;
      watchedConnectionId = currentConnectionId;
    }
    const operation = lifecycle.start(sessionId, input.skipImmediateRenew === true);
    const currentWatchId = watchId;
    const completion = operation?.then(() => {
      // Background lease cancellation is silent, but initial callers must not mistake it for success.
      if (paused.value || watchId !== currentWatchId || connectionId() !== currentConnectionId)
        throw new ApiError('WATCH_CANCELLED', 'The watch was stopped or replaced.');
    });
    void completion?.catch(() => undefined);
    return completion;
  }

  function stop(): void {
    paused.value = false;
    previousWatch = undefined;
    appliedInitialSnapshot.value = undefined;
    cancelPendingInitial();
    const sessionId = watchedSessionId;
    const currentWatchId = watchId;
    const nodeId = watchedNodeId;
    const workspaceId = watchedWorkspaceId;
    const currentConnectionId = watchedConnectionId;
    watchedSessionId = undefined;
    watchedNodeId = undefined;
    watchedWorkspaceId = undefined;
    watchedConnectionId = undefined;
    watchId = undefined;
    nodeGeneration = undefined;
    failureRetries = 0;
    if (failureRetryTimer !== undefined) clearTimeout(failureRetryTimer);
    failureRetryTimer = undefined;
    lifecycle.stop();
    if (
      sessionId === undefined ||
      currentWatchId === undefined ||
      nodeId === undefined ||
      workspaceId === undefined ||
      currentConnectionId === undefined
    )
      return;
    void options
      .request(`/api/agent-sessions/${options.sessionPathId(sessionId)}/watch`, {
        method: 'DELETE',
        body: JSON.stringify({
          nodeId,
          workspaceId,
          workbenchConnectionId: currentConnectionId,
          watchId: currentWatchId,
          ...(options.position === undefined ? {} : { position: options.position })
        })
      })
      .catch(() => undefined);
  }

  function restart(sessionId: string, resetFailures = true): Promise<void> | undefined {
    const target = options.workspaceTarget.value;
    const predecessor =
      watchId !== undefined &&
      appliedInitialSnapshot.value?.watchId === watchId &&
      nodeGeneration !== undefined &&
      watchedConnectionId === connectionId() &&
      watchedNodeId === target?.nodeId &&
      watchedWorkspaceId === target?.workspaceId &&
      watchedSessionId === sessionId
        ? { id: watchId, generation: nodeGeneration }
        : undefined;
    appliedInitialSnapshot.value = undefined;
    if (failureRetryTimer !== undefined) clearTimeout(failureRetryTimer);
    failureRetryTimer = undefined;
    cancelPendingInitial();
    previousWatch = predecessor;
    lifecycle.stop();
    watchedSessionId = undefined;
    watchedNodeId = undefined;
    watchedWorkspaceId = undefined;
    watchedConnectionId = undefined;
    watchId = undefined;
    nodeGeneration = undefined;
    paused.value = false;
    if (resetFailures) failureRetries = 0;
    return begin(sessionId, { preserveFailures: !resetFailures });
  }

  function initialize(sessionId: string): Promise<void> {
    return restart(sessionId) ?? Promise.resolve();
  }

  function pause(): void {
    paused.value = true;
    if (failureRetryTimer !== undefined) clearTimeout(failureRetryTimer);
    failureRetryTimer = undefined;
    // Cancel old HTTP/snapshot waits without discarding the accepted baseline or handoff identity.
    lifecycle.stop();
  }

  function acceptsCurrentWatchFrames(): boolean {
    // The identifier can outlive a failed initial request. Its late frames must not
    // be applied as incremental updates to a window the lease never confirmed.
    return (
      !paused.value &&
      watchId !== undefined &&
      (pendingInitial?.watchId === watchId || appliedInitialSnapshot.value?.watchId === watchId)
    );
  }

  // Runtime observations cover the whole Run, even when the history page omits a Segment.
  // Replay its content without rolling the snapshot's response clock back.
  let performanceSnapshotSequence: number | undefined;
  function applyRealtime(event: WorkbenchLiveEvent): void {
    if (
      event.category === 'conversation' &&
      performanceSnapshotSequence !== undefined &&
      event.sequence <= performanceSnapshotSequence
    ) {
      const payload = conversationPayload(event.payload);
      if (payload?.performance !== undefined) return;
      if (payload?.visibleResponse !== undefined) {
        const { visibleResponse: _covered, ...content } = payload;
        options.applyEvent?.({ ...event, payload: content });
        return;
      }
    }
    options.applyEvent?.(event);
  }

  function handleEvent(value: unknown): boolean {
    if (typeof value !== 'object' || value === null) return false;
    const event = value as Record<string, unknown>;
    const target = options.workspaceTarget.value;
    // Old realtime can be in flight, but only the new lease may confirm the initial snapshot.
    const previous =
      event.type === 'watch.session.event' &&
      pendingInitial !== undefined &&
      previousWatch !== undefined &&
      event.watchId === previousWatch.id &&
      event.nodeGeneration === previousWatch.generation;
    if (
      (event.type !== 'watch.session.snapshot' && event.type !== 'watch.session.event') ||
      event.workbenchConnectionId !== connectionId() ||
      event.workbenchConnectionId !== watchedConnectionId ||
      event.nodeId !== target?.nodeId ||
      event.nodeId !== watchedNodeId ||
      event.workspaceId !== target?.workspaceId ||
      event.workspaceId !== watchedWorkspaceId ||
      event.sessionId !== options.selectedSessionId.value ||
      event.sessionId !== watchedSessionId ||
      !acceptsCurrentWatchFrames() ||
      (event.watchId !== watchId && !previous) ||
      typeof event.nodeGeneration !== 'string' ||
      (nodeGeneration !== undefined && event.nodeGeneration !== nodeGeneration)
    )
      return false;
    const sessionId = watchedSessionId;
    if (sessionId === undefined) return false;
    if (event.type === 'watch.session.event') {
      if (!previous) nodeGeneration ??= event.nodeGeneration;
      failureRetries = 0;
      const realtime = event.event as Record<string, unknown> | undefined;
      if (
        realtime !== undefined &&
        typeof realtime.sequence === 'number' &&
        ['node', 'session', 'conversation', 'run', 'queue', 'workspace'].includes(
          String(realtime.category)
        ) &&
        'payload' in realtime
      ) {
        const projected = {
          nodeId: event.nodeId as string,
          sequence: realtime.sequence,
          category: realtime.category as WorkbenchLiveEvent['category'],
          payload: realtime.payload
        };
        if (pendingInitial?.sessionId === sessionId && pendingInitial.watchId === watchId)
          pendingInitial.events.push({
            event: projected,
            generation: event.nodeGeneration,
            predecessor: previous
          });
        else applyRealtime(projected);
      }
      return true;
    }
    if (event.payload === undefined) return false;
    const initial =
      pendingInitial?.sessionId === sessionId && pendingInitial.watchId === watchId
        ? pendingInitial
        : undefined;
    const snapshot = event.payload as Record<string, unknown>;
    const runtimeSnapshot =
      snapshot.kind === 'session-watch-snapshot' &&
      typeof snapshot.sequence === 'number' &&
      typeof snapshot.session === 'object' &&
      snapshot.session !== null &&
      Array.isArray(snapshot.runs)
        ? snapshot
        : undefined;
    const payload = (runtimeSnapshot?.conversation ?? event.payload) as
      ConversationTurnPage | ConversationSegmentPage;
    const page = parseConversationSegmentPage(payload) ?? segmentPageAsTurnPage(payload);
    nodeGeneration ??= event.nodeGeneration;
    failureRetries = 0;
    if (initial || runtimeSnapshot)
      performanceSnapshotSequence = runtimeSnapshot?.sequence as number | undefined;
    if (runtimeSnapshot !== undefined) {
      options.applyEvent?.({
        nodeId: event.nodeId as string,
        sequence: runtimeSnapshot.sequence as number,
        category: 'session',
        payload: { session: runtimeSnapshot.session }
      });
      const snapshotRuns = runtimeSnapshot.runs as unknown[];
      if (options.applyRunsSnapshot !== undefined) options.applyRunsSnapshot(snapshotRuns);
      else
        for (const run of snapshotRuns)
          options.applyEvent?.({
            nodeId: event.nodeId as string,
            sequence: runtimeSnapshot.sequence as number,
            category: 'run',
            payload: { run }
          });
      if (typeof runtimeSnapshot.queue === 'object' && runtimeSnapshot.queue !== null)
        options.applyEvent?.(
          {
            nodeId: event.nodeId as string,
            sequence: runtimeSnapshot.sequence as number,
            category: 'queue',
            payload: { sessionId, queue: runtimeSnapshot.queue }
          },
          'initial'
        );
      if ('context' in runtimeSnapshot)
        options.applyEvent?.({
          nodeId: event.nodeId as string,
          sequence: runtimeSnapshot.sequence as number,
          category: 'session',
          payload: { sessionId, context: runtimeSnapshot.context }
        });
      if (runtimeSnapshot.performance !== undefined)
        options.applyEvent?.({
          nodeId: event.nodeId as string,
          sequence: runtimeSnapshot.sequence as number,
          category: 'conversation',
          payload: { sessionId, performance: runtimeSnapshot.performance }
        });
    }
    if (initial !== undefined) {
      const pending = initial;
      pendingInitial = undefined;
      previousWatch = undefined;
      pending.removeAbortListener();
      const baseline = {
        nodeId: event.nodeId as string,
        workspaceId: event.workspaceId as string,
        sessionId,
        generation: event.nodeGeneration
      };
      const generationChanged =
        initialBaseline?.nodeId === baseline.nodeId &&
        initialBaseline.workspaceId === baseline.workspaceId &&
        initialBaseline.sessionId === sessionId &&
        initialBaseline.generation !== baseline.generation;
      // Workspace can still match persisted Segment IDs after a restart, but must never keep
      // old realtime watermarks. Consumers without reconciliation still replace the window.
      const reset =
        event.historyReset === true ||
        (generationChanged && options.rebaseConversation === undefined);
      if (generationChanged && !reset) options.rebaseConversation?.();
      initialBaseline = baseline;
      const { accepted } = options.applySnapshot(sessionId, page, reset ? 'reset' : 'initial');
      appliedInitialSnapshot.value = {
        watchId: pending.watchId,
        nodeId: baseline.nodeId,
        workspaceId: baseline.workspaceId,
        sessionId,
        connectionId: event.workbenchConnectionId as string
      };
      const snapshotSequence =
        typeof runtimeSnapshot?.sequence === 'number'
          ? runtimeSnapshot.sequence
          : page.snapshotSequence;
      const snapshotIds = new Set(page.turns.map((turn) => turn.id));
      // The retiring and new leases can overlap. Prefer the new lease's projection and
      // apply each Node event once in sequence order after installing the authoritative page.
      const replay = new Map<number, WorkbenchLiveEvent>();
      for (const { event: realtime, generation, predecessor } of pending.events) {
        if (generation !== event.nodeGeneration) continue;
        if (!predecessor || !replay.has(realtime.sequence)) replay.set(realtime.sequence, realtime);
      }
      for (const realtime of [...replay.values()].sort((a, b) => a.sequence - b.sequence)) {
        const coveredSequence =
          realtime.category === 'conversation'
            ? (page.snapshotSequence ?? snapshotSequence)
            : snapshotSequence;
        if (
          coveredSequence !== undefined &&
          realtime.sequence <= coveredSequence &&
          (realtime.category !== 'conversation' || accepted)
        ) {
          if (event.historyReset === true || realtime.category !== 'conversation') continue;
          const payload = conversationPayload(realtime.payload);
          const content = conversationPayload(payload?.item ?? payload?.delta);
          if (typeof content?.segmentId === 'string') {
            if (!snapshotIds.has(content.segmentId)) applyRealtime(realtime);
            continue;
          }
          // A bounded initial covers only its own Segments. Reapply the rest as targeted
          // updates so a retired frame cannot insert unread history or change the cursor.
          if (!Array.isArray(payload?.segments)) continue;
          const uncovered = payload.segments.filter(
            (segment) => typeof segment?.id === 'string' && !snapshotIds.has(segment.id)
          );
          if (uncovered.length > 0)
            options.applyEvent?.({ ...realtime, payload: { sessionId, segments: uncovered } });
          continue;
        }
        applyRealtime(realtime);
      }
      pending.resolve();
      return true;
    }
    void Promise.resolve(
      options.applySnapshot(sessionId, page, event.historyReset === true ? 'reset' : 'refresh')
    ).then(({ changed }) => {
      if (changed && options.followConversation.value) return options.scrollAfterLayout();
    });
    return true;
  }

  function handleFailure(event: Record<string, unknown>): boolean {
    if (
      event.type !== 'watch.failed' ||
      event.watchType !== 'session' ||
      !acceptsCurrentWatchFrames() ||
      event.watchId !== watchId ||
      event.workbenchConnectionId !== connectionId() ||
      event.sessionId !== watchedSessionId ||
      event.nodeId !== options.workspaceTarget.value?.nodeId ||
      event.workspaceId !== watchedWorkspaceId ||
      typeof event.nodeGeneration !== 'string' ||
      (nodeGeneration !== undefined && event.nodeGeneration !== nodeGeneration)
    )
      return false;
    nodeGeneration ??= event.nodeGeneration;
    const sessionId = watchedSessionId;
    if (sessionId === undefined) return true;
    if (pendingInitial?.sessionId === sessionId && pendingInitial.watchId === watchId) {
      cancelPendingInitial(
        new ApiError(
          isPublicErrorCode(event.code) ? event.code : 'SESSION_HISTORY_INITIAL_FAILED',
          typeof event.message === 'string' &&
            event.message.length > 0 &&
            event.message.length <= 1000
            ? event.message
            : 'Unable to load the initial session snapshot.'
        )
      );
      lifecycle.pause();
      return true;
    }
    if (failureRetries >= 3) {
      stop();
      options.refreshSnapshot();
      return true;
    }
    failureRetries += 1;
    lifecycle.pause();
    failureRetryTimer = setTimeout(
      () => {
        failureRetryTimer = undefined;
        if (options.selectedSessionId.value === sessionId) restart(sessionId, false);
      },
      Math.min(options.heartbeatMs, 1_000 * 2 ** (failureRetries - 1))
    );
    return true;
  }

  function handleVisibility(): void {
    if (document.visibilityState !== 'visible') stop();
  }

  function reconcileWorkspaceSnapshot(
    previous: Session | undefined,
    current: Session | undefined
  ): void {
    if (
      previous !== undefined &&
      current !== undefined &&
      previous.id === options.selectedSessionId.value &&
      sessionActivity(previous) === 'RUNNING' &&
      current.id === previous.id &&
      canWatch(current)
    )
      begin(current.id);
  }

  return {
    hasInitialSessionSnapshot: (sessionId: string): boolean =>
      !paused.value &&
      appliedInitialSnapshot.value !== undefined &&
      appliedInitialSnapshot.value.watchId === watchId &&
      appliedInitialSnapshot.value.nodeId === options.workspaceTarget.value?.nodeId &&
      appliedInitialSnapshot.value.workspaceId === options.workspaceTarget.value?.workspaceId &&
      appliedInitialSnapshot.value.sessionId === sessionId &&
      options.selectedSessionId.value === sessionId &&
      appliedInitialSnapshot.value.connectionId === connectionId(),
    canWatchSessionHistory: (session: Pick<Session, 'id'>) => enabled() && canWatch(session),
    initializeSelectedSessionWatch: initialize,
    beginSelectedSessionWatch: begin,
    restartSelectedSessionWatch: restart,
    pauseSelectedSessionWatch: pause,
    stopSelectedSessionWatch: stop,
    reconcileWorkspaceSnapshot,
    handleEvent(value: unknown): boolean {
      if (typeof value !== 'object' || value === null) return false;
      return handleFailure(value as Record<string, unknown>) || handleEvent(value);
    },
    handleSessionWatchVisibility: handleVisibility
  };
}
