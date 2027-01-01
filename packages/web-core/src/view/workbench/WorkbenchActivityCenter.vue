<script setup lang="ts">
import '../session/session-markers.css';
import { getMarDialogLayer } from '@myagentroam/mar-ui/dialog';
import { MarPopover } from '@myagentroam/mar-ui/popover';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { activeUpload, downloads } from '../../service/mobile-file-transfer.js';
import NotificationPreviewStack from './NotificationPreviewStack.vue';
import { notificationUnreadKind } from '../../util/notification-unread.js';
import WorkbenchActivityPanel from './WorkbenchActivityPanel.vue';
import WorkbenchNotificationList from './WorkbenchNotificationList.vue';
import type {
  WorkbenchNotification,
  WorkbenchNotificationView,
  RecentRun
} from '../../service/workbench-notification-service.js';
import type { WorkspaceUploadTask } from '../../service/workspace-upload-service.js';
import { activeRecentRunStatus, visibleRecentRun } from '../../util/notification-presentation.js';
import { translate } from '../../service/locale-preference-service.js';
import { consoleKeyboardShortcutService } from '../../service/console-keyboard-shortcut-service.js';
import { activityToggleKeys, shortcutKeyLabel } from '../../service/console-shortcut-keys.js';

const props = withDefaults(
  defineProps<{
    service: WorkbenchNotificationView;
    uploads: readonly WorkspaceUploadTask[];
    statusLabel: (task: WorkspaceUploadTask) => string;
    mobileMode: boolean;
    mobileOpen?: boolean;
    mobilePresented?: boolean | undefined;
    mobilePanelTarget?: HTMLElement | undefined;
    previewSuppressed?: boolean;
  }>(),
  { mobilePresented: undefined }
);
const emit = defineEmits<{
  'update:mobileOpen': [open: boolean];
  openRecentRun: [run: RecentRun];
  openNotification: [notification: WorkbenchNotification];
  retryUpload: [task: WorkspaceUploadTask];
  cancelUpload: [task: WorkspaceUploadTask];
  removeUpload: [task: WorkspaceUploadTask];
}>();

