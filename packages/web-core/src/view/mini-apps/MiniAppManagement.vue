<script setup lang="ts">
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { computed, onMounted, ref, shallowRef } from 'vue';
import { MarDropdown, MarDropdownItem, MarDropdownMenu } from '@myagentroam/mar-ui/dropdown';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarSelect, MarOption } from '@myagentroam/mar-ui/select';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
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
const { apps, busy, error, loading } = catalog;
function download(app: MiniAppSummary) {
  const link = document.createElement('a');
  link.href = catalog.source(app);
  link.download = '';
  link.click();
}
const query = ref(''),
  input = ref<HTMLInputElement>(),
  target = shallowRef<MiniAppSummary>();
const scope = ref('all'),
  status = ref('all'),
  managed = ref<number[]>([]),
  enterprise = ref(false),
  owner = ref(0);
const distribution = shallowRef<MiniAppSummary>();
async function publish(app: MiniAppSummary, audience?: 'members' | 'managers') {
  if (app.organizationId && !audience) {
    distribution.value = app;
    return;
  }
  distribution.value = undefined;
  await perform(catalog.release(app, 'publish', audience));
}
const list = computed(() =>
  apps.value.filter(
    (a) =>
      (scope.value === 'all' || (scope.value === 'personal') === !a.organizationId) &&
      (status.value === 'all' || (status.value === 'published') === !!a.published) &&
      `${a.draft.name ?? ''} ${a.draft.shortName ?? ''} ${a.appId}`
        .toLowerCase()
        .includes(query.value.trim().toLowerCase())
  )
);
onMounted(() => {
  void catalog.refresh();
  void perform(
    catalog.organizations().then((result) => {
      managed.value = result.managed;
      enterprise.value = result.member !== null;
    })
  );
});
const retryImport = shallowRef<{
  file: File;
  owner: number;
  id: ReturnType<typeof crypto.randomUUID>;
}>();
async function submitImport(attempt: NonNullable<typeof retryImport.value>) {
  retryImport.value = undefined;
  try {
    await catalog.importZip(attempt.file, undefined, attempt.owner, attempt.id);
  } catch (e) {
    retryImport.value = attempt;
    showMessage(errorMessage(e), 'error', e);
  }
}
function choose(app?: MiniAppSummary) {
  target.value = app;
  input.value?.click();
}
async function perform(action: Promise<unknown>) {
  try {
    await action;
  } catch (e) {
    showMessage(errorMessage(e), 'error', e);
  }
}
const replacement = shallowRef<{ app: MiniAppSummary; file: File }>();
const copying = shallowRef<MiniAppSummary>();
const destination = ref(0);
async function copyDraft() {
  const app = copying.value,
    organizationId = destination.value;
  if (!app || !organizationId) return;
  copying.value = undefined;
  await perform(
    (async () => {
      const file = await catalog.draftFile(app);
      await submitImport({ file, owner: organizationId, id: crypto.randomUUID() });
    })()
  );
}
async function upload() {
  const file = input.value?.files?.[0];
  if (!file) return;
  input.value!.value = '';
  const app = target.value;
  target.value = undefined;
  if (!app) return submitImport({ file, owner: owner.value, id: crypto.randomUUID() });
  if (app.draftSnapshotId !== app.publishedSnapshotId) {
    replacement.value = { file, app };
    return;
  }
  await perform(catalog.importZip(file, app));
}
async function replaceDraft(asNew: boolean) {
  if (!replacement.value) return;
  const { app, file } = replacement.value;
  replacement.value = undefined;
  if (asNew) return submitImport({ file, owner: app.organizationId ?? 0, id: crypto.randomUUID() });
  await perform(catalog.importZip(file, app));
}
async function remove(app: MiniAppSummary) {
  try {
    await MarMessageBox.confirm(
      t(app.organizationId ? 'miniApps.deleteOrganizationPrompt' : 'miniApps.deletePrompt', {
        name: app.draft.name ?? app.appId
      }),
      t('miniApps.delete'),
      { type: 'danger', confirmButtonText: t('miniApps.delete') }
    );
  } catch {
    return;
  }
  await perform(catalog.remove(app));
}
async function preview(app: MiniAppSummary, surface: 'standalone' | 'widget' = 'standalone') {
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
</script>
<template>
  <section class="mar-management-page mini-app-management" data-testid="mini-app-management">
    <header>
      <MarSelect class="filter" v-if="enterprise" v-model="scope" :aria-label="t('miniApps.scope')"
        ><MarOption
          v-for="key in ['all', 'personal', 'organization']"
          :key="key"
          :value="key"
          :label="t('miniApps.' + key)"
      /></MarSelect>
      <MarSelect class="filter" v-model="status" :aria-label="t('miniApps.status')"
        ><MarOption
          v-for="key in ['all', 'published', 'unpublished']"
          :key="key"
          :value="key"
          :label="t('miniApps.' + key)"
      /></MarSelect>
      <MarInput
        class="search"
        prefix-icon="search"
        v-model="query"
        clearable
        :placeholder="t('miniApps.search')"
        :aria-label="t('miniApps.search')"
      /><MarButton
        class="mar-icon-action"
        icon="refresh"
        :aria-label="t('miniApps.refresh')"
        :loading="loading"
        @click="catalog.refresh"
      />
      <div class="import-tools">
        <label v-if="managed.length"
          >{{ t('miniApps.importOwner')
          }}<MarSelect v-model="owner"
            ><MarOption :value="0" :label="t('miniApps.personal')" /><MarOption
              v-for="id in managed"
              :key="id"
              :value="id"
              :label="t('miniApps.organization') + ' #' + id" /></MarSelect></label
        ><MarButton icon="upload" :disabled="!props.writable || busy" @click="choose()">{{
          t('miniApps.import')
        }}</MarButton>
      </div>
      <input ref="input" hidden type="file" accept=".zip,application/zip" @change="upload" />
    </header>
    <p v-if="retryImport" role="alert">
      {{ t('miniApps.retryHint', { file: retryImport.file.name }) }}
      <MarButton :disabled="busy || !writable" @click="submitImport(retryImport)">{{
        t('miniApps.retryImport')
      }}</MarButton>
    </p>
    <p v-if="error" role="alert">{{ errorMessage(error) }}</p>
    <p v-else-if="!list.length" role="status">
      {{ t(loading ? 'miniApps.loading' : query ? 'miniApps.noResults' : 'miniApps.empty') }}
    </p>
    <article v-for="app in list" :key="app.appId">
      <MiniAppIcon
        class="draft-icon"
        :app="app"
        :label="app.draft.name ?? app.draft.shortName ?? app.appId"
        :snapshot="app.draftSnapshotId"
      />
      <div class="details">
        <div class="identity">
          <strong>{{ app.draft.name ?? app.draft.shortName ?? app.appId }}</strong>
          <span v-if="app.organizationId"
            >{{ t('miniApps.organization') }} #{{ app.organizationId }}</span
          >
          <span>{{
            t(
              !app.published
                ? 'miniApps.unpublished'
                : app.publishedSnapshotId === app.draftSnapshotId
                  ? 'miniApps.published'
                  : 'miniApps.changed'
            )
          }}</span>
        </div>
        <p v-if="app.activeShares">
          {{ t('miniApps.releaseImpact', { count: app.activeShares }) }}
        </p>
        <p v-if="app.draft.description">{{ app.draft.description }}</p>
      </div>
      <div class="mar-row-actions mini-app-actions">
        <MarButton
          class="mar-text-action"
          icon="settings"
          @click="settings = { app, draft: false }"
          >{{ t('miniApps.settings') }}</MarButton
        >
        <MarButton
          v-if="app.canManage"
          class="mar-text-action"
          icon="play"
          :disabled="!app.enabled"
          @click="preview(app)"
          >{{ t('miniApps.preview') }}</MarButton
        >
        <MarButton
          v-if="app.canShare && (!app.organizationId || app.published)"
          class="mar-text-action"
          icon="share"
          :disabled="!writable || busy"
          @click="sharing = app"
          >{{ t('miniApps.share') }}</MarButton
        >
        <MarButton
          v-if="
            app.canManage && (app.organizationId || app.publishedSnapshotId !== app.draftSnapshotId)
          "
          class="mar-text-action"
          icon="send"
          :disabled="!writable || busy"
          @click="publish(app)"
          >{{ t('miniApps.publish') }}</MarButton
        >
        <MarButton
          v-if="!app.enabled"
          class="mar-text-action"
          :disabled="busy"
          @click="perform(catalog.prefer(app, { enabled: true }))"
          >{{ t('miniApps.enable') }}</MarButton
        >
        <MarDropdown trigger="click"
          ><MarButton
            class="mar-icon-action"
            icon="more"
            :aria-label="
              t('miniApps.more', { name: app.draft.name ?? app.draft.shortName ?? app.appId })
            "
          />
          <template #dropdown
            ><MarDropdownMenu>
              <MarDropdownItem
                v-if="app.published && app.publishedSnapshotId !== app.draftSnapshotId"
                @click="settings = { app, draft: true }"
                >{{ t('miniApps.draftSettings') }}</MarDropdownItem
              >
              <MarDropdownItem
                v-if="app.organizationId && app.canManage"
                @click="settings = { app, draft: false, defaults: true }"
                >{{ t('miniApps.defaults') }}</MarDropdownItem
              >
              <template v-if="app.canManage">
                <MarDropdownItem
                  v-if="app.draft.widget"
                  icon="play"
                  :disabled="!app.enabled"
                  @click="preview(app, 'widget')"
                  >{{ t('miniApps.previewWidget') }}</MarDropdownItem
                >
                <MarDropdownItem icon="download" @click="download(app)">{{
                  t('miniApps.export')
                }}</MarDropdownItem>
                <MarDropdownItem
                  v-if="managed.length && !app.organizationId"
                  :disabled="!writable || busy"
                  @click="
                    destination = managed[0]!;
                    copying = app;
                  "
                  >{{ t('miniApps.copyOrganization') }}</MarDropdownItem
                >
                <MarDropdownItem icon="upload" :disabled="!writable || busy" @click="choose(app)">{{
                  t('miniApps.update')
                }}</MarDropdownItem>
                <MarDropdownItem
                  v-if="app.published && app.publishedSnapshotId !== app.draftSnapshotId"
                  :disabled="!writable || busy"
                  @click="perform(catalog.release(app, 'discard-draft'))"
                  >{{ t('miniApps.discard') }}</MarDropdownItem
                >
              </template>
              <MarDropdownItem
                v-if="app.organizationId && app.personalEnabled !== null"
                :disabled="busy"
                @click="perform(catalog.prefer(app, { enabled: null }))"
                >{{ t('miniApps.restoreEnabled') }}</MarDropdownItem
              >
              <MarDropdownItem
                v-if="app.enabled"
                :disabled="busy"
                @click="perform(catalog.prefer(app, { enabled: false }))"
                >{{ t('miniApps.disable') }}</MarDropdownItem
              >
              <MarDropdownItem
                v-if="app.canManage"
                divided
                danger
                icon="delete"
                :disabled="!writable || busy"
                @click="remove(app)"
                >{{ t('miniApps.delete') }}</MarDropdownItem
              >
            </MarDropdownMenu></template
          ></MarDropdown
        >
      </div>
    </article>
    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="copying"
      :model-value="true"
      :title="t('miniApps.copyOrganization')"
      @update:model-value="copying = undefined"
    >
      <p>{{ t('miniApps.copyPrompt', { name: copying.draft.name ?? copying.appId }) }}</p>
      <MarSelect v-model="destination" :aria-label="t('miniApps.importOwner')"
        ><MarOption
          v-for="id in managed"
          :key="id"
          :value="id"
          :label="t('miniApps.organization') + ' #' + id"
      /></MarSelect>
      <template #footer
        ><MarButton @click="copying = undefined">{{ t('miniApps.cancel') }}</MarButton
        ><MarButton type="primary" :disabled="busy || !writable" @click="copyDraft">{{
          t('miniApps.copyOrganization')
        }}</MarButton></template
      >
    </MarDialog>
    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="replacement"
      :model-value="true"
      :title="t('miniApps.update')"
      @update:model-value="replacement = undefined"
    >
      <p>
        {{
          t('miniApps.replacePrompt', { name: replacement.app.draft.name ?? replacement.app.appId })
        }}
      </p>
      <a :href="catalog.source(replacement.app)" download>{{ t('miniApps.export') }}</a>
      <template #footer
        ><MarButton @click="replacement = undefined">{{ t('miniApps.cancel') }}</MarButton
        ><MarButton :disabled="busy || !writable" @click="replaceDraft(true)">{{
          t('miniApps.saveAsNew')
        }}</MarButton
        ><MarButton type="danger" :disabled="busy || !writable" @click="replaceDraft(false)">{{
          t('miniApps.replace')
        }}</MarButton></template
      >
    </MarDialog>
    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="distribution"
      :model-value="true"
      :title="t('miniApps.audience')"
      @update:model-value="distribution = undefined"
    >
      <p>
        {{ distribution.draft.name }} · {{ t('miniApps.organization') }} #{{
          distribution.organizationId
        }}
      </p>
      <MarButton @click="publish(distribution, 'managers')">{{ t('miniApps.managers') }}</MarButton>
      <MarButton type="primary" @click="publish(distribution, 'members')">{{
        t('miniApps.members')
      }}</MarButton>
    </MarDialog>
    <MiniAppShares v-if="sharing" :app="sharing" @close="sharing = undefined" />
    <MiniAppSettings v-if="settings" v-bind="settings" @close="settings = undefined" />
  </section>
