import { unboundAccountStorage } from './account-storage-service.js';
import {
  notificationCreatedSchema,
  notificationPreviewSchema,
  notificationTargetReadSchema,
  recentRunSchema,
  serverNotificationSchema,
  type RecentRun,
  type ServerNotification,
  type NotificationTarget
} from '@myagentroam/protocol';
import { computed, ref, watch, type Ref, type WatchStopHandle } from 'vue';
import type { WorkbenchLiveEvent } from '../service/workbench-live-service.js';
import type { WorkspaceUploadTask } from '../service/workspace-upload-service.js';
import { errorCode } from '../util/api-error.js';
import {
  activeRecentRunStatus,
  recentRunTimeReference,
  visibleRecentRun
} from '../util/notification-presentation.js';
import {
  notificationUnreadKind,
  repeatsRunAttention,
  unreadPriority,
  type NotificationUnreadKind
} from '../util/notification-unread.js';
import { translate } from './locale-preference-service.js';
import {
  createWorkbenchSystemNotificationService,
  isWorkbenchForeground
} from './workbench-system-notification-service.js';

export type { NotificationTarget, RecentRun } from '@myagentroam/protocol';

interface LocalNotificationRecord {
  readonly id: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly expiresAt: number;
  readonly read: boolean;
  readonly source: 'local';
}
export type LocalNotification = LocalNotificationRecord &
  (
    | {
        readonly kind: 'upload' | 'download';
        readonly transient?: true;
        readonly title: string;
        readonly message: string;
        readonly target?: LocalWorkspaceNotificationTarget;
        readonly action?: never;
      }
    | {
        readonly kind: 'web-update';
        readonly version: string;
        readonly action?: 'RELOAD_PAGE';
        readonly target?: never;
      }
  );
export type WorkbenchNotification =
  (ServerNotification & { readonly source: 'server'; readonly action?: never }) | LocalNotification;
export type NotificationClickHandler = (
  notification: WorkbenchNotification,
  begin: () => boolean
) => Promise<void>;
export type WorkbenchNotificationKind = WorkbenchNotification['kind'];

export interface LocalWorkspaceNotificationTarget {
  readonly targetType?: undefined;
  readonly nodeId: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly sessionName?: string;
}

export type WorkbenchNotificationTarget = NotificationTarget | LocalWorkspaceNotificationTarget;

type ActiveNotificationTarget =
  | Pick<
      Extract<NotificationTarget, { targetType: 'WORKSPACE_SESSION' }>,
      'targetType' | 'nodeId' | 'workspaceId' | 'sessionId'
    >
  | Pick<
      Extract<NotificationTarget, { targetType: 'CONVERSATION' }>,
      'targetType' | 'nodeId' | 'conversationId'
    >;

interface UnreadReminder {
  readonly kind: NotificationUnreadKind;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly sessionId?: string;
}

interface NotificationRecoveryReadiness {
  readonly target: ActiveNotificationTarget;
  readonly ready: Promise<boolean | void>;
}

interface DeferredNotificationPreview {
  readonly expiresAt: number;
  readonly timer: ReturnType<typeof setTimeout>;
  snapshotConfirmed: boolean;
  disposition?: 'show' | 'suppress';
}

export type WorkbenchNotificationInput = (
  | Omit<
      Extract<LocalNotification, { kind: 'upload' | 'download' }>,
      'createdAt' | 'updatedAt' | 'expiresAt' | 'read' | 'source'
    >
  | Omit<
      Extract<LocalNotification, { kind: 'web-update' }>,
      'createdAt' | 'updatedAt' | 'expiresAt' | 'read' | 'source'
    >
) & {
  readonly source?: 'local';
  readonly createdAt?: number;
  readonly expiresAt?: number;
  readonly read?: boolean;
};

export interface DownloadNotice {
  readonly id: string;
  readonly name: string;
  readonly status: 'running' | 'done' | 'failed' | 'cancelled';
  readonly error?: string;
}
export interface WorkbenchNotificationService {
  bindStorage(storage: Storage, physicalKey?: (key: string) => string): void;
  readonly notifications: Ref<WorkbenchNotification[]>;
  readonly unreadCount: Readonly<Ref<number>>;
  readonly previewNotificationId: Readonly<Ref<string | undefined>>;
  readonly notificationRevision: Readonly<Ref<number>>;
  readonly webUpdatePreviewId: Readonly<Ref<string | undefined>>;
  takeWebUpdatePreview(id: string): boolean;
  readonly systemNotifications: ReturnType<typeof createWorkbenchSystemNotificationService>;
  readonly recentRuns: Readonly<Ref<RecentRun[]>>;
  readonly snapshotState: Readonly<Ref<'loading' | 'ready' | 'failed'>>;
  workspaceRunActivity(nodeId: string, workspaceId: string): 'running' | undefined;
  workspaceUnreadKind(nodeId: string, workspaceId: string): NotificationUnreadKind | undefined;
  sessionUnreadKind(
    nodeId: string,
    workspaceId: string,
    sessionId: string,
    attention?: RecentRun['pendingAttention']
  ): NotificationUnreadKind | undefined;
  conversationUnreadKind(
    nodeId: string,
    conversationId: string
  ): NotificationUnreadKind | undefined;
  hasUnreadWorkspace(nodeId: string, workspaceId: string): boolean;
  workspaceTabSession(nodeId: string, workspaceId: string): string | undefined;
  hasUnreadSession(nodeId: string, workspaceId: string, sessionId: string): boolean;
  hasUnreadConversation(nodeId: string, conversationId: string): boolean;
  notify(input: WorkbenchNotificationInput): void;
  recordDownload(task: DownloadNotice): void;
  recordUpload(task: WorkspaceUploadTask): void;
  project(event: WorkbenchLiveEvent): boolean;
  projectServerMessage(message: unknown): boolean;
  load(): Promise<void>;
  /** Snapshot readiness belongs only to its captured target; failure cancels that target's read. */
  recover(readiness?: NotificationRecoveryReadiness): Promise<void>;
  openNotification(notification: WorkbenchNotification | string): Promise<void>;
  openPendingSystemNotification(): Promise<boolean>;
  markAllRead(): void;
  markRead(id: string): void;
  markSessionRead(nodeId: string, workspaceId: string, sessionId: string): Promise<void>;
  markVisibleRead(): Promise<void>;
  markConversationRead(nodeId: string, conversationId: string): void;
  clearWebUpdate(): void;
  remove(id: string): void;
  start(): Promise<void>;
  dispose(): void;
}

export type WorkbenchNotificationView = Pick<
  WorkbenchNotificationService,
  | 'notifications'
  | 'unreadCount'
  | 'previewNotificationId'
  | 'notificationRevision'
  | 'webUpdatePreviewId'
  | 'takeWebUpdatePreview'
  | 'recentRuns'
  | 'snapshotState'
  | 'sessionUnreadKind'
  | 'conversationUnreadKind'
  | 'load'
  | 'markAllRead'
  | 'remove'
>;

const TTL_MS = 24 * 60 * 60_000;
const SWEEP_MS = 5 * 60_000;

