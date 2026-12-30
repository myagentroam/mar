<script setup lang="ts">
import { useAppShortcuts } from '../../service/mini-apps/app-shortcuts.js';
import { createMobileLayerHistoryService } from '../../service/mobile-layer-history-service.js';
import { useMiniAppWidgetSize } from '../../service/mini-apps/mini-app-widget-size.js';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarIcon, marIcon } from '@myagentroam/mar-ui/icons';
import { MarPopover } from '@myagentroam/mar-ui/popover';
import { MarRegionStatus } from '@myagentroam/mar-ui/region-status';
import { MarInput } from '@myagentroam/mar-ui/input';
import { translate as t } from '../../service/locale-preference-service.js';
import { MarMessageBox } from '../../service/message-box-service.js';
import { showMessage } from '../../service/message-feedback-service.js';
import { errorMessage } from '../../util/error-presentation.js';
import {
  useMiniAppCatalog,
  miniAppUrl,
  type MiniAppSummary
} from '../../service/mini-apps/mini-app-catalog-service.js';
import { isSupportContextMenu, preventNativeContextMenu } from '../../util/context-menu.js';
import {
  MarDropdown,
  MarDropdownMenu,
  MarDropdownItem,
  type MarDropdownInstance
} from '@myagentroam/mar-ui/dropdown';
import MiniAppSettings from './MiniAppSettings.vue';
import AppShortcutDialog from './AppShortcutDialog.vue';
import MiniAppIcon from './MiniAppIcon.vue';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { MarSegmented } from '@myagentroam/mar-ui/segmented';
import {
  useExtensionActions,
  versions,
  releaseNotice
} from '../../service/mini-apps/extension-actions.js';
import { openMiniAppRuntime } from '../../service/mini-apps/mini-app-runtime-client.js';
// Own the visible surface and frame handoff. The catalog owns preferences;
// only the runtime client may admit or release a running instance.
const resize = useMiniAppWidgetSize();
const { size, position } = resize;
const trigger = ref<HTMLButtonElement>();
const overflowTrigger = ref<HTMLButtonElement>();
const fromOverflow = ref(false);
const pinTrigger = shallowRef<HTMLElement>();
let openingFocus: Element | null = null;
const props = defineProps<{ mobile: boolean; pinSlots: number; userId: string }>();
const catalog = useMiniAppCatalog();
const shortcuts = useAppShortcuts();
if (shortcuts) {
  shortcuts.widget.value = toggleWidget;
  onBeforeUnmount(() => {
    if (shortcuts.widget.value === toggleWidget) shortcuts.widget.value = undefined;
  });
}
const { launchable, pins, loading, error } = catalog;
const pinOverflow = computed(
  () => props.mobile && props.pinSlots > 0 && pins.value.length > props.pinSlots
);
const visiblePins = computed(() => {
  if (!props.mobile) return pins.value.slice(0, 5);
  const limit = pinOverflow.value ? props.pinSlots - 1 : props.pinSlots;
  return pins.value.slice(0, limit);
});
const open = ref(false),
  query = ref(''),
  active = shallowRef<MiniAppSummary>();
const searchTerm = computed(() => query.value.trim().toLowerCase());
const { toggleExtension, updateDisabled, stateOf } = useExtensionActions();
// Local consent is independent of the standalone app switch and pin order.
const enabledExtensions = computed(() =>
  catalog.apps.value.filter((a) => a.published?.extension && a.extensionEnabled)
);
const section = ref<'apps' | 'extensions'>('apps');
const sections = computed(
  () =>
    [
      { value: 'apps', label: t('miniApps.launcherApps') },
      { value: 'extensions', label: t('miniApps.launcherExtensions') }
    ] as const
);
const inApps = computed(() => section.value === 'apps');
const searchLabel = computed(() =>
  t(inApps.value ? 'miniApps.search' : 'miniApps.searchExtensions')
);
function resetSection() {
  endDrag();
  editing.value = false;
  query.value = '';
}
const matchesSearch = (a: MiniAppSummary) =>
  [a.published?.name, a.published?.shortName, a.appId].some((s) =>
    s?.toLowerCase().includes(searchTerm.value)
  );
