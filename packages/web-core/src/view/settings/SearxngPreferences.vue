<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref } from 'vue';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarForm, MarFormItem } from '@myagentroam/mar-ui/form';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarSelect, MarOption } from '@myagentroam/mar-ui/select';
import { MarAlert } from '@myagentroam/mar-ui/alert';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { currentLocale, translate } from '../../service/locale-preference-service.js';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';

const props = defineProps<{
  initial: string;
  writable: boolean;
  pending: boolean;
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
}>();
const emit = defineEmits<{ cancel: []; save: [value: string] }>();
interface Options {
  engines: string[];
  languages: string[];
}
const options = ref<Options>();
const loading = ref(false);
const controller = new AbortController();
onScopeDispose(() => controller.abort());
function draft(json: string) {
  const value = (JSON.parse(json) ?? {}) as {
    engines?: string[];
    language?: string;
    safesearch?: number;
  };
  return {
    engines: value.engines ?? [],
    language: value.language ?? 'default',
    safesearch: value.safesearch ?? -1
  };
}
const form = ref(draft(props.initial));
const offlineReset = ref(false);
const invalidStored = props.initial === 'null';
const hasSavedPreferences = Boolean(
  invalidStored ||
  form.value.engines.length ||
  form.value.language !== 'default' ||
  form.value.safesearch !== -1
);
function reset() {
  form.value = draft('{}');
  offlineReset.value = !options.value;
}
const unavailable = computed(() => {
  const catalog = options.value;
  return (
    catalog !== undefined &&
    (form.value.engines.some((item) => !catalog.engines.includes(item)) ||
      (form.value.language !== 'default' && !catalog.languages.includes(form.value.language)))
  );
});
async function load() {
  if (loading.value) return;
  loading.value = true;
  try {
    options.value = await props.request<Options>('/api/system-settings/searxng/options', {
      signal: controller.signal
    });
  } catch {
    options.value = undefined;
  } finally {
    loading.value = false;
  }
}
function save() {
  if (
    !props.writable ||
    props.pending ||
    (!options.value && !offlineReset.value) ||
    unavailable.value
  )
    return;
  const { engines, language, safesearch } = form.value;
  emit(
    'save',
    JSON.stringify({
      engines: engines.length ? engines : undefined,
      language: language === 'default' ? undefined : language,
      safesearch: safesearch === -1 ? undefined : safesearch
    })
  );
}
const languageNames = computed(
  () => new Intl.DisplayNames([currentLocale()], { type: 'language' })
);
function languageLabel(value: string) {
  if (value === 'auto') return translate('generated.systemConfigurationPage.searchAuto');
  if (value === 'all') return translate('generated.systemConfigurationPage.searchAll');
  const label = languageNames.value.of(value);
  return label && label !== value ? `${label} (${value})` : value;
}
onMounted(load);
</script>
<template>
  <MarDialog
    :model-value="true"
    @update:model-value="!$event && emit('cancel')"
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    :title="translate('generated.systemConfigurationPage.searchTitle')"
    width="min(560px, calc(100vw - 32px))"
    :doing="pending"
    append-to-body
  >
    <span v-if="loading" role="progressbar" :aria-label="translate('common.loading')"
      ><MarBusyIndicator class="mar-read-loading-indicator"
    /></span>
    <MarAlert
      v-else-if="offlineReset"
      type="info"
      :closable="false"
      :title="translate('generated.systemConfigurationPage.searchResetNotice')"
    />
    <MarAlert
      v-else-if="!options"
      type="error"
      :closable="false"
      :title="translate('generated.systemConfigurationPage.searchUnavailable')"
    />
    <MarForm
      v-else
      :model="form"
      :disabled="pending || !writable"
      label-position="top"
      @submit.prevent="save"
    >
      <MarAlert
        :title="translate('generated.systemConfigurationPage.searchScope')"
        type="info"
        :closable="false"
      />
      <MarAlert
        v-if="invalidStored"
        type="warning"
        :closable="false"
        :title="translate('generated.systemConfigurationPage.searchInvalidStored')"
      />
      <MarFormItem
        :label="translate('generated.systemConfigurationPage.searchEngines')"
        prop="engines"
      >
        <MarSelect
          v-model="form.engines"
          multiple
          filterable
          clearable
          :multiple-limit="100"
          :placeholder="translate('generated.systemConfigurationPage.searchDefault')"
          ><MarOption v-for="name in options.engines" :key="name" :value="name" :label="name"
        /></MarSelect>
      </MarFormItem>
      <MarFormItem
        :label="translate('generated.systemConfigurationPage.searchLanguage')"
        prop="language"
      >
        <MarSelect v-model="form.language" filterable
          ><MarOption
            value="default"
            :label="translate('generated.systemConfigurationPage.searchDefault')" /><MarOption
            v-for="lang in options.languages"
            :key="lang"
            :value="lang"
            :label="languageLabel(lang)"
        /></MarSelect>
      </MarFormItem>
      <MarFormItem
        :label="translate('generated.systemConfigurationPage.searchSafety')"
        prop="safesearch"
      >
        <MarSelect v-model="form.safesearch"
          ><MarOption
            :value="-1"
            :label="translate('generated.systemConfigurationPage.searchDefault')" /><MarOption
            :value="0"
            :label="translate('generated.systemConfigurationPage.searchOff')" /><MarOption
            :value="1"
            :label="translate('generated.systemConfigurationPage.searchModerate')" /><MarOption
            :value="2"
            :label="translate('generated.systemConfigurationPage.searchStrict')"
        /></MarSelect>
      </MarFormItem>
      <MarAlert
        v-if="unavailable"
        type="warning"
        :closable="false"
        :title="translate('generated.systemConfigurationPage.searchStale')"
      />
    </MarForm>
    <template #footer>
      <MarButton
        v-if="options || (!loading && hasSavedPreferences && !offlineReset)"
        :disabled="pending || !writable"
        @click="reset"
        >{{ translate('generated.systemConfigurationPage.searchReset') }}</MarButton
      >
      <MarButton :disabled="pending" @click="emit('cancel')">{{
        translate('common.cancel')
      }}</MarButton>
      <MarButton
        v-if="options || offlineReset"
        type="primary"
        :disabled="pending || !writable || unavailable"
        :loading="pending"
        @click="save"
        >{{ translate('generated.systemConfigurationPage.save') }}</MarButton
      >
      <MarButton v-else-if="!loading" type="primary" @click="load">{{
        translate('generated.systemConfigurationPage.searchRetry')
      }}</MarButton>
    </template>
  </MarDialog>
</template>
