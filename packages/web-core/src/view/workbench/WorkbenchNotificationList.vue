<script setup lang="ts">
import {
  downloads as downloadTasks,
  dismissTransfer,
  transferProgress,
  type DownloadTask
} from '../../service/mobile-file-transfer.js';
import NotificationUnreadBadge from '../session/NotificationUnreadBadge.vue';
import '../session/session-markers.css';
import './activity-list.css';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarProgress } from '@myagentroam/mar-ui/progress';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { notificationUnreadKind, unreadPriority } from '../../util/notification-unread.js';
import {
  computed,
  onBeforeUnmount,
  onBeforeUpdate,
  onMounted,
  onUpdated,
  ref,
  shallowRef,
  useId
} from 'vue';
import { formatDateTime as notificationTime } from '../../util/time-presentation.js';
import { translate } from '../../service/locale-preference-service.js';
import { fileSizeLabel } from '../../util/file-presentation.js';
import type { WorkspaceUploadTask } from '../../service/workspace-upload-service.js';
import type {
  WorkbenchNotification,
  WorkbenchNotificationView
} from '../../service/workbench-notification-service.js';

const props = defineProps<{
  service: WorkbenchNotificationView;
  uploads: readonly WorkspaceUploadTask[];
  statusLabel: (task: WorkspaceUploadTask) => string;
  previewId?: string | undefined;
}>();
const emit = defineEmits<{
  openNotification: [notification: WorkbenchNotification];
  retryUpload: [task: WorkspaceUploadTask];
  cancelUpload: [task: WorkspaceUploadTask];
  removeUpload: [task: WorkspaceUploadTask];
}>();
function downloadStatus(task: DownloadTask) {
  switch (task.status) {
    case 'running':
      return translate('activityCenter.downloading');
    case 'failed':
      return translate('activityCenter.failed');
  }
}
const downloads = computed(() =>
  downloadTasks.value.filter((task) => props.previewId === undefined || task.id === props.previewId)
);
const transferTasks = computed(() =>
  props.uploads.filter(
    (task) =>
      ['QUEUED', 'UPLOADING', 'FAILED', 'INTERRUPTED'].includes(task.status) &&
      (props.previewId === undefined || `upload:${task.id}` === props.previewId)
  )
);
const visibleNotifications = computed(() => {
  const taskIds = new Set([
    ...transferTasks.value.map((task) => `upload:${task.id}`),
    ...downloads.value.map((task) => task.id)
  ]);
  return props.service.notifications.value.filter(
    (item) =>
      !taskIds.has(item.id) && (props.previewId === undefined || item.id === props.previewId)
  );
});

const notificationRows = computed(() => {
  const now = Date.now();
  return visibleNotifications.value
    .map((notification) => {
      const tag =
        notification.read || notification.expiresAt <= now
          ? undefined
          : notificationUnreadKind(notification);
      return { notification, tag, priority: tag === undefined ? Infinity : unreadPriority(tag) };
    })
    .sort(
      (left, right) =>
        left.priority - right.priority || right.notification.createdAt - left.notification.createdAt
    );
});
const notificationGroups = computed(() => [
  {
    kind: 'updates',
    items: notificationRows.value.filter(({ notification }) => notification.kind === 'web-update')
  },
  { kind: 'transfers', items: [] },
  {
    kind: 'notifications',
    items: notificationRows.value.filter(({ notification }) => notification.kind !== 'web-update')
  }
]);
const notificationSection = ref<HTMLElement>();
const contentId = useId();
const expandableIds = shallowRef<ReadonlySet<string>>(new Set());
const expandedId = ref<string>();
let sectionResizeObserver: ResizeObserver | undefined;

function hasClippedLine(text: Element): boolean {
  const overflow = text.scrollHeight - text.clientHeight;
  // A small overflow can come from glyph metrics or rounding, not a clamped line.
  return overflow > 0 && overflow >= Math.floor(parseFloat(getComputedStyle(text).lineHeight));
}