const label = (a: MiniAppSummary, group: readonly MiniAppSummary[] = launchable.value) => {
  const name = a.published?.name ?? a.published?.shortName ?? a.appId;
  const same = group.filter(
    (b) => (b.published?.name ?? b.published?.shortName ?? b.appId) === name
  );
  if (same.length < 2) return name;
  const owner = catalog.ownerLabel(a.organizationId);
  return (
    name +
    ' · ' +
    owner +
    (same.filter((b) => a.organizationId === b.organizationId).length > 1
      ? ' · ' + a.appId.slice(0, 6)
      : '')
  );
};
// Both sections share menu handling, but only app tiles can participate in pin ordering.
type Tile = {
  app: MiniAppSummary;
  name: string;
  caption?: string;
  hint?: string | null;
  update?: string | undefined;
  notice?: string | undefined;
};
const tiles = computed<Tile[]>(() =>
  inApps.value
    ? [...pins.value, ...launchable.value.filter((a) => a.pinOrder === null)]
        .filter(matchesSearch)
        .map((app) => {
          const name = label(app);
          const caption = name === app.published?.name ? (app.published.shortName ?? name) : name;
          const hint = app.indicator?.title || (caption !== name ? name : null);
          return { app, name, caption, hint };
        })
    : enabledExtensions.value.filter(matchesSearch).map((app) => {
        const state = stateOf(app.appId);
        return {
          app,
          name: label(app, enabledExtensions.value),
          update: app.extensionUpdate && versions(app).latest,
          notice:
            releaseNotice(app) ??
            (state === 'skipped' || state === 'previewing'
              ? t('miniApps.extensionState.' + state)
              : undefined)
        };
      })
);

