<script setup lang="ts">
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { MarMessageBox } from '../../service/message-box-service.js';
import ManagementReadFailure from '../settings/ManagementReadFailure.vue';
import { isMiniAppUnavailable } from '../../service/mini-apps/mini-app-access.js';
import { submissionError } from '../../service/dialog-submission.js';
import { computed, watch, onBeforeUnmount, onMounted, ref, shallowRef, reactive } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarInputNumber } from '@myagentroam/mar-ui/input-number';
import { MarSwitch } from '@myagentroam/mar-ui/switch';
import { MarSelect, MarOption } from '@myagentroam/mar-ui/select';
import { MarRegionStatus } from '@myagentroam/mar-ui/region-status';
import { MarForm, MarFormItem } from '@myagentroam/mar-ui/form';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { currentLocale, translate as t } from '../../service/locale-preference-service.js';
import { errorMessage } from '../../util/error-presentation.js';
import { showMessage } from '../../service/message-feedback-service.js';
import {
  useMiniAppCatalog,
  type MiniAppSummary
} from '../../service/mini-apps/mini-app-catalog-service.js';
import { miniAppsRoot } from '../../service/mini-apps/mini-app-runtime-client.js';
import {
  localizedMiniAppSetting,
  miniAppOptionLabel,
  type MiniAppManifest
} from '@myagentroam/protocol';
const props = defineProps<{ app: MiniAppSummary; draft: boolean; defaults?: boolean }>();
const emit = defineEmits<{ close: [] }>();
type Setting = NonNullable<MiniAppManifest['settings']>[string];
type Binding = { nodeId: string; conversationId: string };
type ChatChoice = { nodeId: string; id: string; title: string };
const choices = shallowRef<ChatChoice[]>([]),
  binding = ref<Binding | null>(),
  search = ref('');
const searching = ref(false),
  searchFailed = ref(false),
  cursor = ref<string | null>(null);
