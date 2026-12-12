<script setup lang="ts">
import '../../styles/management-detail.css';
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import { MarDescriptions, MarDescriptionsItem } from '@myagentroam/mar-ui/descriptions';
import { MarCheckbox } from '@myagentroam/mar-ui/checkbox';
import { MarLink } from '@myagentroam/mar-ui/link';
import { useDocumentationAvailability } from '../../service/documentation-availability.js';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { MarSwitch } from '@myagentroam/mar-ui/switch';
import { vMarLoading } from '@myagentroam/mar-ui/loading';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { marIcon } from '@myagentroam/mar-ui/icons';
import type {
  ConnectorCreate,
  ConnectorInstance,
  ConnectorTemplate,
  ResourceOwnership
} from '@myagentroam/protocol';
import { imageGenerationUrlSchema, modelSocks5UrlSchema } from '@myagentroam/protocol';
import { createConnectorManagementService } from '../../service/connector-management-service.js';
import { createCodexCredentialManagementService } from '../../service/codex-credential-management-service.js';
import type { CodexCredentialSummary } from '@myagentroam/protocol';
import ConnectorConfigEditor from './ConnectorConfigEditor.vue';
import { translate, localizedDocsPath, i18n } from '../../service/locale-preference-service';
import { showMessage } from '../../service/message-feedback-service';
import { MarMessageBox } from '../../service/message-box-service';
import { errorMessage } from '../../util/workbench-presentation';

const props = defineProps<{
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
  writable: boolean;
  ownership?: (() => ResourceOwnership | undefined) | undefined;
  ownershipContext?: Readonly<Record<string, unknown>> | undefined;
  validateOwnership?: (() => Promise<boolean>) | undefined;
  ownershipLabel?: ((ownership: ResourceOwnership) => string) | undefined;
}>();
const service = createConnectorManagementService(props.request);
const credentialService = createCodexCredentialManagementService(props.request);
const catalog = ref<readonly ConnectorTemplate[]>([]);
const instances = ref<readonly ConnectorInstance[]>([]);
const credentials = ref<readonly CodexCredentialSummary[]>([]);
const loading = ref(false);
const ready = ref(false);
const saving = ref(false);
const dialog = ref(false);
const selectedTemplate = ref<ConnectorTemplate>();
const editing = ref<ConnectorInstance>();
const form = ref<FormInstance>();
const details = ref<ConnectorInstance>();
const draft = reactive({
  enabled: true,
  defaultEnabled: true,
  config: {} as Record<string, string | boolean | null>
});
let sequence = 0;
const trust = ref(false);
const documentationAvailable = useDocumentationAvailability();
const filePicker = ref<HTMLInputElement>();
const uploading = ref(false);
let uploadTarget: { instanceId: string } | { organizationId?: number } | undefined;
let listSequence = 0;
let disposed = false;
async function chooseZip(instance?: ConnectorInstance) {
  if (!props.writable || uploading.value) return;
  if (!instance && props.validateOwnership && !(await props.validateOwnership())) return;
  const owner = instance ? undefined : props.ownership?.();
  uploadTarget = instance
    ? { instanceId: instance.id }
    : owner?.ownerType === 'ORGANIZATION'
      ? { organizationId: owner.ownerOrganizationId }
      : {};
  filePicker.value?.click();
}
async function publish() {
  const file = filePicker.value?.files?.[0];
  const target = uploadTarget;
  uploadTarget = undefined;
  if (filePicker.value) filePicker.value.value = '';
  if (!target || !file || !props.writable || uploading.value) return;
  if (file.size > 2097152) {
    showMessage(translate('marAgentModels.connectorUploadHint'), 'error');
    return;
  }
  uploading.value = true;
  try {
    await service.upload(file, target);
    if (!disposed) {
      showMessage(translate('marAgentModels.connectorUploaded'), 'success');
      await load();
    }
  } catch (error) {
    if (!disposed) showMessage(errorMessage(error), 'error', error);
  } finally {
    uploading.value = false;
  }
}
const codexCredentials = computed(() =>
  credentials.value.filter((credential) => credential.type === 'CODEX_OAUTH')
);
const configSchema = computed(() => selectedTemplate.value?.configSchema);
const formModel = computed(() => ({
  ...draft,
  config: draft.config
}));
const requiredFields = computed(() => {
  const branch = configSchema.value?.oneOf?.[branchIndex.value];
  return new Set(branch?.required ?? configSchema.value?.required ?? []);
});
const branchIndex = computed(() => {
  const branches = configSchema.value?.oneOf ?? [];
  const index = branches.findIndex((branch) =>
    Object.entries(branch.properties).every(
      ([key, field]) => field.const === undefined || draft.config[key] === field.const
    )
  );
  return index < 0 && branches.length > 0 ? 0 : index;
});
const activeFields = computed(() =>
  Object.entries(
    configSchema.value?.oneOf?.[branchIndex.value]?.properties ??
      configSchema.value?.properties ??
      {}
  )
);
const configuredFields = computed<Readonly<Record<string, boolean>>>(() => {
  if (editing.value === undefined) return {};
  const branch = configSchema.value?.oneOf?.[branchIndex.value];
  const matchesStoredBranch = Object.entries(branch?.properties ?? {}).every(
    ([name, field]) => field.const === undefined || editing.value?.config[name] === field.const
  );
  if (!matchesStoredBranch) return {};
  const configured = { ...editing.value.configured };
  if (draft.config.provider === 'BYTED_ARK' && draft.config.url !== editing.value.config.url)
    delete configured.apiKey;
  return configured;
});
function isFieldConfigured(key: string): boolean {
  if (configuredFields.value[key] === true) return true;
  return key === 'socks5Url' && configuredFields.value.proxy === true;
}
const rules = computed<FormRules>(() => {
  const result: FormRules = {};
  for (const [key, field] of activeFields.value) {
    if (field.const !== undefined || field.type !== 'string') continue;
    result[`config.${key}`] = [
      {
        validator: (_rule, value, callback) => {
          const current = typeof value === 'string' ? value : '';
          const required = requiredFields.value.has(key);
          const keepConfigured = editing.value !== undefined && isFieldConfigured(key);
          if (required && current.trim().length === 0 && (!keepConfigured || value === null))
            return callback(new Error(translate('marAgentModels.connectorRequired')));
          if (
            current.length > 0 &&
            field.minLength !== undefined &&
            current.length < field.minLength
          )
            return callback(new Error(translate('marAgentModels.connectorValueTooShort')));
          if (
            current.length > 0 &&
            field.maxLength !== undefined &&
            current.length > field.maxLength
          )
            return callback(new Error(translate('marAgentModels.connectorValueTooLong')));
          if (
            current.length > 0 &&
            ((field.format === 'socks5-url' && !modelSocks5UrlSchema.safeParse(current).success) ||
              (field.format === 'ark-url' && !imageGenerationUrlSchema.safeParse(current).success))
          )
            return callback(new Error(translate('marAgentModels.connectorValueInvalid')));
          callback();
        },
        trigger: ['blur', 'change']
      }
    ];
  }
  return result;
});