// Measure the rendered list, not text length: width, wrapping and font size determine overflow.
function updateExpandableRows(): void {
  if (!notificationSection.value || props.previewId !== undefined) return;
  const next = new Set<string>();
  for (const row of notificationSection.value.querySelectorAll<HTMLElement>(
    '[data-notification-id]'
  )) {
    const id = row.dataset.notificationId!;
    if (
      id === expandedId.value ||
      [
        ...row.querySelectorAll(
          '.workbench-notification-title > strong, .workbench-notification-message'
        )
      ].some(hasClippedLine)
    ) {
      next.add(id);
    }
  }
  if (expandedId.value !== undefined && !next.has(expandedId.value)) expandedId.value = undefined;
  if (
    next.size !== expandableIds.value.size ||
    [...next].some((id) => !expandableIds.value.has(id))
  ) {
    expandableIds.value = next;
  }
}

onMounted(() => {
  if (!notificationSection.value || props.previewId !== undefined) return;
  sectionResizeObserver = new ResizeObserver(updateExpandableRows);
  sectionResizeObserver.observe(notificationSection.value);
  updateExpandableRows();
});
onBeforeUnmount(() => sectionResizeObserver?.disconnect());

let focusedRowButton: HTMLButtonElement | undefined;
onBeforeUpdate(() => {
  const active = notificationSection.value?.ownerDocument.activeElement;
  focusedRowButton =
    active instanceof HTMLButtonElement &&
    notificationSection.value?.contains(active) &&
    active.closest('.workbench-notification-list > li')
      ? active
      : undefined;
});
onUpdated(() => {
  updateExpandableRows();
  const button = focusedRowButton;
  focusedRowButton = undefined;
  // Reordering a keyed row can drop browser focus even though its button survives.
  if (
    button &&
    notificationSection.value?.contains(button) &&
    button.ownerDocument.activeElement === button.ownerDocument.body
  ) {
    button.focus();
  }
});
const hasMarkableUnread = computed(() =>
  props.service.notifications.value.some(
    (item) => item.kind !== 'web-update' && !item.read && item.expiresAt > Date.now()
  )
);
const retrying = ref(false);
const showSnapshotStatus = computed(
  () =>
    props.previewId === undefined &&
    (retrying.value || props.service.snapshotState.value !== 'ready')
);

async function retrySnapshot(): Promise<void> {
  if (retrying.value || props.service.snapshotState.value !== 'failed') return;
  retrying.value = true;
  try {
    await props.service.load();
  } catch {
    // The snapshot state owns the in-place failure feedback.
  } finally {
    retrying.value = false;
  }
}
</script>