const selectedTitle = ref('');
const chatKey = (item: ChatChoice) => item.nodeId + '/' + item.id;
const selectedChat = computed(() => {
  const chat = binding.value === undefined ? data.value?.chat : binding.value;
  return chat ? chat.nodeId + '/' + chat.conversationId : '';
});
const missingSelection = computed(
  () => selectedChat.value && !choices.value.some((c) => chatKey(c) === selectedChat.value)
);
let generation = 0;
function findChats(text = '') {
  search.value = text.trim();
  cursor.value = null;
  choices.value = [];
  generation++;
  void loadChats();
}
async function loadChats() {
  const version = generation;
  searching.value = true;
  searchFailed.value = false;
  const query = search.value;
  const params = new URLSearchParams({ scope: query ? 'quick-open' : 'recent', limit: '50' });
  if (query) params.set('query', query);
  if (cursor.value) params.set('cursor', cursor.value);
  try {
    const page = await http.request<{ items: ChatChoice[]; nextCursor: string | null }>(
      '/api/conversations?' + params
    );
    if (version !== generation) return;
    choices.value = [...choices.value, ...page.items];
    cursor.value = page.nextCursor;
    const selected = page.items.find((c) => chatKey(c) === selectedChat.value);
    if (selected) selectedTitle.value = selected.title || selected.id;
  } catch {
    if (version === generation) searchFailed.value = true;
  } finally {
    if (version === generation) searching.value = false;
  }
}
async function restoreTitle(chat: Binding) {
  try {
    const { conversation } = await http.request<{ conversation: ChatChoice }>(
      '/api/conversations/' +
        encodeURIComponent(chat.nodeId) +
        '/' +
        encodeURIComponent(chat.conversationId)
    );
    if (binding.value === undefined && !selectedTitle.value)
      selectedTitle.value = conversation.title || conversation.id;
  } catch {
    // Keep the binding until the user explicitly changes it, even if the chat is unavailable.
  }
}
function link(value: unknown) {
  if (value === '') {
    binding.value = null;
    selectedTitle.value = '';
    return;
  }
  const item = choices.value.find((c) => chatKey(c) === value);
  if (item) {
    selectedTitle.value = item.title || item.id;
    binding.value = { nodeId: item.nodeId, conversationId: item.id };
  }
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
const { http, reconcile, apps, ownerLabel } = useMiniAppCatalog();
const lifetime = new AbortController();
onBeforeUnmount(() => lifetime.abort());
function retire(denial?: unknown) {
  lifetime.abort();
  emit('close');
  if (denial) {
    showMessage(errorMessage(denial), 'error', denial);
    void reconcile();
  }
}
watch(apps, (list) => {
  const app = list.find((item) => item.appId === props.app.appId);
  if (
    !app ||
    ((props.defaults || props.draft) && !app.canManage) ||
    (!props.draft && !props.defaults && !app.published)
  )
    retire();
});
const path = props.defaults
  ? `${miniAppsRoot}/${props.app.appId}/defaults`
  : `${miniAppsRoot}/${props.app.appId}/settings${props.draft ? '?draft=true' : ''}`;
const data = shallowRef<Form>(),
  changes = reactive<Record<string, unknown>>(Object.create(null)),
  loading = ref(false),
  failure = shallowRef<unknown>();
// Select values are strings. Keep reset distinct from both app options and a missing value.
const useDefault = false;
function defaultLabel(field: Extract<Setting, { type: 'select' }>) {
  const labels = new Set(field.options.map((option) => miniAppOptionLabel(field, option)));
  let label = t('miniApps.useDefault');
  while (labels.has(label)) label = `↺ ${label}`;
  return label;
}
const localizedItems = computed(() => {
  const locale = currentLocale();
  return data.value?.items.map((item) => ({
    ...item,
    field: localizedMiniAppSetting(item.field, locale)
  }));
});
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
    const result = await http.request<Form>(path, { signal: lifetime.signal });
    if (lifetime.signal.aborted) return;
    data.value = result;
    failure.value = undefined;
    if (props.defaults) {
      defaultEnabled.value = data.value.defaultEnabled;
      externalSharing.value = data.value.externalSharing;
    } else if (data.value.chat !== undefined) {
      findChats();
      if (data.value.chat) void restoreTitle(data.value.chat);
    }
  } catch (error) {
    if (lifetime.signal.aborted) return;
    if (isMiniAppUnavailable(error)) retire(error);
    else failure.value = error;
  } finally {
    loading.value = false;
  }
}
onMounted(load);
async function save() {
  if (!data.value || loading.value) return;
  loading.value = true;
  try {
    if (props.defaults && data.value.externalSharing && !externalSharing.value) {
      try {
        await MarMessageBox.confirm(t('miniApps.externalRisk'), t('miniApps.stopSharing'), {
          type: 'danger',
          signal: lifetime.signal,
          confirmButtonText: t('miniApps.stopSharing')
        });
      } catch {
        return;
      }
    }
    if (lifetime.signal.aborted) return;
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
    if (lifetime.signal.aborted) return;
    emit('close');
    showMessage(t('miniApps.settingsSaved'), 'success');
    if (props.defaults) void reconcile();
  } catch (e) {
    if (lifetime.signal.aborted) return;
    if (isMiniAppUnavailable(e)) return retire(e);
    showMessage(submissionError(e, errorMessage), 'error', e);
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
    :close-locked="loading && !!data"
    append-to-body
    width="min(480px, calc(100vw - 32px))"
    @update:model-value="!$event && emit('close')"
  >
    <div class="object">
      {{ (draft ? app.draft : (app.published ?? app.draft)).name || app.appId
      }}<template v-if="app.organizationId"> · {{ ownerLabel(app.organizationId) }}</template>
    </div>
    <ManagementReadFailure v-if="failure" :retrying="loading" @retry="load" />
    <MarRegionStatus v-else-if="loading && !data" role="status">{{
      t('miniApps.loading')
    }}</MarRegionStatus>
    <MarRegionStatus v-if="empty" role="status" class="mar-region-status--list">{{
      t('miniApps.noSettings')
    }}</MarRegionStatus>
    <MarForm v-else-if="data" :disabled="loading" label-position="top" @submit.prevent="save">
      <template v-if="defaults">
        <MarFormItem :label="t('miniApps.defaultEnabled')"
          ><MarSwitch v-model="defaultEnabled"
        /></MarFormItem>
        <MarFormItem :label="t('miniApps.externalSharing')"
          ><MarSwitch v-model="externalSharing" /><small
            v-if="data.externalSharing && !externalSharing"
            >{{ t('miniApps.externalRisk') }}</small
          ></MarFormItem
        >
      </template>
      <MarFormItem v-else-if="data.chat !== undefined" :label="t('miniApps.chat')">
        <MarSelect
          filterable
          remote
          maxlength="256"
          :loading="searching && !cursor"
          :loading-more="searching && !!cursor"
          :has-more="!!cursor"
          @load-more="loadChats"
          :aria-label="t('miniApps.chat')"
          :placeholder="t('miniApps.findChat')"
          :retry-label="searchFailed ? t('miniApps.retrySearch') : ''"
          @search="findChats"
          @retry="loadChats"
          :model-value="selectedChat"
          @update:model-value="link"
        >
          <MarOption value="" :label="t('miniApps.unbound')" />
          <MarOption
            v-if="!search && missingSelection"
            :value="selectedChat"
            :label="selectedTitle || t('miniApps.boundChat')"
          />
          <MarOption
            v-for="item in choices"
            :key="chatKey(item)"
            :value="chatKey(item)"
            :label="item.title || item.id"
          /> </MarSelect
        ><small v-if="binding === undefined ? data.chat : binding">{{
          t('miniApps.chatRisk')
        }}</small>
      </MarFormItem>
      <MarFormItem
        v-for="{ key, field, configured, overridden, value } in localizedItems"
        :key="key"
        class="setting"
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
          :model-value="changes[key] === null ? useDefault : String(changes[key] ?? value ?? '')"
          @update:model-value="changes[key] = $event === useDefault ? null : $event"
        >
          <MarOption v-if="overridden" :value="useDefault" :label="defaultLabel(field)" />
          <MarOption
            v-for="option in field.options"
            :key="option"
            :label="miniAppOptionLabel(field, option)"
            :value="option"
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
          v-if="overridden && field.type !== 'select'"
          text
          :disabled="loading || changes[key] === null"
          @click="changes[key] = null"
          >{{ t(changes[key] === null ? 'miniApps.cleared' : 'miniApps.reset') }}</MarButton
        >
      </MarFormItem>
      <div v-for="entry in data.retained" :key="entry.key">
        {{ entry.key }} · {{ entry.type }}
        <MarButton
          text
          :disabled="loading || changes[entry.key] === null"
          @click="changes[entry.key] = null"
          >{{ t('miniApps.reset') }}</MarButton
        >
      </div>
    </MarForm>
    <template #footer
      ><MarButton :disabled="loading && !!data" @click="emit('close')">{{
        t(empty ? 'miniApps.close' : 'miniApps.cancel')
      }}</MarButton
      ><MarButton
        v-if="!empty"
        type="primary"
        :loading="loading && !!data"
        :disabled="!data || (!defaults && !Object.keys(changes).length && binding === undefined)"
        @click="save"
        >{{ t('miniApps.save') }}</MarButton
      ></template
    >
  </MarDialog>
</template>

<style scoped>
.object {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-detail);
  overflow-wrap: anywhere;
  margin-bottom: 12px;
}
.setting:last-child {
  margin-bottom: 0;
}
small {
  display: block;
  flex-basis: 100%;
  margin-top: 6px;
  line-height: 1.5;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-detail);
}
</style>
