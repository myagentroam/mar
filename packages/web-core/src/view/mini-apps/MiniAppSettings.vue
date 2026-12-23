<script setup lang="ts">
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { computed, onMounted, ref, shallowRef, reactive } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarInputNumber } from '@myagentroam/mar-ui/input-number';
import { MarSwitch } from '@myagentroam/mar-ui/switch';
import { MarSelect, MarOption } from '@myagentroam/mar-ui/select';
import { MarRegionStatus } from '@myagentroam/mar-ui/region-status';
import { MarForm, MarFormItem } from '@myagentroam/mar-ui/form';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { translate as t } from '../../service/locale-preference-service.js';
import { errorMessage } from '../../util/error-presentation.js';
import { showMessage } from '../../service/message-feedback-service.js';
import {
  useMiniAppCatalog,
  type MiniAppSummary
} from '../../service/mini-apps/mini-app-catalog-service.js';
import { miniAppsRoot } from '../../service/mini-apps/mini-app-runtime-client.js';
import type { MiniAppManifest } from '@myagentroam/protocol';
const props = defineProps<{ app: MiniAppSummary; draft: boolean; defaults?: boolean }>();
const emit = defineEmits<{ close: [] }>();
type Setting = NonNullable<MiniAppManifest['settings']>[string];
type Binding = { nodeId: string; conversationId: string };
const choices = shallowRef<{ nodeId: string; id: string; title: string }[]>([]),
  binding = ref<Binding | null>(),
  search = ref('');
let generation = 0;
async function findChats() {
  const version = ++generation;
  const query = search.value.trim();
  const params = new URLSearchParams({ scope: query ? 'quick-open' : 'recent', limit: '50' });
  if (query) params.set('query', query);
  try {
    const page = await http.request<{ items: typeof choices.value }>(
      '/api/conversations?' + params
    );
    if (version === generation) choices.value = page.items;
  } catch (error) {
    if (version === generation) showMessage(errorMessage(error), 'error', error);
  }
}
function link(value: unknown) {
  if (value === '') {
    binding.value = null;
    return;
  }
  const item = choices.value.find((c) => c.nodeId + '/' + c.id === value);
  if (item) binding.value = { nodeId: item.nodeId, conversationId: item.id };
}
interface Form {
  defaultEnabled: boolean;
  externalSharing: boolean;
  chat?: Binding | null;
  revision: number;
  snapshotId: string;
  items: {
    key: string;
    field: Setting;
    configured: boolean;
    overridden: boolean;
    value?: string | number | boolean;
  }[];
  retained: { key: string; type: string }[];
}
const defaultEnabled = ref(true),
  externalSharing = ref(false);
const { http, refresh } = useMiniAppCatalog();
const path = props.defaults
  ? `${miniAppsRoot}/${props.app.appId}/defaults`
  : `${miniAppsRoot}/${props.app.appId}/settings${props.draft ? '?draft=true' : ''}`;
const data = shallowRef<Form>(),
  changes = reactive<Record<string, unknown>>({}),
  loading = ref(false),
  failure = shallowRef<unknown>();