export function sweepExpiredNotificationIds(ids: Map<string, number>, now = Date.now()): void {
  for (const [id, expiresAt] of ids) {
    if (expiresAt <= now) ids.delete(id);
  }
}

function hasUnexpiredNotificationId(
  ids: Map<string, number>,
  id: string,
  now = Date.now()
): boolean {
  const expiresAt = ids.get(id);
  if (expiresAt === undefined) return false;
  if (expiresAt <= now) {
    ids.delete(id);
    return false;
  }
  return true;
}

export function createWorkbenchNotificationService(
  username: Ref<string | undefined>,
  options: {
    readonly request?: <T>(path: string, init?: RequestInit) => Promise<T>;
    readonly activeTargets?: () => readonly ActiveNotificationTarget[];
    readonly onWorkspaceRunCompleted?: (nodeId: string, workspaceId: string) => void;
    readonly navigationRevision?: () => number;
    readonly onNotificationClick?: NotificationClickHandler;
  } = {}
): WorkbenchNotificationService {
  let storage: Storage = typeof localStorage === 'undefined' ? unboundAccountStorage : localStorage;
  const notifications = ref<WorkbenchNotification[]>([]);
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  let loadGeneration = 0;
  let refreshRequested = false;
  let refreshPromise: Promise<void> | undefined;
  let recoveryPromise: Promise<void> | undefined;
  let wakeRecovery: (() => void) | undefined;
  const recoveryReadiness = new Map<
    string,
    {
      readonly target: ActiveNotificationTarget;
      readonly account: string | undefined;
      readonly ready: Promise<boolean>;
    }
  >();
  let pendingRecovery:
    | {
        readonly targets: readonly ActiveNotificationTarget[];
        readonly account: string | undefined;
      }
    | undefined;
  const pendingCreatedNotificationIds = new Map<string, number>();
  const handledCreatedNotificationIds = new Map<string, number>();
  const deferredNotificationPreviews = new Map<string, DeferredNotificationPreview>();
  const notificationRevision = ref(0);
  const previewNotificationId = ref<string>();
  const webUpdatePreviewId = ref<string>();
  let lastWebUpdatePreviewId: string | undefined;
  const pendingScenes = new Map<string, boolean>();
  const pendingTargetReads = new Map<
    string,
    { promise: Promise<void>; retry: { isCurrent: (() => boolean) | undefined } }
  >();
  let snapshotReadProjections: Array<(notification: ServerNotification) => boolean> | undefined;

  function preview(id: string): void {
    previewNotificationId.value = id;
    notificationRevision.value += 1;
  }
  const recentRuns = ref<RecentRun[]>([]);
  const snapshotState = ref<'loading' | 'ready' | 'failed'>(options.request ? 'loading' : 'ready');
  const unreadCount = computed(
    () =>
      notifications.value.filter(
        (notification) => !notification.read && notification.expiresAt > Date.now()
      ).length
  );
  const unreadByScope = computed(() => {
    const index = new Map<string, UnreadReminder[]>();
    const add = (scope: string[], reminder: UnreadReminder) => {
      const key = JSON.stringify(scope);
      const reminders = index.get(key);
      if (reminders) reminders.push(reminder);
      else index.set(key, [reminder]);
    };
    for (const notification of notifications.value) {
      if (notification.read || notification.source !== 'server') continue;
      const target = notification.target;
      const entry = {
        kind: notificationUnreadKind(notification),
        createdAt: notification.createdAt,
        expiresAt: notification.expiresAt
      };
      if (target?.targetType === 'WORKSPACE_SESSION') {
        const { nodeId, workspaceId, sessionId } = target;
        add(['workspace', nodeId, workspaceId], { ...entry, sessionId });
        add(['session', nodeId, workspaceId, sessionId], entry);
      } else if (target?.targetType === 'CONVERSATION') {
        add(['conversation', target.nodeId, target.conversationId], entry);
      }
    }
    return index;
  });
  const applicationBadge = createApplicationBadgeSynchronization(unreadCount);
  let openingNotificationCount = 0;
  let openingTarget: { click: number; key: string } | undefined;
  let notificationClickGeneration = 0;
  const systemNotifications = createWorkbenchSystemNotificationService(
    username,
    openNotification,
    options.request
  );

  function storageKey(): string | undefined {
    return username.value === undefined
      ? undefined
      : `mar.workbench.notifications.v1.${username.value}`;
  }

  function webUpdatePreviewKey(): string | undefined {
    const key = storageKey();
    return key === undefined ? undefined : `${key}.web-update-preview`;
  }

  function syncWebUpdatePreview(): void {
    const current = notifications.value.find(
      (item) => item.kind === 'web-update' && item.action === 'RELOAD_PAGE'
    );
    webUpdatePreviewId.value =
      isWorkbenchForeground() && current?.id !== lastWebUpdatePreviewId ? current?.id : undefined;
  }

  function takeWebUpdatePreview(id: string): boolean {
    if (webUpdatePreviewId.value !== id || !isWorkbenchForeground()) return false;
    webUpdatePreviewId.value = undefined;
    if (lastWebUpdatePreviewId === id) return false;
    lastWebUpdatePreviewId = id;
    const key = webUpdatePreviewKey();
    if (key !== undefined) {
      try {
        const stored: unknown = JSON.parse(storage.getItem(key) ?? 'null');
        if (
          isRecord(stored) &&
          stored.id === id &&
          typeof stored.expiresAt === 'number' &&
          stored.expiresAt > Date.now()
        )
          return false;
        storage.setItem(key, JSON.stringify({ id, expiresAt: Date.now() + TTL_MS }));
      } catch {
        // The current page still deduplicates when browser storage is unavailable.
      }
    }
    return true;
  }

  function persist(): void {
    const key = storageKey();
    if (key === undefined) return;
    try {
      storage.setItem(
        key,
        JSON.stringify(
          notifications.value.filter(
            (item) => item.kind === 'upload' || (item.kind === 'download' && !item.transient)
          )
        )
      );
    } catch {
      // Unavailable local storage does not affect notifications on the current page.
    }
  }

  function removeExpired(now = Date.now()): void {
    sweepExpiredNotificationIds(pendingCreatedNotificationIds, now);
    sweepExpiredNotificationIds(handledCreatedNotificationIds, now);
    for (const [id, deferred] of deferredNotificationPreviews) {
      if (deferred.expiresAt <= now) discardDeferredPreview(id);
    }
    for (const id of pendingScenes.keys()) {
      if (!pendingCreatedNotificationIds.has(id)) pendingScenes.delete(id);
    }
    const next = notifications.value.filter((notification) => notification.expiresAt > now);
    if (next.length !== notifications.value.length) {
      notifications.value = next;
      persist();
    }
  }

  function discardDeferredPreview(id: string): void {
    const deferred = deferredNotificationPreviews.get(id);
    if (deferred === undefined) return;
    clearTimeout(deferred.timer);
    deferredNotificationPreviews.delete(id);
  }

  function cancelDeferredPreview(id: string): void {
    const deferred = deferredNotificationPreviews.get(id);
    if (deferred === undefined) return;
    handledCreatedNotificationIds.set(id, deferred.expiresAt);
    discardDeferredPreview(id);
  }

  function settleDeferredPreview(id: string, disposition: 'show' | 'suppress'): void {
    const deferred = deferredNotificationPreviews.get(id);
    if (deferred === undefined) {
      refreshQuietly();
      return;
    }
    if (deferred.disposition === undefined || disposition === 'suppress')
      deferred.disposition = disposition;
    if (!deferred.snapshotConfirmed) return;

    const outcome = deferred.disposition;
    discardDeferredPreview(id);
    const notification = notifications.value.find(
      (item) => item.source === 'server' && item.id === id
    );
    if (
      notification?.source !== 'server' ||
      notification.read ||
      notification.expiresAt <= Date.now()
    ) {
      handledCreatedNotificationIds.set(id, deferred.expiresAt);
      return;
    }
    if (outcome === 'show') {
      if (isWorkbenchForeground()) {
        if (!isActiveTarget(notification.target)) preview(id);
      } else
        void systemNotifications.show(notification, () =>
          notifications.value.some(
            (item) =>
              item.source === 'server' &&
              item.id === id &&
              !item.read &&
              item.expiresAt > Date.now()
          )
        );
    }
    handledCreatedNotificationIds.set(id, deferred.expiresAt);
  }

  function projectDeferredPreview(value: unknown): boolean {
    const parsed = notificationPreviewSchema.safeParse(value);
    if (!parsed.success) return false;
    const event = parsed.data;
    if (event.disposition !== 'deferred') {
      settleDeferredPreview(event.notificationId, event.disposition);
      return true;
    }
    const expiresAt = event.expiresAt!;
    if (
      expiresAt <= Date.now() ||
      hasUnexpiredNotificationId(handledCreatedNotificationIds, event.notificationId)
    )
      return true;
    if (deferredNotificationPreviews.has(event.notificationId)) return true;
    const timer = setTimeout(
      () => settleDeferredPreview(event.notificationId, 'show'),
      Math.max(0, Math.min(event.deadline!, expiresAt) - Date.now()) + 500
    );
    deferredNotificationPreviews.set(event.notificationId, {
      expiresAt,
      timer,
      snapshotConfirmed: false
    });
    return true;
  }

  function restore(): void {
    const key = storageKey();
    const liveUpdate = notifications.value.filter((item) => item.kind === 'web-update');
    notifications.value = liveUpdate;
    if (key === undefined) return;
    try {
      const value = JSON.parse(storage.getItem(key) ?? '[]') as unknown;
      if (!Array.isArray(value)) return;
      notifications.value = [...liveUpdate, ...parseStoredWorkbenchNotifications(value)];
      persist();
    } catch {
      try {
        storage.removeItem(key);
      } catch {
        // A blocked store must not prevent the authenticated workspace from starting.
      }
    }
  }

  function notify(input: WorkbenchNotificationInput): void {
    const now = Date.now();
    removeExpired(now);
    if (input.kind !== 'web-update' && input.expiresAt !== undefined && input.expiresAt <= now)
      return;
    const existing = notifications.value.find((notification) => notification.id === input.id);
    if (input.kind === 'web-update' && existing !== undefined) return;
    const notification: WorkbenchNotification = {
      ...input,
      source: 'local',
      createdAt: existing?.createdAt ?? input.createdAt ?? now,
      updatedAt: now,
      expiresAt:
        input.kind === 'web-update'
          ? Number.POSITIVE_INFINITY
          : (input.expiresAt ?? existing?.expiresAt ?? now + TTL_MS),
      read: input.kind !== 'web-update'
    };
    notifications.value = withWebUpdateFirst([
      notification,
      ...notifications.value.filter(
        (item) =>
          item.id !== input.id && (input.kind !== 'web-update' || item.kind !== 'web-update')
      )
    ]);
    if (input.kind === 'web-update') {
      syncWebUpdatePreview();
      return;
    }
    persist();
    if (existing === undefined && isWorkbenchForeground()) preview(notification.id);
  }

  // Only results survive reload. A running download belongs to this page and cannot be resumed.
  function recordDownload(task: DownloadNotice): void {
    if (task.status === 'cancelled') {
      remove(task.id);
      return;
    }
    notify({
      id: task.id,
      kind: 'download',
      title: translate(
        task.status === 'done'
          ? 'activityCenter.sent'
          : task.status === 'failed'
            ? 'activityCenter.failed'
            : 'activityCenter.downloading'
      ),
      message: task.error ? task.name + ' · ' + task.error : task.name,
      ...(task.status === 'running' ? { transient: true } : {}),
      expiresAt: task.status === 'running' ? Number.POSITIVE_INFINITY : Date.now() + TTL_MS
    });
  }

  function recordUpload(task: WorkspaceUploadTask): void {
    if (task.status === 'CANCELLED') {
      remove(`upload:${task.id}`);
      return;
    }
    const terminal = task.status === 'COMPLETED' || task.status === 'FAILED';
    notify({
      id: `upload:${task.id}`,
      kind: 'upload',
      source: 'local',
      title:
        task.status === 'FAILED'
          ? translate('generated.workbenchNotificationService.fileUploadFailed')
          : task.status === 'COMPLETED'
            ? translate('generated.workbenchNotificationService.fileUploadCompleted')
            : translate('generated.workbenchNotificationService.uploadingFile'),
      message: `${task.name}${task.error === undefined ? '' : ` · ${task.error}`}`,
      target: { nodeId: task.nodeId, workspaceId: task.workspaceId },
      ...(terminal ? {} : { expiresAt: Date.now() + TTL_MS })
    });
  }

  function project(event: WorkbenchLiveEvent): boolean {
    void event;
    return false;
  }

  function applyServerSnapshot(
    result: { notifications: unknown[]; recentRuns?: unknown[] },
    confirmedReads: ReadonlyArray<(notification: ServerNotification) => boolean>
  ): void {
    const local = notifications.value.filter((notification) => notification.source !== 'server');
    notifications.value = withWebUpdateFirst(
      [
        ...result.notifications.flatMap((value) => {
          const parsed = serverNotificationSchema.safeParse(value);
          if (!parsed.success) return [];
          return [
            {
              ...parsed.data,
              read: parsed.data.read || confirmedReads.some((matches) => matches(parsed.data)),
              source: 'server' as const
            }
          ];
        }),
        ...local
      ].sort((left, right) => right.createdAt - left.createdAt)
    );
    recentRuns.value = (result.recentRuns ?? [])
      .flatMap((value) => {
        const parsed = recentRunSchema.safeParse(value);
        return parsed.success ? [parsed.data] : [];
      })
      .sort(compareRecentRuns);
  }

  function confirmPendingCreatedNotifications(): void {
    if (pendingCreatedNotificationIds.size === 0) return;
    const now = Date.now();

    for (const [id, expiresAt] of pendingCreatedNotificationIds) {
      pendingCreatedNotificationIds.delete(id);
      const foreground = pendingScenes.get(id);
      pendingScenes.delete(id);
      if (expiresAt <= now) {
        handledCreatedNotificationIds.delete(id);
        discardDeferredPreview(id);
        continue;
      }
      const notification = notifications.value.find(
        (item) => item.source === 'server' && item.id === id
      );
      if (notification !== undefined && notification.expiresAt <= now) {
        handledCreatedNotificationIds.delete(id);
        discardDeferredPreview(id);
        continue;
      }
      const deferred = deferredNotificationPreviews.get(id);
      if (deferred !== undefined) {
        if (notification?.source !== 'server' || notification.read) {
          deferred.snapshotConfirmed = true;
          settleDeferredPreview(id, 'suppress');
        } else {
          deferred.snapshotConfirmed = true;
          if (deferred.disposition !== undefined) settleDeferredPreview(id, deferred.disposition);
        }
        continue;
      }
      if (notification?.source === 'server' && !notification.read) {
        if (foreground === true && isWorkbenchForeground() && !isActiveTarget(notification.target))
          preview(id);
        if (foreground === false && !isWorkbenchForeground())
          void systemNotifications.show(notification, () =>
            notifications.value.some(
              (item) =>
                item.source === 'server' &&
                item.id === notification.id &&
                !item.read &&
                item.expiresAt > Date.now()
            )
          );
      }
      handledCreatedNotificationIds.set(id, expiresAt);
    }
  }

  async function drainRefreshes(generation: number): Promise<void> {
    while (generation === loadGeneration && refreshRequested) {
      refreshRequested = false;
      const readProjections: Array<(notification: ServerNotification) => boolean> = [];
      snapshotReadProjections = readProjections;
      let result: {
        notifications: unknown[];
        recentRuns?: unknown[];
      };
      try {
        result = await options.request!<{
          notifications: unknown[];
          recentRuns?: unknown[];
        }>('/api/notifications');
      } catch (error) {
        if (generation !== loadGeneration) return;
        if (refreshRequested) continue;
        if (snapshotState.value !== 'ready') snapshotState.value = 'failed';
        throw error;
      } finally {
        if (snapshotReadProjections === readProjections) snapshotReadProjections = undefined;
      }
      if (generation !== loadGeneration) return;
      applyServerSnapshot(result, readProjections);
      snapshotState.value = 'ready';
      applicationBadge.reconcile();
      if (!refreshRequested) confirmPendingCreatedNotifications();
    }
  }

  async function load(): Promise<void> {
    if (options.request === undefined) return;
    refreshRequested = true;
    if (refreshPromise === undefined) {
      if (snapshotState.value !== 'ready') snapshotState.value = 'loading';
      const generation = loadGeneration;
      const operation = drainRefreshes(generation);
      const tracked = operation.finally(() => {
        if (refreshPromise !== tracked) return;
        refreshPromise = undefined;
        if (generation === loadGeneration && refreshRequested) refreshQuietly();
      });
      refreshPromise = tracked;
    }
    return refreshPromise;
  }

  function refreshQuietly(): void {
    void load().catch(() => undefined);
  }

  function handleFocus(): void {
    syncWebUpdatePreview();
    if (username.value !== undefined && isWorkbenchForeground())
      void recover().catch(() => undefined);
  }

  async function openNotification(input: WorkbenchNotification | string): Promise<void> {
    const account = username.value;
    const generation = loadGeneration;
    const clickGeneration = ++notificationClickGeneration;
    const revision = options.navigationRevision?.();
    const id = typeof input === 'string' ? input : input.id;
    openingNotificationCount += 1;
    try {
      // Visible session rows already have a validated target. A slow or failed panel
      // refresh must not block navigation; ID-only system links still need resolution.
      if (
        typeof input === 'string' ||
        (input.source === 'server' && input.target.targetType === 'SCHEDULED_TASK')
      )
        await load();
      const currentAccount = () => generation === loadGeneration && account === username.value;
      // Only the latest lookup can start. Once dispatched, navigation owns supersession.
      if (
        !currentAccount() ||
        clickGeneration !== notificationClickGeneration ||
        revision !== options.navigationRevision?.()
      )
        return;
      const resolve = () =>
        notifications.value.find(
          (item) =>
            item.id === id &&
            item.expiresAt > Date.now() &&
            item.source === (typeof input === 'string' ? 'server' : input.source)
        );
      const notification = resolve();
      if (!notification) return;
      // ID-only system links resolve the current destination. Visible rows must
      // still point to the clicked destination before and after confirmation.
      const clicked = typeof input === 'string' ? notification : input;
      const key = targetKey(clicked.target);
      const matches = (row: WorkbenchNotification | undefined) =>
        row && row.action === clicked.action && targetKey(row.target) === key;
      if (!matches(notification)) return;
      const begin = () => {
        if (!currentAccount() || !matches(resolve())) return false;
        if (notification.source === 'server' && notification.target.targetType !== 'SCHEDULED_TASK')
          openingTarget = { click: clickGeneration, key };
        else markRead(notification.id);
        return true;
      };
      if (options.onNotificationClick) await options.onNotificationClick(notification, begin);
      else begin();
    } finally {
      if (openingTarget?.click === clickGeneration) openingTarget = undefined;
      if (generation === loadGeneration) openingNotificationCount -= 1;
    }
  }

  function recover(readiness?: NotificationRecoveryReadiness): Promise<void> {
    const account = username.value;
    for (const [key, dependency] of recoveryReadiness) {
      if (dependency.account !== account) recoveryReadiness.delete(key);
    }
    if (readiness !== undefined) {
      const key = targetKey(readiness.target);
      const ready = readiness.ready.then(
        (completed) => completed !== false,
        () => false
      );
      const dependency = {
        target: { ...readiness.target },
        account,
        // The snapshot owner already waits for scheduled, in-flight and queued refreshes.
        ready
      };
      recoveryReadiness.set(key, dependency);
      void dependency.ready.then(() => {
        if (recoveryPromise === undefined && recoveryReadiness.get(key) === dependency)
          recoveryReadiness.delete(key);
      });
    }
    // Deferring reads must preserve a pending gate, but not retain an obsolete settled gate.
    if (openingNotificationCount > 0 || systemNotifications.hasPending()) return load();
    const targets = isWorkbenchForeground() ? (options.activeTargets?.() ?? []) : [];
    const inherited = [...recoveryReadiness.values()]
      .filter((entry) => entry.account === account)
      .map((entry) => entry.target);
    pendingRecovery = {
      // Focus recovery cannot erase or bypass a captured target's own snapshot dependency.
      targets: [
        ...new Map(
          [...inherited, ...targets].map((target) => [targetKey(target), { ...target }])
        ).values()
      ],
      account
    };
    wakeRecovery?.();
    if (recoveryPromise !== undefined) return recoveryPromise;
    const generation = loadGeneration;
    const consumedReadiness: typeof recoveryReadiness = new Map();
    const operation = (async () => {
      const reads = new Map<Promise<void>, string | undefined>();
      let failure: unknown;
      while (generation === loadGeneration) {
        for (const [read, account] of reads) {
          if (account !== username.value) reads.delete(read);
        }
        if (pendingRecovery === undefined) {
          if (reads.size === 0) {
            if (failure !== undefined) throw failure;
            return;
          }
          // A new focus/reconnect request can start independent targets while another waits.
          await Promise.race([
            ...reads.keys(),
            new Promise<void>((resolve) => {
              wakeRecovery = resolve;
            })
          ]);
          if (generation === loadGeneration) wakeRecovery = undefined;
          continue;
        }
        const { targets: active, account } = pendingRecovery;
        pendingRecovery = undefined;
        let snapshotLoaded = false;
        try {
          await load();
          snapshotLoaded = true;
          failure = undefined;
        } catch (error) {
          if (generation !== loadGeneration) return;
          if (pendingRecovery !== undefined) continue;
          // A failed list must not discard dependencies still held by another target.
          failure = error;
        }
        for (const target of active) {
          const operation = (async () => {
            const key = targetKey(target);
            let dependency: ReturnType<typeof recoveryReadiness.get>;
            do {
              if (generation !== loadGeneration || account !== username.value) return;
              dependency = recoveryReadiness.get(key);
              if (dependency !== undefined && dependency.account === account) {
                consumedReadiness.set(key, dependency);
                if (!(await dependency.ready)) return;
              }
            } while (dependency !== recoveryReadiness.get(key));
            if (snapshotLoaded) await readVisibleTargets([target], account, generation);
          })();
          const reading = operation.finally(() => reads.delete(reading));
          reads.set(reading, account);
        }
      }
    })();
    const tracked = operation.finally(() => {
      if (recoveryPromise !== tracked) return;
      recoveryPromise = undefined;
      // Deferred navigation may register a newer gate that this recovery never consumed.
      for (const [key, dependency] of consumedReadiness) {
        if (recoveryReadiness.get(key) === dependency) recoveryReadiness.delete(key);
      }
      wakeRecovery = undefined;
    });
    recoveryPromise = tracked;
    return tracked;
  }

  function requestAndRefresh(
    path: string,
    init: RequestInit,
    retryOnFailure = false,
    isCurrent: () => boolean = () => true
  ): Promise<void> {
    if (options.request === undefined) return Promise.resolve();
    const generation = loadGeneration;
    return options
      .request(path, init)
      .catch(async (error: unknown) => {
        if (
          retryOnFailure &&
          generation === loadGeneration &&
          isCurrent() &&
          errorCode(error) !== 'UNAUTHENTICATED' &&
          !(error instanceof Error && error.name === 'AbortError')
        )
          await options.request!(path, init).catch(() => undefined);
      })
      .then(() => {
        if (generation === loadGeneration) return load().catch(() => undefined);
      });
  }

  function projectServerMessage(value: unknown): boolean {
    const read = notificationTargetReadSchema.safeParse(value);
    if (read.success) {
      const message = read.data;
      const notificationIds = new Set(message.notificationIds);
      for (const id of notificationIds) cancelDeferredPreview(id);
      projectConfirmedRead((notification) => {
        const target = notification.target;
        if (!notificationIds.has(notification.id) || target.nodeId !== message.nodeId) return false;
        return message.type === 'notification.session-read'
          ? target.targetType === 'WORKSPACE_SESSION' &&
              target.workspaceId === message.workspaceId &&
              target.sessionId === message.sessionId
          : target.targetType === 'CONVERSATION' &&
              target.conversationId === message.conversationId;
      });
      return true;
    }
    if (projectDeferredPreview(value)) return true;
    if (isRecord(value) && typeof value.type === 'string' && value.type.startsWith('recent-run.')) {
      refreshQuietly();
      return true;
    }
    if (
      !isRecord(value) ||
      typeof value.type !== 'string' ||
      !value.type.startsWith('notification.')
    )
      return false;
    const parsed =
      value.type === 'notification.created'
        ? notificationCreatedSchema.safeParse(value)
        : undefined;
    if (parsed?.success) {
      const notification = parsed.data.notification;
      const now = Date.now();
      if (notification.expiresAt <= now) {
        discardDeferredPreview(notification.id);
        refreshQuietly();
        return true;
      }
      if (
        hasUnexpiredNotificationId(handledCreatedNotificationIds, notification.id, now) ||
        hasUnexpiredNotificationId(pendingCreatedNotificationIds, notification.id, now)
      ) {
        refreshQuietly();
        return true;
      }
      if (notification.kind === 'run' && notification.target.targetType === 'WORKSPACE_SESSION')
        options.onWorkspaceRunCompleted?.(
          notification.target.nodeId,
          notification.target.workspaceId
        );
      const active = isWorkbenchForeground() && isActiveTarget(notification.target);
      if (active && !notification.read) {
        discardDeferredPreview(notification.id);
        handledCreatedNotificationIds.set(notification.id, notification.expiresAt);
        requestAndRefresh(
          `/api/notifications/${encodeURIComponent(notification.id)}/read`,
          {
            method: 'POST',
            body: '{}'
          },
          true,
          () =>
            openingNotificationCount === 0 &&
            !systemNotifications.hasPending() &&
            isWorkbenchForeground() &&
            notification.expiresAt > Date.now() &&
            isActiveTarget(notification.target)
        );
        return true;
      }
      if (notification.read) {
        discardDeferredPreview(notification.id);
        handledCreatedNotificationIds.set(notification.id, notification.expiresAt);
        refreshQuietly();
        return true;
      }
      if (!deferredNotificationPreviews.has(notification.id))
        pendingScenes.set(notification.id, isWorkbenchForeground());
      pendingCreatedNotificationIds.set(notification.id, notification.expiresAt);
      void load().catch(() => undefined);
      return true;
    }
    refreshQuietly();
    return true;
  }

  // Navigation and foreground reads identify destinations by resource IDs, not labels.
  function targetKey(
    target: WorkbenchNotificationTarget | ActiveNotificationTarget | undefined
  ): string {
    if (!target) return 'none';
    if (target.targetType === 'SCHEDULED_TASK')
      return JSON.stringify([
        target.targetType,
        target.nodeId,
        target.workspaceId,
        target.taskId,
        target.reference.kind,
        target.reference.id
      ]);
    return JSON.stringify(
      target.targetType === 'CONVERSATION'
        ? [target.targetType, target.nodeId, target.conversationId]
        : [target.targetType, target.nodeId, target.workspaceId, target.sessionId]
    );
  }

  function isActiveTarget(target: WorkbenchNotificationTarget | ActiveNotificationTarget): boolean {
    if (target.targetType === undefined || target.targetType === 'SCHEDULED_TASK') return false;
    return (options.activeTargets?.() ?? []).some((active) => {
      if (target.targetType === 'CONVERSATION')
        return (
          active.targetType === 'CONVERSATION' &&
          active.nodeId === target.nodeId &&
          active.conversationId === target.conversationId
        );
      return (
        active.targetType === 'WORKSPACE_SESSION' &&
        active.nodeId === target.nodeId &&
        active.workspaceId === target.workspaceId &&
        active.sessionId === target.sessionId
      );
    });
  }

  function markAllRead(): void {
    const unread = notifications.value.filter((notification) => !notification.read);
    const localUnread = unread.filter(
      (notification) => notification.source === 'local' && notification.kind !== 'web-update'
    );
    if (localUnread.length > 0) {
      const localIds = new Set(localUnread.map((notification) => notification.id));
      notifications.value = notifications.value.map((notification) =>
        localIds.has(notification.id) ? { ...notification, read: true } : notification
      );
      persist();
    }
    if (options.request !== undefined)
      requestAndRefresh('/api/notifications/read-all', { method: 'POST', body: '{}' });
  }

  function markRead(id: string): void {
    const notification = notifications.value.find((item) => item.id === id);
    if (notification === undefined || notification.read || notification.kind === 'web-update')
      return;
    if (notification.source === 'server') {
      requestAndRefresh(`/api/notifications/${encodeURIComponent(id)}/read`, {
        method: 'POST',
        body: '{}'
      });
      return;
    }
    notifications.value = notifications.value.map((item) =>
      item.id === id ? { ...item, read: true } : item
    );
    persist();
  }

  function workspaceRunActivity(nodeId: string, workspaceId: string): 'running' | undefined {
    return recentRuns.value.some(
      (run) =>
        run.nodeId === nodeId &&
        run.workspaceId === workspaceId &&
        visibleRecentRun(run) &&
        activeRecentRunStatus(run.status)
    )
      ? 'running'
      : undefined;
  }

  function leadingUnread(
    scope: string[],
    attention?: RecentRun['pendingAttention']
  ): UnreadReminder | undefined {
    const now = Date.now();
    let selected: UnreadReminder | undefined;
    // Resolve expiry at lookup time, even between notification sweeps.
    for (const entry of unreadByScope.value.get(JSON.stringify(scope)) ?? []) {
      if (entry.expiresAt <= now || repeatsRunAttention(entry.kind, attention)) continue;
      const priority = unreadPriority(entry.kind);
      const current = selected === undefined ? Infinity : unreadPriority(selected.kind);
      if (
        selected === undefined ||
        priority < current ||
        (priority === current && entry.createdAt > selected.createdAt)
      )
        selected = entry;
    }
    return selected;
  }

  function workspaceUnreadKind(
    nodeId: string,
    workspaceId: string
  ): NotificationUnreadKind | undefined {
    return leadingUnread(['workspace', nodeId, workspaceId])?.kind;
  }

  function hasUnreadWorkspace(nodeId: string, workspaceId: string): boolean {
    return workspaceUnreadKind(nodeId, workspaceId) !== undefined;
  }

  function firstUnreadWorkspaceSession(nodeId: string, workspaceId: string): string | undefined {
    return leadingUnread(['workspace', nodeId, workspaceId])?.sessionId;
  }

  function sessionUnreadKind(
    nodeId: string,
    workspaceId: string,
    sessionId: string,
    attention?: RecentRun['pendingAttention']
  ): NotificationUnreadKind | undefined {
    return leadingUnread(['session', nodeId, workspaceId, sessionId], attention)?.kind;
  }

  function hasUnreadSession(nodeId: string, workspaceId: string, sessionId: string): boolean {
    return sessionUnreadKind(nodeId, workspaceId, sessionId) !== undefined;
  }

  function markSessionRead(nodeId: string, workspaceId: string, sessionId: string): Promise<void> {
    return readTarget({ targetType: 'WORKSPACE_SESSION', nodeId, workspaceId, sessionId });
  }

  async function readVisibleTargets(
    targets: readonly ActiveNotificationTarget[],
    account: string | undefined,
    generation: number
  ): Promise<void> {
    await Promise.all(
      targets.map(async (target) => {
        const canRead = () =>
          generation === loadGeneration &&
          openingNotificationCount === 0 &&
          account === username.value &&
          isActiveTarget(target) &&
          isWorkbenchForeground();
        if (!canRead()) return;
        const unread =
          target.targetType === 'WORKSPACE_SESSION'
            ? hasUnreadSession(target.nodeId, target.workspaceId, target.sessionId)
            : hasUnreadConversation(target.nodeId, target.conversationId);
        if (unread) await readTarget(target, true, canRead);
      })
    );
  }

  function markVisibleRead(): Promise<void> {
    return readVisibleTargets(options.activeTargets?.() ?? [], username.value, loadGeneration);
  }

  function conversationUnreadKind(
    nodeId: string,
    conversationId: string
  ): NotificationUnreadKind | undefined {
    return leadingUnread(['conversation', nodeId, conversationId])?.kind;
  }

  function hasUnreadConversation(nodeId: string, conversationId: string): boolean {
    return conversationUnreadKind(nodeId, conversationId) !== undefined;
  }

  function markConversationRead(nodeId: string, conversationId: string): void {
    void readTarget({ targetType: 'CONVERSATION', nodeId, conversationId });
  }

  function readTarget(
    target: ActiveNotificationTarget,
    retryOnFailure = false,
    isCurrent?: () => boolean
  ): Promise<void> {
    const key = targetKey(target);
    if (
      (openingNotificationCount > 0 && openingTarget?.key !== key) ||
      systemNotifications.hasPending() ||
      !isWorkbenchForeground()
    )
      return Promise.resolve();
    const { nodeId } = target;
    const workspace = target.targetType === 'WORKSPACE_SESSION';
    const unread = workspace
      ? hasUnreadSession(nodeId, target.workspaceId, target.sessionId)
      : hasUnreadConversation(nodeId, target.conversationId);
    if (!unread || options.request === undefined) return Promise.resolve();
    const body = workspace
      ? { nodeId, workspaceId: target.workspaceId, sessionId: target.sessionId }
      : { nodeId, conversationId: target.conversationId };
    const pending = pendingTargetReads.get(key);
    if (pending !== undefined) {
      if (retryOnFailure) pending.retry.isCurrent = isCurrent ?? (() => true);
      return pending.promise;
    }
    const retry = { isCurrent: retryOnFailure ? (isCurrent ?? (() => true)) : undefined };
    const covered = new Map(
      notifications.value.flatMap((notification) => {
        if (notification.source !== 'server' || notification.read) return [];
        const current = notification.target;
        const matches =
          current.nodeId === nodeId &&
          (workspace
            ? current.targetType === 'WORKSPACE_SESSION' &&
              current.workspaceId === target.workspaceId &&
              current.sessionId === target.sessionId
            : current.targetType === 'CONVERSATION' &&
              current.conversationId === target.conversationId);
        return matches ? [[notification.id, notification.updatedAt] as const] : [];
      })
    );
    const generation = loadGeneration;
    const operation = (async () => {
      const path = `/api/notifications/${workspace ? 'session' : 'conversation'}/read`;
      const init = { method: 'POST', body: JSON.stringify(body) };
      try {
        try {
          await options.request!(path, init);
        } catch (error) {
          if (
            generation !== loadGeneration ||
            retry.isCurrent?.() !== true ||
            errorCode(error) === 'UNAUTHENTICATED' ||
            (error instanceof Error && error.name === 'AbortError')
          )
            return;
          await options.request!(path, init);
        }
        if (generation === loadGeneration)
          projectConfirmedRead(
            (notification) => covered.get(notification.id) === notification.updatedAt
          );
      } catch {
        // Retain unread state; connection or focus recovery can retry the target.
      }
    })();
    const tracked = operation.finally(() => {
      if (pendingTargetReads.get(key)?.promise === tracked) pendingTargetReads.delete(key);
    });
    pendingTargetReads.set(key, { promise: tracked, retry });
    return tracked;
  }

  function projectConfirmedRead(matches: (notification: ServerNotification) => boolean): void {
    snapshotReadProjections?.push(matches);
    const confirmedIds = new Set<string>();
    notifications.value = notifications.value.map((notification) => {
      if (notification.source !== 'server' || notification.read || !matches(notification))
        return notification;
      confirmedIds.add(notification.id);
      return { ...notification, read: true };
    });
    for (const id of confirmedIds) cancelDeferredPreview(id);
    applicationBadge.reconcile();
  }

  function remove(id: string): void {
    const notification = notifications.value.find((item) => item.id === id);
    if (notification === undefined || notification.kind === 'web-update') return;
    if (notification.source === 'server') {
      requestAndRefresh(`/api/notifications/${encodeURIComponent(id)}`, { method: 'DELETE' });
      return;
    }
    notifications.value = notifications.value.filter((item) => item.id !== id);
    persist();
  }

  function clearWebUpdate(): void {
    const next = notifications.value.filter((notification) => notification.kind !== 'web-update');
    if (next.length === notifications.value.length) return;
    notifications.value = next;
    webUpdatePreviewId.value = undefined;
  }

  async function start(): Promise<void> {
    const generation = loadGeneration;
    systemNotifications.start();
    applicationBadge.start();
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', handleFocus);
      window.addEventListener('blur', syncWebUpdatePreview);
    }
    if (typeof document !== 'undefined')
      document.addEventListener?.('visibilitychange', syncWebUpdatePreview);
    restore();
    syncWebUpdatePreview();
    await load().catch(() => undefined);
    if (generation === loadGeneration && sweepTimer === undefined)
      sweepTimer = setInterval(removeExpired, SWEEP_MS);
  }

  function dispose(): void {
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('blur', syncWebUpdatePreview);
    }
    if (typeof document !== 'undefined')
      document.removeEventListener?.('visibilitychange', syncWebUpdatePreview);
    systemNotifications.dispose();
    openingNotificationCount = 0;
    openingTarget = undefined;
    applicationBadge.dispose();
    loadGeneration += 1;
    refreshRequested = false;
    refreshPromise = undefined;
    recoveryPromise = undefined;
    pendingRecovery = undefined;
    recoveryReadiness.clear();
    wakeRecovery?.();
    wakeRecovery = undefined;
    pendingTargetReads.clear();
    snapshotReadProjections = undefined;
    pendingCreatedNotificationIds.clear();
    pendingScenes.clear();
    for (const id of deferredNotificationPreviews.keys()) discardDeferredPreview(id);
    previewNotificationId.value = undefined;
    webUpdatePreviewId.value = undefined;
    lastWebUpdatePreviewId = undefined;
    handledCreatedNotificationIds.clear();
    notifications.value = [];
    recentRuns.value = [];
    snapshotState.value = options.request ? 'loading' : 'ready';
    if (sweepTimer !== undefined) clearInterval(sweepTimer);
    sweepTimer = undefined;
  }

  return {
    bindStorage: (next: Storage, physicalKey: (key: string) => string = (key) => key) => {
      storage = next;
      systemNotifications.bindStorage(next, physicalKey);
    },
    notifications,
    recentRuns,
    snapshotState,
    unreadCount,
    notificationRevision,
    previewNotificationId,
    webUpdatePreviewId,
    takeWebUpdatePreview,
    systemNotifications,
    workspaceRunActivity,
    workspaceUnreadKind,
    sessionUnreadKind,
    conversationUnreadKind,
    hasUnreadWorkspace,
    workspaceTabSession: firstUnreadWorkspaceSession,
    hasUnreadSession,
    hasUnreadConversation,
    notify,
    recordUpload,
    recordDownload,
    project,
    projectServerMessage,
    load,
    recover,
    openNotification,
    openPendingSystemNotification: systemNotifications.openPending,
    markAllRead,
    markRead,
    markSessionRead,
    markVisibleRead,
    markConversationRead,
    clearWebUpdate,
    remove,
    start,
    dispose
  };
}