<template>
  <section
    class="workbench-notification-content"
    :class="{ 'workbench-notification-content--panel': previewId === undefined }"
    :aria-label="translate('generated.workbenchNotificationCenter.notifications')"
  >
    <header v-if="previewId === undefined" class="workbench-notification-toolbar">
      <span>{{
        translate('activityCenter.unreadCount', { count: service.unreadCount.value })
      }}</span>
      <MarButton
        v-if="hasMarkableUnread"
        class="workbench-notification-mark-all mar-text-action"
        link
        @click="service.markAllRead()"
      >
        {{ translate('generated.workbenchNotificationCenter.markAllRead') }}
      </MarButton>
    </header>
    <div ref="notificationSection" class="workbench-notification-section">
      <div
        v-if="
          showSnapshotStatus ||
          (visibleNotifications.length === 0 && transferTasks.length === 0 && !downloads.length)
        "
        class="workbench-notification-empty mar-activity-empty mar-region-status mar-region-status--list"
      >
        <MarButton
          class="mar-region-retry-action"
          v-if="showSnapshotStatus && (retrying || service.snapshotState.value === 'failed')"
          link
          :aria-disabled="retrying || undefined"
          :aria-busy="retrying || undefined"
          :aria-label="retrying ? translate('common.loading') : undefined"
          @click="retrySnapshot"
        >
          <MarBusyIndicator v-if="retrying" class="mar-read-loading-indicator" />
          <template v-else>{{ translate('common.loadFailedRetry') }}</template>
        </MarButton>
        <span
          v-else-if="showSnapshotStatus"
          role="progressbar"
          :aria-label="translate('common.loading')"
        >
          <MarBusyIndicator class="mar-read-loading-indicator" />
        </span>
        <template v-else>
          {{ translate('generated.workbenchNotificationCenter.noNotifications') }}
        </template>
      </div>
      <template v-for="group in notificationGroups" :key="group.kind">
        <section
          v-if="group.kind === 'transfers' && (transferTasks.length || downloads.length)"
          class="workbench-notification-upload-list"
          :aria-label="translate('generated.workbenchNotificationCenter.fileTransfers')"
        >
          <div v-for="task in downloads" :key="task.id" class="workbench-notification-upload">
            <MarIcon name="download" />
            <div>
              <strong v-tooltip="task.name">{{ task.name }}</strong>
              <small>
                <span>{{ downloadStatus(task) }}</span
                ><span
                  v-if="task.status === 'running' && task.size && task.size >= task.receivedBytes"
                >
                  {{ Math.floor((100 * task.receivedBytes) / task.size) }}%</span
                >
                <span class="workbench-upload-size"
                  >{{ fileSizeLabel(task.receivedBytes)
                  }}<template
                    v-if="task.status === 'running' && task.size && task.size >= task.receivedBytes"
                  >
                    / {{ fileSizeLabel(task.size) }}</template
                  ></span
                >
                <span v-if="task.error" class="workbench-upload-detail">{{ task.error }}</span>
              </small>
              <MarProgress
                v-if="task.status === 'running'"
                :percentage="transferProgress([task]) ?? 0"
                :indeterminate="transferProgress([task]) == null"
                :show-text="false"
                :stroke-width="4"
                :aria-label="task.name"
              />
            </div>
            <div class="workbench-notification-upload-actions">
              <MarButton
                v-if="task.status === 'running'"
                class="mar-text-action"
                link
                @click="dismissTransfer(task)"
                >{{ translate('generated.workbenchNotificationCenter.cancel') }}</MarButton
              >
              <template v-else>
                <MarButton link class="mar-text-action" @click="task.retry()">{{
                  translate('generated.workbenchNotificationCenter.retry')
                }}</MarButton>
                <MarButton
                  v-if="previewId === undefined"
                  link
                  icon="close"
                  :aria-label="
                    translate('generated.workbenchNotificationCenter.delete', { value0: task.name })
                  "
                  @click="dismissTransfer(task)"
                />
              </template>
              <slot v-if="previewId !== undefined" name="previewClose" />
            </div>
          </div>
          <div v-for="task in transferTasks" :key="task.id" class="workbench-notification-upload">
            <MarIcon name="upload" />
            <div>
              <strong v-tooltip="task.name">{{ task.name }}</strong>
              <small>
                <span class="workbench-upload-size"
                  >{{ fileSizeLabel(task.receivedBytes) }} / {{ fileSizeLabel(task.size) }}</span
                >
                <span>{{ statusLabel(task) }}</span>
                <span v-if="task.error" class="workbench-upload-detail">{{ task.error }}</span>
                <span v-if="task.cleanupUnconfirmed" class="workbench-upload-detail">{{
                  translate('errors.UPLOAD_CLEANUP_UNCONFIRMED')
                }}</span>
              </small>
              <MarProgress
                :percentage="(task.receivedBytes / Math.max(task.size, 1)) * 100"
                :show-text="false"
                :stroke-width="4"
                :aria-label="task.name"
                :aria-valuetext="`${fileSizeLabel(task.receivedBytes)} / ${fileSizeLabel(task.size)}`"
              />
            </div>
            <div class="workbench-notification-upload-actions">
              <MarButton
                v-if="task.status === 'FAILED' || task.status === 'INTERRUPTED'"
                class="mar-text-action"
                link
                @click="emit('retryUpload', task)"
              >
                {{
                  task.file === undefined
                    ? translate('generated.workbenchNotificationCenter.resume')
                    : translate('generated.workbenchNotificationCenter.retry')
                }}
              </MarButton>
              <button
                v-if="
                  previewId === undefined &&
                  (task.status === 'FAILED' || task.status === 'INTERRUPTED')
                "
                type="button"
                class="mar-icon-button mar-icon-action workbench-notification-delete"
                v-tooltip="
                  translate('generated.workbenchNotificationCenter.delete', {
                    value0: task.name
                  })
                "
                :aria-label="
                  translate('generated.workbenchNotificationCenter.delete', {
                    value0: task.name
                  })
                "
                @click="emit('removeUpload', task)"
              >
                <MarIcon name="delete" />
              </button>
              <MarButton
                v-if="task.status !== 'FAILED' && task.status !== 'INTERRUPTED'"
                class="mar-text-action"
                link
                @click="emit('cancelUpload', task)"
              >
                {{ translate('generated.workbenchNotificationCenter.cancel') }}
              </MarButton>
              <slot v-if="previewId !== undefined" name="previewClose" />
            </div>
          </div>
        </section>
        <ul v-else-if="group.items.length" class="workbench-notification-list mar-activity-list">
          <li
            v-for="{ notification, tag } in group.items"
            :key="notification.id"
            :data-notification-id="notification.id"
            :class="{ unread: !notification.read, expanded: expandedId === notification.id }"
          >
            <component
              :is="notification.kind === 'download' ? 'div' : 'button'"
              :id="`${contentId}-${notification.id}`"
              :type="notification.kind === 'download' ? undefined : 'button'"
              @click="notification.kind !== 'download' && emit('openNotification', notification)"
            >
              <span class="workbench-notification-title">
                <strong class="mar-activity-title">{{
                  notification.kind === 'web-update'
                    ? translate('webUpdate.title')
                    : notification.title
                }}</strong>
                <NotificationUnreadBadge class="notification-unread-label" :kind="tag" />
              </span>
              <small
                v-if="
                  notification.kind === 'agent' &&
                  notification.target.targetType === 'WORKSPACE_SESSION' &&
                  notification.target.sessionName
                "
              >
                {{
                  translate('workbenchNotificationCenter.sessionSource', {
                    name: notification.target.sessionName
                  })
                }}
              </small>
              <small class="workbench-notification-message mar-activity-summary">{{
                notification.kind === 'web-update'
                  ? translate('webUpdate.message', { value0: notification.version })
                  : notification.message
              }}</small>
              <time :datetime="new Date(notification.updatedAt).toISOString()">{{
                notificationTime(notification.updatedAt)
              }}</time>
            </component>
            <slot v-if="previewId !== undefined" name="previewClose" />
            <button
              v-else-if="notification.kind !== 'web-update'"
              class="mar-icon-button mar-icon-action mar-icon-action--inline workbench-notification-delete"
              v-tooltip="
                translate('generated.workbenchNotificationCenter.deleteNotification', {
                  value0: notification.title
                })
              "
              :aria-label="
                translate('generated.workbenchNotificationCenter.deleteNotification', {
                  value0: notification.title
                })
              "
              type="button"
              @click="service.remove(notification.id)"
            >
              <MarIcon name="delete" />
            </button>
            <MarButton
              v-if="expandableIds.has(notification.id)"
              class="workbench-notification-expand mar-text-action"
              link
              :aria-expanded="expandedId === notification.id"
              :aria-controls="`${contentId}-${notification.id}`"
              @click="expandedId = expandedId === notification.id ? undefined : notification.id"
            >
              {{
                translate(
                  expandedId === notification.id
                    ? 'workbenchNotificationCenter.collapseText'
                    : 'workbenchNotificationCenter.showFullText'
                )
              }}
            </MarButton>
          </li>
        </ul>
      </template>
    </div>
  </section>