</template>
<style scoped>
.mini-app-management .draft-icon {
  width: 32px;
  height: 32px;
  background: var(--mar-fill-muted);
  border-radius: 8px;
  flex: none;
}
.mini-app-management {
  gap: 0;
  width: 100%;
  box-sizing: border-box;
}
header,
.mini-app-actions,
article,
.identity,
.import-tools {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
header .filter {
  flex: 0 1 9rem;
  width: 9rem;
  max-width: 100%;
}
header .search {
  flex: 1 1 12rem;
  min-width: 0;
  max-width: 20rem;
}
header label {
  display: flex;
  align-items: center;
  gap: 8px;
  white-space: nowrap;
  min-width: 0;
}
header label > * {
  width: 10rem;
  min-width: 0;
}
header {
  justify-content: flex-start;
  align-items: center;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--mar-workbench-divider);
}
article strong {
  font-size: var(--mar-font-size-body);
  font-weight: 500;
}
article p {
  margin: 6px 0 0;
  line-height: 1.5;
}
a {
  color: var(--mar-color-accent);
  text-underline-offset: 3px;
  font-size: var(--mar-font-size-control);
}
article {
  padding: 16px 0;
  border-bottom: 1px solid var(--mar-workbench-divider);
  overflow-wrap: anywhere;
}
.identity span,
article p {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-detail);
}
.import-tools {
  margin-inline-start: auto;
}
.details {
  flex: 1 1 12rem;
  min-width: 0;
}
article {
  gap: 12px;
  padding-block: 12px;
}
.mini-app-management .mini-app-actions {
  min-width: 0;
  margin-inline-start: auto;
  justify-content: flex-end;
  white-space: normal;
}
</style>
