<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import '../../styles/management-detail.css';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarDescriptions, MarDescriptionsItem } from '@myagentroam/mar-ui/descriptions';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarSelect, MarOption } from '@myagentroam/mar-ui/select';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import { MarTabs, MarTabPane } from '@myagentroam/mar-ui/tabs';
import MiniAppPersonal from './MiniAppPersonal.vue';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { MarRegionStatus } from '@myagentroam/mar-ui/region-status';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import MiniAppOperation from './MiniAppOperation.vue';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarMessageBox } from '../../service/message-box-service.js';
import { translate as t } from '../../service/locale-preference-service.js';
import { errorMessage } from '../../util/error-presentation.js';
import { showMessage } from '../../service/message-feedback-service.js';
import {
  useMiniAppCatalog,
  type MiniAppSummary
} from '../../service/mini-apps/mini-app-catalog-service.js';
import MiniAppSettings from './MiniAppSettings.vue';
import MiniAppIcon from './MiniAppIcon.vue';
import MiniAppShares from './MiniAppShares.vue';
const sharing = shallowRef<MiniAppSummary>();
const settings = shallowRef<{ app: MiniAppSummary; draft: boolean; defaults?: boolean }>();
const props = defineProps<{ writable?: boolean }>();
const catalog = useMiniAppCatalog();
const tab = ref('manage');
function download(app: MiniAppSummary) {
  const link = document.createElement('a');
  link.href = catalog.source(app);
  link.download = '';
  link.click();
}
async function preview(app: MiniAppSummary, surface?: 'standalone' | 'widget') {
  const win = window.open('about:blank', '_blank');
  if (!win) {
    showMessage(t('miniApps.popup'), 'error');
    return;
  }
  win.opener = null;
  try {
    win.location.replace(await catalog.preview(app, surface));
  } catch (error) {
    win.close();
    showMessage(errorMessage(error), 'error', error);
  }
}
const { apps, error, loading } = catalog;
const query = ref(''),
  scope = ref(''),
  status = ref('');
