import type { NodeWorkspace } from './contracts.js';
import type { WorkspaceChangeService } from './workspace-change-service.js';
import type { WorkspaceFileService } from './workspace-file-service.js';
import type {
  WorkspaceSnapshotHandoff,
  WorkspaceWatch,
  WorkspaceWatchService
} from './workspace-watch-service.js';

export type WorkspaceWatchTopic = 'sessions' | 'files' | 'changes' | 'sessionNavigation';
export type WorkspaceWatchInvalidation = WorkspaceWatchTopic | 'collaboration';

const RESOURCE_REFRESH_INTERVAL_MS = 30_000;

export interface WorkspaceWatchSnapshotServiceOptions {
  readonly requireWorkspace: (workspaceId: unknown) => NodeWorkspace;
  readonly watch: WorkspaceWatchService;
  readonly files: WorkspaceFileService;
  readonly changes: WorkspaceChangeService;
  readonly listSessions: (
    workspaceId: string,
    sessionGroup?: import('@myagentroam/protocol').SessionGroup
  ) => Promise<unknown>;
  readonly sessionNavigation?: (
    workspaceId: string,
    query: import('@myagentroam/protocol').WorkspaceSessionNavigationQuery,
    userId?: number
  ) => Promise<unknown>;
  readonly nodeId: () => string;
  readonly emitWatchEvent: (payload: unknown) => void;
  readonly resourceRefreshIntervalMs?: number;
}

/** Owns Workspace topic reads, periodic local resources, single-flight invalidation and delivery. */
export class WorkspaceWatchSnapshotService {
  private readonly filePrewarmTimers = new Map<WorkspaceWatch, NodeJS.Timeout>();
  private readonly refreshes = new Map<string, Promise<void>>();
  private readonly dirty = new Map<string, WorkspaceWatchInvalidation>();
  // Navigation includes user-scoped data and must never share a read across leases.
  private readonly reads = new Map<string | WorkspaceWatch, Promise<unknown>>();
  // Group and navigation handoffs share payloads only between consecutive leases.
  // Source revisions determine freshness; delivery revisions identify what the page received.
  private readonly resourceSnapshots = new WeakMap<
    WorkspaceWatch,
    Partial<
      Record<
        'sessions' | 'files' | 'changes',
        {
          readonly payload: unknown;
          revision: number;
          readonly delivered: number;
          readonly watchId: string;
          readonly signature: string;
        }
      >
    >
  >();
  private resourceRefreshTimer: NodeJS.Timeout | undefined;

  constructor(private readonly options: WorkspaceWatchSnapshotServiceOptions) {}

  async initial(
    workspace: NodeWorkspace,
    watch: WorkspaceWatch,
    previous?: WorkspaceWatch,
    handoff?: WorkspaceSnapshotHandoff
  ): Promise<void> {
    if (watch.topics.files !== undefined || watch.topics.changes) this.ensureResourceRefreshTimer();
    await Promise.all(
      this.subscribedTopics(watch).map(async (topic) => {
        const revision = this.readRevision(workspace.id, topic);
        try {
          const retained =
            topic === 'sessionNavigation' ||
            previous === undefined ||
            (topic === 'sessions' && previous.topics.sessionGroup !== watch.topics.sessionGroup)
              ? undefined
              : this.resourceSnapshots.get(previous)?.[topic];
          const reusable =
            retained !== undefined &&
            retained.revision === revision &&
            !this.readActive(workspace.id, topic, watch) &&
            !this.refreshes.has(`${workspace.id}:${topic}`);
          const receipt = topic === 'sessionNavigation' ? undefined : handoff?.[topic];
          if (
            retained !== undefined &&
            receipt?.watchId === retained.watchId &&
            receipt.revision === retained.delivered
          ) {
            // Invalidation requires a read, not a new delivery if the acknowledged content is unchanged.
            this.resourceSnapshots.set(watch, {
              ...this.resourceSnapshots.get(watch),
              [topic]: retained
            });
            if (reusable) return;
          }
          const payload = reusable ? retained.payload : await this.read(workspace, topic, watch);
          if (!this.options.watch.isCurrent(watch)) return;
          if (revision !== this.readRevision(workspace.id, topic)) {
            void this.invalidate(workspace.id, topic);
            return;
          }
          this.deliver(workspace, watch, topic, payload, reusable ? retained.signature : undefined);
        } catch {
          if (revision === this.readRevision(workspace.id, topic))
            this.fail(workspace.id, watch, topic);
          else void this.invalidate(workspace.id, topic);
        }
      })
    );
  }

