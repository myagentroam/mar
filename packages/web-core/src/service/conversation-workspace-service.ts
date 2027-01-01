import { currentLocale } from './locale-preference-service.js';
import { miniAppPalette } from './mini-apps/mini-app-theme.js';
import { htmlSiteUrl } from './html-preview-site.js';
import { receiveRunPerformance } from './workbench-performance-service.js';
import { composerSecretClient, type SecretTarget } from './composer-secret-service.js';
import { createUuid } from '../util/uuid.js';
import { createConversationDraftService } from './conversation-draft-service.js';
import {
  createConversationDirectoryService,
  mergeConversationSummary,
  mergeDirectoryMetadata,
  targetKey
} from './conversation-directory-service.js';
import {
  type RunPerformance,
  type MarAgentReasoningEffort,
  conversationQueueSchema,
  type ConversationQueueCommand,
  conversationFileProjectionSchema,
  conversationDeleteResultSchema,
  conversationSchema,
  conversationHistoryPageSchema,
  conversationSnapshotSchema,
  conversationSummarySchema,
  conversationTemplateSwitchResultSchema,
  type ConversationFileProjection,
  type ConversationFilesInput,
  type Conversation,
  type ConversationSnapshot,
  type ConversationSummary
} from '@myagentroam/protocol';
import { computed, nextTick, ref } from 'vue';
import type {
  ComposerDeliveryIntent,
  ConversationItem as WorkbenchConversationItem,
  ConversationTurn as WorkbenchConversationTurn
} from '../model/workbench.js';
import type { ConversationView } from '../model/conversation-view.js';
import { limitConversationHistory } from '../util/conversation-history.js';
import { isTerminalRunStatus, runStatusRank } from '../util/run-state.js';
import { errorCode } from '../util/api-error.js';
import { listAvailableConversationTemplates } from './conversation-template-client.js';
import { createConversationProjectionState } from './conversation-projection-service.js';
import { matchesFileRevision } from './conversation-file-tree-service.js';
import { createConversationFileService } from './conversation-file-service.js';
import { createConversationWatchService } from './conversation-watch-service.js';
import { createWorkbenchSubmissionService } from './workbench-submission-service.js';

export type ConversationRequest = <T>(path: string, init?: RequestInit) => Promise<T>;

interface ConversationWorkspaceServiceOptions {
  readonly composerSendHistory?: Pick<
    ReturnType<typeof import('./composer-send-history-service.js').createComposerSendHistory>,
    'captureConversationSubmission' | 'createNavigation'
  >;
  readonly request: ConversationRequest;
  readonly sendUploadBody: Parameters<typeof createConversationFileService>[0]['sendUploadBody'];
  readonly downloads: Parameters<typeof createConversationFileService>[0]['downloads'];
  readonly workbenchConnectionId: () => string | undefined;
  readonly heartbeatMs: number;
  readonly requestTimeoutMs: number;
  readonly confirmationTimeoutMs: number;
  readonly pageSize?: number;
  readonly onRemoved?: (node: string, id: string) => void;
  readonly onWatchExpired?: () => void;
}