const { managed, enterprise, refreshManagement: refresh } = catalog;
const operation = shallowRef<{
  kind: 'import' | 'update' | 'publish' | 'copy';
  app?: MiniAppSummary;
}>();
const container = ref<HTMLElement>();
const width = ref(0);
const compact = computed(() => width.value > 0 && width.value < (enterprise.value ? 840 : 740));
const observer = new ResizeObserver(([entry]) => {
  if (entry) width.value = entry.contentRect.width;
});
onMounted(() => {
  if (container.value) observer.observe(container.value);
  void refresh();
});
onBeforeUnmount(() => observer.disconnect());
watch(enterprise, (visible) => {
  if (!visible) scope.value = '';
});
const term = computed(() => query.value.trim().toLowerCase());
const list = computed(() =>
  apps.value
    .filter(
      (a) =>
        a.canManage &&
        (!scope.value || (scope.value === 'personal') === !a.organizationId) &&
        (!status.value || (status.value === 'published') === !!a.published) &&
        `${a.draft.name ?? ''} ${a.draft.shortName ?? ''} ${a.appId}`
          .toLowerCase()
          .includes(term.value)
    )
    .map((app) => ({
      appId: app.appId,
      app,
      name: app.draft.name || app.draft.shortName || app.appId,
      owner: catalog.ownerLabel(app.organizationId),
      state: !app.published
        ? 'unpublished'
        : app.publishedSnapshotId === app.draftSnapshotId
          ? 'published'
          : 'changed',
      audience:
        app.organizationId && app.published
          ? t(app.members ? 'miniApps.members' : 'miniApps.managers')
          : '—'
    }))
);
const selectedId = ref<string>();
const detail = computed(() => list.value.find((row) => row.appId === selectedId.value));
watch(detail, (row) => {
  if (!row) selectedId.value = undefined;
});
const pending = ref(new Set<string>());
async function setEnabled(app: MiniAppSummary, enabled: boolean | null) {
  if (pending.value.has(app.appId)) return;
  pending.value.add(app.appId);
  try {
    await catalog.prefer(app, { enabled });
  } catch (e) {
    showMessage(errorMessage(e), 'error', e);
  } finally {
    pending.value.delete(app.appId);
  }
}
async function change(app: MiniAppSummary, action: 'delete' | 'discard' | 'unpublish') {
  if (pending.value.has(app.appId)) return;
  const key =
    action === 'unpublish'
      ? 'unpublishPrompt'
      : action === 'discard'
        ? 'discardPrompt'
        : app.organizationId
          ? 'deleteOrganizationPrompt'
          : 'deletePrompt';
  try {
    await MarMessageBox.confirm(
      t('miniApps.' + key, {
        name:
          (action === 'unpublish' && app.published?.name) ||
          app.draft.name ||
          app.draft.shortName ||
          app.appId
      }),
      t('miniApps.' + action),
      { type: 'danger', confirmButtonText: t('miniApps.' + action) }
    );
  } catch {
    return;
  }
  pending.value.add(app.appId);
  try {
    if (action === 'delete') await catalog.remove(app);
    else if (action === 'unpublish') await catalog.release(app, 'unpublish');
    else await catalog.release(app, 'discard-draft');
  } catch (e) {
    showMessage(errorMessage(e), 'error', e);
  } finally {
    pending.value.delete(app.appId);
  }
}
function canShare(app: MiniAppSummary) {
  return app.canShare && !!(app.published?.app || app.activeShares);
}
function canPublish(app: MiniAppSummary) {
  return app.canManage && app.publishedSnapshotId !== app.draftSnapshotId;
}
</script>
<template>
  <section ref="container" class="mar-management-page" data-testid="mini-app-management">
    <MarTabs v-model="tab" :label="t('miniApps.title')">
      <MarTabPane name="manage" :label="t('miniApps.manage')">
        <div class="mar-management-list app-list" v-if="tab === 'manage'">
          <div class="mar-resource-filters">
            <label class="mar-filter-field"
              ><span>{{ t('miniApps.title') }}</span
              ><MarInput
                v-model="query"
                clearable
                clear-icon="clear-input"
                :placeholder="t('miniApps.search')"
                :aria-label="t('miniApps.search')"
            /></label>
            <label v-if="enterprise" class="mar-filter-field"
              ><span>{{ t('miniApps.scope') }}</span
              ><MarSelect
                clearable
                v-model="scope"
                :placeholder="t('miniApps.chooseScope')"
                :aria-label="t('miniApps.scope')"
                ><MarOption
                  v-for="key in ['personal', 'organization']"
                  :key="key"
                  :value="key"
                  :label="t('miniApps.' + key)" /></MarSelect
            ></label>
            <label class="mar-filter-field"
              ><span>{{ t('miniApps.status') }}</span
              ><MarSelect
                clearable
                v-model="status"
                :placeholder="t('generated.resourceSharingPage.selectAStatus')"
                :aria-label="t('miniApps.status')"
                ><MarOption
                  v-for="key in ['published', 'unpublished']"
                  :key="key"
                  :value="key"
                  :label="t('miniApps.' + key)" /></MarSelect
            ></label>
          </div>
          <div class="mar-table-actions">
            <MarButton icon="refresh" :disabled="loading" @click="refresh">{{
              t('miniApps.refresh')
            }}</MarButton>
            <MarButton
              v-if="writable"
              icon="upload"
              type="primary"
              :disabled="loading || !!error"
              @click="operation = { kind: 'import' }"
              >{{ t('miniApps.import') }}</MarButton
            >
          </div>
          <MarRegionStatus v-if="error" role="alert">{{ errorMessage(error) }} </MarRegionStatus>
          <MarTable
            class="clickable-rows"
            @row-click="selectedId = $event.appId"
            :data="list"
            row-key="appId"
            :aria-label="t('miniApps.title')"
            :aria-busy="loading"
          >
            <template v-if="loading && !apps.length" #loading
              ><span role="progressbar" :aria-label="t('miniApps.loading')"
                ><MarBusyIndicator class="mar-read-loading-indicator" /></span
            ></template>
            <template #empty
              ><MarRegionStatus v-if="!error" role="status" class="mar-region-status--list">{{
                t(term || scope || status ? 'miniApps.noResults' : 'miniApps.empty')
              }}</MarRegionStatus></template
            >
            <MarTableColumn
              prop="name"
              sortable
              :min-width="compact ? 150 : 190"
              :label="t('miniApps.title')"
              ><template #default="{ row }">
                <div class="identity">
                  <MiniAppIcon
                    class="draft-icon"
                    :app="row.app"
                    :snapshot="row.app.draftSnapshotId"
                    :label="row.name"
                  />
                  <div class="details">
                    <MarButton link class="name" @click.stop="selectedId = row.appId">{{
                      row.name
                    }}</MarButton>
                    <div v-if="compact" class="meta">
                      {{ row.owner
                      }}<template v-if="row.audience !== '—'"> · {{ row.audience }}</template>
                    </div>
                    <div
                      v-else-if="row.app.draft.description"
                      class="meta description"
                      v-tooltip="{ content: row.app.draft.description, overflowOnly: true }"
                    >
                      {{ row.app.draft.description }}
                    </div>
                    <div v-if="compact" class="tags">
                      <MarTag
                        effect="plain"
                        :type="
                          row.state === 'published'
                            ? 'success'
                            : row.state === 'changed'
                              ? 'warning'
                              : 'info'
                        "
                        >{{ t('miniApps.' + row.state) }}</MarTag
                      >
                    </div>
                  </div>
                </div>
              </template></MarTableColumn
            >
            <MarTableColumn
              v-if="!compact"
              prop="owner"
              sortable
              min-width="146"
              :label="t('miniApps.scope')"
            />
            <MarTableColumn v-if="!compact" min-width="115" :label="t('miniApps.status')"
              ><template #default="{ row }"
                ><MarTag
                  effect="plain"
                  :type="
                    row.state === 'published'
                      ? 'success'
                      : row.state === 'changed'
                        ? 'warning'
                        : 'info'
                  "
                  >{{ t('miniApps.' + row.state) }}</MarTag
                ></template
              ></MarTableColumn
            >
            <MarTableColumn
              v-if="!compact && enterprise"
              prop="audience"
              min-width="105"
              :label="t('miniApps.range')"
            />
            <MarTableColumn :min-width="compact ? 146 : 286" :label="t('miniApps.actions')"
              ><template #default="{ row: { app } }">
                <div @click.stop class="mar-row-actions" :aria-busy="pending.has(app.appId)">
                  <MarButton
                    v-if="app.canManage && !compact && (app.draft.app || app.draft.widget)"
                    link
                    icon="play"
                    @click="preview(app)"
                    >{{ t('miniApps.preview') }}</MarButton
                  >
                  <MarButton
                    v-if="!compact || !app.canManage"
                    link
                    icon="settings"
                    @click="settings = { app, draft: false }"
                    >{{ t('miniApps.settings') }}</MarButton
                  >
                  <MarButton
                    v-if="app.canManage"
                    link
                    :icon="app.published ? 'undo' : 'send'"
                    :disabled="!writable || pending.has(app.appId)"
                    @click="
                      app.published
                        ? change(app, 'unpublish')
                        : (operation = { kind: 'publish', app })
                    "
                    >{{ t(app.published ? 'miniApps.unpublish' : 'miniApps.publish') }}</MarButton
                  >
                  <MarButton
                    v-if="app.canManage"
                    link
                    type="danger"
                    icon="delete"
                    :disabled="!writable || pending.has(app.appId)"
                    @click="change(app, 'delete')"
                    >{{ t('miniApps.deleteAction') }}</MarButton
                  >
                </div></template
              ></MarTableColumn
            ></MarTable
          >
        </div>
      </MarTabPane>
      <MarTabPane name="mine" :label="t('miniApps.mine')">
        <MiniAppPersonal
          v-if="tab === 'mine'"
          :pending="pending"
          @enable="setEnabled"
          :compact="compact"
          @settings="settings = { app: $event, draft: false }"
          @share="sharing = $event"
        />
      </MarTabPane>
    </MarTabs>
    <MarDialog
      v-if="detail"
      :model-value="true"
      :title="t('miniApps.details')"
      width="min(720px, calc(100vw - 32px))"
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      @update:model-value="selectedId = undefined"
    >
      <MarDescriptions class="mar-detail-descriptions" :column="1" border>
        <MarDescriptionsItem :label="t('miniApps.objectId')">{{
          detail.appId
        }}</MarDescriptionsItem>
        <MarDescriptionsItem :label="t('miniApps.title')">{{ detail.name }}</MarDescriptionsItem>
        <MarDescriptionsItem
          v-if="detail.app.draft.description"
          :label="t('miniApps.description')"
          >{{ detail.app.draft.description }}</MarDescriptionsItem
        >
        <MarDescriptionsItem :label="t('miniApps.scope')">{{ detail.owner }}</MarDescriptionsItem>
        <MarDescriptionsItem :label="t('miniApps.status')"
          ><MarTag
            effect="plain"
            :type="
              detail.state === 'published'
                ? 'success'
                : detail.state === 'changed'
                  ? 'warning'
                  : 'info'
            "
            >{{ t('miniApps.' + detail.state) }}</MarTag
          ></MarDescriptionsItem
        >
        <MarDescriptionsItem
          v-if="detail.app.organizationId && detail.app.published"
          :label="t('miniApps.range')"
          >{{ detail.audience }}</MarDescriptionsItem
        >
      </MarDescriptions>
      <template #footer>
        <div class="detail-actions">
          <MarButton icon="settings" @click="settings = { app: detail.app, draft: false }">{{
            t('miniApps.settings')
          }}</MarButton>
          <MarButton
            v-if="detail.app.canManage && detail.app.draft.app"
            icon="play"
            @click="preview(detail.app)"
            >{{ t('miniApps.preview') }}</MarButton
          >
          <MarButton
            v-if="detail.app.canManage && detail.app.draft.widget"
            icon="play"
            @click="preview(detail.app, 'widget')"
            >{{ t('miniApps.previewWidget') }}</MarButton
          >
          <MarButton
            v-if="canShare(detail.app)"
            icon="share"
            :disabled="!writable"
            @click="sharing = detail.app"
            >{{ t('miniApps.share') }}</MarButton
          >
          <MarButton
            v-if="detail.app.published && canPublish(detail.app)"
            icon="send"
            :disabled="!writable"
            @click="operation = { kind: 'publish', app: detail.app }"
            >{{ t('miniApps.publishUpdate') }}</MarButton
          >
          <template v-if="detail.app.canManage">
            <MarButton
              v-if="detail.app.organizationId && detail.app.published && !canPublish(detail.app)"
              icon="send"
              :disabled="!writable"
              @click="operation = { kind: 'publish', app: detail.app }"
              >{{ t('miniApps.adjustRange') }}</MarButton
            >
            <MarButton
              v-if="detail.app.published && canPublish(detail.app)"
              icon="settings"
              @click="settings = { app: detail.app, draft: true }"
              >{{ t('miniApps.draftSettings') }}</MarButton
            >
            <MarButton
              v-if="detail.app.organizationId"
              icon="settings"
              @click="settings = { app: detail.app, draft: false, defaults: true }"
              >{{ t('miniApps.defaults') }}</MarButton
            >
            <MarButton icon="download" @click="download(detail.app)">{{
              t('miniApps.export')
            }}</MarButton>
            <MarButton
              icon="upload"
              :disabled="!writable"
              @click="operation = { kind: 'update', app: detail.app }"
              >{{ t('miniApps.update') }}</MarButton
            >
            <MarButton
              v-if="managed.length && !detail.app.organizationId"
              icon="copy"
              :disabled="!writable"
              @click="operation = { kind: 'copy', app: detail.app }"
              >{{ t('miniApps.copyOrganization') }}</MarButton
            >
          </template>
          <MarButton
            v-if="detail.app.canManage && detail.app.published && canPublish(detail.app)"
            type="danger"
            icon="undo"
            :disabled="!writable"
            @click="change(detail.app, 'discard')"
            >{{ t('miniApps.discard') }}</MarButton
          >
        </div>
        <MarButton @click="selectedId = undefined">{{ t('miniApps.close') }}</MarButton></template
      ></MarDialog
    >
    <MiniAppOperation
      v-if="operation"
      v-bind="operation"
      :managed="managed"
      :writable="writable"
      @close="operation = undefined"
    />
    <MiniAppShares v-if="sharing" :app="sharing" @close="sharing = undefined" />
    <MiniAppSettings v-if="settings" v-bind="settings" @close="settings = undefined" />
  </section>