function createApplicationBadgeSynchronization(unreadCount: Readonly<Ref<number>>) {
  let stop: WatchStopHandle | undefined;
  let pendingCount: number | undefined;
  let applying = false;

  async function applyPending(): Promise<void> {
    applying = true;
    while (pendingCount !== undefined) {
      const count = pendingCount;
      pendingCount = undefined;
      if (typeof navigator === 'undefined') continue;
      const badgeNavigator = navigator as Navigator & {
        readonly setAppBadge?: (contents?: number) => Promise<void>;
        readonly clearAppBadge?: () => Promise<void>;
      };
      try {
        if (count > 0) await badgeNavigator.setAppBadge?.(count);
        else if (badgeNavigator.clearAppBadge !== undefined) await badgeNavigator.clearAppBadge();
        else await badgeNavigator.setAppBadge?.(0);
      } catch {
        // A later count change, Server refresh, or focus will retry the latest badge.
      }
    }
    applying = false;
  }

  function sync(count: number): void {
    pendingCount = count;
    if (!applying) void applyPending();
  }

  function reconcile(): void {
    if (stop !== undefined) sync(unreadCount.value);
  }

  function start(): void {
    if (stop !== undefined) return;
    stop = watch(unreadCount, sync, { immediate: true });
    if (typeof window !== 'undefined') window.addEventListener('focus', reconcile);
  }

  function dispose(): void {
    if (typeof window !== 'undefined') window.removeEventListener('focus', reconcile);
    stop?.();
    stop = undefined;
    sync(0);
  }

  return { start, reconcile, dispose };
}