async function load(): Promise<void> {
  const requestId = ++listSequence;
  loading.value = true;
  try {
    const [templates, configured] = await Promise.all([service.catalog(), service.instances()]);
    if (requestId !== listSequence) return;
    catalog.value = templates;
    instances.value = configured;
    ready.value = true;
  } catch (error) {
    showMessage(errorMessage(error), 'error', error);
  } finally {
    if (requestId === listSequence) loading.value = false;
  }
}

function clearDraft(): void {
  trust.value = false;
  draft.enabled = true;
  draft.defaultEnabled = true;
  draft.config = {};
}

async function open(template: ConnectorTemplate, instance?: ConnectorInstance): Promise<void> {
  const current = ++sequence;
  selectedTemplate.value = template;
  editing.value = instance;
  closeDetails();
  clearDraft();
  if (current !== sequence) return;
  if (instance) {
    draft.enabled = instance.enabled;
    draft.defaultEnabled = instance.defaultEnabled;
    draft.config = { ...instance.config };
  }
  dialog.value = true;
  if (
    !template.configSchema?.oneOf?.some((branch) =>
      Object.values(branch.properties).some((field) => field.format === 'codex-credential')
    )
  )
    return;
  void credentialService
    .listCredentials()
    .then((value) => {
      if (current === sequence) credentials.value = value;
    })
    .catch((error) => {
      if (current === sequence) showMessage(errorMessage(error), 'error', error);
    });
}