const transferCount = computed(
  () => downloads.value.length + props.uploads.filter(activeUpload).length
);
const trigger = ref<HTMLElement>();
const desktopOpen = ref(false);
const page = ref<'recent-sessions' | 'notifications'>('recent-sessions');
// Keep only delivery order and deadlines here. The service owns content and read state.
const previewIds = ref<string[]>([]);
const deadlines = new Map<string, ReturnType<typeof setTimeout>>();
const open = computed({
  get: () => (props.mobileMode ? props.mobileOpen === true : desktopOpen.value),
  set: (value: boolean) => {
    if (props.mobileMode) emit('update:mobileOpen', value);
    else desktopOpen.value = value;
  }
});
const previewVisible = computed(
  () => !open.value && !props.previewSuppressed && previewIds.value.length > 0
);
// Recreate the native popover on owner changes: moving an open popover hides it.
const previewLayer = computed(() =>
  previewVisible.value && typeof document !== 'undefined' ? getMarDialogLayer(document) : undefined
);
const activeRuns = computed(() =>
  props.service.recentRuns.value.filter(
    (run) => visibleRecentRun(run) && activeRecentRunStatus(run.status)
  )
);
const entryDescription = computed(() =>
  [
    ...(transferCount.value
      ? [translate('activityCenter.transferCount', { count: transferCount.value })]
      : []),
    translate('activityCenter.activeTaskCount', { count: activeRuns.value.length }),
    translate('activityCenter.unreadCount', { count: props.service.unreadCount.value })
  ].join(', ')
);
function dismissPreview(id: string): void {
  clearTimeout(deadlines.get(id));
  deadlines.delete(id);
  previewIds.value = previewIds.value.filter((entry) => entry !== id);
}
async function closePreview(id: string, focused?: Element): Promise<void> {
  const stack = focused?.closest('.activity-preview');
  const selector = '.preview-row:not([inert])';
  const row = focused?.closest(selector);
  // An older preview can refill the top slot, so the old index is not a stable focus target.
  const before = stack ? Array.from(stack.querySelectorAll(selector)) : [];
  const index = row ? before.indexOf(row) : -1;
  dismissPreview(id);
  if (!stack || index < 0) return;
  await nextTick();
  const rows = stack.isConnected ? Array.from(stack.querySelectorAll(selector)) : [];
  const adjacent = [before[index + 1], before[index - 1]].find(
    (candidate) => candidate && rows.includes(candidate)
  );
  const next = (adjacent ?? rows.at(-1))?.querySelector<HTMLButtonElement>(
    '.notification-preview-close'
  );
  (next ?? trigger.value?.querySelector('button'))?.focus({ preventScroll: true });
}
function showPreview(id: string): void {
  const item = props.service.notifications.value.find((entry) => entry.id === id);
  if (!item || deadlines.has(id)) return;
  const lifetime = notificationUnreadKind(item) === 'unread' ? 8000 : Infinity;
  const delay = Math.min(lifetime, item.expiresAt - Date.now());
  if (delay <= 0) return;
  deadlines.set(
    id,
    setTimeout(() => dismissPreview(id), delay)
  );
  previewIds.value.push(id);
}
watch(
  open,
  (visible) => {
    if (!visible) return;
    page.value =
      props.service.unreadCount.value > 0 || transferCount.value > 0
        ? 'notifications'
        : 'recent-sessions';
    void props.service.load().catch(() => undefined);
  },
  { immediate: true }
);
watch(
  () => props.service.notificationRevision.value,
  () => {
    if (open.value || props.previewSuppressed) return;
    const id = props.service.previewNotificationId.value;
    if (id !== undefined) showPreview(id);
  },
  // A single snapshot may confirm several creations before the next render.
  { flush: 'sync' }
);
watch(
  [() => props.service.webUpdatePreviewId.value, open, page, () => props.previewSuppressed],
  ([id, panelOpen, currentPage, suppressed]) => {
    if (id === undefined || suppressed || (panelOpen && currentPage !== 'notifications')) return;
    if (props.service.takeWebUpdatePreview(id) && !panelOpen) showPreview(id);
  },
  { immediate: true, flush: 'post' }
);
watch(
  () => props.service.notifications.value,
  (notifications) => {
    if (!previewIds.value.length) return;
    const current = new Map(notifications.map((item) => [item.id, item]));
    for (const id of previewIds.value) {
      const item = current.get(id);
      if (!item || (item.source === 'server' && item.read) || item.expiresAt <= Date.now())
        dismissPreview(id);
    }
  }
);
watch(
  () => props.mobileMode,
  () => {
    desktopOpen.value = false;
  }
);
function toggle(): void {
  open.value = !open.value;
}
function selectNotification(notification: WorkbenchNotification): void {
  dismissPreview(notification.id);
  open.value = false;
  emit('openNotification', notification);
}
function selectRun(run: RecentRun): void {
  open.value = false;
  emit('openRecentRun', run);
}
let unregisterShortcut: (() => void) | undefined;
let unregisterEscape: (() => void) | undefined;
onMounted(() => {
  unregisterShortcut = consoleKeyboardShortcutService.register({
    command: 'activityCenter.toggle',
    priority: 30,
    scope: 'global',
    keys: activityToggleKeys,
    when: () => true,
    execute: (event) => {
      if (!event.repeat) toggle();
      return 'HANDLED';
    }
  });
  unregisterEscape = consoleKeyboardShortcutService.register({
    command: 'activityCenter.dismiss',
    priority: 110,
    scope: 'overlay',
    keys: [{ key: 'Escape' }],
    when: () => previewVisible.value || (!props.mobileMode && open.value),
    execute: (event) => {
      if (event.repeat) return 'HANDLED';
      if (previewVisible.value) {
        const focused = event.target instanceof Element ? event.target : undefined;
        const id = focused?.closest<HTMLElement>('.preview-row')?.dataset.previewId;
        void closePreview(id ?? previewIds.value.at(-1)!, focused);
      } else open.value = false;
      return 'HANDLED';
    }
  });
});
onBeforeUnmount(() => {
  for (const timer of deadlines.values()) clearTimeout(timer);
  unregisterShortcut?.();
  unregisterEscape?.();
});
</script>

