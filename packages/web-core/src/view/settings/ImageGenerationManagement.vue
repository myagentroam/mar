<script setup lang="ts">
import '../../styles/management-detail.css';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarDescriptions, MarDescriptionsItem } from '@myagentroam/mar-ui/descriptions';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarSelect, MarOption } from '@myagentroam/mar-ui/select';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarSwitch } from '@myagentroam/mar-ui/switch';
import { createUuid } from '../../util/uuid.js';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { showMessage } from '../../service/message-feedback-service.js';

import { MarIcon, marIcon } from '@myagentroam/mar-ui/icons';
import { onBeforeUnmount, onMounted, reactive, ref, computed, watch } from 'vue';
import { MarMessageBox } from '../../service/message-box-service.js';
import { modelSocks5UrlSchema } from '@myagentroam/protocol';
import type { CodexCredentialSummary, ImageGenerationModel } from '@myagentroam/protocol';
import { createCodexCredentialManagementService } from '../../service/codex-credential-management-service';
import { translate } from '../../service/locale-preference-service';
import { socks5InputProps } from '../../util/socks5-input';
import { createManagementOrderState } from '../../service/management-order-state';
import { errorMessage } from '../../util/workbench-presentation';

const props = defineProps<{
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
  writable: boolean;
}>();
const service = createCodexCredentialManagementService(props.request);
const models = ref<ImageGenerationModel[]>([]);
const credentials = ref<readonly CodexCredentialSummary[]>([]);
const codexCredentials = computed(() =>
  credentials.value.filter((credential) => credential.type === 'CODEX_OAUTH')
);
const busy = ref(false);
const ready = ref(false);
const tableLoading = ref(false);
const dialog = ref(false);
const loadingConnectionId = ref<string>();
let connectionRequest: AbortController | undefined;
const validating = ref(false);
const submitting = computed(() => validating.value || busy.value);
const detailOpen = ref(false);
const selectedDetail = ref<ImageGenerationModel>();
const providerLabelKeys = {
  OPENAI: 'marAgentModels.imageGenerationProviderOpenAi'
} as const;
function providerLabel(provider: ImageGenerationModel['provider']) {
  return translate(providerLabelKeys[provider]);
}
function credentialName(credentialId: string) {
  return (
    credentials.value.find((credential) => credential.id === credentialId)?.name ?? credentialId
  );
}
function openDetails(model: ImageGenerationModel): void {
  if (sorting.value || loadingConnectionId.value !== undefined) return;
  selectedDetail.value = model;
  detailOpen.value = true;
}
const {
  sorting,
  draggedId,
  startSorting,
  cancelSorting,
  finishSorting,
  dragStart,
  dragOver,
  moveBy
} = createManagementOrderState(models, () => props.writable && !busy.value && ready.value);
const form = ref<FormInstance>();
const draft = reactive({
  id: '',
  name: '',
  enabled: true,
  provider: 'OPENAI' as ImageGenerationModel['provider'],
  authType: 'CODEX_OAUTH' as 'CODEX_OAUTH' | 'API_KEY',
  credentialId: '',
  modelId: '',
  apiKey: '',
  hasApiKey: false,
  socks5Url: ''
});
// Keep the baseline only for this edit so unrelated changes never resend an old proxy.
let savedProxy = '';
const usesCodex = computed(() => draft.provider === 'OPENAI' && draft.authType === 'CODEX_OAUTH');
const usesOpenAiKey = computed(() => draft.provider === 'OPENAI' && draft.authType === 'API_KEY');
function clearCredentialInputs() {
  draft.apiKey = '';
  draft.socks5Url = '';
}
function discardEdit() {
  connectionRequest?.abort();
  clearCredentialInputs();
  savedProxy = '';
}
watch(
  dialog,
  (open) => {
    if (!open) discardEdit();
  },
  { flush: 'sync' }
);
watch(
  () => props.writable,
  (writable) => {
    if (writable) return;
    if (dialog.value) dialog.value = false;
    else discardEdit();
  },
  { flush: 'sync' }
);
const lifetime = new AbortController();
onBeforeUnmount(() => {
  lifetime.abort();
  discardEdit();
});
const rules = computed<FormRules>(() => ({
  name: [
    {
      required: true,
      whitespace: true,
      max: 128,
      message: translate('marAgentModels.nameRequired')
    }
  ],
  modelId: [
    {
      required: true,
      whitespace: true,
      max: 256,
      message: translate('marAgentModels.imageGenerationModelRequired')
    }
  ],
  credentialId: [
    {
      validator: (_rule, value, callback) =>
        !usesCodex.value || value
          ? callback()
          : callback(new Error(translate('marAgentModels.credentialRequired')))
    }
  ],
  apiKey: [
    {
      validator: (_rule, value, callback) =>
        usesCodex.value ||
        ((String(value).trim() || draft.hasApiKey) && String(value).length <= 16384)
          ? callback()
          : callback(new Error(translate('marAgentModels.keyRequired')))
    }
  ],
  socks5Url: [
    {
      // Clear the error while editing so a blur cannot move the Save button during a click.
      trigger: 'change',
      validator: (_rule, value: string, callback) =>
        !usesOpenAiKey.value || !value.trim() || modelSocks5UrlSchema.safeParse(value).success
          ? callback()
          : callback(new Error(translate('marAgentModels.codexProxyInvalid')))
    }
  ]
}));
async function load() {
  if (busy.value || sorting.value) return;
  tableLoading.value = true;
  busy.value = true;
  try {
    models.value = await service.imageGenerationConfiguration();
    ready.value = true;
    tableLoading.value = false;
    credentials.value = await service.listCredentials();
  } catch (error) {
    if (tableLoading.value) {
      models.value = [];
      ready.value = false;
    }
    showMessage(errorMessage(error), 'error', error);
  } finally {
    busy.value = false;
    tableLoading.value = false;
  }
}
async function edit(model?: ImageGenerationModel) {
  if (sorting.value || !props.writable || busy.value || dialog.value) return;
  discardEdit();
  if (model?.provider === 'OPENAI' && model.config.authType === 'API_KEY') {
    const controller = new AbortController();
    connectionRequest = controller;
    loadingConnectionId.value = model.id;
    busy.value = true;
    try {
      const { socks5Url } = await service.imageGenerationConnectionDetails(
        model.id,
        controller.signal
      );
      if (controller.signal.aborted) return;
      savedProxy = socks5Url ?? '';
    } catch (error) {
      if (!controller.signal.aborted) showMessage(errorMessage(error), 'error', error);
      return;
    } finally {
      connectionRequest = undefined;
      loadingConnectionId.value = undefined;
      busy.value = false;
    }
  }
  Object.assign(draft, {
    id: model?.id ?? createUuid(),
    name: model?.name ?? '',
    enabled: model?.enabled ?? true,
    provider: model?.provider ?? 'OPENAI',
    authType: model?.provider === 'OPENAI' ? model.config.authType : 'CODEX_OAUTH',
    credentialId:
      model?.provider === 'OPENAI' && model.config.authType === 'CODEX_OAUTH'
        ? model.config.credentialId
        : '',
    modelId: model?.config.modelId ?? '',
    hasApiKey:
      model !== undefined && 'hasApiKey' in model.config && Boolean(model.config.hasApiKey),
    socks5Url: savedProxy
  });
  dialog.value = true;
}
function authChanged() {
  clearCredentialInputs();
  draft.credentialId = '';
  const saved = models.value.find(
    (model) => model.id === draft.id && model.provider === draft.provider
  );
  const savedOpenAiKey =
    saved?.provider === 'OPENAI' && saved.config.authType === 'API_KEY' ? saved.config : undefined;
  draft.hasApiKey = Boolean(usesOpenAiKey.value && savedOpenAiKey?.hasApiKey);
  if (usesOpenAiKey.value) draft.socks5Url = savedProxy;
  form.value?.clearValidate();
}
async function persist(next: ImageGenerationModel[], inConfirm = false) {
  if (!props.writable || busy.value || !ready.value) return false;
  busy.value = true;
  try {
    models.value = await service.updateImageGenerationConfiguration(next);
    showMessage(translate('marAgentModels.imageGenerationSaved'), 'success');
    return true;
  } catch (error) {
    if (inConfirm) throw error;
    showMessage(errorMessage(error), 'error', error);
    return false;
  } finally {
    busy.value = false;
  }
}
async function save() {
  if (submitting.value || !dialog.value) return;
  validating.value = true;
  try {
    if (!(await form.value?.validate().catch(() => false)) || !form.value || !dialog.value) return;
  } finally {
    validating.value = false;
  }
  const common = { id: draft.id, name: draft.name.trim(), enabled: draft.enabled };
  const apiKey = draft.apiKey.trim();
  const proxy = draft.socks5Url.trim();
  const keyConfig = { modelId: draft.modelId.trim(), ...(apiKey ? { apiKey } : {}) };
  const model: ImageGenerationModel = usesCodex.value
    ? {
        ...common,
        provider: 'OPENAI',
        config: {
          authType: 'CODEX_OAUTH',
          credentialId: draft.credentialId,
          modelId: draft.modelId.trim()
        }
      }
    : {
        ...common,
        provider: 'OPENAI',
        config: {
          authType: 'API_KEY',
          ...keyConfig,
          ...(proxy === savedProxy ? {} : { socks5Url: proxy || null })
        }
      };
  const next = models.value.some((item) => item.id === model.id)
    ? models.value.map((item) => (item.id === model.id ? model : item))
    : [...models.value, model];
  if (await persist(next)) dialog.value = false;
}
async function remove(model: ImageGenerationModel) {
  try {
    await MarMessageBox.confirm(
      translate('marAgentModels.imageGenerationRemoveConfirm', { name: model.name }),
      translate('marAgentModels.imageGenerationRemoveTitle'),
      {
        type: 'danger',
        confirmButtonText: translate('marAgentModels.remove'),
        signal: lifetime.signal,
        submit: async () => {
          if (
            !(await persist(
              models.value.filter((item) => item.id !== model.id),
              true
            ))
          )
            throw 'cancel';
        }
      }
    );
  } catch {
    return;
  }
}
async function saveOrder() {
  if (sorting.value && (await persist(models.value))) finishSorting();
}
onMounted(load);
</script>