  prewarmFiles(workspace: NodeWorkspace, watch: WorkspaceWatch): void {
    this.cancelFilePrewarm(watch);
    const timer = setTimeout(() => {
      this.filePrewarmTimers.delete(watch);
      const needed = () => this.options.watch.isCurrent(watch) && watch.prepareFiles === true;
      if (needed()) void this.options.files.prepare(workspace, needed).catch(() => undefined);
    }, 750);
    timer.unref();
    this.filePrewarmTimers.set(watch, timer);
  }

  cancelFilePrewarm(watch: WorkspaceWatch): void {
    const timer = this.filePrewarmTimers.get(watch);
    if (timer !== undefined) clearTimeout(timer);
    this.filePrewarmTimers.delete(watch);
  }

  async invalidate(workspaceId: string, invalidation: WorkspaceWatchInvalidation): Promise<void> {
    const collaborationOnly = invalidation === 'collaboration';
    const topic = collaborationOnly ? 'sessionNavigation' : invalidation;
    if (topic === 'sessions') void this.invalidate(workspaceId, 'sessionNavigation');
    const subscribers = this.subscribers(workspaceId, topic, collaborationOnly);
    if (subscribers.length === 0) return;
    const key = `${workspaceId}:${topic}`;
    const markDirty = () => {
      // A pending full navigation refresh also covers whiteboard changes.
      if (this.dirty.get(key) !== topic) this.dirty.set(key, invalidation);
    };
    const active = this.refreshes.get(key);
    if (active !== undefined) {
      markDirty();
      return active;
    }
    if (subscribers.some((watch) => this.readActive(workspaceId, topic, watch))) markDirty();
    const refresh = this.refresh(workspaceId, topic, subscribers).catch(() => {
      for (const watch of subscribers) this.fail(workspaceId, watch, topic);
    });
    this.refreshes.set(key, refresh);
    try {
      await refresh;
    } finally {
      if (this.refreshes.get(key) === refresh) this.refreshes.delete(key);
      // Reads can outlive their leases; they must not sustain a subscriber-free microtask loop.
      const pending = this.dirty.get(key);
      this.dirty.delete(key);
      if (
        pending !== undefined &&
        this.subscribers(workspaceId, topic, pending === 'collaboration').length > 0
      )
        void this.invalidate(workspaceId, pending);
    }
  }

  ensureSnapshot(workspaceId: string, topic: WorkspaceWatchTopic): Promise<void> {
    return this.refreshes.get(`${workspaceId}:${topic}`) ?? this.invalidate(workspaceId, topic);
  }

  clear(workspaceId: string): void {
    for (const [watch, timer] of this.filePrewarmTimers)
      if (watch.workspaceId === workspaceId) {
        clearTimeout(timer);
        this.filePrewarmTimers.delete(watch);
      }
    for (const key of [...this.dirty.keys()])
      if (key.startsWith(`${workspaceId}:`)) this.dirty.delete(key);
  }

  clearAll(): void {
    for (const timer of this.filePrewarmTimers.values()) clearTimeout(timer);
    this.filePrewarmTimers.clear();
    if (this.resourceRefreshTimer !== undefined) clearInterval(this.resourceRefreshTimer);
    this.resourceRefreshTimer = undefined;
    this.dirty.clear();
  }

  private ensureResourceRefreshTimer(): void {
    if (this.resourceRefreshTimer !== undefined) return;
    this.resourceRefreshTimer = setInterval(() => {
      let active = false;
      for (const topic of ['files', 'changes'] as const) {
        const workspaceIds = this.options.watch.activeWorkspaceIds(topic);
        active ||= workspaceIds.length > 0;
        for (const workspaceId of workspaceIds) void this.invalidate(workspaceId, topic);
      }
      if (!active) {
        if (this.resourceRefreshTimer !== undefined) clearInterval(this.resourceRefreshTimer);
        this.resourceRefreshTimer = undefined;
      }
    }, this.options.resourceRefreshIntervalMs ?? RESOURCE_REFRESH_INTERVAL_MS);
    this.resourceRefreshTimer.unref();
  }