<template>
  <div class="workbench-activity-center" :class="{ 'mobile-mode': mobileMode }">
    <span ref="trigger" class="activity-reference">
      <button
        class="activity-center-trigger"
        :class="{ active: open }"
        type="button"
        :aria-label="translate('activityCenter.title')"
        :aria-description="entryDescription"
        :aria-keyshortcuts="activityToggleKeys.map((key) => shortcutKeyLabel(key, true)).join(' ')"
        :aria-expanded="open"
        @keydown.enter="$event.repeat && $event.preventDefault()"
        @click.stop="toggle"
      >
        <MarIcon name="activity-inbox" aria-hidden="true" />
        <span
          v-if="service.unreadCount.value > 0"
          class="activity-entry-count mar-count-badge mar-activity-count-badge"
          aria-hidden="true"
          >{{ service.unreadCount.value > 99 ? '99+' : service.unreadCount.value }}</span
        >
        <span
          v-if="activeRuns.length > 0"
          class="activity-entry-running mar-icon-status-badge"
          aria-hidden="true"
        />
      </button>
    </span>
    <Teleport
      :key="previewLayer?.key ?? 'page'"
      :to="previewLayer?.dialog ?? 'body'"
      :disabled="!previewLayer"
    >
      <MarPopover
        v-if="trigger && previewVisible"
        :visible="true"
        :outside-dismiss="false"
        @update:visible="!$event && dismissPreview(previewIds.at(-1)!)"
        :virtual-ref="trigger"
        trigger="click"
        :hide-after="0"
        :placement="mobileMode ? 'bottom-start' : 'right-start'"
        width="min(390px, calc(100vw - 16px))"
        :show-arrow="!mobileMode && previewIds.length === 1"
        :popper-class="
          !mobileMode && previewIds.length > 1
            ? 'workbench-activity-popover workbench-preview-cards'
            : 'workbench-activity-popover mar-content-popover'
        "
      >
        <NotificationPreviewStack
          :ids="previewIds"
          :mobile="mobileMode"
          @dismiss="dismissPreview"
          v-slot="{ id }"
        >
          <WorkbenchNotificationList
            :service="service"
            :uploads="uploads"
            :status-label="statusLabel"
            :preview-id="id"
            @open-notification="selectNotification"
            @retry-upload="emit('retryUpload', $event)"
            @cancel-upload="emit('cancelUpload', $event)"
          >
            <template #previewClose>
              <button
                class="mar-icon-button mar-icon-action mar-icon-action--inline notification-preview-close"
                type="button"
                v-tooltip="translate('activityCenter.closePreview')"
                :aria-label="translate('activityCenter.closePreview')"
                @keydown.enter="$event.repeat && $event.preventDefault()"
                @click="
                  closePreview(
                    id,
                    $event.detail === 0 ? ($event.currentTarget as Element) : undefined
                  )
                "
              >
                <MarIcon name="close" /></button
            ></template>
          </WorkbenchNotificationList>
        </NotificationPreviewStack>
      </MarPopover>
    </Teleport>
    <MarPopover
      v-if="trigger && !mobileMode"
      v-model:visible="desktopOpen"
      :virtual-ref="trigger"
      trigger="click"
      :hide-after="0"
      placement="right-start"
      width="min(390px, calc(100vw - 16px))"
      popper-class="workbench-activity-popover mar-content-popover"
    >
      <WorkbenchActivityPanel
        v-model:page="page"
        :service="service"
        :uploads="uploads"
        :status-label="statusLabel"
        :mobile-mode="false"
        @open-recent-run="selectRun"
        @open-notification="selectNotification"
        @retry-upload="emit('retryUpload', $event)"
        @cancel-upload="emit('cancelUpload', $event)"
        @remove-upload="emit('removeUpload', $event)"
      />
    </MarPopover>
    <Teleport
      v-if="mobileMode && (mobilePresented ?? open) && mobilePanelTarget"
      :to="mobilePanelTarget"
    >
      <WorkbenchActivityPanel
        v-model:page="page"
        :service="service"
        :uploads="uploads"
        :status-label="statusLabel"
        :mobile-mode="true"
        @open-recent-run="selectRun"
        @open-notification="selectNotification"
        @retry-upload="emit('retryUpload', $event)"
        @cancel-upload="emit('cancelUpload', $event)"
        @remove-upload="emit('removeUpload', $event)"
      />
    </Teleport>
  </div>
