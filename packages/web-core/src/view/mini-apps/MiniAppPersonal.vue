<script setup lang="ts">
import { computed, ref } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarRegionStatus } from '@myagentroam/mar-ui/region-status';
import { MarSwitch } from '@myagentroam/mar-ui/switch';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { translate as t } from '../../service/locale-preference-service.js';
import { errorMessage } from '../../util/error-presentation.js';
import {
  useMiniAppCatalog,
  type MiniAppSummary,
  miniAppUrl
} from '../../service/mini-apps/mini-app-catalog-service.js';
import MiniAppIcon from './MiniAppIcon.vue';
defineProps<{ compact: boolean; pending: ReadonlySet<string> }>();
const emit = defineEmits<{
  enable: [app: MiniAppSummary, enabled: boolean | null];
  settings: [app: MiniAppSummary];
  share: [app: MiniAppSummary];
}>();
import { useExtensions } from '../../service/mini-apps/workbench-extensions.js';
import { MarMessageBox } from '../../service/message-box-service.js';
import { showMessage } from '../../service/message-feedback-service.js';
const catalog = useMiniAppCatalog();
const { apps, enterprise, ownerLabel, refreshManagement: refresh, loading, error } = catalog;
const extensions = useExtensions();
async function toggleExtension(app: MiniAppSummary) {
  try {
    const changed = await catalog.setExtension(app, !app.extensionEnabled, (signal) =>
      MarMessageBox.confirm(
        t('miniApps.enableRisk', { name: app.published?.name ?? app.appId }),
        t('miniApps.enableExtension'),
        { signal, confirmButtonText: t('miniApps.enableExtension') }
      ).then(
        () => true,
        () => false
      )
    );
    if (changed === false) showMessage(t('miniApps.releaseChanged'), 'warning');
  } catch (e) {
    showMessage(t('miniApps.extensionStorageFailed'), 'error', e);
  }
}
function stateOf(id: string) {
  return extensions?.safe
    ? 'skipped'
    : extensions?.previews.value.some((p) => p.appId === id)
      ? 'previewing'
      : (extensions?.status.value.get(id) ?? 'loading');
}
const query = ref(''),
  filter = ref(''),
  choosing = ref(false);