</template>
<style scoped>
.detail-actions {
  display: flex;
  flex-basis: 100%;
  min-inline-size: 0;
  flex-wrap: wrap;
  gap: 8px;
}
.detail-actions :deep(.mar-ui-button + .mar-ui-button) {
  margin-inline-start: 0;
}
.app-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.identity,
.tags {
  display: flex;
  align-items: center;
  gap: 10px;
}
.draft-icon {
  width: 32px;
  height: 32px;
  border-radius: 8px;
  background: var(--mar-fill-muted);
  flex: none;
}
.details {
  min-width: 0;
  overflow-wrap: anywhere;
}
.name {
  border: 0;
  --mar-ui-button-fg: var(--mar-ui-text-primary);
  --mar-ui-button-hover-fg: var(--mar-ui-button-fg);
  font: inherit;
  max-width: 100%;
  white-space: normal;
  text-align: start;
  font-weight: 500;
}
.meta {
  font-size: var(--mar-font-size-detail);
  color: var(--mar-text-secondary);
  margin-top: 3px;
}
.description {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tags {
  gap: 4px;
  flex-wrap: wrap;
  margin-top: 4px;
}
@container management-list (width < 680px) {
  .identity {
    align-items: flex-start;
  }
  .mar-row-actions {
    justify-content: flex-end;
  }
}
</style>