  private async refresh(
    workspaceId: string,
    topic: WorkspaceWatchTopic,
    subscribers: readonly WorkspaceWatch[]
  ): Promise<void> {
    const workspace = this.options.requireWorkspace(workspaceId);
    if (topic === 'sessionNavigation') {
      await Promise.all(
        subscribers.map(async (watch) => {
          try {
            const payload = await this.read(workspace, topic, watch);
            this.deliver(workspace, watch, topic, payload);
          } catch {
            this.fail(workspaceId, watch, topic);
          }
        })
      );
      return;
    }
    if (topic === 'changes') {
      const first = subscribers[0];
      if (first === undefined) return;
      const revision = this.readRevision(workspaceId, topic);
      let payload: unknown;
      try {
        payload = await this.read(workspace, topic, first);
      } catch (error) {
        if (revision !== this.readRevision(workspaceId, topic)) {
          void this.invalidate(workspaceId, topic);
          return;
        }
        throw error;
      }
      if (revision !== this.readRevision(workspaceId, topic)) {
        void this.invalidate(workspaceId, topic);
        return;
      }
      this.publishRefresh(workspace, subscribers, topic, payload);
      return;
    }
    const views = new Map<string, WorkspaceWatch[]>();
    for (const watch of subscribers) {
      const key =
        topic === 'files'
          ? JSON.stringify(watch.topics.files)
          : (watch.topics.sessionGroup ?? 'ALL');
      views.set(key, [...(views.get(key) ?? []), watch]);
    }
    await Promise.all(
      [...views.values()].map(async (viewSubscribers) => {
        const first = viewSubscribers[0];
        if (first === undefined) return;
        try {
          const payload = await this.read(workspace, topic, first);
          this.publishRefresh(workspace, viewSubscribers, topic, payload);
        } catch {
          for (const watch of viewSubscribers) this.fail(workspaceId, watch, topic);
        }
      })
    );
  }

  private read(
    workspace: NodeWorkspace,
    topic: WorkspaceWatchTopic,
    watch: WorkspaceWatch
  ): Promise<unknown> {
    const key = this.readKey(workspace.id, topic, watch);
    const active = this.reads.get(key);
    if (active !== undefined) return active;
    const read = (
      topic === 'sessionNavigation'
        ? this.options.sessionNavigation!(
            workspace.id,
            watch.topics.sessionNavigation!,
            watch.userId
          )
        : topic === 'sessions'
          ? this.options.listSessions(workspace.id, watch.topics.sessionGroup)
          : topic === 'changes'
            ? workspace.kind === 'GIT_WORKSPACE'
              ? this.options.changes.current(workspace)
              : Promise.resolve(
                  workspace.includeParentRepository === false
                    ? { workspace, changes: [], repositories: [] }
                    : null
                )
            : this.options.files.list(workspace, watch.topics.files!).then((files) => ({
                files,
                workspace: this.options.requireWorkspace(workspace.id)
              }))
    ).finally(() => {
      if (this.reads.get(key) === read) this.reads.delete(key);
    });
    this.reads.set(key, read);
    return read;
  }

  private publishRefresh(
    workspace: NodeWorkspace,
    subscribers: readonly WorkspaceWatch[],
    topic: Exclude<WorkspaceWatchTopic, 'sessionNavigation'>,
    payload: unknown
  ): void {
    const next = signature(payload);
    for (const watch of subscribers) this.deliver(workspace, watch, topic, payload, next);
  }

  private readRevision(workspaceId: string, topic: WorkspaceWatchTopic): number {
    return topic === 'changes' ? this.options.changes.revision(workspaceId) : 0;
  }

  private readKey(
    workspaceId: string,
    topic: WorkspaceWatchTopic,
    watch: WorkspaceWatch
  ): string | WorkspaceWatch {
    return topic === 'sessionNavigation'
      ? watch
      : topic === 'files'
        ? `${workspaceId}:files:${JSON.stringify(watch.topics.files)}`
        : `${workspaceId}:${topic}:${watch.topics.sessionGroup ?? 'ALL'}:${this.readRevision(workspaceId, topic)}`;
  }