// Only published identities belong here, even for a manager editing a renamed draft.
const available = computed(() =>
  apps.value.flatMap((app) =>
    app.published
      ? [
          {
            app,
            appId: app.appId,
            name: app.published.name || app.published.shortName || app.appId,
            owner: ownerLabel(app.organizationId)
          }
        ]
      : []
  )
);
function matching(text: string) {
  const term = text.trim().toLowerCase();
  return available.value.filter((row) =>
    [row.name, row.owner, row.appId].some((value) => value.toLowerCase().includes(term))
  );
}
const enabled = computed(() =>
  matching(query.value).filter((row) => row.app.enabled || row.app.published?.extension)
);
const choices = computed(() =>
  matching(filter.value).filter((row) => row.app.published?.app || row.app.published?.widget)
);
</script>
<template>
  <div class="mar-management-list personal-list">
    <div class="mar-resource-filters" :class="{ enterprise }">
      <label class="mar-filter-field"
        ><span>{{ t('miniApps.title') }}</span
        ><MarInput
          v-model="query"
          clearable
          :placeholder="t('miniApps.search')"
          :aria-label="t('miniApps.search')"
      /></label>
    </div>
    <div class="mar-table-actions">
      <MarButton icon="refresh" :disabled="loading" @click="refresh">{{
        t('miniApps.refresh')
      }}</MarButton
      ><MarButton
        icon="plus"
        type="primary"
        @click="
          filter = '';
          choosing = true;
        "
        >{{ t('miniApps.enableApps') }}</MarButton
      >
    </div>
    <MarRegionStatus v-if="error" role="alert">{{ errorMessage(error) }}</MarRegionStatus>
    <MarTable :data="enabled" row-key="appId" :aria-label="t('miniApps.mine')" :aria-busy="loading">
      <template #empty
        ><MarRegionStatus v-if="!error" role="status" class="mar-region-status--list">{{
          t(
            loading
              ? 'miniApps.loading'
              : query.trim()
                ? 'miniApps.noResults'
                : 'miniApps.noEnabled'
          )
        }}</MarRegionStatus></template
      >
      <MarTableColumn
        prop="name"
        sortable
        :min-width="compact ? 130 : 220"
        :label="t('miniApps.title')"
        ><template #default="{ row }"
          ><div class="identity">
            <MiniAppIcon class="app-icon" :app="row.app" :label="row.name" />
            <div class="summary">
              <a
                v-if="row.app.enabled && row.app.published.app"
                :href="miniAppUrl(row.app)"
                target="_blank"
                rel="noopener"
                >{{ row.name }}</a
              ><span v-else>{{ row.name }}</span>
              <div class="meta" v-if="row.app.extensionEnabled">
                {{ t('miniApps.extensionState.' + stateOf(row.appId)) }}
                <MarButton v-if="stateOf(row.appId) === 'failed'" link @click="refresh">{{
                  t('miniApps.refresh')
                }}</MarButton>
              </div>
              <div v-if="compact" class="meta">{{ row.owner }}</div>
              <div
                v-else-if="row.app.published.description"
                class="meta description"
                v-tooltip="{ content: row.app.published.description, overflowOnly: true }"
              >
                {{ row.app.published.description }}
              </div>
            </div>
          </div></template
        ></MarTableColumn
      >
      <MarTableColumn
        v-if="!compact"
        prop="owner"
        sortable
        min-width="140"
        :label="t('miniApps.scope')"
      />
      <MarTableColumn :min-width="compact ? 155 : 220" :label="t('miniApps.actions')"
        ><template #default="{ row: { app } }"
          ><div class="mar-row-actions">
            <label v-if="app.published?.extension" class="local-extension"
              ><MarSwitch
                :aria-label="
                  t('miniApps.extensionLabel', { name: app.published.name ?? app.appId })
                "
                :model-value="!!app.extensionEnabled"
                @update:model-value="toggleExtension(app)"
              />{{ t('miniApps.localExtension') }}</label
            >
            <MarButton link icon="settings" @click="emit('settings', app)">{{
              t('miniApps.settings')
            }}</MarButton
            ><MarButton
              v-if="app.canShare && (app.published?.app || app.activeShares)"
              link
              icon="share"
              @click="emit('share', app)"
              >{{ t('miniApps.share') }}</MarButton
            ><MarButton
              v-if="app.enabled && (app.published?.app || app.published?.widget)"
              link
              type="warning"
              icon="power"
              :disabled="pending.has(app.appId)"
              @click="emit('enable', app, false)"
              >{{ t('miniApps.disable') }}</MarButton
            >
          </div></template
        ></MarTableColumn
      >
    </MarTable>
    <MarDialog
      v-if="choosing"
      v-model="choosing"
      :width="560"
      :title="t('miniApps.enableApps')"
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
    >
      <MarInput
        v-model="filter"
        clearable
        :placeholder="t('miniApps.search')"
        :aria-label="t('miniApps.search')"
      />
      <MarRegionStatus v-if="error" role="alert"
        >{{ errorMessage(error) }}
        <MarButton link @click="refresh">{{ t('miniApps.refresh') }}</MarButton></MarRegionStatus
      >
      <div v-for="row in choices" :key="row.appId" class="identity choice">
        <MiniAppIcon class="app-icon" :app="row.app" :label="row.name" />
        <div class="summary">
          {{ row.name }}
          <div class="meta">{{ row.owner }}</div>
          <MarButton
            v-if="
              !row.app.enabled &&
              row.app.canShare &&
              (row.app.published?.app || row.app.activeShares)
            "
            link
            icon="share"
            :disabled="pending.has(row.appId)"
            @click="emit('share', row.app)"
            >{{ t('miniApps.shareList') }}</MarButton
          >
        </div>
        <MarButton
          v-if="row.app.organizationId && row.app.personalEnabled !== null"
          link
          :disabled="pending.has(row.appId)"
          @click="emit('enable', row.app, null)"
          >{{ t('miniApps.restoreEnabled') }}</MarButton
        >
        <MarSwitch
          :aria-label="t('miniApps.personalLabel', { name: row.name })"
          :model-value="row.app.enabled"
          :loading="pending.has(row.appId)"
          @update:model-value="emit('enable', row.app, $event)"
        />
      </div>
      <MarRegionStatus
        v-if="!choices.length && !error"
        role="status"
        class="mar-region-status--list"
        >{{
          t(
            loading
              ? 'miniApps.loading'
              : filter.trim()
                ? 'miniApps.noResults'
                : 'miniApps.noAvailable'
          )
        }}</MarRegionStatus
      >
      <div v-if="choices.length" class="meta hint">{{ t('miniApps.personalHint') }}</div>
      <template #footer
        ><MarButton @click="choosing = false">{{ t('miniApps.close') }}</MarButton></template
      >
    </MarDialog>
  </div>
</template>
<style scoped>
.local-extension {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--mar-font-size-meta);
}
.personal-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}
/* Match the three-filter management grid when organization filtering is available. */
@container management-list (width >= 760px) {
  .personal-list > .mar-resource-filters.enterprise {
    grid-template-columns: repeat(3, minmax(0, 280px));
  }
}
.identity {
  display: flex;
  align-items: center;
  gap: 10px;
}
.app-icon {
  width: 32px;
  height: 32px;
  border-radius: 8px;
  background: var(--mar-fill-muted);
  flex: none;
}
.summary {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
.summary a {
  color: var(--mar-text-primary);
  font-weight: 500;
  text-decoration: none;
}
.summary a:hover {
  text-decoration: underline;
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
.choice {
  padding-block: 12px;
  border-bottom: 1px solid var(--mar-workbench-divider);
}
.hint {
  margin-top: 12px;
}
</style>