async function save(): Promise<void> {
  const template = selectedTemplate.value;
  if (template === undefined || !props.writable || saving.value) return;
  // Validation and network writes may outlive their dialog. Never borrow another editor's identity.
  const current = sequence;
  const instance = editing.value;
  const active = () => current === sequence && dialog.value && props.writable;
  saving.value = true;
  try {
    if (!(await form.value?.validate().catch(() => false)) || !active()) return;
    if (
      instance === undefined &&
      props.validateOwnership !== undefined &&
      !(await props.validateOwnership())
    )
      return;
    if (!active()) return;
    const ownership = instance === undefined ? props.ownership?.() : undefined;
    const config: Record<string, string | boolean | null> = {};
    for (const [key, field] of activeFields.value) {
      if (field.const !== undefined) config[key] = field.const;
      else if (field.writeOnly) {
        const entered = draft.config[key];
        if (typeof entered === 'string' && entered.length > 0) config[key] = entered;
        else if (instance === undefined && requiredFields.value.has(key)) config[key] = null;
        else if (entered === null) config[key] = null;
      } else if (draft.config[key] !== undefined) config[key] = draft.config[key]!;
    }
    if (instance === undefined) {
      const input: ConnectorCreate = {
        packageId: template.id,
        configVersion: template.configVersion,
        enabled: draft.enabled,
        defaultEnabled: draft.defaultEnabled,
        config,
        ...(ownership === undefined ? {} : { ownership })
      };
      await service.create(input);
    } else {
      await service.update(instance.id, {
        expectedRevision: instance.revision,
        ...(template.custom
          ? {
              expectedVersion: template.version,
              ...(instance.requiresTrust && trust.value ? { trustVersion: true } : {})
            }
          : {}),
        configVersion: template.configVersion,
        enabled: draft.enabled,
        defaultEnabled: draft.defaultEnabled,
        config
      });
    }
    if (active()) {
      dialog.value = false;
      showMessage(translate('marAgentModels.connectorSaved'), 'success');
    }
    if (!disposed) await load();
  } catch (error) {
    if (active()) showMessage(errorMessage(error), 'error', error);
  } finally {
    if (current === sequence) saving.value = false;
  }
}

async function remove(instance: ConnectorInstance): Promise<void> {
  if (!props.writable) return;
  try {
    await MarMessageBox.confirm(
      translate('marAgentModels.connectorRemoveConfirm'),
      translate('marAgentModels.remove'),
      { icon: marIcon('warning'), type: 'warning' }
    );
    await service.remove(instance.id, instance.revision);
    await load();
  } catch (error) {
    if (error !== 'cancel' && error !== 'close') showMessage(errorMessage(error), 'error', error);
  }
}

function templateFor(instance: ConnectorInstance): ConnectorTemplate | undefined {
  return catalog.value.find((item) => item.id === instance.packageId);
}

function templateName(template: ConnectorTemplate | undefined) {
  return template?.custom ? template.name : template ? translate(template.name) : undefined;
}
function selectedOwner(instance: ConnectorInstance) {
  const context = props.ownershipContext;
  if (context?.['ownerType'] === 'ORGANIZATION')
    return (
      instance.ownership.ownerType === 'ORGANIZATION' &&
      context['ownerOrganizationId'] === instance.ownership.ownerOrganizationId
    );
  return (
    instance.ownership.ownerType === 'PERSONAL' &&
    (context?.['ownerUserId'] === undefined ||
      context['ownerUserId'] === instance.ownership.ownerUserId)
  );
}
const rows = computed(() => {
  const owned = instances.value.filter(selectedOwner);
  const available = catalog.value.filter(
    (template) => !template.custom && !owned.some((item) => item.packageId === template.id)
  );
  return [
    ...owned.map((instance) => ({ id: instance.id, instance, template: templateFor(instance) })),
    ...available.map((template) => ({ id: template.id, template, instance: undefined }))
  ];
});
function configType(instance?: ConnectorInstance) {
  const config = instance?.config;
  const value = config?.provider === 'OPENAI' ? `OPENAI_${config.authType}` : config?.provider;
  return typeof value === 'string' && instance?.packageId === 'imagegen'
    ? translate(`connectors.options.${value}`)
    : '—';
}
function status(instance?: ConnectorInstance) {
  if (!instance) return 'marAgentModels.connectorUnconfigured';
  if (instance.unavailable) return 'marAgentModels.connectorUnavailable';
  if (instance.pendingConfiguration) return 'marAgentModels.connectorPending';
  if (instance.requiresTrust) return 'marAgentModels.connectorTrustNeeded';
  return 'marAgentModels.connectorSecretConfigured';
}
function closeDetails() {
  details.value = undefined;
}
function fieldName(key: string) {
  const template = details.value && templateFor(details.value);
  if (!template || template.custom) return key;
  const schema = template.configSchema;
  const field =
    schema?.properties?.[key] ??
    schema?.oneOf?.find((branch) => branch.properties[key])?.properties[key];
  return field ? translate(field['x-labelKey']) : key;
}
watch(
  dialog,
  (open) => {
    if (!open) {
      sequence++;
      saving.value = false;
      selectedTemplate.value = undefined;
      editing.value = undefined;
      credentials.value = [];
      clearDraft();
    }
  },
  { flush: 'sync' }
);
onMounted(() => void load());
onBeforeUnmount(() => {
  sequence++;
  listSequence++;
  disposed = true;
  clearDraft();
});
</script>