// Keep insertion order stable: moving a connected iframe reloads its document.
// Recency is independent of DOM order and includes the visible widget.
type Widget = {
  app: MiniAppSummary;
  id: number;
  used: number;
  draining?: Promise<void>;
  element?: HTMLElement;
  runtime?: Awaited<ReturnType<typeof openMiniAppRuntime>>;
};
const widgets = shallowRef<Widget[]>([]);
const current = shallowRef<Widget>();
let clock = 0;
const closing = ref(false);
const gridLeaving = ref(false);
const pending = ref(false);
const showLoading = ref(false);
const deferPopup = ref(false);
watch(
  pending,
  (busy, _, onCleanup) => {
    showLoading.value = false;
    if (!busy) return;
    const timer = window.setTimeout(() => {
      showLoading.value = true;
    }, 180);
    onCleanup(() => clearTimeout(timer));
  },
  { flush: 'sync' }
);
const deferred = computed(
  () => !closing.value && deferPopup.value && pending.value && !showLoading.value
);
const displayed = computed(() => current.value?.app);
function remove(widget: Widget, revoke = false) {
  const detach = () => {
    widgets.value = widgets.value.filter((item) => item !== widget);
  };
  if (revoke || !widget.runtime) {
    widget.runtime?.revoke();
    detach();
    return;
  }
  // Removing the DOM first would discard the SDK's final ordered acknowledgement.
  return (widget.draining ??= widget.runtime.close().finally(detach));
}
function release() {
  const widget = current.value;
  if (!widget || closing.value) return;
  closing.value = true;
  widget.runtime?.setVisible(false);
  if (pending.value) widget.runtime?.revoke();
}
function finishRelease() {
  gridLeaving.value = false;
  const widget = current.value;
  if (!widget || !closing.value) return;
  if (pending.value || !widget.runtime?.reusable() || !matchesRelease(widget)) remove(widget);
  current.value = undefined;
  pending.value = false;
  closing.value = false;
}
function matchesRelease(widget: Widget) {
  const app = launchable.value.find((a) => a.appId === widget.app.appId);
  return (
    widget.runtime &&
    app?.published?.widget &&
    app.publishedSnapshotId === widget.runtime.snapshotId &&
    app.releaseGeneration === widget.app.releaseGeneration &&
    widget.runtime.userId === props.userId
  );
}
const settings = shallowRef<MiniAppSummary>();
function menu(app: MiniAppSummary, action: unknown) {
  if (action === 'shortcut') {
    open.value = false;
    if (shortcuts) shortcuts.editing.value = app.appId;
  } else if (action === 'settings') {
    open.value = false;
    settings.value = app;
  } else if (action === 'details') {
    open.value = false;
    const version = versions(app);
    // A mixed package may be running an older extension alongside its latest app.
    const message = [
      app.published?.name || app.published?.shortName || app.appId,
      catalog.ownerLabel(app.organizationId),
      inApps.value
        ? t('miniApps.publishedVersion') + ' ' + version.latest
        : t('miniApps.currentExtension', { version: version.current }),
      !inApps.value &&
        app.extensionUpdate &&
        t('miniApps.latestExtension', { version: version.latest }),
      app.published?.description
    ]
      .filter(Boolean)
      .join('\n');
    void MarMessageBox.alert(
      message,
      t(inApps.value ? 'miniApps.details' : 'miniApps.extensionDetails')
    ).catch(() => {});
  } else if (action === 'update') {
    open.value = false;
    void toggleExtension(app, true, true);
  } else if (action === 'open') {
    if (shortcuts?.rows.value.some((row) => row.id === app.appId && row.existing)) {
      void shortcuts.show(app.appId).then((shown) => {
        if (shown === false) showMessage(t('keyboardShortcuts.unavailable'), 'error');
      });
    } else window.open(miniAppUrl(app), '_blank', 'noopener,noreferrer');
  } else if (action === 'pin')
    void catalog.togglePin(app).catch((e) => showMessage(errorMessage(e), 'error', e));
}
function adjacent(app: MiniAppSummary, step: number) {
  return pins.value[pins.value.findIndex((pin) => pin.appId === app.appId) + step];
}
function movePin(source: MiniAppSummary | undefined, target: MiniAppSummary | undefined) {
  if (
    !source ||
    !target ||
    target.pinOrder === null ||
    source.appId === target.appId ||
    catalog.busy.value
  )
    return;
  void catalog
    .prefer(source, { pinOrder: target.pinOrder })
    .catch((e) => showMessage(errorMessage(e), 'error', e));
}
let dragging: MiniAppSummary | undefined;
const dropTarget = ref<string>();
function dragOver(event: DragEvent, app: MiniAppSummary) {
  if (!dragging || app.pinOrder === null || app.appId === dragging.appId) return;
  event.preventDefault();
  dropTarget.value = app.appId;
}
function endDrag() {
  dragging = undefined;
  dropTarget.value = undefined;
}
function drop(app: MiniAppSummary) {
  movePin(dragging, app);
  endDrag();
}
// Only the pin handle captures touch: the rest of the grid stays scrollable.
function startPin(event: PointerEvent, app: MiniAppSummary) {
  if (!event.isPrimary || event.button !== 0) return;
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  dragging = app;
}
function trackPin(event: PointerEvent) {
  if (!(event.currentTarget as HTMLElement).hasPointerCapture(event.pointerId)) return;
  const id = document
    .elementFromPoint(event.clientX, event.clientY)
    ?.closest<HTMLElement>('[data-pin-id]')?.dataset.pinId;
  dropTarget.value = id !== dragging?.appId ? id : undefined;
}
function finishPin(event: PointerEvent) {
  if (!(event.currentTarget as HTMLElement).hasPointerCapture(event.pointerId)) return;
  trackPin(event);
  movePin(
    dragging,
    pins.value.find((pin) => pin.appId === dropTarget.value)
  );
  endDrag();
}
const editing = ref(false);
const tileMenus = new Map<string, MarDropdownInstance>();
function bindMenu(id: string, instance: MarDropdownInstance | null) {
  if (instance) tileMenus.set(id, instance);
  else tileMenus.delete(id);
}
function openTileMenu(event: MouseEvent, app: MiniAppSummary) {
  const dropdown = tileMenus.get(app.appId);
  if (!dropdown || !isSupportContextMenu() || !preventNativeContextMenu(event)) return;
  const origin = event.currentTarget as HTMLElement;
  void dropdown.handleOpenAt(event.clientX || event.clientY ? event : origin, origin);
}
function toggleEditing() {
  endDrag();
  editing.value = !editing.value;
}
function toggle(event: MouseEvent) {
  // Keep the actual opener inside the popover's dismissal boundary.
  fromOverflow.value = event.currentTarget === overflowTrigger.value;
  open.value = !open.value;
}
function select(event: MouseEvent, a: MiniAppSummary, pinned = false) {
  if (
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    event.button !== 0 ||
    !a.published?.widget
  )
    return;
  event.preventDefault();
  toggleWidget(a, pinned ? (event.currentTarget as HTMLElement) : undefined);
}
function toggleWidget(a: MiniAppSummary, anchor?: HTMLElement) {
  if (active.value?.appId === a.appId) {
    open.value = false;
    return;
  }
  // Capture before the outgoing fade and any pending eviction acknowledgement.
  openingFocus = document.activeElement;
  if (active.value) release();
  pinTrigger.value = anchor;
  deferPopup.value = !open.value;
  active.value = a;
  open.value = true;
}
watch(
  open,
  (value) => {
    gridLeaving.value = !value && !current.value;
    if (!value) {
      endDrag();
      release();
      fromOverflow.value = false;
      pinTrigger.value = undefined;
      openingFocus = null;
      active.value = undefined;
    } else if (!active.value) {
      // Preserve the filtered grid throughout its fade, reset even on a quick reopen.
      section.value = 'apps';
      resetSection();
      void catalog.refresh();
    }
  },
  { flush: 'sync' }
);
// Wait for the previous fade before changing the visible document or its size.
watch(
  () => (closing.value ? undefined : active.value),
  async (app) => {
    if (!app) return;
    const focusFrom = openingFocus;
    resize.reset(app.published?.widget, props.userId, app.appId);
    const cached = widgets.value.find((item) => !item.draining && item.app.appId === app.appId);
    if (cached && matchesRelease(cached) && cached.runtime?.reusable()) {
      cached.used = ++clock;
      cached.app = app;
      pending.value = false;
      current.value = cached;
      cached.runtime.setVisible(true, focusFrom);
      return;
    }
    const retiring =
      cached ??
      (widgets.value.length >= 3
        ? widgets.value.reduce((a, b) => (a.used < b.used ? a : b))
        : undefined);
    const handoff = retiring && remove(retiring);
    const widget: Widget = { app, used: ++clock, id: clock };
    widgets.value = [...widgets.value, widget];
    current.value = widget;
    pending.value = true;
    const visible = () => current.value === widget && !closing.value;
    await handoff;
    await nextTick();
    if (!visible() || !widget.element) return;
    try {
      const next = await openMiniAppRuntime(catalog.http, widget.element, {
        focusFrom,
        appId: app.appId,
        surface: 'widget',
        live: catalog.live,
        onReady() {
          if (visible()) pending.value = false;
        },
        dismiss() {
          if (!visible()) return;
          const opener =
            pinTrigger.value ?? (fromOverflow.value ? overflowTrigger.value : trigger.value);
          open.value = false;
          (opener?.isConnected ? opener : trigger.value)?.focus({ preventScroll: true });
        },
        title: label(app),
        onFailure(code) {
          if (code === 'APP_RUNTIME_EXPIRED') {
            if (!visible()) {
              remove(widget, true);
              return;
            }
            open.value = false;
          }
          showMessage(
            t(
              code === 'LOCAL_WRITE_FAILED'
                ? 'miniApps.draftFailed'
                : code === 'HANDOFF_UNCONFIRMED'
                  ? 'miniApps.handoffFailed'
                  : 'miniApps.expired'
            ),
            'error'
          );
        }
      });
      if (!visible() || next.userId !== props.userId) {
        next.revoke();
        if (visible()) open.value = false;
      } else {
        widget.runtime = next;
        const initial = app.published?.widget;
        if (
          initial?.width !== next.manifest.widget?.width ||
          initial?.height !== next.manifest.widget?.height
        )
          resize.reset(next.manifest.widget, next.userId, app.appId);
      }
    } catch (e) {
      if (visible()) {
        open.value = false;
        showMessage(errorMessage(e), 'error', e);
      }
    }
  },
  { flush: 'sync' }
);
// A narrower rail can remove the opener without ending the running widget.
// Fall back to the launcher before the popover measures a detached anchor.
watch(visiblePins, (items) => {
  if (pinTrigger.value && !items.some((app) => app.appId === active.value?.appId))
    pinTrigger.value = undefined;
});
watch([launchable, () => props.userId], ([items, user], [, previousUser]) => {
  const allowed = (app: MiniAppSummary) =>
    user === previousUser && items.some((a) => a.appId === app.appId && a.published?.widget);
  if (active.value && !allowed(active.value)) open.value = false;
  for (const widget of widgets.value) {
    if (!allowed(widget.app)) remove(widget, true);
    else if (widget !== current.value && !matchesRelease(widget)) remove(widget);
  }
});
watch(catalog.previewGeneration, () => {
  open.value = false;
});
const mobileReturn = createMobileLayerHistoryService({
  isOpen: () => open.value,
  close: () => {
    open.value = false;
  }
});
onMounted(mobileReturn.start);
onBeforeUnmount(mobileReturn.dispose);

