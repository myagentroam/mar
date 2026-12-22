import { createUuid } from '../util/uuid.js';
/**
 * Owns ordinary Workspace Watch topics, leases and protocol identity/revision acceptance.
 * Accepted snapshots leave through onSnapshot; cross-domain projection belongs to its receiver.
 * The shared coordinator controls activation/pausing. Do not add Pane/UI state or another socket.
 */
import { reactive, readonly, shallowRef } from 'vue';
import { createHtmlSiteOpener } from './html-preview-site.js';
import type { Ref } from 'vue';
import { createWatchLeaseLifecycleService } from './watch-lease-lifecycle-service.js';

export type WorkspaceWatchTopic = 'sessions' | 'files' | 'changes' | 'sessionNavigation';
export type WorkspaceWatchTopicStatus = 'idle' | 'loading' | 'ready' | 'failed';

export interface WorkspaceWatchSnapshotPayload {
  readonly sessions?: unknown;
  readonly files?: unknown;
  readonly changes?: unknown;
  readonly sessionNavigation?: unknown;
}

type SnapshotHandoff = Partial<
  Record<Exclude<WorkspaceWatchTopic, 'sessionNavigation'>, { watchId: string; revision: number }>
> & { previewWatchId?: string };

interface WatchAcceptance {
  readonly nodeGeneration?: string;
  readonly previewWatchId?: string;
}

interface WatchContext {
  readonly handoff?: SnapshotHandoff;
  readonly sessionGroup?: import('@myagentroam/protocol').SessionGroup;
  readonly sessionNavigation?: import('@myagentroam/protocol').WorkspaceSessionNavigationQuery;
  readonly nodeId: string;
  readonly workspaceId: string;
  readonly directory: string;
  readonly watchId: string;
  readonly connectionId: string;
  readonly git: boolean;
  nodeGeneration?: string;
}