  private viewKey(workspaceId: string, topic: WorkspaceWatchTopic, watch: WorkspaceWatch): string {
    return topic === 'sessionNavigation'
      ? `${workspaceId}:sessionNavigation:${watch.sessionHash}:${watch.workbenchConnectionId}`
      : topic === 'files'
        ? `${workspaceId}:files:${JSON.stringify(watch.topics.files)}`
        : `${workspaceId}:${topic}:${watch.topics.sessionGroup ?? 'ALL'}`;
  }

  private readActive(
    workspaceId: string,
    topic: WorkspaceWatchTopic,
    watch: WorkspaceWatch
  ): boolean {
    return this.reads.has(this.readKey(workspaceId, topic, watch));
  }

  private subscribers(
    workspaceId: string,
    topic: WorkspaceWatchTopic,
    collaborationOnly = false
  ): WorkspaceWatch[] {
    return this.options.watch
      .activeWatches(workspaceId)
      .filter((watch) =>
        topic === 'files'
          ? watch.topics.files !== undefined
          : topic === 'sessionNavigation'
            ? watch.topics.sessionNavigation !== undefined &&
              (!collaborationOnly || watch.topics.sessionNavigation.collaboration !== undefined)
            : watch.topics[topic]
      );
  }

  private subscribedTopics(watch: WorkspaceWatch): WorkspaceWatchTopic[] {
    return [
      ...(watch.topics.sessions ? (['sessions'] as const) : []),
      ...(watch.topics.sessionNavigation === undefined ? [] : (['sessionNavigation'] as const)),
      ...(watch.topics.files === undefined ? [] : (['files'] as const)),
      ...(watch.topics.changes ? (['changes'] as const) : [])
    ];
  }

  private deliver(
    workspace: NodeWorkspace,
    watch: WorkspaceWatch,
    topic: WorkspaceWatchTopic,
    payload: unknown,
    fingerprint?: string
  ): void {
    if (!this.options.watch.isCurrent(watch)) return;
    const retained =
      topic === 'sessionNavigation' ? undefined : this.resourceSnapshots.get(watch)?.[topic];
    const next = topic === 'sessionNavigation' ? undefined : (fingerprint ?? signature(payload));
    if (retained !== undefined && retained.signature === next) {
      // An unchanged read confirms freshness without creating a new delivery receipt.
      retained.revision = this.readRevision(workspace.id, topic);
      return;
    }
    const delivered = this.options.watch.nextRevision(this.viewKey(workspace.id, topic, watch));
    if (topic !== 'sessionNavigation' && next !== undefined) {
      const snapshots = this.resourceSnapshots.get(watch) ?? {};
      snapshots[topic] = {
        payload,
        delivered,
        watchId: watch.watchId,
        signature: next,
        revision: this.readRevision(workspace.id, topic)
      };
      this.resourceSnapshots.set(watch, snapshots);
    }
    this.options.emitWatchEvent({
      type: 'watch.workspace.snapshot',
      workbenchConnectionId: watch.workbenchConnectionId,
      watchId: watch.watchId,
      nodeGeneration: watch.nodeGeneration,
      nodeId: this.options.nodeId(),
      workspaceId: workspace.id,
      topic,
      revision: delivered,
      snapshotSequence: this.options.watch.nextSnapshotSequence(),
      expiresAt: watch.expiresAt,
      payload
    });
  }

  private fail(workspaceId: string, watch: WorkspaceWatch, topic: WorkspaceWatchTopic): void {
    if (!this.options.watch.isCurrent(watch)) return;
    if (topic !== 'sessionNavigation') {
      // A successful retry must clear the client failure even when content is unchanged.
      const snapshots = this.resourceSnapshots.get(watch);
      if (snapshots !== undefined) delete snapshots[topic];
    }
    this.options.emitWatchEvent({
      type: 'watch.failed',
      workbenchConnectionId: watch.workbenchConnectionId,
      watchType: 'workspace',
      watchId: watch.watchId,
      nodeGeneration: watch.nodeGeneration,
      nodeId: this.options.nodeId(),
      workspaceId,
      topic,
      code: 'WORKSPACE_WATCH_SNAPSHOT_FAILED',
      message: 'Workspace watch snapshot failed.'
    });
  }
}

function signature(payload: unknown): string {
  return JSON.stringify(payload) ?? String(payload);
}