<template>
  <section class="image-generation-management">
    <p class="selection-rule">{{ translate('marAgentModels.imageGenerationPriorityHint') }}</p>
    <div class="mar-table-actions">
      <MarButton :icon="marIcon('refresh')" :disabled="busy || sorting" @click="load">{{
        translate('marAgentModels.refresh')
      }}</MarButton>
      <MarButton
        v-if="writable && !sorting"
        :icon="marIcon('queue')"
        :disabled="busy || !ready"
        @click="startSorting"
        >{{ translate('marAgentModels.adjustOrder') }}</MarButton
      >
      <MarButton
        v-if="writable && sorting"
        type="primary"
        :icon="marIcon('check')"
        :loading="busy"
        @click="saveOrder"
        >{{ translate('marAgentModels.saveOrder') }}</MarButton
      >
      <MarButton
        v-if="writable && sorting"
        :icon="marIcon('close')"
        :disabled="busy"
        @click="cancelSorting"
        >{{ translate('marAgentModels.cancel') }}</MarButton
      >
      <MarButton
        v-if="writable && !sorting"
        type="primary"
        :icon="marIcon('plus')"
        :disabled="busy || !ready"
        @click="edit()"
        >{{ translate('marAgentModels.imageGenerationAdd') }}</MarButton
      >
    </div>
    <MarTable
      :class="{ 'clickable-rows': !sorting }"
      :data="models"
      :aria-busy="tableLoading"
      row-key="id"
      @row-click="openDetails"
    >
      <template v-if="tableLoading" #loading
        ><span role="progressbar" :aria-label="translate('common.loading')"
          ><MarBusyIndicator class="mar-read-loading-indicator" /></span
      ></template>
      <MarTableColumn width="92" :label="translate('marAgentModels.imageGenerationPriority')">
        <template #default="{ row, $index }">
          <div
            v-if="sorting"
            class="order-handle"
            :class="{ 'is-dragging': draggedId === row.id }"
            :draggable="!busy"
            :tabindex="busy ? -1 : 0"
            role="button"
            :aria-label="translate('marAgentModels.adjustOrder')"
            :aria-disabled="busy"
            @dragstart="dragStart(row.id, $event)"
            @dragenter.prevent="dragOver(row.id)"
            @dragover.prevent
            @dragend="draggedId = undefined"
            @keydown.up.prevent="moveBy(row.id, -1)"
            @keydown.down.prevent="moveBy(row.id, 1)"
          >
            <MarIcon name="queue" /><span>{{ $index + 1 }}</span>
          </div>
          <span v-else>{{ $index + 1 }}</span>
        </template>
      </MarTableColumn>
      <MarTableColumn prop="name" :label="translate('marAgentModels.name')" min-width="160" />
      <MarTableColumn
        prop="provider"
        :label="translate('marAgentModels.imageGenerationProvider')"
        min-width="130"
      >
        <template #default="{ row }">{{ providerLabel(row.provider) }}</template>
      </MarTableColumn>
      <MarTableColumn
        prop="config.modelId"
        :label="translate('marAgentModels.imageGenerationModel')"
        min-width="230"
      />
      <MarTableColumn :label="translate('marAgentModels.enabled')" width="100">
        <template #default="{ row }"
          ><MarSwitch
            :model-value="row.enabled"
            :disabled="!writable || busy || sorting"
            :aria-label="translate('marAgentModels.enabled')"
            @click.stop
            @change="
              persist(
                models.map((item) =>
                  item.id === row.id ? { ...item, enabled: !item.enabled } : item
                )
              )
            "
        /></template>
      </MarTableColumn>
      <MarTableColumn
        v-if="writable && !sorting"
        :label="translate('marAgentModels.actions')"
        width="200"
      >
        <template #default="{ row }">
          <div class="mar-row-actions" @click.stop>
            <MarButton
              link
              :icon="marIcon('edit')"
              :disabled="busy"
              :loading="loadingConnectionId === row.id"
              @click="edit(row)"
              >{{ translate('marAgentModels.edit') }}</MarButton
            >
            <MarButton
              link
              type="danger"
              :icon="marIcon('delete')"
              :disabled="busy"
              @click="remove(row)"
              >{{ translate('marAgentModels.remove') }}</MarButton
            >
          </div>
        </template>
      </MarTableColumn>
    </MarTable>
    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="dialog"
      :doing="submitting"
      v-model="dialog"
      :title="translate('marAgentModels.imageGenerationEdit')"
      width="min(720px, calc(100vw - 32px))"
    >
      <MarForm
        ref="form"
        :model="draft"
        :rules="rules"
        label-position="top"
        :disabled="submitting || !writable"
      >
        <MarFormItem prop="name" :label="translate('marAgentModels.name')"
          ><MarInput v-model="draft.name" maxlength="128"
        /></MarFormItem>
        <MarFormItem :label="translate('marAgentModels.imageGenerationAuthType')">
          <MarSelect
            v-model="draft.authType"
            @change="authChanged"
            :clear-icon="marIcon('clear-input')"
            :suffix-icon="marIcon('chevron-down')"
          >
            <MarOption
              value="CODEX_OAUTH"
              :label="translate('marAgentModels.imageGenerationAuthCodex')"
            />
            <MarOption value="API_KEY" :label="translate('marAgentModels.imageGenerationApiKey')" />
          </MarSelect>
        </MarFormItem>
        <MarFormItem
          v-if="usesCodex"
          prop="credentialId"
          :label="translate('marAgentModels.imageGenerationCredential')"
        >
          <MarSelect
            v-model="draft.credentialId"
            filterable
            :clear-icon="marIcon('clear-input')"
            :suffix-icon="marIcon('chevron-down')"
            ><MarOption
              v-for="credential in codexCredentials"
              :key="credential.id"
              :label="credential.name"
              :value="credential.id"
          /></MarSelect>
        </MarFormItem>
        <MarFormItem
          v-else
          prop="apiKey"
          :label="translate('marAgentModels.imageGenerationApiKey')"
        >
          <MarInput
            v-model="draft.apiKey"
            name="imageApiKey"
            type="password"
            autocomplete="new-password"
            maxlength="16384"
            :placeholder="draft.hasApiKey ? translate('marAgentModels.imageGenerationKeepKey') : ''"
          />
        </MarFormItem>
        <MarFormItem
          v-if="usesOpenAiKey"
          prop="socks5Url"
          :label="translate('marAgentModels.codexProxy')"
        >
          <MarInput v-model="draft.socks5Url" name="imageSocks5Url" v-bind="socks5InputProps()" />
        </MarFormItem>
        <MarFormItem prop="modelId" :label="translate('marAgentModels.imageGenerationModel')"
          ><MarInput v-model="draft.modelId" maxlength="256"
        /></MarFormItem>
      </MarForm>
      <template #footer
        ><MarButton :disabled="submitting" @click="dialog = false">{{
          translate('marAgentModels.cancel')
        }}</MarButton
        ><MarButton type="primary" :loading="submitting" @click="save">{{
          translate('marAgentModels.save')
        }}</MarButton></template
      >
    </MarDialog>
    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="detailOpen && selectedDetail"
      v-model="detailOpen"
      :title="translate('marAgentModels.details')"
      width="min(720px, calc(100vw - 32px))"
    >
      <MarDescriptions class="mar-detail-descriptions" :column="1" border>
        <MarDescriptionsItem :label="translate('marAgentModels.imageGenerationConfigurationId')">
          <code>{{ selectedDetail.id }}</code>
        </MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('marAgentModels.name')">{{
          selectedDetail.name
        }}</MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('marAgentModels.imageGenerationProvider')">{{
          providerLabel(selectedDetail.provider)
        }}</MarDescriptionsItem>
        <MarDescriptionsItem
          v-if="
            selectedDetail.provider === 'OPENAI' && selectedDetail.config.authType === 'CODEX_OAUTH'
          "
          :label="translate('marAgentModels.imageGenerationCredential')"
          >{{ credentialName(selectedDetail.config.credentialId) }}</MarDescriptionsItem
        >
        <MarDescriptionsItem v-else :label="translate('marAgentModels.imageGenerationApiKey')">{{
          'hasApiKey' in selectedDetail.config && selectedDetail.config.hasApiKey
            ? translate('marAgentModels.imageGenerationApiKeyConfigured')
            : '—'
        }}</MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('marAgentModels.imageGenerationModel')">
          <code>{{ selectedDetail.config.modelId }}</code>
        </MarDescriptionsItem>
        <MarDescriptionsItem
          v-if="
            selectedDetail.provider === 'OPENAI' && selectedDetail.config.authType === 'API_KEY'
          "
          :label="translate('marAgentModels.codexProxy')"
          >{{
            translate(
              selectedDetail.config.hasSocks5Url
                ? 'marAgentModels.imageGenerationProxyConfigured'
                : 'marAgentModels.imageGenerationProxyDirect'
            )
          }}</MarDescriptionsItem
        >
        <MarDescriptionsItem :label="translate('marAgentModels.enabled')">
          <MarTag :type="selectedDetail.enabled ? 'success' : 'info'" effect="plain">{{
            translate(selectedDetail.enabled ? 'marAgentModels.enabled' : 'marAgentModels.disabled')
          }}</MarTag>
        </MarDescriptionsItem>
      </MarDescriptions>
      <template #footer>
        <MarButton @click="detailOpen = false">{{ translate('common.close') }}</MarButton>
      </template>
    </MarDialog>
  </section>
</template>
<style scoped>
.mar-table-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 16px;
}
.mar-table-actions .mar-ui-button + .mar-ui-button {
  margin-left: 0;
}
.mar-row-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
}
.order-handle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  padding-inline: 6px;
  border-radius: 4px;
  color: var(--mar-text-secondary);
  cursor: grab;
  user-select: none;
}
.order-handle:hover {
  background: var(--mar-action-hover-overlay);
  color: var(--mar-text-primary);
}
.order-handle.is-dragging {
  opacity: 0.45;
  cursor: grabbing;
}
.selection-rule {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-body);
  margin: 0 0 12px;
}
.image-generation-management {
  min-width: 0;
}
</style>