/** Owns selection and Watch metadata. Adapts wire frames; the shared projection owns Turn identity, ordering and text. */
export function createConversationWorkspaceService(options: ConversationWorkspaceServiceOptions) {
  // Carry the first send into the mounted conversation, without a user-wide preference.
  const effortOverride = ref<{
    conversationId: string;
    modelId: string;
    templateId: string;
    effort: MarAgentReasoningEffort;
  }>();
  const selectedNodeId = ref<string>();
  const selectedConversationId = ref<string>();
  const historyPruned = ref(false);
  // Only the selected Watch owns live metrics; parked windows never retain them.
  const performance = ref<RunPerformance>();
  const snapshotMetadata = ref<Omit<ConversationSnapshot, 'turns'>>();
  const loadingOlderHistory = ref(false);
  const olderHistoryError = ref<unknown>();
  const {
    turns: projectedTurns,
    nextCursor: projectionNextCursor,
    projection: conversationProjection
  } = createConversationProjectionState({
    onRecentWindowOverflow: () => {
      historyWindowRevision += 1;
      olderHistoryError.value = undefined;
      loadingOlderHistory.value = false;
      historyExpanded = false;
      recentHistoryRefresh = undefined;
      void refreshRecentHistoryWindow();
    },
    limitHistory: limitConversationHistory
  });
  const directory = createConversationDirectoryService({
    request: options.request,
    pageSize: options.pageSize ?? 20,
    onRemoved: (nodeId, conversationId) => {
      const key = targetKey(nodeId, conversationId);
      if (sameSelectedContext({ nodeId, conversationId })) clearSelectedConversation(false);
      windows.delete(key);
      composerDraft.remove(nodeId, conversationId);
      options.onRemoved?.(nodeId, conversationId);
    }
  });
  const {
    ranges,
    projects,
    projectsCursor,
    projectsLoaded,
    projectsStale,
    loadingProjects,
    loadingMoreProjects,
    projectsError,
    projectRevision,
    rangeRevision,
    isProjectDeleted,
    findProject,
    directoryItems,
    getRange,
    findConversation,
    loadLatestConversation,
    loadProjects,
    loadMoreProjects,
    loadDirectoryPage,
    loadMoreDirectory,
    createProject,
    movePin,
    updateProject,
    deleteProject,
    locateConversation,
    applyDirectoryMessage,
    conversationRunning,
    conversationHasActiveRun,
    upsertConversation,
    clearActivity
  } = directory;

  // Directory metadata can change before the first Watch or without a push to this tab.
  const snapshot = computed<ConversationView | undefined>(() => {
    const current = snapshotMetadata.value;
    if (!current) return undefined;
    const { nodeId, id } = current.conversation;
    const item = findConversation(nodeId, id);
    const conversation = item
      ? { ...mergeDirectoryMetadata(item, current.conversation), activity: item.activity }
      : current.conversation;
    return { ...current, conversation, turns: projectedTurns.value };
  });

  const watch = createConversationWatchService({
    request: options.request,
    workbenchConnectionId: options.workbenchConnectionId,
    selectedNodeId,
    selectedConversationId,
    heartbeatMs: options.heartbeatMs,
    requestTimeoutMs: options.requestTimeoutMs,
    confirmationTimeoutMs: options.confirmationTimeoutMs,
    ...(options.onWatchExpired === undefined ? {} : { onWatchExpired: options.onWatchExpired }),
    installSnapshot,
    applyConversationPayload
  });
  const {
    watchReady,
    watchFailureCode,
    watchFailure,
    watchLoading,
    selectedWatchId,
    beginSelectedConversationWatch,
    restartSelectedConversationWatch,
    pauseSelectedConversationWatch,
    stopSelectedConversationWatch,
    handleVisibility,
    handleWatchEvent
  } = watch;

  const composerDraft = createConversationDraftService();
  const messageSubmission = createWorkbenchSubmissionService();
  const templateChanges = ref(new Set<string>());
  const templateChanging = computed(() => {
    const target = selectedTarget();
    return target !== undefined && templateChanges.value.has(target);
  });
  // Run envelopes may precede their first Turn. Order them separately so a delayed
  // snapshot can still supply the previous answer without clearing a newer Run.
  let runSequence = 0;
  let historyRevision = 0;
  let historyExpanded = false;
  let historyWindowRevision = 0;
  let recentHistoryRefresh: Promise<void> | undefined;

  function responseInvalid(): Error {
    return new Error('CONVERSATION_RESPONSE_INVALID');
  }

  function selectedTarget(): string | undefined {
    const nodeId = selectedNodeId.value;
    const conversationId = selectedConversationId.value;
    return nodeId === undefined || conversationId === undefined
      ? undefined
      : targetKey(nodeId, conversationId);
  }

  // Only inactive projections live here. Never retain a Watch, editor or write capability.
  const windows = new Map<
    string,
    { view: ConversationView; expanded: boolean; sequence: number }
  >();
  function parkWindow() {
    const key = selectedTarget();
    if (
      !key ||
      !snapshotMetadata.value ||
      [
        'CONVERSATION_NOT_AUTHORIZED',
        'CONVERSATION_NOT_FOUND',
        'CONVERSATION_TEMPLATE_NOT_AUTHORIZED'
      ].includes(watchFailureCode.value ?? '')
    )
      return;
    conversationProjection.flushPendingTextDeltas();
    windows.set(key, {
      view: {
        ...snapshotMetadata.value,
        turns: projectedTurns.value,
        historyNextCursor: projectionNextCursor.value
      },
      expanded: historyExpanded,
      sequence: runSequence
    });
  }
  function selectConversation(
    nodeId: string,
    conversationId: string,
    initialSnapshot?: ConversationSnapshot
  ): void {
    if (
      initialSnapshot !== undefined &&
      (initialSnapshot.conversation.nodeId !== nodeId ||
        initialSnapshot.conversation.id !== conversationId)
    )
      throw responseInvalid();
    if (selectedNodeId.value === nodeId && selectedConversationId.value === conversationId) {
      if (initialSnapshot !== undefined) installSnapshot(nodeId, conversationId, initialSnapshot);
      return;
    }
    parkWindow();
    const key = targetKey(nodeId, conversationId);
    const cached = windows.get(key);
    windows.delete(key);

    stopSelectedConversationWatch();
    historyPruned.value = false;
    effortOverride.value = undefined;
    selectedConversationId.value = undefined;
    performance.value = undefined;
    snapshotMetadata.value = undefined;
    conversationProjection.restoreWindow([], null);
    loadingOlderHistory.value = false;
    historyExpanded = false;
    historyWindowRevision += 1;
    olderHistoryError.value = undefined;
    recentHistoryRefresh = undefined;
    watch.clearFailure();
    if (cached && !initialSnapshot) {
      const { turns, ...metadata } = cached.view;
      snapshotMetadata.value = metadata;
      conversationProjection.restoreWindow(turns, metadata.historyNextCursor);
      historyExpanded = cached.expanded;
      historyPruned.value = metadata.pruned === true;
      runSequence = cached.sequence;
    }
    if (initialSnapshot !== undefined) installSnapshot(nodeId, conversationId, initialSnapshot);
    selectedNodeId.value = nodeId;
    selectedConversationId.value = conversationId;
  }

  function clearSelectedConversation(keep = true): void {
    if (keep) parkWindow();
    stopSelectedConversationWatch();
    selectedConversationId.value = undefined;
    selectedNodeId.value = undefined;
    performance.value = undefined;
    snapshotMetadata.value = undefined;
    conversationProjection.restoreWindow([], null);
    loadingOlderHistory.value = false;
    historyExpanded = false;
    historyWindowRevision += 1;
    olderHistoryError.value = undefined;
    recentHistoryRefresh = undefined;
    watch.clearFailure();
  }

  function installSnapshot(
    nodeId: string,
    conversationId: string,
    value: ConversationSnapshot,
    replaceHistory = snapshot.value === undefined
  ): void {
    if (value.conversation.nodeId !== nodeId || value.conversation.id !== conversationId)
      throw responseInvalid();
    // History epochs survive missed Watch frames and change when the Node owner restarts.
    const historyReset = value.historyVersion !== snapshot.value?.historyVersion;
    replaceHistory ||= historyReset;
    // Settled catalog turns omit Run IDs. Keep only a live association witnessed on this page.
    const observedRun =
      watchReady.value && !historyReset && !value.run ? performance.value?.runId : undefined;
    const observedTurn = observedRun
      ? projectedTurns.value.findLast((turn) => turn.runId === observedRun)
      : undefined;
    const page = {
      turns: projectHostedTurns(value.turns, observedTurn),
      nextCursor: value.historyNextCursor,
      source: 'official' as const,
      snapshotSequence: value.snapshotSequence,
      readAt: Date.now()
    };
    if (replaceHistory) {
      // Only a changed history epoch invalidates the previous sequence domain.
      if (!conversationProjection.applySnapshot(page, historyReset ? 'reset' : 'recent').accepted)
        return;
      historyWindowRevision += 1;
      loadingOlderHistory.value = false;
      olderHistoryError.value = undefined;
      historyExpanded = false;
    } else {
      // A stale history read must not clear the active Run while keeping its newer Items.
      const result = conversationProjection.applySnapshot(
        { ...page, nextCursor: historyExpanded ? projectionNextCursor.value : page.nextCursor },
        'refresh'
      );
      if (!result.accepted) return;
    }
    if (!watchReady.value || historyReset) performance.value = undefined;
    if (replaceHistory || value.pruned) historyPruned.value = value.pruned === true;
    const keepRun = !replaceHistory && value.snapshotSequence < runSequence;
    if (!keepRun) runSequence = value.snapshotSequence;
    const previous = snapshotMetadata.value;
    const current = previous?.conversation;
    // Snapshot order and metadata order are independent. Keep snapshot activity authoritative
    // because its version can reset after a Node reconnect.
    const conversation =
      current === undefined
        ? value.conversation
        : mergeConversationSummary(value.conversation, {
            ...current,
            activity: value.conversation.activity
          });
    // A paged snapshot carries an empty placeholder, not a file publication.
    // During an uninterrupted Watch only file events invalidate pages and links.
    const keepFiles =
      watchReady.value &&
      !replaceHistory &&
      previous?.fileListing === 'paged' &&
      value.fileListing === 'paged';
    replaceSnapshot(
      {
        ...value,
        files: keepFiles ? previous.files : value.files,
        ...(!historyReset && (snapshot.value?.queue?.version ?? 0) > (value.queue?.version ?? 0)
          ? { queue: snapshot.value?.queue }
          : {}),
        run: keepRun ? snapshotMetadata.value!.run : value.run,
        conversation,
        turns: projectedTurns.value,
        historyNextCursor: projectionNextCursor.value
      },
      true
    );
    upsertConversation(conversation);
  }

  async function loadOlderHistory(capturePrependAnchor?: () => () => void): Promise<void> {
    const context = requireSelectedContext();
    const cursor = projectionNextCursor.value;
    const revision = historyWindowRevision;
    if (cursor === null || loadingOlderHistory.value) return;
    loadingOlderHistory.value = true;
    olderHistoryError.value = undefined;
    try {
      const parsed = conversationHistoryPageSchema.safeParse(
        await options.request<unknown>(
          `${conversationBasePath(context)}/history?limit=3&cursor=${encodeURIComponent(cursor)}`
        )
      );
      if (!parsed.success) throw responseInvalid();
      if (
        !sameSelectedContext(context) ||
        historyWindowRevision !== revision ||
        snapshot.value === undefined ||
        projectionNextCursor.value !== cursor
      )
        return;
      if (parsed.data.pruned === true) historyPruned.value = true;
      const older = projectHostedTurns(parsed.data.turns);
      // The reader may have moved while the request was in flight.
      const restoreAnchor = capturePrependAnchor?.();
      conversationProjection.mergeOlderPage({
        turns: older,
        nextCursor: parsed.data.nextCursor
      });
      historyExpanded = true;
      commitHistoryMetadata(snapshot.value);
      if (restoreAnchor) {
        await nextTick();
        if (historyWindowRevision === revision) restoreAnchor();
      }
    } catch (error) {
      if (
        sameSelectedContext(context) &&
        historyWindowRevision === revision &&
        projectionNextCursor.value === cursor
      )
        olderHistoryError.value = error;
    } finally {
      if (historyWindowRevision === revision) loadingOlderHistory.value = false;
    }
  }

  function refreshRecentHistoryWindow(): Promise<void> {
    if (recentHistoryRefresh !== undefined) return recentHistoryRefresh;
    const revision = historyWindowRevision;
    const operation = (async () => {
      const context = requireSelectedContext();
      const parsed = conversationHistoryPageSchema.safeParse(
        await options.request<unknown>(`${conversationBasePath(context)}/history?limit=10`)
      );
      if (
        !parsed.success ||
        !sameSelectedContext(context) ||
        historyWindowRevision !== revision ||
        snapshot.value === undefined
      )
        return;
      if (parsed.data.pruned === true) historyPruned.value = true;
      // History reads carry no event watermark. They can repair paging, not replace Watch text.
      conversationProjection.repairRecentCursor({
        turns: projectHostedTurns(parsed.data.turns),
        nextCursor: parsed.data.nextCursor
      });
      commitHistoryMetadata(snapshot.value);
    })()
      .catch(() => undefined)
      .finally(() => {
        if (recentHistoryRefresh === operation) recentHistoryRefresh = undefined;
      });
    recentHistoryRefresh = operation;
    return operation;
  }

  const openHtmlPreview = (path: string) =>
    htmlSiteUrl(conversationBasePath(requireSelectedContext()), path);

  function applyConversationPayload(
    payload: Record<string, unknown>,
    sourceSequence: number
  ): void {
    const current = snapshot.value;
    if (current === undefined) return;
    if (payload.kind === 'template-changed' && payload.conversationId === current.conversation.id) {
      void refreshTemplateBinding(requireSelectedContext(), selectedWatchId());
      return;
    }
    if (
      (payload.kind === 'performance' || payload.kind === 'runtime') &&
      payload.performance !== undefined &&
      current.run &&
      sourceSequence > runSequence
    )
      receiveRunPerformance(performance, payload.performance, current.run.id);
    if (payload.kind === 'runtime' && record(payload.runtimeEvent)) {
      applyRuntimeEvent(current, payload.runtimeEvent, sourceSequence);
      return;
    }
    if (payload.kind === 'queue') {
      const parsed = conversationQueueSchema.safeParse(payload.queue);
      if (parsed.success && parsed.data.version > (current.queue?.version ?? -1))
        replaceSnapshot({ ...current, queue: parsed.data });
      return;
    }
    if (payload.kind === 'files' && Array.isArray(payload.files)) {
      const files = new Map<string, ConversationFileProjection>();
      for (const raw of payload.files) {
        const parsed = conversationFileProjectionSchema.safeParse(raw);
        if (!parsed.success || parsed.data.conversationId !== current.conversation.id) return;
        files.set(parsed.data.id, parsed.data);
      }
      if (payload.error !== null && !validSnapshotError(payload.error)) return;
      replaceSnapshot({
        ...current,
        files: [...files.values()],
        error: payload.error as ConversationSnapshot['error']
      });
      return;
    }
    if (
      (payload.kind === 'configuration' || payload.kind === 'conversation') &&
      payload.conversation !== undefined
    ) {
      const parsed = conversationSummarySchema.safeParse(payload.conversation);
      if (
        !parsed.success ||
        parsed.data.id !== current.conversation.id ||
        parsed.data.nodeId !== current.conversation.nodeId
      )
        return;
      const conversation = mergeConversationSummary(parsed.data, current.conversation);
      replaceSnapshot({ ...current, conversation });
      upsertConversation(conversation);
      return;
    }
    if (payload.kind === 'upgrade' && record(payload.upgrade)) {
      const parsed = conversationSummarySchema.safeParse(payload.upgrade.conversation);
      if (
        !parsed.success ||
        parsed.data.id !== current.conversation.id ||
        parsed.data.nodeId !== current.conversation.nodeId
      )
        return;
      if (payload.upgrade.error !== null && !validSnapshotError(payload.upgrade.error)) return;
      const conversation = mergeConversationSummary(parsed.data, current.conversation);
      // Apply the new network policy in sequence without replacing the Watch
      // that also delivers the following Run events.
      const browser = conversationSnapshotSchema.shape.browser.safeParse(payload.upgrade.browser);
      replaceSnapshot({
        ...current,
        conversation,
        browser: payload.upgrade.status === 'SUCCEEDED' ? browser.data : current.browser,
        error: payload.upgrade.error as ConversationSnapshot['error']
      });
      upsertConversation(conversation);
      return;
    }
    if (payload.kind === 'run') {
      if (sourceSequence <= runSequence) return;
      const run = conversationSnapshotSchema.shape.run.safeParse(
        normalizeRun(payload.run, current.run)
      );
      if (!run.success || !run.data) return;
      runSequence = sourceSequence;
      const { id, status, completedAt } = run.data;
      // A Watch may miss the runtime completion. The Run envelope can close a known
      // Turn, but cannot invent an identity or attach to a different execution.
      if (isTerminalRunStatus(status) && completedAt !== null) {
        const turn = projectedTurns.value.findLast((entry) => entry.runId === id);
        if (turn)
          conversationProjection.applyTurnEvent(
            {
              sessionId: turn.sessionId,
              turnId: turn.id,
              runId: id,
              sequence: sourceSequence,
              createdAt: completedAt
            },
            { status }
          );
      }
      replaceSnapshot({ ...current, run: run.data }, true);
    }
  }

  function applyRuntimeEvent(
    current: ConversationView,
    runtime: Record<string, unknown>,
    sourceSequence: number
  ): void {
    if (
      (runtime.kind !== 'RUN' && runtime.kind !== 'ITEM' && runtime.kind !== 'DELTA') ||
      typeof runtime.executionId !== 'string' ||
      runtime.executionId.length === 0 ||
      !Number.isInteger(runtime.sequence) ||
      (runtime.sequence as number) < 0 ||
      !Number.isInteger(runtime.createdAt) ||
      !record(runtime.payload)
    )
      return;
    const executionId = runtime.executionId;
    const turnId =
      typeof runtime.turnId === 'string' && runtime.turnId.length > 0
        ? runtime.turnId
        : executionId;
    const createdAt = Math.max(0, runtime.createdAt as number);
    const target = {
      sessionId: current.conversation.sessionId,
      turnId,
      runId: executionId,
      sequence: sourceSequence,
      createdAt
    };
    const run = current.run;
    const activeRunId = run && !isTerminalRunStatus(run.status) ? run.id : undefined;
    const payload = runtime.payload;
    if (runtime.kind === 'ITEM') {
      if (
        record(payload.item) &&
        conversationProjection.applyTurnEvent(target, { item: payload.item }, activeRunId)
      )
        commitHistoryMetadata(current);
    } else if (runtime.kind === 'DELTA') {
      if (conversationProjection.applyTurnEvent(target, { delta: payload }, activeRunId))
        commitHistoryMetadata(current);
    } else {
      const status = runtimeStatus(payload.status);
      if (status && conversationProjection.applyTurnEvent(target, { status }))
        commitHistoryMetadata(current);
    }
  }

  function commitHistoryMetadata(current: ConversationView): void {
    replaceSnapshot({ ...current, historyNextCursor: projectionNextCursor.value }, true);
  }

  function replaceSnapshot(value: ConversationView, historyChanged = false): void {
    const { turns: _turns, ...metadata } = value;
    snapshotMetadata.value = metadata;
    if (historyChanged) historyRevision += 1;
  }

  function requireSelectedContext(): {
    readonly nodeId: string;
    readonly conversationId: string;
    readonly snapshot: ConversationView;
    readonly historyRevision: number;
  } {
    const nodeId = selectedNodeId.value;
    const conversationId = selectedConversationId.value;
    const current = snapshot.value;
    if (
      nodeId === undefined ||
      conversationId === undefined ||
      current === undefined ||
      current.conversation.nodeId !== nodeId ||
      current.conversation.id !== conversationId
    )
      throw new Error('CONVERSATION_REQUIRED');
    return { nodeId, conversationId, snapshot: current, historyRevision };
  }

  // Directory and history reads may use cached data. Every live mutation enters here
  // before its first request; operations already submitted keep their captured target.
  function requireWriteContext() {
    const context = requireSelectedContext();
    if (!watchReady.value) throw new Error('CONVERSATION_WATCH_NOT_READY');
    if (context.snapshot.conversation.status !== 'ACTIVE' || templateChanging.value)
      throw new Error('CONVERSATION_STATE_INVALID');
    return context;
  }

  function sameSelectedContext(context: {
    readonly nodeId: string;
    readonly conversationId: string;
  }): boolean {
    return (
      selectedNodeId.value === context.nodeId &&
      selectedConversationId.value === context.conversationId
    );
  }

  function conversationBasePath(context: {
    readonly nodeId: string;
    readonly conversationId: string;
  }): string {
    return `/api/nodes/${encodeURIComponent(context.nodeId)}/conversations/${encodeURIComponent(context.conversationId)}`;
  }

  function parseConversationResponse(
    value: unknown,
    context: {
      readonly nodeId: string;
      readonly conversationId: string;
      readonly snapshot: ConversationView;
    },
    includeRun: boolean
  ): Pick<ConversationSnapshot, 'conversation' | 'run'> {
    if (
      !record(value) ||
      !exactKeys(value, includeRun ? ['conversation', 'run'] : ['conversation'])
    )
      throw responseInvalid();
    const conversation = conversationSummarySchema.safeParse(value.conversation);
    const run = conversationSnapshotSchema.shape.run.safeParse(
      includeRun ? value.run : context.snapshot.run
    );
    if (
      !conversation.success ||
      !run.success ||
      conversation.data.nodeId !== context.nodeId ||
      conversation.data.id !== context.conversationId
    )
      throw responseInvalid();
    return { conversation: conversation.data, run: run.data };
  }

  async function changeQueue(
    command: ConversationQueueCommand,
    edit?: { content: string; saved: () => boolean }
  ) {
    const context = requireWriteContext();
    const watchId = selectedWatchId();
    let expired = false;
    const finish =
      command.action === 'execute'
        ? messageSubmission.begin(
            conversationSubmissionContext(context.nodeId, context.conversationId),
            () => {
              expired = true;
            }
          )
        : undefined;
    if (command.action === 'execute' && !finish)
      throw new Error('CONVERSATION_MESSAGE_SUBMISSION_ACTIVE');
    async function post(action: ConversationQueueCommand) {
      const response = await options.request<unknown>(conversationBasePath(context) + '/queue', {
        method: 'POST',
        body: JSON.stringify(action)
      });
      if (!record(response) || response.accepted !== true) throw responseInvalid();
    }
    try {
      if (command.action === 'execute' && edit) {
        await post({ action: 'edit', queueItemId: command.queueItemId, content: edit.content });
        if (
          expired ||
          !sameSelectedContext(context) ||
          watchId !== selectedWatchId() ||
          !watchReady.value ||
          templateChanging.value ||
          !edit.saved()
        )
          return;
      }
      await post(command);
    } finally {
      finish?.();
    }
  }
  async function sendMessage(input: {
    readonly goal?: 'begin' | 'start' | 'clear';
    readonly historyBody?: string;
    readonly prompt: string;
    readonly attachmentIds: readonly string[];
    readonly clientMessageId: string;
    readonly modelId?: string;
    readonly reasoningEffort?: MarAgentReasoningEffort;
    readonly deliveryIntent?: ComposerDeliveryIntent;
  }): Promise<
    NonNullable<ConversationSnapshot['run']> | { queueItemId: string } | { goalAccepted: true }
  > {
    const context = requireWriteContext();
    // Both first and subsequent sends bind to the original chat, never the selection at reply time.
    if (input.goal === 'start' && input.prompt.length > 20_000)
      throw new Error('COMPOSER_MESSAGE_TOO_LARGE');
    const recordSend = options.composerSendHistory?.captureConversationSubmission(context);
    function accepted<T>(result: T): T {
      if (input.historyBody !== undefined) recordSend?.(input.clientMessageId, input.historyBody);
      return result;
    }
    const finishSubmission = messageSubmission.begin(
      conversationSubmissionContext(context.nodeId, context.conversationId)
    );
    if (finishSubmission === undefined) throw new Error('CONVERSATION_MESSAGE_SUBMISSION_ACTIVE');
    try {
      const response = await options.request<unknown>(`${conversationBasePath(context)}/messages`, {
        method: 'POST',
        headers: { 'X-MAR-Locale': currentLocale() },
        body: JSON.stringify({
          clientMessageId: input.clientMessageId,
          prompt: input.prompt,
          goal: input.goal,
          miniAppPalette: miniAppPalette(),
          attachmentIds: [...input.attachmentIds],
          ...(input.modelId === undefined ? {} : { modelId: input.modelId }),
          reasoningEffort: input.reasoningEffort,
          // Ordinary sends leave the start-or-queue decision to Node.
          ...(!input.goal && input.deliveryIntent === 'REPLACE_CURRENT'
            ? { deliveryIntent: input.deliveryIntent }
            : {})
        })
      });
      if (
        input.goal &&
        record(response) &&
        exactKeys(response, ['conversation', 'goalAccepted']) &&
        response.goalAccepted === true
      ) {
        parseConversationResponse({ conversation: response.conversation }, context, false);
        return accepted({ goalAccepted: true as const });
      }
      if (record(response) && exactKeys(response, ['conversation', 'queueItemId'])) {
        parseConversationResponse({ conversation: response.conversation }, context, false);
        if (typeof response.queueItemId !== 'string' || !response.queueItemId)
          throw responseInvalid();
        return accepted({ queueItemId: response.queueItemId });
      }
      const next = parseConversationResponse(response, context, true);
      if (next.run === null) throw responseInvalid();
      const current = snapshot.value;
      if (sameSelectedContext(context) && current !== undefined) {
        effortOverride.value =
          input.reasoningEffort && input.modelId === next.conversation.modelId
            ? {
                conversationId: context.conversationId,
                templateId: next.conversation.templateId,
                modelId: input.modelId,
                effort: input.reasoningEffort
              }
            : undefined;
        // A write acknowledgment can refresh metadata, not messages or execution activity.
        const conversation = mergeConversationSummary(
          { ...next.conversation, activity: current.conversation.activity },
          current.conversation
        );
        replaceSnapshot({ ...current, conversation });
        upsertConversation(conversation);
      }
      return accepted(next.run);
    } finally {
      finishSubmission();
    }
  }

  async function updateConfiguration(input: {
    readonly modelId: string;
  }): Promise<ConversationSummary> {
    const context = requireWriteContext();
    const response = await options.request<unknown>(`${conversationBasePath(context)}/config`, {
      method: 'PATCH',
      body: JSON.stringify({ modelId: input.modelId })
    });
    const next = parseConversationResponse(response, context, false);
    if (sameSelectedContext(context) && snapshot.value !== undefined) {
      const conversation = mergeConversationSummary(next.conversation, snapshot.value.conversation);
      replaceSnapshot({ ...snapshot.value, conversation });
      upsertConversation(conversation);
    }
    return next.conversation;
  }

  async function fork(turnId: string, itemId: string): Promise<ConversationSnapshot> {
    const { nodeId, conversationId, snapshot } = requireWriteContext();
    const { templateId, modelId, projectId } = snapshot.conversation;
    const result = conversationSnapshotSchema.safeParse(
      await options.request<unknown>(`/api/nodes/${encodeURIComponent(nodeId)}/conversations`, {
        method: 'POST',
        body: JSON.stringify({
          templateId,
          modelId,
          clientRequestId: createUuid(),
          ...(projectId === null ? {} : { projectId }),
          fork: { conversationId, turnId, itemId }
        })
      })
    );
    if (
      !result.success ||
      result.data.conversation.nodeId !== nodeId ||
      result.data.conversation.id === conversationId ||
      result.data.conversation.templateId !== templateId ||
      result.data.conversation.sessionId === snapshot.conversation.sessionId
    )
      throw responseInvalid();
    return result.data;
  }

  async function rollback(
    turnId: string,
    boundary: string | null,
    itemId?: string
  ): Promise<ConversationSnapshot> {
    const context = requireWriteContext();
    const parsed = conversationSnapshotSchema.safeParse(
      await options.request<unknown>(`${conversationBasePath(context)}/rollback`, {
        method: 'POST',
        body: JSON.stringify({ turnId, boundary, ...(itemId === undefined ? {} : { itemId }) })
      })
    );
    if (
      !parsed.success ||
      parsed.data.conversation.nodeId !== context.nodeId ||
      parsed.data.conversation.id !== context.conversationId ||
      parsed.data.conversation.sessionId !== context.snapshot.conversation.sessionId ||
      parsed.data.conversation.templateId !== context.snapshot.conversation.templateId ||
      parsed.data.template.id !== context.snapshot.template.id ||
      parsed.data.template.nodeId !== context.nodeId
    )
      throw responseInvalid();
    const current = snapshot.value;
    if (sameSelectedContext(context) && current !== undefined) {
      if (current === context.snapshot)
        installSnapshot(context.nodeId, context.conversationId, parsed.data, true);
      else if (
        current.conversation.nodeId === context.nodeId &&
        current.conversation.id === context.conversationId &&
        historyRevision === context.historyRevision
      )
        installSnapshot(
          context.nodeId,
          context.conversationId,
          {
            ...parsed.data,
            nodeAppVersion: current.nodeAppVersion ?? parsed.data.nodeAppVersion,
            conversation: mergeConversationSummary(parsed.data.conversation, current.conversation),
            template: current.template,
            files: current.files,
            models: current.models,
            error: current.error
          },
          true
        );
    }
    return parsed.data;
  }

  async function updateMetadata(
    input: {
      readonly title?: string;
      readonly pinned?: boolean;
      readonly agentCollaboration?: boolean;
      readonly projectId?: string | null;
    },
    targetNodeId = selectedNodeId.value,
    targetConversationId = selectedConversationId.value
  ): Promise<Conversation> {
    if (targetNodeId === undefined || targetConversationId === undefined)
      throw new Error('CONVERSATION_REQUIRED');
    const target = { nodeId: targetNodeId, conversationId: targetConversationId };
    const revision = directory.readRevision();
    const response = await options.request<unknown>(conversationBasePath(target), {
      method: 'PATCH',
      body: JSON.stringify({
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.agentCollaboration === undefined
          ? {}
          : { agentCollaboration: input.agentCollaboration }),
        ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
        ...(input.projectId === undefined ? {} : { projectId: input.projectId })
      })
    });
    const parsed = conversationSchema.safeParse(response);
    if (
      !parsed.success ||
      parsed.data.nodeId !== targetNodeId ||
      parsed.data.id !== targetConversationId
    )
      throw responseInvalid();
    directory.upsertDirectoryItem(parsed.data, revision);
    const conversation = directory.findConversation(targetNodeId, targetConversationId);
    if (!conversation) throw new Error('CONVERSATION_NOT_FOUND');
    return conversation;
  }

  async function decideApproval(
    runId: string,
    approvalId: string,
    decision: 'APPROVED' | 'REJECTED'
  ) {
    const context = requireWriteContext();
    await options.request(`${conversationBasePath(context)}/approval`, {
      method: 'POST',
      body: JSON.stringify({ runId, approvalId, decision })
    });
  }

  async function interrupt(): Promise<boolean> {
    const context = requireWriteContext();
    const response = await options.request<unknown>(`${conversationBasePath(context)}/interrupt`, {
      method: 'POST',
      body: '{}'
    });
    if (
      !record(response) ||
      !exactKeys(response, ['interrupted']) ||
      typeof response.interrupted !== 'boolean'
    )
      throw responseInvalid();
    return response.interrupted;
  }

  async function deleteConversation(
    targetNodeId = selectedNodeId.value,
    targetConversationId = selectedConversationId.value
  ): Promise<{ readonly deletedConversationId: string }> {
    if (targetNodeId === undefined || targetConversationId === undefined)
      throw new Error('CONVERSATION_REQUIRED');
    const target = { nodeId: targetNodeId, conversationId: targetConversationId };
    const restartWatchOnFailure = sameSelectedContext(target) && selectedWatchId() !== undefined;
    if (sameSelectedContext(target)) stopSelectedConversationWatch();
    let deletedConversationId: string;
    try {
      const parsed = conversationDeleteResultSchema.safeParse(
        await options.request<unknown>(conversationBasePath(target), {
          method: 'DELETE',
          body: '{}'
        })
      );
      if (!parsed.success || parsed.data.deletedConversationId !== targetConversationId)
        throw responseInvalid();
      deletedConversationId = parsed.data.deletedConversationId;
    } catch (error) {
      if (restartWatchOnFailure && sameSelectedContext(target)) {
        void restartSelectedConversationWatch().catch(() => undefined);
      }
      throw error;
    }
    directory.remove(targetNodeId, targetConversationId);
    return { deletedConversationId };
  }

  async function listTemplateOptions() {
    const context = requireSelectedContext();
    const templates = await listAvailableConversationTemplates(options.request);
    return templates.filter((template) => template.nodeId === context.nodeId && template.available);
  }

  async function refreshTemplateBinding(
    context: { readonly nodeId: string; readonly conversationId: string },
    originalWatchId: string | undefined
  ): Promise<void> {
    if (!sameSelectedContext(context) || selectedWatchId() !== originalWatchId) return;
    try {
      await restartSelectedConversationWatch();
    } catch (error) {
      if (sameSelectedContext(context)) {
        watch.markRestartFailure(error);
      }
    }
  }

  async function switchTemplate(templateId: string, expectedTemplateId: string): Promise<void> {
    const context = requireWriteContext();
    const conversation = context.snapshot.conversation;
    if (conversation.templateId === templateId) return;
    if (conversation.templateId !== expectedTemplateId)
      throw new Error('CONVERSATION_TEMPLATE_CONFLICT');
    if (
      context.snapshot.run !== null ||
      conversation.activity.status !== 'IDLE' ||
      (messageSubmission.pending.value &&
        messageSubmission.context.value ===
          conversationSubmissionContext(context.nodeId, context.conversationId))
    )
      throw new Error('CONVERSATION_STATE_INVALID');
    const key = targetKey(context.nodeId, context.conversationId);
    const originalWatchId = selectedWatchId();
    const changes = templateChanges.value;
    changes.add(key);
    try {
      const parsed = conversationTemplateSwitchResultSchema.safeParse(
        await options.request<unknown>(`${conversationBasePath(context)}/template`, {
          method: 'POST',
          body: JSON.stringify({ templateId, expectedTemplateId })
        })
      );
      if (
        !parsed.success ||
        parsed.data.conversation.id !== context.conversationId ||
        parsed.data.conversation.nodeId !== context.nodeId ||
        parsed.data.conversation.sessionId !== conversation.sessionId ||
        parsed.data.template.id !== templateId
      )
        throw responseInvalid();
      if (changes === templateChanges.value) await refreshTemplateBinding(context, originalWatchId);
    } catch (error) {
      const code = errorCode(error);
      if (
        changes === templateChanges.value &&
        (code === undefined ||
          [
            'CONVERSATION_TEMPLATE_CONFLICT',
            'CONVERSATION_RESPONSE_INVALID',
            'NODE_REQUEST_TIMEOUT',
            'NODE_OFFLINE',
            'NODE_SEND_FAILED',
            'NODE_CONTROL_CLOSED',
            'NODE_RESPONSE_INVALID',
            'INTERNAL_ERROR',
            'REQUEST_FAILED_500',
            'REQUEST_FAILED_502',
            'REQUEST_FAILED_503',
            'REQUEST_FAILED_504'
          ].includes(code))
      )
        await refreshTemplateBinding(context, originalWatchId);
      throw error;
    } finally {
      changes.delete(key);
    }
  }

  const {
    listFiles,
    searchFiles,
    deleteDirectory,
    deleteFile,
    readFile,
    contentUrl,
    describeFile,
    downloadFile,
    previewObjectUrl,
    uploadFile,
    clearUploads
  } = createConversationFileService({
    request: options.request,
    sendUploadBody: options.sendUploadBody,
    downloads: options.downloads,
    requireContext: requireSelectedContext,
    requireWriteContext,
    removeFile: (context, deleted) => {
      const current = snapshot.value;
      if (!current || !sameSelectedContext(context)) return;
      // A Watch or refresh may already have published a replacement under the same ID.
      const files = current.files.filter((file) => !matchesFileRevision(deleted, file));
      if (current.fileListing || files.length !== current.files.length)
        replaceSnapshot({ ...current, files });
    },
    acceptFile: (context, file) => {
      if (sameSelectedContext(context) && snapshot.value !== undefined) {
        if (snapshot.value.fileListing) {
          replaceSnapshot({ ...snapshot.value, files: [] });
          return;
        }
        const files = new Map(snapshot.value.files.map((candidate) => [candidate.id, candidate]));
        files.set(file.id, file);
        replaceSnapshot({ ...snapshot.value, files: [...files.values()] });
      }
    }
  });

  async function refreshFiles(): Promise<void> {
    const context = requireSelectedContext();
    const { files } = await listFiles(context);
    const current = snapshot.value;
    // Watch and local file mutations replace the array; never overwrite a newer list.
    if (current && sameSelectedContext(context) && current.files === context.snapshot.files)
      replaceSnapshot({ ...current, files });
  }

  return {
    secretClient: (target: SecretTarget) => composerSecretClient(options.request, target),
    composerDraft,
    createHistoryNavigation: options.composerSendHistory?.createNavigation,
    clear: () => {
      composerDraft.clear();
      clearSelectedConversation(false);
      windows.clear();
      directory.clear();
      messageSubmission.clear();
      templateChanges.value = new Set();
      clearUploads();
    },
    projects,
    projectsCursor,
    projectsLoaded,
    projectsStale,
    loadingProjects,
    loadingMoreProjects,
    projectsError,
    projectRevision,
    rangeRevision,
    ranges,
    personalAgent: directory.personalAgent,
    personalAgentBinding: directory.binding,
    refreshPersonalAgent: directory.refreshBinding,
    setPersonalAgent: directory.setPersonalAgent,
    directoryItems,
    getRange,
    findConversation,
    isProjectDeleted,
    findProject,
    selectedNodeId,
    selectedConversationId,
    historyPruned,
    snapshot,
    performance,
    effortOverride,
    turns: projectedTurns,
    historyNextCursor: projectionNextCursor,
    loadingOlderHistory,
    olderHistoryError,
    watchReady,
    watchFailureCode,
    selectedWatchId,
    openHtmlPreview,
    watchFailure,
    watchLoading,
    messageSubmitting: messageSubmission.pending,
    messageSubmissionContext: messageSubmission.context,
    templateChanging,
    listTemplateOptions,
    switchTemplate,
    loadLatestConversation,
    loadProjects,
    loadMoreProjects,
    loadDirectoryPage,
    loadMoreDirectory,
    createProject,
    movePin,
    updateProject,
    deleteProject,
    locateConversation,
    applyDirectoryMessage,
    clearActivity,
    searchRange: directory.searchRange,
    searchItems: directory.searchItems,
    searchDirectory: directory.searchDirectory,
    invalidateHistory: directory.invalidateHistory,
    conversationRunning,
    conversationHasActiveRun,
    rememberConversation: upsertConversation,
    selectConversation,
    releaseWindow: (node: string, id: string) => windows.delete(targetKey(node, id)),
    clearSelectedConversation,
    beginSelectedConversationWatch,
    restartSelectedConversationWatch,
    pauseSelectedConversationWatch,
    stopSelectedConversationWatch,
    handleWatchEvent,
    handleVisibility,
    loadOlderHistory,
    changeQueue,
    sendMessage,
    fork,
    rollback,
    updateConfiguration,
    updateMetadata,
    interrupt,
    decideApproval,
    deleteConversation,
    refreshFiles,
    searchFiles,
    readFilePage: (page: Omit<ConversationFilesInput, 'conversationId'>, signal: AbortSignal) =>
      listFiles(requireSelectedContext(), page, signal),
    async deleteDirectory(path: string, expectedRevision: string) {
      const context = await deleteDirectory(path, expectedRevision);
      if (sameSelectedContext(context) && snapshot.value?.fileListing)
        replaceSnapshot({ ...snapshot.value, files: [] });
    },
    deleteFile,
    readFile,
    downloadFile,
    previewObjectUrl,
    contentUrl,
    describeFile,
    uploadFile
  };
}

