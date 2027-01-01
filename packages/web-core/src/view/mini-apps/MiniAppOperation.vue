<script setup lang="ts">
import { showMessage } from '../../service/message-feedback-service.js';
import { computed, ref, shallowRef, onBeforeUnmount } from 'vue';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarForm, MarFormItem } from '@myagentroam/mar-ui/form';
import OrganizationPicker from '../common/OrganizationPicker.vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { translate as t } from '../../service/locale-preference-service.js';
import { ApiError } from '../../util/api-error.js';
import { errorMessage } from '../../util/error-presentation.js';
import {
  useMiniAppCatalog,
  type MiniAppSummary
} from '../../service/mini-apps/mini-app-catalog-service.js';
const props = defineProps<{
  kind: 'import' | 'update' | 'copy' | 'publish';
  app?: MiniAppSummary;
  managed: number[];
  writable?: boolean;
}>();
const emit = defineEmits<{ close: [] }>();
const catalog = useMiniAppCatalog();
let active = true;
onBeforeUnmount(() => {
  active = false;
});
const app = props.app;
const name = app?.draft.name || app?.draft.shortName || app?.appId || '';
const replace = props.kind === 'update' && app && app.publishedSnapshotId !== app.draftSnapshotId;
const title = computed(() =>
  t(
    'miniApps.' +
      (props.kind === 'publish' && app?.published
        ? 'publishUpdate'
        : props.kind === 'copy'
          ? 'copyOrganization'
          : props.kind)
  )
);
const selection = ref<number | 'PERSONAL' | undefined>(
  props.kind === 'copy' ? props.managed[0] : 'PERSONAL'
);
const owner = computed(() => (selection.value === 'PERSONAL' ? 0 : selection.value));
const invalidOwner = computed(() => {
  if (props.kind !== 'import' && props.kind !== 'copy') return false;
  const id = retry.value?.owner ?? owner.value;
  return id === undefined || (id !== 0 && !props.managed.includes(id));
});

const file = shallowRef<File>(),
  input = ref<HTMLInputElement>();
const saving = ref(false),
  failure = ref('');