function compareRecentRuns(left: RecentRun, right: RecentRun): number {
  return (
    Number(right.pendingAttention !== undefined) - Number(left.pendingAttention !== undefined) ||
    Number(activeRecentRunStatus(right.status)) - Number(activeRecentRunStatus(left.status)) ||
    recentRunTimeReference(right) - recentRunTimeReference(left) ||
    right.createdAt - left.createdAt ||
    right.runId.localeCompare(left.runId)
  );
}

export function parseStoredWorkbenchNotifications(
  value: unknown,
  now = Date.now()
): WorkbenchNotification[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(isNotification)
    .filter((item) => item.expiresAt > now)
    .map((item) => ({ ...item, source: 'local', read: true }));
}

function isNotification(value: unknown): value is LocalNotification {
  if (!isRecord(value)) return false;
  return (
    (value.kind === 'upload' ||
      (value.kind === 'download' && value.transient === undefined && value.target === undefined)) &&
    typeof value.id === 'string' &&
    typeof value.title === 'string' &&
    typeof value.message === 'string' &&
    typeof value.createdAt === 'number' &&
    typeof value.updatedAt === 'number' &&
    typeof value.expiresAt === 'number' &&
    typeof value.read === 'boolean' &&
    value.action === undefined &&
    (value.target === undefined || isNotificationTarget(value.target))
  );
}