function normalizeRun(
  value: unknown,
  previous: ConversationSnapshot['run']
): ConversationSnapshot['run'] {
  if (!record(value) || typeof value.id !== 'string') return previous;
  const status = conversationRunStatus(value.status);
  if (status === undefined) return previous;
  if (previous?.id === value.id) {
    if (
      isTerminalRunStatus(previous.status) ||
      runStatusRank(status) < runStatusRank(previous.status)
    )
      return previous;
  }
  const startedAt =
    value.startedAt === null ||
    (Number.isInteger(value.startedAt) && (value.startedAt as number) >= 0)
      ? (value.startedAt as number | null)
      : (previous?.startedAt ?? null);
  const completedAt =
    value.completedAt === null ||
    (Number.isInteger(value.completedAt) && (value.completedAt as number) >= 0)
      ? (value.completedAt as number | null)
      : (previous?.completedAt ?? null);
  return { id: value.id, status, startedAt, completedAt };
}

function conversationRunStatus(
  value: unknown
): NonNullable<ConversationSnapshot['run']>['status'] | undefined {
  if (
    value === 'RUNNING' ||
    value === 'CANCELLING' ||
    value === 'SUCCEEDED' ||
    value === 'FAILED' ||
    value === 'CANCELLED' ||
    value === 'INTERRUPTED'
  )
    return value;
  return undefined;
}