// An uncertain create must reuse the exact bytes, destination and creation id.
const retry = shallowRef<{ file: File; owner: number; id: ReturnType<typeof crypto.randomUUID> }>();
function choose() {
  file.value = input.value?.files?.[0];
  failure.value = '';
  if (input.value) input.value.value = '';
}
async function submit(asNew = false) {
  if (saving.value || !props.writable || invalidOwner.value) return;
  saving.value = true;
  failure.value = '';
  try {
    if (props.kind === 'publish' && app) await catalog.release(app, 'publish');
    else if (props.kind === 'update' && !asNew && !retry.value && app && file.value)
      await catalog.importZip(file.value, app);
    else {
      if (!retry.value) {
        const data = props.kind === 'copy' && app ? await catalog.draftFile(app) : file.value;
        // Copy downloads the source before issuing a separate write to the destination.
        if (!active || !props.writable || invalidOwner.value) return;
        const target = asNew ? (app?.organizationId ?? 0) : owner.value;
        if (!data || target === undefined) return;
        retry.value = { file: data, owner: target, id: crypto.randomUUID() };
      }
      const record = retry.value;
      await catalog.importZip(record.file, undefined, record.owner, record.id);
    }
    if (!active) return;
    emit('close');
    showMessage(
      t(
        props.kind === 'copy' || props.kind === 'import' || asNew
          ? 'common.created'
          : 'common.saved'
      ),
      'success'
    );
  } catch (e) {
    const code = e instanceof ApiError ? e.code : '';
    if (props.kind === 'publish' && code === 'APP_CONFLICT') {
      failure.value = t('miniApps.releaseConflict');
    } else if (
      props.kind !== 'publish' &&
      ['APP_PACKAGE_INVALID', 'APP_PACKAGE_LIMIT', 'REQUEST_FAILED_413'].includes(code)
    ) {
      retry.value = undefined;
      failure.value = t(
        code === 'APP_PACKAGE_LIMIT' || code === 'REQUEST_FAILED_413'
          ? 'miniApps.archiveLimit'
          : 'miniApps.archiveInvalid'
      );
    } else {
      if (['APP_NOT_FOUND', 'APP_REQUEST_INVALID', 'APP_CREATION_CONFLICT'].includes(code))
        retry.value = undefined;
      failure.value = errorMessage(e);
    }
  } finally {
    saving.value = false;
  }
}
</script>
<template>
  <MarDialog
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    :model-value="true"
    :title="title"
    :width="480"
    :doing="saving"
    @update:model-value="emit('close')"
  >
    <MarForm label-position="top" @submit.prevent>
      <p v-if="kind === 'copy'">{{ t('miniApps.copyPrompt', { name }) }}</p>
      <div v-else-if="app" class="target">
        {{ name
        }}<template v-if="app.draft.version">
          ·
          <template v-if="kind === 'publish' && app.published?.version"
            >{{ app.published.version }} → </template
          >{{ app.draft.version }}</template
        >
        ·
        {{ catalog.ownerLabel(app.organizationId) }}
      </div>
      <MarFormItem
        v-if="kind === 'copy' || (kind === 'import' && (managed.length || invalidOwner))"
        :label="t('miniApps.scope')"
      >
        <OrganizationPicker
          v-model="selection"
          :placeholder="t('miniApps.chooseScope')"
          :options="catalog.managedOptions.value"
          :personal-label="kind === 'import' ? t('miniApps.personal') : undefined"
          :disabled="saving || !!retry"
          :aria-label="t('miniApps.scope')"
        />
      </MarFormItem>
      <template v-if="kind === 'publish' && app">
        <p v-if="app.organizationId">{{ t('miniApps.grantHint') }}</p>
        <p v-if="!app.published">{{ t('miniApps.publishHint') }}</p>
        <p v-if="app.activeShares">
          {{ t('miniApps.releaseImpact', { count: app.activeShares }) }}
        </p>
      </template>
      <template v-if="kind === 'import' || kind === 'update'">
        <MarFormItem :label="t('miniApps.zipFile')"
          ><input
            ref="input"
            type="file"
            hidden
            accept=".zip,application/zip"
            @change="choose"
          /><MarButton icon="upload" :disabled="saving || !!retry" @click="input?.click()">{{
            t('miniApps.chooseFile')
          }}</MarButton
          ><span class="filename">{{ file?.name }}</span></MarFormItem
        >
        <template v-if="replace && app"
          ><p>{{ t('miniApps.replacePrompt') }}</p>
          <MarButton icon="download" @click="catalog.download(app, 'draft')">{{
            t('miniApps.export')
          }}</MarButton></template
        >
      </template>
      <div v-if="failure" role="alert">
        {{ failure }}
        <p v-if="retry">{{ t('miniApps.retryHint', { file: retry.file.name }) }}</p>
      </div>
    </MarForm>
    <template #footer
      ><MarButton :disabled="saving" @click="emit('close')">{{ t('miniApps.cancel') }}</MarButton>
      <MarButton
        v-if="replace && !retry"
        :disabled="saving || !writable || !file"
        @click="submit(true)"
        >{{ t('miniApps.saveAsNew') }}</MarButton
      >
      <MarButton
        :type="replace && !retry ? 'danger' : 'primary'"
        :disabled="!writable || invalidOwner || ((kind === 'import' || kind === 'update') && !file)"
        :loading="saving"
        @click="submit()"
        >{{
          retry && failure
            ? t('miniApps.retryImport')
            : replace && !retry
              ? t('miniApps.replace')
              : title
        }}</MarButton
      ></template
    >
  </MarDialog>
</template>
<style scoped>
.target {
  font-weight: 500;
  margin-bottom: 16px;
  overflow-wrap: anywhere;
}
p {
  line-height: 1.6;
  margin: 0 0 12px;
}
.filename {
  margin-inline-start: 8px;
  overflow-wrap: anywhere;
}
a {
  color: var(--mar-color-accent);
}
[role='alert'] {
  margin-top: 12px;
  color: var(--mar-color-danger-text);
  overflow-wrap: anywhere;
}
</style>