</template>
<style scoped>
.workbench-notification-content {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1;
}
.workbench-notification-toolbar {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.25rem 0.5rem;
  padding: 0.5rem 0.65rem;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}
.workbench-notification-section {
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.workbench-notification-content:not(.workbench-notification-content--panel)
  .workbench-notification-section {
  overflow: clip;
  touch-action: inherit;
}
.workbench-notification-mark-all {
  flex: none;
  font-size: var(--mar-font-size-meta);
}
.workbench-notification-content button:not(.mar-ui-button) {
  font: inherit;
}
.workbench-notification-content button:not(.mar-icon-button, .mar-icon-action, .mar-ui-button) {
  border: 0;
  background: transparent;
  color: var(--mar-text-primary);
  cursor: pointer;
}
.workbench-notification-upload-list,
.workbench-notification-list {
  max-width: 100%;
  margin: 0;
  padding: 0;
}
.workbench-notification-section .workbench-notification-upload-list,
.workbench-notification-section .workbench-notification-list {
  max-height: none;
  overflow: visible;
}
.workbench-notification-upload {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: 0.5rem;
  align-items: center;
  padding: 0.55rem 0.65rem;
  font-size: var(--mar-font-size-meta);
}
.workbench-notification-upload,
.workbench-notification-list > li {
  box-sizing: border-box;
  min-height: 44px;
}
.workbench-notification-list > li {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: var(--activity-row-gap);
  align-items: start;
  padding: var(--activity-row-inset);
  font-size: var(--mar-font-size-meta);
}
.workbench-notification-upload + .workbench-notification-upload,
.workbench-notification-section > * + * > :first-child {
  border-top: 1px solid var(--mar-border-subtle);
}
.workbench-notification-upload .mar-ui-progress {
  margin-block-start: 4px;
}
.workbench-notification-upload > .mar-icon {
  color: var(--mar-text-secondary);
}
.workbench-notification-upload-actions {
  display: flex;
  align-items: center;
  gap: 0.2rem;
}
.workbench-notification-upload strong {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.workbench-notification-upload small,
.workbench-notification-list small:not(.mar-activity-summary) {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
}
.workbench-notification-upload small {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 8px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.workbench-upload-detail {
  flex-basis: 100%;
}
.workbench-notification-list > li > :first-child small {
  line-height: 1.5;
  white-space: pre-wrap;
}
.workbench-upload-size {
  /* Reserve both formatted sizes and the separator across unit changes. */
  flex: 0 0 min(23ch, 100%);
  font-variant-numeric: tabular-nums;
}
.workbench-notification-list > li > :first-child {
  display: grid;
  min-width: 0;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.125rem;
  padding: 0;
  text-align: left;
}
.workbench-notification-list > li > :first-child strong,
.workbench-notification-list > li > :first-child small {
  overflow-wrap: anywhere;
}
.workbench-notification-title {
  display: flex;
  min-width: 0;
  align-items: baseline;
  gap: 6px;
  color: var(--mar-text-primary);
}
.workbench-notification-title strong {
  min-width: 0;
  color: inherit;
}
.workbench-notification-content li:not(.expanded) .workbench-notification-title > strong,
.workbench-notification-content li:not(.expanded) .workbench-notification-message {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.workbench-notification-content li:not(.expanded) .workbench-notification-title > strong {
  -webkit-line-clamp: 2;
}
.workbench-notification-content li:not(.expanded) .workbench-notification-message {
  -webkit-line-clamp: 3;
}
.workbench-notification-expand {
  grid-column: 1;
  justify-self: start;
  font-size: var(--mar-font-size-meta);
}
.workbench-notification-content .workbench-notification-delete {
  --mar-ui-action-icon-size: 14px;
  display: grid;
  min-width: 24px;
  min-height: 24px;
  place-items: center;
}
.workbench-notification-list .workbench-notification-delete {
  margin-block-start: -3px;
}
</style>