onBeforeUnmount(() => {
  for (const widget of widgets.value) widget.runtime?.revoke();
  current.value = undefined;
});
</script>
<template>
  <MarPopover
    :visible="open && !closing"
    :keep-mounted="widgets.length > 0 || closing"
    @after-leave="finishRelease"
    :virtual-ref="fromOverflow ? overflowTrigger : pinTrigger"
    @update:visible="open = $event"
    trigger="click"
    :hide-after="0"
    :show-arrow="false"
    :placement="props.mobile ? 'bottom-end' : 'right-end'"
    width="max-content"
    :popper-style="{
      top: props.mobile
        ? undefined
        : 'max(var(--mar-ui-popup-top), calc(var(--mar-workbench-inset-top, 0px) + 8px))',
      ...(displayed && !props.mobile ? position : {}),
      '--mar-ui-popup-padding': '0',
      visibility: deferred ? 'hidden' : undefined,
      opacity: deferred ? 0 : undefined
    }"
    popper-class="mar-content-popover mar-ui-popup--animated-exit"
  >
    <template #reference
      ><button
        ref="trigger"
        v-tooltip="{ content: t('miniApps.title'), placement: 'right', disabled: open }"
        class="nav-menu-button mar-icon-action"
        type="button"
        :aria-expanded="open && !displayed"
        :aria-label="t('miniApps.title')"
        @click="toggle"
      >
        <MarIcon name="mini-apps" aria-hidden="true" /></button
    ></template>
    <section
      v-for="widget in widgets"
      v-show="widget === current"
      :key="widget.id"
      :class="{ 'mini-app-widget': widget === current, 'from-list': !deferPopup }"
      :style="{ width: props.mobile ? '100vw' : size.width + 'px' }"
      :aria-label="label(widget.app)"
    >
      <header v-if="widget === current">
        <MiniAppIcon
          class="widget-icon"
          :size="24"
          :app="widget.app"
          :snapshot="widget.app.publishedSnapshotId!"
        />
        <strong>{{ label(widget.app) }}</strong
        ><span
          v-if="!props.mobile"
          class="mini-app-resize"
          tabindex="0"
          role="group"
          :aria-label="t('miniApps.resize')"
          @keydown="resize.adjust"
          >{{ t('miniApps.resize') }}</span
        ><a
          class="mar-icon-action"
          v-tooltip="t('miniApps.open')"
          v-if="
            widget.app.published?.app &&
            launchable.find((a) => a.appId === widget.app.appId)?.published?.app
          "
          :href="miniAppUrl(widget.app)"
          target="_blank"
          rel="noopener"
          :aria-label="t('miniApps.open')"
          ><MarIcon name="external-link" aria-hidden="true"
        /></a>
        <button
          type="button"
          class="mar-icon-action"
          v-tooltip="t('miniApps.close')"
          :aria-label="t('miniApps.close')"
          @click="open = false"
        >
          <MarIcon name="close" aria-hidden="true" />
        </button>
      </header>
      <div class="widget-body" :aria-busy="pending">
        <span
          v-if="widget === current && pending && showLoading"
          role="progressbar"
          :aria-label="t('miniApps.loading')"
        >
          <MarBusyIndicator class="mar-read-loading-indicator" />
        </span>
        <div
          :ref="
            (el) => {
              if (el) widget.element = el as HTMLElement;
            }
          "
          class="mini-app-document"
          :style="{ height: props.mobile ? '100dvh' : size.height + 'px' }"
        />
      </div>
      <template v-if="widget === current && !props.mobile">
        <span
          v-for="corner in ['top', 'bottom']"
          :key="corner"
          class="resize-corner"
          :class="'resize-' + corner"
          aria-hidden="true"
          @pointerdown.prevent="resize.start($event, corner === 'top')"
          @pointermove="resize.move"
          @lostpointercapture="resize.finish"
        />
      </template>
    </section>
    <section
      v-if="!displayed && (open || gridLeaving)"
      class="mini-app-launcher"
      :aria-label="t('miniApps.title')"
    >
      <MarSegmented
        v-model="section"
        block
        class="launcher-sections mar-workbench-control"
        :options="sections"
        :label="t('miniApps.title')"
        @change="resetSection"
      />
      <header>
        <MarInput
          class="mar-quick-filter"
          :clear-icon="marIcon('clear-input')"
          prefix-icon="search"
          v-model="query"
          clearable
          :placeholder="searchLabel"
          :aria-label="searchLabel"
        />
        <MarDropdown
          v-if="editing || (inApps ? launchable.length : enabledExtensions.length)"
          placement="bottom-end"
          @command="toggleEditing"
        >
          <MarButton
            class="mar-workbench-control mar-workbench-action"
            text
            icon="more"
            :aria-label="t('miniApps.launcherMore')"
            v-tooltip="t('miniApps.launcherMore')"
          />
          <template #dropdown>
            <MarDropdownMenu :aria-label="t('miniApps.launcherMore')">
              <MarDropdownItem command="edit" :icon="editing ? 'check' : 'edit'">{{
                t(editing ? 'miniApps.exitEditMode' : 'miniApps.enterEditMode')
              }}</MarDropdownItem>
            </MarDropdownMenu>
          </template>
        </MarDropdown>
      </header>
      <p v-if="error" role="alert">
        {{ errorMessage(error) }}
        <MarButton text @click="catalog.refresh">{{ t('miniApps.refresh') }}</MarButton>
      </p>
      <MarRegionStatus v-else-if="!tiles.length" class="mar-region-status--list" role="status">
        {{
          loading
            ? t('miniApps.loading')
            : inApps
              ? t(searchTerm ? 'miniApps.noResults' : 'miniApps.none')
              : t(searchTerm ? 'miniApps.noExtensionsFound' : 'miniApps.noExtensions')
        }}
      </MarRegionStatus>
      <div v-if="tiles.length" class="mini-app-grid" :class="{ editing }">
        <div
          class="mini-app-tile"
          :data-pin-id="inApps && app.pinOrder !== null ? app.appId : undefined"
          v-for="{ app, name, caption, hint, update, notice } in tiles"
          :key="section + app.appId"
          :class="{ 'pin-target': dropTarget === app.appId }"
          @dragover="inApps && dragOver($event, app)"
          @dragleave="dropTarget = undefined"
          @drop.prevent="inApps && drop(app)"
        >
          <a
            v-if="inApps"
            :draggable="editing && app.pinOrder !== null"
            @contextmenu="openTileMenu($event, app)"
            @dragstart="dragging = app"
            @dragend="endDrag"
            :href="editing || !app.published?.app ? undefined : miniAppUrl(app)"
            :role="!app.published?.app ? 'button' : undefined"
            :tabindex="!editing && !app.published?.app ? 0 : undefined"
            @keydown.enter="!app.published?.app && ($event.currentTarget as HTMLElement).click()"
            :aria-label="
              [name, app.indicator?.text, app.indicator?.title].filter(Boolean).join(' · ')
            "
            v-tooltip="hint"
            target="_blank"
            rel="noopener"
            @click="!editing && select($event, app)"
            ><span><MiniAppIcon :app="app" :size="48" /></span
            ><small
              v-tooltip="{
                content: name,
                overflowOnly: true,
                disabled: !!hint
              }"
              >{{ caption }}</small
            >
          </a>

          <button
            v-else
            type="button"
            class="extension-entry"
            :aria-label="name"
            :aria-disabled="editing"
            :tabindex="editing ? -1 : 0"
            @contextmenu="openTileMenu($event, app)"
            @click="!editing && menu(app, 'settings')"
          >
            <span class="tile-icon"><MiniAppIcon :app="app" :size="48" hide-indicator /></span>
            <small v-tooltip="{ content: name, overflowOnly: true }">{{ name }}</small>
            <small v-if="notice" v-tooltip="notice">{{ notice }}</small>
          </button>
          <MarButton
            v-if="update && !editing"
            link
            class="version-badge"
            :aria-label="name + ' · ' + t('miniApps.applyUpdate', { version: update })"
            v-tooltip="t('miniApps.applyUpdate', { version: update })"
            :disabled="updateDisabled(app.appId)"
            @click="menu(app, 'update')"
          >
            <MarTag type="warning" compact
              ><span>{{ update }}</span></MarTag
            >
          </MarButton>
          <span
            v-if="inApps && app.pinOrder !== null"
            class="pin-mark"
            :class="{ sortable: editing && pins.length > 1 }"
            aria-hidden="true"
            @pointerdown.prevent="startPin($event, app)"
            @pointermove="trackPin"
            @pointerup="finishPin"
            @lostpointercapture="endDrag"
            ><MarIcon name="pin"
          /></span>
          <MarDropdown
            :ref="(instance) => bindMenu(app.appId, instance as MarDropdownInstance | null)"
            :virtual-triggering="!editing"
            :persistent="false"
            class="tile-menu"
            trigger="click"
            @command="menu(app, $event)"
          >
            <button
              v-tooltip="t('miniApps.more', { name })"
              class="mar-icon-action tile-actions"
              type="button"
              :aria-label="t('miniApps.more', { name })"
            >
              <MarIcon name="more" aria-hidden="true" />
            </button>
            <template #dropdown
              ><MarDropdownMenu>
                <template v-if="inApps">
                  <MarDropdownItem v-if="shortcuts" icon="keyboard" command="shortcut">{{
                    t('keyboardShortcuts.configure')
                  }}</MarDropdownItem>
                  <MarDropdownItem v-if="app.published?.app" icon="external-link" command="open">{{
                    t('miniApps.open')
                  }}</MarDropdownItem>
                  <MarDropdownItem
                    command="pin"
                    :icon="app.pinOrder === null ? 'pin' : 'pin-off'"
                    :disabled="catalog.busy.value"
                    >{{
                      t(app.pinOrder === null ? 'miniApps.pin' : 'miniApps.unpin')
                    }}</MarDropdownItem
                  >
                  <template v-if="app.pinOrder !== null && pins.length > 1">
                    <MarDropdownItem
                      v-for="step in [-1, 1]"
                      :key="step"
                      :icon="step < 0 ? 'arrow-up' : 'arrow-down'"
                      :disabled="catalog.busy.value || !adjacent(app, step)"
                      @click="movePin(app, adjacent(app, step))"
                      >{{
                        t(step < 0 ? 'miniApps.pinEarlier' : 'miniApps.pinLater')
                      }}</MarDropdownItem
                    >
                  </template>
                </template>
                <MarDropdownItem icon="settings" command="settings">{{
                  t('miniApps.settings')
                }}</MarDropdownItem>
                <MarDropdownItem
                  v-if="update"
                  icon="upload"
                  command="update"
                  :disabled="updateDisabled(app.appId)"
                  >{{ t('miniApps.applyUpdate', { version: update }) }}</MarDropdownItem
                >
                <MarDropdownItem icon="info" command="details">{{
                  t(inApps ? 'miniApps.details' : 'miniApps.extensionDetails')
                }}</MarDropdownItem>
              </MarDropdownMenu></template
            >
          </MarDropdown>
        </div>
      </div>
    </section>
  </MarPopover>
  <a
    v-for="app in visiblePins"
    :key="app.appId"
    class="nav-menu-button mar-icon-action mini-app-pin"
    :aria-expanded="app.published?.widget ? open && active?.appId === app.appId : undefined"
    :draggable="!props.mobile"
    @dragstart="dragging = app"
    :class="{ 'pin-target': dropTarget === app.appId }"
    @dragover="dragOver($event, app)"
    @dragleave="dropTarget = undefined"
    @drop.prevent="drop(app)"
    @dragend="endDrag"
    :aria-label="
      [label(app), app.indicator?.text, app.indicator?.title].filter(Boolean).join(' · ')
    "
    v-tooltip="{
      content: app.indicator?.title ?? label(app),
      placement: props.mobile ? 'bottom' : 'right'
    }"
    :href="app.published?.app ? miniAppUrl(app) : undefined"
    :role="!app.published?.app ? 'button' : undefined"
    :tabindex="!app.published?.app ? 0 : undefined"
    @keydown.enter="!app.published?.app && ($event.currentTarget as HTMLElement).click()"
    target="_blank"
    rel="noopener"
    @keydown.esc="open = false"
    @click="select($event, app, true)"
    ><MiniAppIcon :app="app" :size="24"
  /></a>
  <button
    v-if="pinOverflow"
    ref="overflowTrigger"
    @keydown.esc="open = false"
    class="nav-menu-button mar-icon-action mini-app-overflow"
    type="button"
    :aria-label="t('miniApps.morePins')"
    :aria-expanded="open && !displayed"
    @click="toggle"
  >
    <MarIcon name="more" aria-hidden="true" />
  </button>
  <AppShortcutDialog
    v-if="shortcuts?.editing.value"
    :key="shortcuts.editing.value"
    :model="shortcuts"
  />
  <MiniAppSettings v-if="settings" :app="settings" :draft="false" @close="settings = undefined" />
