<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { miniAppSurface } from '@myagentroam/protocol';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarRegionStatus } from '@myagentroam/mar-ui/region-status';
import MiniAppRelease from './MiniAppRelease.vue';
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
defineProps<{ pending: ReadonlySet<string> }>();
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
async function toggleExtension(app: MiniAppSummary, enabled: boolean, update = false) {
  if (changing.value.has(app.appId)) return;
  changing.value.add(app.appId);
  try {
    const action = t(update ? 'miniApps.updateExtension' : 'miniApps.enableExtension');
    const confirm = (signal: AbortSignal) =>
      MarMessageBox.confirm(
        t('miniApps.enableRisk', {
          name: [app.published?.name ?? app.appId, app.published?.version].filter(Boolean).join(' ')
        }),
        action,
        { signal, confirmButtonText: action }
      ).then(
        () => true,
        () => false
      );
    const changed =
      update && extensions
        ? await extensions.update(app, confirm)
        : await catalog.setExtension(app, enabled, confirm);
    if (changed === false) showMessage(t('miniApps.releaseChanged'), 'warning');
  } catch (e) {
    showMessage(
      t(update ? 'miniApps.updateFailed' : 'miniApps.extensionStorageFailed'),
      'error',
      e
    );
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
function updateDisabled(id: string) {
  return !extensions || extensions.safe || stateOf(id) === 'previewing' || changing.value.has(id);
}
function releaseNotice(app: MiniAppSummary) {
  switch (app.extensionUpdate?.status) {
    case 'pending':
      return t('miniApps.versionPending');
    case 'unavailable':
      return t('miniApps.versionUnavailable');
  }
}
function versions(app: MiniAppSummary) {
  const update = app.extensionUpdate;
  const latest = app.published?.version;
  const old = app.retainedExtension?.version;
  const same = !!update && old === latest;
  const label = (version: string | undefined, release: number | undefined) =>
    version && !same
      ? version
      : [version, release === undefined ? '—' : `#${release}`].filter(Boolean).join(' ');
  return {
    latest: label(latest, app.releaseGeneration),
    current: update ? label(old, update.current) : label(latest, app.releaseGeneration)
  };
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
            versions: versions(app),
            notice: releaseNotice(app),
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
      status:
        row.hasExtension && row.app.extensionEnabled && !row.notice ? stateOf(row.appId) : undefined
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
      <MarTableColumn prop="name" sortable min-width="220" :label="t('miniApps.appEntry')"
        ><template #default="{ row }"
          ><div class="identity">
            <MiniAppIcon class="app-icon" :app="row.app" />
            <div class="summary">
              <MarButton link class="name" @click.stop="selectedId = row.appId">{{
                row.name
              }}</MarButton>
              <div v-if="row.notice" class="meta">
                {{ row.notice }}
              </div>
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

              <div
                v-if="row.app.published.description"
                class="meta description"
                v-tooltip="{ content: row.app.published.description, overflowOnly: true }"
              >
                {{ row.app.published.description }}
              </div>
            </div>
          </div></template
        ></MarTableColumn
      >
      <MarTableColumn prop="owner" sortable min-width="140" :label="t('miniApps.scope')" />
      <MarTableColumn min-width="174" :label="t('miniApps.currentVersion')">
        <template #default="{ row }"
          ><MiniAppRelease
            :current="row.versions.current"
            :update="row.app.extensionUpdate && row.versions.latest"
            :disabled="updateDisabled(row.appId)"
            @update="toggleExtension(row.app, true, true)"
        /></template>
      </MarTableColumn>
      <MarTableColumn min-width="170" :label="t('miniApps.enableColumn')">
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
      <MarTableColumn min-width="180" :label="t('miniApps.actions')">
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
            <div class="meta">
              {{ detail.owner
              }}<template
                v-if="
                  detail.app.published?.version && (detail.hasApp || !detail.app.extensionEnabled)
                "
              >
                · {{ t('miniApps.publishedVersion') }} {{ detail.app.published.version }}</template
              >
            </div>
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
      <div
        v-if="detail.hasExtension && (detail.app.extensionEnabled || detail.app.extensionUpdate)"
        class="choice version"
      >
        <div class="summary">
          <strong>{{
            t('miniApps.currentExtension', { version: detail.versions.current })
          }}</strong>
          <div class="meta" v-if="detail.app.extensionUpdate">
            {{ t('miniApps.latestExtension', { version: detail.versions.latest }) }} ·
            {{ detail.notice ?? t('miniApps.keepVersion') }}
          </div>
          <div v-if="extensions?.safe || stateOf(detail.appId) === 'previewing'" class="meta">
            {{ t('miniApps.extensionState.' + stateOf(detail.appId)) }}
          </div>
        </div>
        <MarButton
          v-if="detail.app.extensionUpdate"
          link
          icon="upload"
          :disabled="updateDisabled(detail.appId)"
          @click="toggleExtension(detail.app, true, true)"
          >{{ t('miniApps.updateExtension') }}</MarButton
        >
        <span class="meta" v-else>{{ t('miniApps.upToDate') }}</span>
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
.version .summary {
  flex-basis: 180px;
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