<template>
  <section class="connector-management" v-mar-loading="loading">
    <slot name="owner-picker" />
    <div class="mar-table-actions">
      <input
        type="file"
        hidden
        ref="filePicker"
        accept=".zip,application/zip"
        :aria-label="translate('marAgentModels.connectorUpload')"
        @change="publish"
      />
      <MarButton
        v-if="writable"
        type="primary"
        :loading="uploading"
        :icon="marIcon('upload')"
        @click="chooseZip()"
        >{{ translate('marAgentModels.connectorUpload') }}</MarButton
      >
      <MarLink
        v-if="documentationAvailable"
        :icon="marIcon('link')"
        :href="localizedDocsPath(i18n.global.locale.value, 'runners/mar-agent')"
        target="_blank"
        rel="noopener noreferrer"
        >{{ translate('marAgentModels.connectorGuide') }}</MarLink
      >
      <MarButton :icon="marIcon('refresh')" :disabled="loading" @click="load">{{
        translate('marAgentModels.refresh')
      }}</MarButton>
    </div>
    <MarTable v-if="ready" :data="rows" row-key="id">
      <MarTableColumn min-width="165" :label="translate('marAgentModels.connectorName')">
        <template #default="{ row }"
          ><span class="connector-template-row"
            >{{ templateName(row.template) ?? row.instance?.packageId }} {{ row.template?.version
            }}<template v-if="row.template?.custom">
              · {{ row.template.custom.sourceId }}</template
            ></span
          ></template
        >
      </MarTableColumn>
      <MarTableColumn min-width="140" :label="translate('marAgentModels.connectorCapabilities')"
        ><template #default="{ row }">{{
          row.template?.capabilities.join(' · ') ?? '—'
        }}</template></MarTableColumn
      >
      <MarTableColumn
        min-width="175"
        :label="translate('marAgentModels.connectorConfigurationType')"
        ><template #default="{ row }">{{ configType(row.instance) }}</template></MarTableColumn
      >
      <MarTableColumn min-width="166" :label="translate('marAgentModels.availability')"
        ><template #default="{ row }"
          ><MarTag effect="plain" type="info">{{
            translate(status(row.instance))
          }}</MarTag></template
        ></MarTableColumn
      >
      <MarTableColumn
        v-for="key in ['enabled', 'defaultEnabled']"
        :key="key"
        min-width="140"
        :label="
          translate(
            key === 'enabled'
              ? 'marAgentModels.connectorEnabled'
              : 'marAgentModels.connectorDefaultEnabled'
          )
        "
      >
        <template #default="{ row }"
          ><MarTag
            v-if="row.instance"
            :type="row.instance[key] ? 'success' : 'info'"
            effect="plain"
            >{{
              translate(row.instance[key] ? 'marAgentModels.enabled' : 'marAgentModels.disabled')
            }}</MarTag
          ><template v-else>—</template></template
        >
      </MarTableColumn>
      <MarTableColumn min-width="490" :label="translate('marAgentModels.actions')">
        <template #default="{ row }">
          <template v-if="row.instance">
            <MarButton link :icon="marIcon('info')" @click="details = row.instance">{{
              translate('marAgentModels.details')
            }}</MarButton>
            <MarButton
              v-if="writable && row.template && !row.instance.unavailable"
              link
              :icon="marIcon('edit')"
              @click="open(row.template, row.instance)"
              >{{ translate('marAgentModels.edit') }}</MarButton
            >
            <MarButton
              v-if="writable && row.template?.custom"
              link
              :disabled="uploading"
              :icon="marIcon('upload')"
              @click="chooseZip(row.instance)"
              >{{ translate('marAgentModels.connectorUpdate') }}</MarButton
            >
            <slot name="actions" :instance="row.instance" :template="row.template" />
            <MarButton
              v-if="writable"
              link
              :icon="marIcon('delete')"
              type="danger"
              @click="remove(row.instance)"
              >{{ translate('marAgentModels.remove') }}</MarButton
            >
          </template>
          <MarButton
            v-else-if="writable"
            link
            :icon="marIcon('plus')"
            @click="open(row.template)"
            >{{ translate('marAgentModels.connectorConfigure') }}</MarButton
          >
        </template>
      </MarTableColumn>
    </MarTable>
  </section>

  <MarDialog
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    v-if="dialog"
    v-model="dialog"
    :title="
      translate(editing ? 'marAgentModels.connectorEdit' : 'marAgentModels.connectorConfigure')
    "
    width="min(620px, calc(100vw - 32px))"
  >
    <MarForm
      @submit.prevent="save"
      ref="form"
      :model="formModel"
      :rules="rules"
      label-position="top"
    >
      <MarFormItem :label="translate('marAgentModels.connectorAllowed')">
        <MarSwitch v-model="draft.enabled" :disabled="!writable" />
      </MarFormItem>
      <p>
        {{
          translate(
            selectedTemplate?.custom
              ? 'marAgentModels.connectorCustomHint'
              : 'marAgentModels.connectorSwitchHint'
          )
        }}
      </p>
      <MarCheckbox v-if="editing?.requiresTrust" v-model="trust">{{
        translate('marAgentModels.connectorTrust', { value0: selectedTemplate?.version ?? '' })
      }}</MarCheckbox>
      <MarFormItem
        v-if="!selectedTemplate?.custom"
        :label="translate('marAgentModels.connectorDefaultEnabled')"
      >
        <MarSwitch v-model="draft.defaultEnabled" :disabled="!writable" />
      </MarFormItem>
      <ConnectorConfigEditor
        v-if="configSchema"
        v-model="draft.config"
        :schema="configSchema"
        :custom="!!selectedTemplate?.custom"
        :configured="configuredFields"
        :required-fields="[...requiredFields]"
        :credentials="codexCredentials"
        :disabled="!writable"
        @branch-change="form?.clearValidate()"
      />
    </MarForm>
    <template #footer>
      <MarButton @click="dialog = false">{{ translate('marAgentModels.cancel') }}</MarButton>
      <MarButton v-if="writable" type="primary" :loading="saving" @click="save">{{
        translate('marAgentModels.save')
      }}</MarButton>
    </template>
  </MarDialog>
  <MarDialog
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    v-if="details"
    :model-value="true"
    :title="translate('marAgentModels.connectorDetails')"
    width="min(620px, calc(100vw - 32px))"
    @update:model-value="closeDetails"
  >
    <MarDescriptions :column="1">
      <MarDescriptionsItem :label="translate('marAgentModels.connectorObjectId')">{{
        details.id
      }}</MarDescriptionsItem>
      <MarDescriptionsItem
        v-if="templateFor(details)?.custom"
        :label="translate('marAgentModels.connectorSourceId')"
        >{{ templateFor(details)?.custom?.sourceId }}</MarDescriptionsItem
      >
      <MarDescriptionsItem :label="translate('marAgentModels.connectorName')">{{
        templateName(templateFor(details)) ?? details.packageId
      }}</MarDescriptionsItem>
      <MarDescriptionsItem :label="translate('marAgentModels.connectorOwnership')">{{
        ownershipLabel?.(details.ownership) ?? translate('marAgentModels.connectorOwnerPersonal')
      }}</MarDescriptionsItem>
      <MarDescriptionsItem :label="translate('marAgentModels.connectorDefaultEnabled')">{{
        details.defaultEnabled
          ? translate('marAgentModels.enabled')
          : translate('marAgentModels.disabled')
      }}</MarDescriptionsItem>
      <MarDescriptionsItem
        v-for="[key, value] in Object.entries(details.config)"
        :key="key"
        :label="fieldName(key)"
      >
        {{ value }}
      </MarDescriptionsItem>
      <MarDescriptionsItem
        v-for="key in Object.keys(details.configured).filter((k) => details?.configured[k])"
        :key="key"
        :label="fieldName(key === 'proxy' ? 'socks5Url' : key)"
        >{{ translate('marAgentModels.connectorSecretConfigured') }}</MarDescriptionsItem
      >
    </MarDescriptions>
  </MarDialog>
</template>

<style scoped>
.connector-management {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.75rem;
  min-width: 0;
}
.mar-table-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.75rem;
}
</style>