export function createWorkspaceWatchService(options: {
  readonly workspaceTarget: Readonly<Ref<Pick<WatchContext, 'nodeId' | 'workspaceId'> | undefined>>;
  readonly workspaces: Readonly<
    Ref<readonly { readonly id: string; readonly kind: 'DIRECTORY' | 'GIT_WORKSPACE' }[]>
  >;
  readonly heartbeatMs: number;
  readonly requestTimeoutMs?: number;
  readonly confirmationTimeoutMs?: number;
  readonly enabled?: () => boolean;
  readonly sessionGroup?: () => import('@myagentroam/protocol').SessionGroup | undefined;
  readonly sessionNavigation?: () =>
    import('@myagentroam/protocol').WorkspaceSessionNavigationQuery | undefined;
  readonly prepareFiles?: () => boolean;
  readonly workbenchConnectionId?: () => string | undefined;
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly onSnapshot: (
    nodeId: string,
    workspaceId: string,
    snapshot: WorkspaceWatchSnapshotPayload,
    topic: WorkspaceWatchTopic,
    revision: number,
    navigationQuery?: import('@myagentroam/protocol').WorkspaceSessionNavigationQuery
  ) => boolean | void;
}) {
  const topicStatus = reactive<Record<WorkspaceWatchTopic, WorkspaceWatchTopicStatus>>({
    sessions: 'idle',
    files: 'idle',
    changes: 'idle',
    sessionNavigation: 'idle'
  });
  const revisions: Record<WorkspaceWatchTopic, number> = {
    sessions: -1,
    files: -1,
    changes: -1,
    sessionNavigation: -1
  };
  let context: WatchContext | undefined;
  const previewChange = shallowRef<{ id: string }>();
  const previewWatchId = shallowRef<string>();
  const openHtmlPreview = createHtmlSiteOpener(options.request, () => {
    if (!context || !ownsWorkspace(context)) throw new Error('WORKSPACE_WATCH_NOT_FOUND');
    return {
      url: `/api/nodes/${encodeURIComponent(context.nodeId)}/workspaces/${encodeURIComponent(context.workspaceId)}/html-preview`,
      workbenchConnectionId: context.connectionId,
      watchId: previewWatchId.value
    };
  });
  let topicRetryTimer: ReturnType<typeof setTimeout> | undefined;
  const topicFailures: Record<WorkspaceWatchTopic, number> = {
    sessions: 0,
    files: 0,
    changes: 0,
    sessionNavigation: 0
  };
  let leaseFailures = 0;
  let paused = false;

  const connectionId = () =>
    options.workbenchConnectionId === undefined
      ? 'local-test-connection'
      : options.workbenchConnectionId();

  function targetKey(value: WatchContext): string {
    return `${value.connectionId}:${value.nodeId}:${value.workspaceId}:${value.directory}:${value.git ? 'git' : 'directory'}:${value.sessionGroup ?? 'ALL'}`;
  }

  // Preview changes and loads share the Workspace owner, not the navigation query.
  function ownsWorkspace(current: WatchContext): boolean {
    return (
      options.enabled?.() !== false &&
      options.workspaceTarget.value?.nodeId === current.nodeId &&
      options.workspaceTarget.value?.workspaceId === current.workspaceId &&
      connectionId() === current.connectionId
    );
  }

  function eligible(key: string): boolean {
    const current = context;
    return (
      current !== undefined &&
      targetKey(current) === key &&
      ownsWorkspace(current) &&
      options.sessionGroup?.() === current.sessionGroup &&
      sameNavigation(options.sessionNavigation?.(), current.sessionNavigation)
    );
  }

  function resetTopicState(
    current: WatchContext,
    preserveReady: boolean,
    preserveResources = false,
    preserveSessions = false
  ): void {
    topicStatus.sessions =
      (preserveReady || preserveSessions) && topicStatus.sessions === 'ready' ? 'ready' : 'loading';
    const keepResources = preserveReady || preserveResources;
    topicStatus.files = keepResources && topicStatus.files === 'ready' ? 'ready' : 'loading';
    topicStatus.changes = current.git
      ? keepResources && topicStatus.changes === 'ready'
        ? 'ready'
        : 'loading'
      : 'idle';
    revisions.sessions = -1;
    revisions.files = -1;
    revisions.changes = -1;
    revisions.sessionNavigation = -1;
    topicStatus.sessionNavigation = current.sessionNavigation === undefined ? 'idle' : 'loading';
  }

  async function requestWatch(
    key: string,
    signal: AbortSignal,
    mode: 'initial' | 'renew'
  ): Promise<void> {
    const current = context;
    if (current === undefined || targetKey(current) !== key) return;
    const accepted = await options.request<WatchAcceptance>(
      `/api/workspaces/${encodeURIComponent(current.workspaceId)}/watch`,
      {
        method: 'POST',
        signal,
        body: JSON.stringify({
          nodeId: current.nodeId,
          workbenchConnectionId: current.connectionId,
          watchId: current.watchId,
          mode,
          ...(mode === 'renew'
            ? {}
            : {
                ...(options.prepareFiles?.() === true ? { prepareFiles: true } : {}),
                topics: {
                  handoff: current.handoff,
                  sessions: true,
                  ...(current.sessionGroup === undefined
                    ? {}
                    : { sessionGroup: current.sessionGroup }),
                  files: { path: current.directory, limit: 200 },
                  ...(current.sessionNavigation === undefined
                    ? {}
                    : { sessionNavigation: current.sessionNavigation }),
                  ...(current.git ? { changes: true } : {})
                }
              })
        })
      }
    );
    // Renew succeeds with HTTP 204. Only initial responses assign identities.
    if (mode === 'renew' || !eligible(key) || context?.watchId !== current.watchId) return;
    if (
      typeof accepted.nodeGeneration === 'string' &&
      current.nodeGeneration !== undefined &&
      current.nodeGeneration !== accepted.nodeGeneration
    )
      throw new Error('WORKSPACE_WATCH_GENERATION_CHANGED');
    if (typeof accepted.nodeGeneration === 'string')
      current.nodeGeneration = accepted.nodeGeneration;
    if (!paused) previewWatchId.value = accepted.previewWatchId ?? current.watchId;
    leaseFailures = 0;
  }

  const lifecycle = createWatchLeaseLifecycleService({
    heartbeatMs: options.heartbeatMs,
    requestTimeoutMs: options.requestTimeoutMs ?? 10_000,
    confirmationTimeoutMs: options.confirmationTimeoutMs ?? options.heartbeatMs * 3,
    maxFailures: 3,
    eligible,
    renew: requestWatch,
    onExpired: () => {
      const current = context;
      if (current !== undefined) void restart(current.workspaceId);
    }
  });

  async function establish(
    workspaceId: string,
    directory: string,
    resetFailures: boolean
  ): Promise<void> {
    if (options.enabled?.() === false) return;
    const nodeId = options.workspaceTarget.value?.nodeId;
    const workspace = options.workspaces.value.find((candidate) => candidate.id === workspaceId);
    const currentConnectionId = connectionId();
    if (nodeId === undefined || workspace === undefined || currentConnectionId === undefined)
      return;
    const sessionGroup = options.sessionGroup?.();
    const query = options.sessionNavigation?.();
    const sessionNavigation =
      query === undefined
        ? undefined
        : {
            ...query,
            sessionIds: [...query.sessionIds],
            summaryAnchors: [...query.summaryAnchors]
          };
    const nextKey = `${currentConnectionId}:${nodeId}:${workspaceId}:${directory}:${workspace.kind === 'GIT_WORKSPACE' ? 'git' : 'directory'}:${sessionGroup ?? 'ALL'}`;
    if (
      resetFailures &&
      !paused &&
      context !== undefined &&
      targetKey(context) === nextKey &&
      sameNavigation(context.sessionNavigation, sessionNavigation)
    )
      return;
    const previous = context;
    const sameOwner =
      !paused &&
      previous !== undefined &&
      previous.connectionId === currentConnectionId &&
      previous.nodeId === nodeId &&
      previous.workspaceId === workspaceId;
    const groupOnly =
      sameOwner &&
      previous.directory === directory &&
      previous.git === (workspace.kind === 'GIT_WORKSPACE') &&
      previous.sessionGroup !== sessionGroup;
    const navigationOnly =
      !paused &&
      previous !== undefined &&
      targetKey(previous) === nextKey &&
      !sameNavigation(previous.sessionNavigation, sessionNavigation);
    // Keep the iframe and its existing resource URL live while Node decides
    // whether the next lease can inherit this preview.
    const preview = sameOwner ? previewWatchId.value : undefined;
    let handoff: SnapshotHandoff | undefined = preview ? { previewWatchId: preview } : undefined;
    // Inherited receipts survive consecutive switches, but never gate the new lease's revisions.
    if (navigationOnly) {
      handoff ??= {};
      for (const topic of ['sessions', 'files', 'changes'] as const) {
        if (topicStatus[topic] !== 'ready') continue;
        const receipt =
          revisions[topic] >= 0
            ? { watchId: previous.watchId, revision: revisions[topic] }
            : previous.handoff?.[topic];
        if (receipt !== undefined) handoff[topic] = receipt;
      }
    }
    replaceLocally(preview);
    if (resetFailures) {
      leaseFailures = 0;
      topicFailures.sessions = 0;
      topicFailures.files = 0;
      topicFailures.changes = 0;
      topicFailures.sessionNavigation = 0;
    }
    const next: WatchContext = {
      ...(handoff === undefined ? {} : { handoff }),
      nodeId,
      workspaceId,
      directory,
      watchId: createUuid().replace(/-/g, ''),
      connectionId: currentConnectionId,
      git: workspace.kind === 'GIT_WORKSPACE',
      ...(sessionGroup === undefined ? {} : { sessionGroup }),
      ...(sessionNavigation === undefined ? {} : { sessionNavigation })
    };
    context = next;
    paused = false;
    resetTopicState(next, !resetFailures, groupOnly || navigationOnly, navigationOnly);
    try {
      await lifecycle.start(targetKey(next));
    } catch {
      if (context?.watchId !== next.watchId) return;
      previewWatchId.value = undefined;
      if (topicStatus.sessions !== 'ready') topicStatus.sessions = 'failed';
      if (topicStatus.files !== 'ready') topicStatus.files = 'failed';
      if (next.git && topicStatus.changes !== 'ready') topicStatus.changes = 'failed';
      if (next.sessionNavigation !== undefined && topicStatus.sessionNavigation !== 'ready')
        topicStatus.sessionNavigation = 'failed';
      leaseFailures += 1;
      if (leaseFailures <= 3) {
        topicRetryTimer = setTimeout(
          () => {
            topicRetryTimer = undefined;
            void establish(workspaceId, directory, false);
          },
          Math.min(options.heartbeatMs, 1_000 * 2 ** (leaseFailures - 1))
        );
      }
    }
  }

  function start(workspaceId: string, directory?: string): Promise<void> {
    const currentDirectory =
      context?.workspaceId === workspaceId &&
      context.nodeId === options.workspaceTarget.value?.nodeId
        ? context.directory
        : '.';
    return establish(workspaceId, directory ?? currentDirectory, true);
  }

  async function restart(workspaceId: string): Promise<void> {
    const directory = context?.directory ?? '.';
    replaceLocally();
    await establish(workspaceId, directory, true);
  }

  function retryFailed(): Promise<void> {
    const current = context;
    if (current === undefined || !Object.values(topicStatus).includes('failed'))
      return Promise.resolve();
    topicFailures.sessions = 0;
    topicFailures.files = 0;
    topicFailures.changes = 0;
    topicFailures.sessionNavigation = 0;
    leaseFailures = 0;
    return establish(current.workspaceId, current.directory, false);
  }

  function pause(): void {
    paused = true;
    if (topicRetryTimer !== undefined) clearTimeout(topicRetryTimer);
    topicRetryTimer = undefined;
    previewWatchId.value = undefined;
    lifecycle.pause();
  }

  function replaceLocally(preview?: string): void {
    if (topicRetryTimer !== undefined) clearTimeout(topicRetryTimer);
    topicRetryTimer = undefined;
    previewWatchId.value = preview;
    lifecycle.stop();
    context = undefined;
  }

  function stop(): void {
    const previous = context;
    replaceLocally();
    paused = false;
    topicStatus.sessions = 'idle';
    topicStatus.files = 'idle';
    topicStatus.changes = 'idle';
    topicStatus.sessionNavigation = 'idle';
    if (previous === undefined) return;
    void options
      .request(`/api/workspaces/${encodeURIComponent(previous.workspaceId)}/watch`, {
        method: 'DELETE',
        body: JSON.stringify({
          nodeId: previous.nodeId,
          workbenchConnectionId: previous.connectionId,
          watchId: previous.watchId
        })
      })
      .catch(() => undefined);
  }

  function identity(event: Record<string, unknown>): WatchContext | undefined {
    const current = context;
    const preview = event.type === 'watch.workspace.html.changed';
    if (
      current === undefined ||
      event.workbenchConnectionId !== current.connectionId ||
      event.watchId !== (preview ? previewWatchId.value : current.watchId) ||
      event.nodeId !== current.nodeId ||
      event.workspaceId !== current.workspaceId ||
      (!preview &&
        (options.sessionGroup?.() !== current.sessionGroup ||
          !sameNavigation(options.sessionNavigation?.(), current.sessionNavigation))) ||
      typeof event.nodeGeneration !== 'string' ||
      (current.nodeGeneration !== undefined && event.nodeGeneration !== current.nodeGeneration)
    )
      return undefined;
    if (preview) return previewWatchId.value && ownsWorkspace(current) ? current : undefined;
    current.nodeGeneration ??= event.nodeGeneration;
    lifecycle.confirm(targetKey(current));
    return current;
  }

  function applySnapshot(event: Record<string, unknown>): boolean {
    if (
      event.type !== 'watch.workspace.snapshot' ||
      !isTopic(event.topic) ||
      !Number.isInteger(event.revision) ||
      (event.revision as number) < 0
    )
      return false;
    const current = identity(event);
    if (current === undefined) return false;
    const revision = event.revision as number;
    const topic = event.topic;
    if (revision <= revisions[topic]) return true;
    revisions[topic] = revision;
    if (topic === 'sessionNavigation') {
      const accepted = options.onSnapshot(
        current.nodeId,
        current.workspaceId,
        { sessionNavigation: event.payload },
        topic,
        revision,
        current.sessionNavigation
      );
      if (context !== current) return true;
      if (accepted === false) {
        failTopic(current, topic);
        return true;
      }
    }
    topicFailures[topic] = 0;
    topicStatus[topic] = 'ready';
    if (topic === 'sessions')
      options.onSnapshot(
        current.nodeId,
        current.workspaceId,
        { sessions: event.payload },
        event.topic,
        revision
      );
    else if (topic === 'files')
      options.onSnapshot(
        current.nodeId,
        current.workspaceId,
        { files: event.payload },
        event.topic,
        revision
      );
    else if (topic === 'changes')
      options.onSnapshot(
        current.nodeId,
        current.workspaceId,
        { changes: event.payload },
        event.topic,
        revision
      );
    return true;
  }

  function applyFailure(event: Record<string, unknown>): boolean {
    if (event.type !== 'watch.failed' || event.watchType !== 'workspace' || !isTopic(event.topic))
      return false;
    const current = identity(event);
    if (current === undefined) return false;
    failTopic(current, event.topic);
    return true;
  }

  function failTopic(current: WatchContext, topic: WorkspaceWatchTopic): void {
    topicStatus[topic] = 'failed';
    topicFailures[topic] += 1;
    if (topicFailures[topic] > 3) return;
    if (topicRetryTimer !== undefined) clearTimeout(topicRetryTimer);
    topicRetryTimer = setTimeout(
      () => {
        topicRetryTimer = undefined;
        if (context === current && Object.values(topicStatus).includes('failed'))
          void establish(current.workspaceId, current.directory, false);
      },
      Math.min(options.heartbeatMs, 1_000 * 2 ** (topicFailures[topic] - 1))
    );
  }

  return {
    start,
    restart,
    retryFailed,
    pause,
    stop,
    previewChange,
    previewWatchId,
    openHtmlPreview,
    topicStatus: readonly(topicStatus),
    handleEvent(value: unknown): boolean {
      if (typeof value !== 'object' || value === null) return false;
      const event = value as Record<string, unknown>;
      if (
        event.type === 'watch.workspace.html.changed' &&
        typeof event.previewId === 'string' &&
        identity(event)
      ) {
        previewChange.value = { id: event.previewId };
        return true;
      }
      return applyFailure(event) || applySnapshot(event);
    }
  };
}

function isTopic(value: unknown): value is WorkspaceWatchTopic {
  return (
    value === 'sessions' ||
    value === 'files' ||
    value === 'changes' ||
    value === 'sessionNavigation'
  );
}

export function sameNavigation(
  left: import('@myagentroam/protocol').WorkspaceSessionNavigationQuery | undefined,
  right: import('@myagentroam/protocol').WorkspaceSessionNavigationQuery | undefined
): boolean {
  return (
    left === right ||
    (left !== undefined &&
      right !== undefined &&
      left.limit === right.limit &&
      left.treeAnchor === right.treeAnchor &&
      (left.collaboration === undefined) === (right.collaboration === undefined) &&
      left.collaboration?.boardSessionId === right.collaboration?.boardSessionId &&
      left.sessionIds.length === right.sessionIds.length &&
      left.sessionIds.every((id, i) => id === right.sessionIds[i]) &&
      left.summaryAnchors.length === right.summaryAnchors.length &&
      left.summaryAnchors.every((id, i) => id === right.summaryAnchors[i]))
  );
}