</template>
<style scoped>
.mini-app-launcher,
.mini-app-widget {
  max-width: calc(100vw - 32px);
  box-sizing: border-box;
  overflow: auto;
  max-height: calc(100dvh - 64px);
}
.mini-app-launcher {
  width: 424px;
  padding: 14px;
}
.mini-app-launcher .mar-quick-filter {
  --mar-ui-bg-panel: var(--mar-bg-page);
  --mar-ui-input-border: var(--mar-input-border);
  --mar-ui-input-border-hover: var(--mar-input-border-hover);
}
.mini-app-launcher .mar-region-status {
  margin-block-start: 12px;
}
header,
.mini-app-grid :is(a, .extension-entry) {
  display: flex;
  align-items: center;
  gap: 8px;
}
.mini-app-widget .widget-icon {
  border-radius: 5px;
  width: 24px;
  height: 24px;
  flex: none;
}
header > :first-child,
.mini-app-widget strong {
  flex: 1;
  min-width: 0;
}
.mini-app-widget header .mar-icon-action {
  display: grid;
  place-items: center;
  width: var(--mar-workbench-control-size);
  height: var(--mar-workbench-control-size);
  padding: 0;
  flex: none;
  font-size: 16px;
  text-decoration: none;
}
.mini-app-widget header {
  padding: 4px 6px 4px 10px;
  gap: 4px;
  border-bottom: 1px solid var(--mar-workbench-divider);
}
.mini-app-widget:has(.resize-top) header {
  padding-right: 14px;
}
.mini-app-widget strong,
small {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}
.mini-app-widget {
  position: relative;
}
.resize-corner {
  position: absolute;
  right: 0;
  width: 14px;
  height: 14px;
  touch-action: none;
  user-select: none;
}
.resize-bottom {
  bottom: 0;
  cursor: nwse-resize;
}
.resize-top {
  top: 0;
  cursor: nesw-resize;
}
/* Only keyboard navigation needs a labelled resize target. */
.mini-app-resize:not(:focus-visible) {
  position: absolute;
  width: 1px;
  height: 1px;
  clip-path: inset(50%);
}
@media (prefers-reduced-motion: no-preference) {
  /* Selecting a tile replaces content inside an already open popover. */
  .mini-app-widget.from-list {
    transition: opacity 130ms ease-out;
  }
  @starting-style {
    .mini-app-widget.from-list {
      opacity: 0;
    }
  }
}
.widget-body {
  position: relative;
  background: var(--mar-bg-page);
}
.widget-body > [role='progressbar'] {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  pointer-events: none;
}
.mini-app-document {
  max-height: calc(100dvh - 120px);
}
.mini-app-document :deep(iframe) {
  width: 100%;
  height: 100%;
  border: 0;
  display: block;
}
.launcher-sections {
  margin-bottom: 12px;
}
.extension-entry {
  width: 100%;
  font: inherit;
  border: 0;
  background: none;
  cursor: pointer;
}
.editing .extension-entry {
  cursor: default;
}
.version-badge {
  position: absolute;
  inset-block-start: 0;
  inset-inline-end: calc(var(--icon-edge) - 14px);
  max-inline-size: calc(100% - var(--icon-edge) + 10px);
}
.version-badge span {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.version-badge:enabled:is(:hover, :focus-visible:not(:where([data-mar-quiet-focus]))) {
  --mar-ui-tag-border-color: var(--mar-ui-color-warning-text);
}
.version-badge::after {
  content: '';
  position: absolute;
  inset: -3px -2px -6px;
}
.mini-app-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(84px, 1fr));
  gap: 8px 6px;
  margin-top: 8px;
}
.mini-app-tile {
  position: relative;
  min-width: 0;
  --icon-size: 48px;
  --tile-inset: 8px;
  --icon-radius: 12px;
  --icon-edge: calc(50% - var(--icon-size) / 2);
}
.pin-mark,
.tile-actions {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
}
.mini-app-grid :is(a, .extension-entry) {
  min-width: 0;
  flex-direction: column;
  color: inherit;
  text-decoration: none;
  -webkit-user-select: none;
  user-select: none;
}
.tile-menu {
  position: absolute;
  inset-block-start: 0;
  inset-inline-end: calc(var(--icon-edge) - 8px);
}
.pin-mark {
  position: absolute;
  inset-block-start: var(--tile-inset);
  inset-inline-start: var(--icon-edge);
  width: 18px;
  height: 18px;
  border-radius: var(--icon-radius) 0 8px 0;
  color: var(--mar-text-primary);
  background: color-mix(in srgb, var(--mar-bg-panel) 78%, transparent);
  pointer-events: none;
  user-select: none;
}
.pin-mark.sortable {
  pointer-events: auto;
  touch-action: none;
  cursor: grab;
}
.pin-mark.sortable::before {
  content: '';
  position: absolute;
  inset: 0 -6px -6px 0;
}
.pin-mark :deep(svg) {
  width: 12px;
  height: 12px;
}
.tile-actions {
  --mar-ui-action-hover-bg: color-mix(
    in srgb,
    var(--mar-fill-selection),
    var(--mar-text-primary) 22%
  );
  position: relative;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background-color: var(--mar-fill-selection);
  box-shadow: 0 1px 3px var(--mar-shadow-medium);
}
.tile-actions::after {
  content: '';
  position: absolute;
  inset: -4px;
  border-radius: inherit;
}
.tile-actions :deep(svg) {
  width: 12px;
  height: 12px;
}
@media (pointer: coarse) {
  .tile-actions {
    width: 24px;
    height: 24px;
  }
}
.pin-target {
  outline: 2px solid var(--mar-control-focus);
  border-radius: var(--mar-radius-surface);
}
.mini-app-tile > a[draggable='true'] {
  cursor: grab;
}
.mini-app-tile > :is(a, .extension-entry) {
  --tile-highlight: color-mix(in srgb, var(--mar-fill-selection), var(--mar-text-primary) 6%);
  padding: var(--tile-inset) 0 0;
  border-radius: var(--mar-radius-surface);
}
.mini-app-tile > :is(a, .extension-entry):focus-visible {
  background: var(--tile-highlight);
}
@media (hover: hover) {
  .mini-app-grid:not(.editing) .mini-app-tile > :is(a, .extension-entry):hover {
    background: var(--tile-highlight);
  }
}
.mini-app-grid small {
  font-size: var(--mar-font-size-detail);
  max-width: 100%;
  text-overflow: ellipsis;
  overflow: hidden;
  white-space: nowrap;
}
.tile-icon,
.mini-app-grid a > span {
  display: grid;
  place-items: center;
  border-radius: var(--icon-radius);
  background: var(--mar-fill-muted);
  width: var(--icon-size);
  height: var(--icon-size);
  font-size: 20px;
}
.mini-app-grid :deep(.symbol) {
  border-radius: inherit;
  --indicator-inset: auto -5px -3px auto;
}
.mini-app-pin {
  text-decoration: none;
}
.mini-app-pin :deep(.symbol) {
  border-radius: 25%;
  width: var(--mar-activity-rail-icon-size);
  height: var(--mar-activity-rail-icon-size);
  font-size: var(--mar-font-size-navigation);
}
.mini-app-overflow :deep(svg) {
  width: 18px;
  height: 18px;
}
</style>
