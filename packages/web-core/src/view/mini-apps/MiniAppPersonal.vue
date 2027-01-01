<script setup lang="ts">
import ManagementReadFailure from '../settings/ManagementReadFailure.vue';
import { computed, ref, watch } from 'vue';
import { miniAppSurface } from '@myagentroam/protocol';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarRegionStatus } from '@myagentroam/mar-ui/region-status';
import MiniAppRelease from './MiniAppRelease.vue';
import MiniAppSwitches from './MiniAppSwitches.vue';
import { MarSelect, MarOption } from '@myagentroam/mar-ui/select';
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
import { copyMiniAppLink } from '../../service/mini-apps/mini-app-link.js';
import MiniAppIcon from './MiniAppIcon.vue';
defineProps<{ pending: ReadonlySet<string> }>();
const emit = defineEmits<{
  enable: [app: MiniAppSummary, enabled: boolean | null];
  settings: [app: MiniAppSummary];
  share: [app: MiniAppSummary];
}>();
import {
  useExtensionActions,
  versions,
  releaseNotice
} from '../../service/mini-apps/extension-actions.js';
const catalog = useMiniAppCatalog();
const { apps, ownerLabel, refreshPersonal: refresh, loading, error } = catalog;
const { extensions, changing, toggleExtension, stateOf, updateDisabled } = useExtensionActions();
const query = ref('');
const sort = ref('original');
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
  const result = available.value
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
  if (sort.value !== 'original') {
    const key = sort.value.startsWith('owner') ? 'owner' : 'name';
    const direction = sort.value.endsWith('Desc') ? -1 : 1;
    result.sort((a, b) => direction * a[key].localeCompare(b[key]));
  }
  return result;
});
const selectedId = ref<string>();
const detail = computed(() => available.value.find((row) => row.appId === selectedId.value));
watch(detail, (row) => {
  if (!row) selectedId.value = undefined;
});
</script>
<template>
  <div class="personal-list">
    <div class="tools mar-settings-list-toolbar">
      <MarInput
        v-model="query"
        clearable
        :placeholder="t('miniApps.search')"
        :aria-label="t('miniApps.search')"
      />
      <MarSelect v-model="sort" :aria-label="t('miniApps.sortLabel')"
        ><MarOption
          v-for="key in ['original', 'nameAsc', 'nameDesc', 'ownerAsc', 'ownerDesc']"
          :key="key"
          :value="key"
          :label="t('miniApps.sort.' + key)"
      /></MarSelect>
    </div>
    <div class="mar-settings-list-toolbar refresh-actions">
      <MarButton icon="refresh" :disabled="loading" @click="refresh">{{
        t('miniApps.refresh')
      }}</MarButton>
    </div>
    <ManagementReadFailure v-if="error && !selectedId" :retrying="loading" @retry="refresh" />
    <MarRegionStatus v-else-if="!rows.length" role="status">{{
      t(loading ? 'miniApps.loading' : query.trim() ? 'miniApps.noResults' : 'miniApps.noAvailable')
    }}</MarRegionStatus>
    <ul :aria-label="t('miniApps.mine')" :aria-busy="loading">
      <li v-for="row in rows" :key="row.appId" @click="selectedId = row.appId">
        <div class="identity">
          <MiniAppIcon class="app-icon" :app="row.app" />
          <div class="summary">
            <MarButton link class="name" @click.stop="selectedId = row.appId">{{
              row.name
            }}</MarButton>
            <div class="meta release-line">
              <span>{{ row.owner }}</span
              ><span aria-hidden="true">·</span>
              <MiniAppRelease
                :current="row.versions.caption"
                :update="row.app.extensionUpdate && row.versions.latest"
                :disabled="updateDisabled(row.appId)"
                @update="toggleExtension(row.app, true, true)"
              />
            </div>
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
              v-if="row.app.published?.description"
              class="meta description"
              v-tooltip="{ content: row.app.published?.description, overflowOnly: true }"
            >
              {{ row.app.published?.description }}
            </div>
          </div>
        </div>
        <MiniAppSwitches
          :app="row.app"
          :name="row.name"
          :pending="pending.has(row.appId)"
          :changing="changing.has(row.appId)"
          @account="emit('enable', row.app, $event)"
          @extension="toggleExtension(row.app, $event)"
        />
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
      </li>
    </ul>
    <MarDialog
      v-if="detail"
      :model-value="true"
      @update:model-value="selectedId = undefined"
      :width="560"
      :title="t('miniApps.details')"
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
    >
      <ManagementReadFailure
        v-if="error"
        :message="errorMessage(error)"
        :retrying="loading"
        @retry="refresh"
      />
      <div class="choice">
        <div class="identity">
          <MiniAppIcon class="app-icon" :app="detail.app" />
          <div class="summary">
            <strong>{{ detail.name }}</strong>
            <div class="meta">
              {{ detail.owner
              }}<template v-if="detail.app.published?.version">
                · {{ t('miniApps.publishedVersion') }} {{ detail.app.published.version }}</template
              >
            </div>
          </div>
        </div>
        <MarButton link icon="download" @click="catalog.download(detail.app, 'published')">{{
          t('miniApps.export')
        }}</MarButton>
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
        <MarButton
          v-if="detail.app.enabled && detail.app.published?.app"
          icon="copy"
          @click="copyMiniAppLink(detail.app)"
          >{{ t('miniApps.copyLink') }}</MarButton
        >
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
  margin-top: 12px;
  min-width: 0;
}
.release-line {
  display: flex;
  gap: 4px;
  align-items: center;
  flex-wrap: wrap;
}
.tools,
li {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 16px;
}
.refresh-actions {
  display: flex;
  margin-top: 8px;
}
.tools > * {
  flex: 1 1 100px;
  max-width: 280px;
  min-width: 0;
}
ul {
  margin: 0;
  padding: 0;
  list-style: none;
}
li {
  cursor: pointer;
  padding: 12px 0;
  border-bottom: 1px solid var(--mar-border-subtle);
}
li > .identity {
  flex: 1 1 200px;
  min-width: 0;
  max-width: 100%;
}
.mar-row-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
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
  font-size: var(--mar-font-size-meta);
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
@media (max-width: 767px) {
  .tools {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
  li {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: start;
    gap: 6px 12px;
  }
  li > .identity {
    align-items: flex-start;
  }
  .mar-row-actions {
    grid-column: 1/-1;
    margin-inline-start: 42px;
  }
  li > .controls {
    margin-top: 4px;
  }
}
</style>
