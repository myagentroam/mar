<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { miniAppSurface } from '@myagentroam/protocol';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarRegionStatus } from '@myagentroam/mar-ui/region-status';
import MiniAppSwitches from './MiniAppSwitches.vue';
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
const changing = ref(new Set<string>());
async function toggleExtension(app: MiniAppSummary, enabled: boolean) {
  if (changing.value.has(app.appId)) return;
  changing.value.add(app.appId);
  try {
    const changed = await catalog.setExtension(app, enabled, (signal) =>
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
  } finally {
    changing.value.delete(app.appId);
  }
}
function stateOf(id: string) {
  return extensions?.safe
    ? 'skipped'
    : extensions?.previews.value.some((p) => p.appId === id)
      ? 'previewing'
      : (extensions?.status.value.get(id) ?? 'loading');
}
const query = ref('');
// Only published identities belong here, even for a manager editing a renamed draft.
const available = computed(() =>
  apps.value.flatMap((app) =>
    app.published
      ? [
          {
            app,
            appId: app.appId,
            hasApp: !!miniAppSurface(app.published),
            hasExtension: !!app.published.extension,
            name: app.published.name || app.published.shortName || app.appId,
            owner: ownerLabel(app.organizationId)
          }
        ]
      : []
  )
);
const rows = computed(() => {
  const term = query.value.trim().toLowerCase();
  return available.value
    .filter(
      (row) =>
        !term ||
        [row.name, row.owner, row.appId].some((value) => value.toLowerCase().includes(term))
    )
    .map((row) => ({
      ...row,
      status: row.hasExtension && row.app.extensionEnabled ? stateOf(row.appId) : undefined
    }));
});
const selectedId = ref<string>();
const detail = computed(() => available.value.find((row) => row.appId === selectedId.value));
watch(detail, (row) => {
  if (!row) selectedId.value = undefined;
});
</script>
<template>
  <div class="mar-management-list personal-list">
    <div class="mar-resource-filters" :class="{ enterprise }">
      <label class="mar-filter-field"
        ><span>{{ t('miniApps.appEntry') }}</span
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
      }}</MarButton>
    </div>
    <MarRegionStatus v-if="error" role="alert">{{ errorMessage(error) }}</MarRegionStatus>
    <MarTable
      class="clickable-rows"
      @row-click="selectedId = $event.appId"
      :data="rows"
      row-key="appId"
      :aria-label="t('miniApps.mine')"
      :aria-busy="loading"
    >
      <template #empty
        ><MarRegionStatus v-if="!error" role="status" class="mar-region-status--list">{{
          t(
            loading
              ? 'miniApps.loading'
              : query.trim()
                ? 'miniApps.noResults'
                : 'miniApps.noAvailable'
          )
        }}</MarRegionStatus></template
      >
      <MarTableColumn
        prop="name"
        sortable
        :min-width="compact ? 130 : 220"
        :label="t('miniApps.appEntry')"
        ><template #default="{ row }"
          ><div class="identity">
            <MiniAppIcon class="app-icon" :app="row.app" />
            <div class="summary">
              <MarButton link class="name" @click.stop="selectedId = row.appId">{{
                row.name
              }}</MarButton>
              <div class="meta" v-if="row.status && row.status !== 'active'">
                {{ t('miniApps.extensionState.' + row.status) }}
                <MarButton
                  v-if="row.status === 'failed'"
                  link
                  :disabled="loading"
                  @click.stop="refresh"
                  >{{ t('miniApps.retryExtension') }}</MarButton
                >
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
      <MarTableColumn :min-width="compact ? 108 : 170" :label="t('miniApps.enableColumn')">
        <template #default="{ row }"
          ><MiniAppSwitches
            :app="row.app"
            :name="row.name"
            :pending="pending.has(row.appId)"
            :changing="changing.has(row.appId)"
            @account="emit('enable', row.app, $event)"
            @extension="toggleExtension(row.app, $event)"
        /></template>
      </MarTableColumn>
      <MarTableColumn :min-width="compact ? 82 : 180" :label="t('miniApps.actions')">
        <template #default="{ row }">
          <div class="mar-row-actions mar-row-actions--wrap" @click.stop>
            <MarButton link icon="settings" @click="emit('settings', row.app)">{{
              t('miniApps.settings')
            }}</MarButton>
            <MarButton
              v-if="row.app.canShare && (row.app.published?.app || row.app.activeShares)"
              link
              icon="share"
              :disabled="pending.has(row.appId)"
              @click="emit('share', row.app)"
              >{{ t(row.app.enabled ? 'miniApps.share' : 'miniApps.shareList') }}</MarButton
            >
          </div>
        </template>
      </MarTableColumn>
    </MarTable>
    <MarDialog
      v-if="detail"
      :model-value="true"
      @update:model-value="selectedId = undefined"
      :width="560"
      :title="t('miniApps.details')"
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
    >
      <MarRegionStatus v-if="error" role="alert"
        >{{ errorMessage(error) }}
        <MarButton link @click="refresh">{{ t('miniApps.refresh') }}</MarButton></MarRegionStatus
      >
      <div class="choice">
        <div class="identity">
          <MiniAppIcon class="app-icon" :app="detail.app" />
          <div class="summary">
            <strong>{{ detail.name }}</strong>
            <div class="meta">{{ detail.owner }}</div>
          </div>
        </div>
        <div v-if="detail.app.published?.description" class="full-description">
          {{ detail.app.published.description }}
        </div>
        <MiniAppSwitches
          expanded
          :app="detail.app"
          :name="detail.name"
          :pending="pending.has(detail.appId)"
          :changing="changing.has(detail.appId)"
          @account="emit('enable', detail.app, $event)"
          @extension="toggleExtension(detail.app, $event)"
        />
        <MarButton
          v-if="detail.hasApp && detail.app.organizationId && detail.app.personalEnabled !== null"
          link
          :disabled="pending.has(detail.appId)"
          @click="emit('enable', detail.app, null)"
          >{{ t('miniApps.restoreEnabled') }}</MarButton
        >
      </div>
      <div class="meta hint">
        <span v-if="detail.hasApp && detail.app.canShare">{{ t('miniApps.personalHint') }}</span>
        <span v-if="detail.hasExtension">{{ t('miniApps.extensionHint') }}</span>
      </div>
      <template #footer>
        <MarButton icon="settings" @click="emit('settings', detail.app)">{{
          t('miniApps.settings')
        }}</MarButton>
        <MarButton
          v-if="detail.app.enabled && detail.app.published?.app"
          tag="a"
          type="primary"
          :href="miniAppUrl(detail.app)"
          target="_blank"
          rel="noopener noreferrer"
          >{{ t('miniApps.open') }}</MarButton
        >
        <MarButton v-else @click="selectedId = undefined">{{ t('miniApps.close') }}</MarButton>
      </template>
    </MarDialog>
  </div>
</template>
<style scoped>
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
.full-description {
  width: 100%;
  overflow-wrap: anywhere;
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
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 16px;
  justify-content: space-between;
  padding-block: 12px;
  border-bottom: 1px solid var(--mar-workbench-divider);
}
.choice .identity {
  flex: 1 1 148px;
  min-width: 0;
}
.hint:not(:empty) {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 12px;
}
</style>