</template>

<style scoped>
.workbench-activity-center {
  --activity-marker-surface: var(--mar-bg-page);
  flex: none;
  width: 100%;
}
.activity-reference {
  display: flex;
  width: calc(100% - 4px);
  margin: 0 2px;
}
.activity-center-trigger {
  position: relative;
  display: grid;
  place-items: center;
  width: 100%;
  min-height: var(--mar-rail-item-height);
  margin: 0;
  padding: 3px 0;
  border: 0;
  border-radius: var(--mar-radius-selection);
  background: transparent;
  color: var(--mar-text-secondary);
  cursor: pointer;
}
.activity-center-trigger .mar-icon {
  font-size: 1.25rem;
}
.activity-center-trigger:hover {
  --activity-marker-surface: var(--mar-fill-row-hover);
  background: var(--mar-fill-row-hover);
  color: var(--mar-text-primary);
}
.activity-center-trigger.active {
  --activity-marker-surface: var(--mar-fill-selection);
  background: var(--mar-fill-selection);
  color: var(--mar-text-primary);
}
.activity-center-trigger:focus-visible {
  outline-offset: -2px;
}
.activity-entry-count {
  position: absolute;
  top: max(4px, calc(50% - 18px));
  right: max(4px, calc(50% - 18px));
  box-shadow: 0 0 0 1.5px var(--activity-marker-surface);
  pointer-events: none;
}
.activity-entry-running {
  --mar-icon-status-surface: var(--activity-marker-surface);
  bottom: calc(50% - 13px);
  right: calc(50% - 13px);
}
.workbench-activity-center.mobile-mode {
  --activity-marker-surface: var(--mar-bg-chrome);
  width: 36px;
}
.mobile-mode .activity-reference {
  /* Extend only the preview anchor past the header, not the button's hit area. */
  --preview-gap: 8px;
  width: 100%;
  padding-bottom: var(--preview-gap);
  margin: 0 0 calc(-1 * var(--preview-gap));
  pointer-events: none;
}
.mobile-mode .activity-center-trigger {
  pointer-events: auto;
  width: 36px;
  min-height: 0;
  height: 36px;
  padding: 2px 6px;
}
.mobile-mode .activity-center-trigger .mar-icon {
  font-size: 22px;
}
:global(.workbench-activity-popover.mar-ui-popover) {
  --mar-ui-popup-padding: 0;
}
:global(.workbench-activity-popover > .mar-ui-popup__content) {
  overflow: visible;
}
.notification-preview-close {
  align-self: start;
  min-width: 28px;
  min-height: 28px;
  margin-block-start: -4px;
}
@media (pointer: coarse) {
  .notification-preview-close {
    min-width: 36px;
    min-height: 36px;
  }
}
</style>