function isNotificationTarget(value: unknown): value is LocalWorkspaceNotificationTarget {
  if (!isRecord(value) || typeof value.nodeId !== 'string') return false;
  return (
    value.targetType === undefined &&
    value.conversationId === undefined &&
    (value.workspaceId === undefined || typeof value.workspaceId === 'string') &&
    (value.sessionId === undefined || typeof value.sessionId === 'string') &&
    (value.sessionName === undefined || typeof value.sessionName === 'string')
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function withWebUpdateFirst(notifications: WorkbenchNotification[]): WorkbenchNotification[] {
  const index = notifications.findIndex((item) => item.kind === 'web-update');
  if (index > 0) notifications.unshift(...notifications.splice(index, 1));
  return notifications;
}

function webUpdateNotificationId(update: { version: string; buildId: string }): string {
  return `web-update:${update.version}:${update.buildId}`;
}

/** Owns the application-update subscription and its notification actions. */
export function createWorkbenchWebUpdateService(options: {
  readonly application: import('./pwa-application-service.js').PwaApplicationService | undefined;
  readonly notifications: Pick<
    ReturnType<typeof createWorkbenchNotificationService>,
    'notifications' | 'notify' | 'clearWebUpdate'
  >;
  readonly message: import('../model/message-feedback.js').MessageFeedback;
}) {
  const state = options.application?.state ?? ref({ offline: 'online' as const, checked: false });
  const checking = ref(false);
  let unsubscribe: (() => void) | undefined;
  function start(): void {
    if (unsubscribe !== undefined || options.application === undefined) return;
    unsubscribe = options.application.subscribe((value) => {
      if (!value.checked) return;
      if (value.update !== undefined) {
        options.notifications.notify({
          id: webUpdateNotificationId(value.update),
          kind: 'web-update',
          source: 'local',
          version: value.update.version,
          action: 'RELOAD_PAGE'
        });
        return;
      }
      const pending =
        value.unavailableUpdate ?? (value.reload?.action === 'reload' ? value.reload : undefined);
      if (
        pending === undefined ||
        !options.notifications.notifications.value.some(
          (item) => item.id === webUpdateNotificationId(pending)
        )
      )
        options.notifications.clearWebUpdate();
    });
  }
  function stop(): void {
    unsubscribe?.();
    unsubscribe = undefined;
  }
  async function check(): Promise<void> {
    if (checking.value || options.application === undefined) return;
    checking.value = true;
    try {
      await options.application.checkForUpdate();
      const current = options.application.state.value;
      options.message(
        translate(
          current.update
            ? 'webUpdate.available'
            : current.reload
              ? 'webUpdate.reloadAvailable'
              : 'webUpdate.upToDate'
        ),
        'info'
      );
    } catch (error) {
      options.message(translate('webUpdate.checkFailed'), 'error', error);
    } finally {
      checking.value = false;
    }
  }
  async function apply(): Promise<void> {
    if ((await options.application?.applyUpdate()) !== 'APPLIED')
      options.message(translate('webUpdate.unavailable'), 'warning');
  }
  return { state, checking, start, stop, check, apply };
}

export interface WorkbenchNotificationsView {
  notifications: Ref<WorkbenchNotification[], WorkbenchNotification[]>;
  unreadCount: Readonly<Ref<number, number>>;
  previewNotificationId: Readonly<Ref<string | undefined, string | undefined>>;
  notificationRevision: Readonly<Ref<number, number>>;
  webUpdatePreviewId: Readonly<Ref<string | undefined>>;
  takeWebUpdatePreview: (id: string) => boolean;
  recentRuns: Readonly<Ref<RecentRun[], RecentRun[]>>;
  snapshotState: WorkbenchNotificationService['snapshotState'];
  load: () => Promise<void>;
  markAllRead: () => void;
  remove: (id: string) => void;
  systemNotifications: ReturnType<typeof createWorkbenchNotificationService>['systemNotifications'];
  workspaceRunActivity: WorkbenchNotificationService['workspaceRunActivity'];
  workspaceUnreadKind: WorkbenchNotificationService['workspaceUnreadKind'];
  sessionUnreadKind: WorkbenchNotificationService['sessionUnreadKind'];
  conversationUnreadKind: WorkbenchNotificationService['conversationUnreadKind'];
}

export function createWorkbenchVisibleSessions(input: {
  readonly workspaceTarget: Readonly<
    Ref<import('../model/workbench.js').WorkspaceTarget | undefined>
  >;
  readonly selectedWorkspace: Readonly<Ref<import('../model/workbench.js').Workspace | undefined>>;
  readonly workspaceHost: Readonly<Ref<import('../model/workbench.js').NodeSummary | undefined>>;
  readonly view: Readonly<Ref<string>>;
  readonly mainSurfaceVisible: Readonly<Ref<boolean>>;
  readonly draftSessionOpen: Readonly<Ref<boolean>>;
  readonly selectedSessionId: Readonly<Ref<string | undefined>>;
  readonly mainLoading: Readonly<Ref<boolean>>;
  readonly asideVisible: Readonly<Ref<boolean>>;
  readonly asideTarget: Readonly<
    Ref<
      | { readonly nodeId: string; readonly workspaceId: string; readonly sessionId: string }
      | undefined
    >
  >;
  readonly asideLoading: Readonly<Ref<boolean>>;
  readonly markSessionRead: (
    nodeId: string,
    workspaceId: string,
    sessionId: string
  ) => void | Promise<void>;
}) {
  const {
    workspaceTarget,
    selectedWorkspace,
    workspaceHost,
    view,
    mainSurfaceVisible,
    draftSessionOpen,
    selectedSessionId,
    asideVisible,
    asideTarget,
    asideLoading
  } = input;
  function visibleWorkspaceNotificationTargets(includeLoading = false): readonly {
    nodeId: string;
    workspaceId: string;
    sessionId: string;
  }[] {
    const workspace = workspaceTarget.value;
    if (
      view.value !== 'nodes' ||
      workspace === undefined ||
      selectedWorkspace.value === undefined ||
      workspaceHost.value?.connected === false
    )
      return [];
    const targets: { nodeId: string; workspaceId: string; sessionId: string }[] = [];
    if (
      mainSurfaceVisible.value &&
      !draftSessionOpen.value &&
      selectedSessionId.value !== undefined &&
      (includeLoading || !input.mainLoading.value)
    )
      targets.push({ ...workspace, sessionId: selectedSessionId.value });
    if (
      asideVisible.value &&
      asideTarget.value !== undefined &&
      (includeLoading || !asideLoading.value) &&
      !targets.some((target) => target.sessionId === asideTarget.value?.sessionId)
    )
      targets.push({
        nodeId: asideTarget.value.nodeId,
        workspaceId: asideTarget.value.workspaceId,
        sessionId: asideTarget.value.sessionId
      });
    return targets;
  }
  function markVisibleSessionRead(
    nodeId: string,
    workspaceId: string,
    sessionId: string
  ): void | Promise<void> {
    if (
      visibleWorkspaceNotificationTargets(true).some(
        (target) =>
          target.nodeId === nodeId &&
          target.workspaceId === workspaceId &&
          target.sessionId === sessionId
      )
    )
      return input.markSessionRead(nodeId, workspaceId, sessionId);
  }

  return { targets: visibleWorkspaceNotificationTargets, markRead: markVisibleSessionRead };
}