const empty = computed(
  () =>
    !props.defaults &&
    data.value &&
    data.value.chat === undefined &&
    !data.value.items.length &&
    !data.value.retained.length
);
async function load() {
  loading.value = true;
  try {
    data.value = await http.request<Form>(path);
    failure.value = undefined;
    if (props.defaults) {
      defaultEnabled.value = data.value.defaultEnabled;
      externalSharing.value = data.value.externalSharing;
    } else if (data.value.chat !== undefined) void findChats();
  } catch (error) {
    failure.value = error;
  } finally {
    loading.value = false;
  }
}
onMounted(load);
async function save() {
  if (!data.value || loading.value) return;
  loading.value = true;
  try {
    const { revision, snapshotId } = data.value;
    await http.request(path, {
      method: 'PATCH',
      body: JSON.stringify({
        revision,
        snapshotId,
        changes,
        ...(props.defaults
          ? { defaultEnabled: defaultEnabled.value, externalSharing: externalSharing.value }
          : { chat: binding.value })
      })
    });
    if (props.defaults) await refresh();
    emit('close');
  } catch (e) {
    showMessage(errorMessage(e), 'error', e);
  } finally {
    loading.value = false;
  }
}
</script>
<template>
  <MarDialog
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    :model-value="true"
    :title="
      t(defaults ? 'miniApps.defaults' : draft ? 'miniApps.draftSettings' : 'miniApps.settings')
    "
    append-to-body
    width="min(480px, calc(100vw - 32px))"
    @update:model-value="!$event && emit('close')"
  >
    <p v-if="failure" role="alert">
      {{ errorMessage(failure) }}
      <MarButton text @click="load">{{ t('miniApps.refresh') }}</MarButton>
    </p>
    <MarRegionStatus v-if="empty" role="status" class="mar-region-status--list">{{
      t('miniApps.noSettings')
    }}</MarRegionStatus>
    <MarForm v-else-if="data" label-position="top" @submit.prevent="save">
      <template v-if="defaults">
        <MarFormItem :label="t('miniApps.defaultEnabled')"
          ><MarSwitch v-model="defaultEnabled"
        /></MarFormItem>
        <MarFormItem :label="t('miniApps.externalSharing')"
          ><MarSwitch v-model="externalSharing" /><small>{{
            t('miniApps.externalRisk')
          }}</small></MarFormItem
        >
      </template>
      <MarFormItem v-else-if="data.chat !== undefined" :label="t('miniApps.chat')">
        <MarInput
          v-model="search"
          :placeholder="t('miniApps.findChat')"
          @change="findChats"
          @keydown.enter.prevent="findChats"
        />
        <MarSelect
          :model-value="
            (binding === undefined ? data.chat : binding)
              ? (binding ?? data.chat)?.nodeId + '/' + (binding ?? data.chat)?.conversationId
              : ''
          "
          @update:model-value="link"
        >
          <MarOption value="" :label="t('miniApps.unbound')" />
          <MarOption
            v-for="item in choices"
            :key="item.nodeId + '/' + item.id"
            :value="item.nodeId + '/' + item.id"
            :label="item.title || item.id"
          /> </MarSelect
        ><small>{{ t('miniApps.chatRisk') }}</small>
      </MarFormItem>
      <MarFormItem
        v-for="{ key, field, configured, overridden, value } in data.items"
        :key="key"
        :label="field.label ?? key"
      >
        <MarSwitch
          v-if="field.type === 'boolean'"
          :model-value="Boolean(changes[key] ?? value)"
          @update:model-value="changes[key] = $event"
        />
        <MarInputNumber
          v-else-if="field.type === 'number'"
          :model-value="Number(changes[key] ?? value ?? 0)"
          @update:model-value="changes[key] = $event"
        />
        <MarSelect
          v-else-if="field.type === 'select'"
          :model-value="String(changes[key] ?? value ?? '')"
          @update:model-value="changes[key] = $event"
          ><MarOption v-for="option in field.options" :key="option" :label="option" :value="option"
        /></MarSelect>
        <MarInput
          v-else
          :type="field.type === 'secret' ? 'password' : 'text'"
          :model-value="String(changes[key] ?? value ?? '')"
          autocomplete="off"
          @update:model-value="changes[key] = $event"
        />
        <small v-if="field.type === 'secret'">{{
          t(configured ? 'miniApps.configured' : 'miniApps.unset')
        }}</small>
        <small v-if="field.description">{{ field.description }}</small>
        <MarButton
          v-if="overridden"
          text
          :disabled="changes[key] === null"
          @click="changes[key] = null"
          >{{ t(changes[key] === null ? 'miniApps.cleared' : 'miniApps.reset') }}</MarButton
        >
      </MarFormItem>
      <div v-for="entry in data.retained" :key="entry.key">
        {{ entry.key }} · {{ entry.type }}
        <MarButton
          text
          :disabled="changes[entry.key] === null"
          @click="changes[entry.key] = null"
          >{{ t('miniApps.reset') }}</MarButton
        >
      </div>
    </MarForm>
    <template #footer
      ><MarButton @click="emit('close')">{{
        t(empty ? 'miniApps.close' : 'miniApps.cancel')
      }}</MarButton
      ><MarButton
        v-if="!empty"
        type="primary"
        :loading="loading"
        :disabled="!data || (!defaults && !Object.keys(changes).length && binding === undefined)"
        @click="save"
        >{{ t('miniApps.save') }}</MarButton
      ></template
    >
  </MarDialog>
</template>