function validSnapshotError(value: unknown): boolean {
  return (
    record(value) &&
    exactKeys(value, ['code', 'message']) &&
    typeof value.code === 'string' &&
    /^[A-Z][A-Z0-9_]{0,79}$/.test(value.code) &&
    typeof value.message === 'string' &&
    value.message.length > 0 &&
    value.message.length <= 1000
  );
}

function projectHostedTurns(
  turns: ConversationSnapshot['turns'],
  observedTurn?: WorkbenchConversationTurn
): WorkbenchConversationTurn[] {
  return turns.map((turn) => {
    const projected: WorkbenchConversationTurn = {
      id: turn.id,
      sessionId: turn.sessionId,
      runId: turn.runId ?? (observedTurn?.id === turn.id ? observedTurn.runId : null),
      status: turn.status,
      ...(turn.rewind === undefined ? {} : { rewind: turn.rewind }),
      items: turn.items.map((item) => {
        const projectedItem: WorkbenchConversationItem = {
          id: item.id,
          kind: item.kind,
          status: item.status,
          payload: item.payload,
          startedAt: item.startedAt,
          completedAt: item.completedAt,
          ...(item.processGroup === undefined ? {} : { processGroup: item.processGroup }),
          ...(item.segmentId === undefined ? {} : { segmentId: item.segmentId }),
          ...(item.segmentIndex === undefined ? {} : { segmentIndex: item.segmentIndex })
        };
        return Object.assign(projectedItem, {
          sessionId: item.sessionId,
          turnId: item.turnId,
          runId: item.runId,
          parentItemId: item.parentItemId,
          sourceSequence: item.sourceSequence,
          revision: item.revision
        });
      }),
      startedAt: turn.startedAt,
      completedAt: turn.completedAt
    };
    return Object.assign(projected, {
      userItemId: turn.userItemId,
      model: turn.model,
      effort: turn.effort,
      access: turn.access
    });
  });
}

function runtimeStatus(value: unknown): WorkbenchConversationTurn['status'] | undefined {
  if (value === 'RUNNING' || value === 'SUCCEEDED' || value === 'FAILED' || value === 'INTERRUPTED')
    return value;
  return undefined;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

export function conversationSubmissionContext(nodeId: string, conversationId: string): string {
  return targetKey(nodeId, conversationId);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface WorkbenchConversationView {
  clearConversation: () => void;
  conversationMobileFilesOpen: boolean;
  conversationWorkspace: ReturnType<typeof createConversationWorkspaceService>;
  restoringConversationRoute: boolean;
  selectConversation: (
    conversation: Pick<ConversationSummary, 'nodeId' | 'id'>,
    snapshot?: ConversationSnapshot
  ) => Promise<void>;
}
