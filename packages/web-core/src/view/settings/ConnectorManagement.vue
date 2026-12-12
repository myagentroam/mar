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
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MarOption, MarSelect } from '@myagentroam/mar-ui/select';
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
  ownershipRules?: FormRules | undefined;
  prepareOwnership?: (() => Promise<void>) | undefined;
  ownershipLabel?: ((ownership: ResourceOwnership) => string) | undefined;
}>();
// The list owns manageable instances. The catalog supplies creation choices and editor schemas only.
const service = createConnectorManagementService(props.request);
const credentialService = createCodexCredentialManagementService(props.request);
const catalog = ref<readonly ConnectorTemplate[]>([]);
const instances = ref<readonly ConnectorInstance[]>([]);
const credentials = ref<readonly CodexCredentialSummary[]>([]);
const loading = ref(false);
const ready = ref(false);
const saving = ref(false);
const dialog = ref(false);
const builtIns = computed(() => catalog.value.filter((item) => !item.custom));
const selectedTemplate = ref<ConnectorTemplate>();
const customChoice = ':custom';
const installing = computed(() => draft.kind === customChoice);
const duplicate = computed(
  () =>
    !editing.value &&
    instances.value.some((instance) => instance.packageId === draft.kind && selectedOwner(instance))
);
const editing = ref<ConnectorInstance>();
const form = ref<FormInstance>();
const details = ref<ConnectorInstance>();
const draft = reactive({
  kind: '',
  file: undefined as File | undefined,
  enabled: true,
  defaultEnabled: true,
  config: {} as Record<string, string | boolean | null>
});
let sequence = 0;
const trust = ref(false);
const documentationAvailable = useDocumentationAvailability();
const packagePicker = ref<HTMLInputElement>();
const updatePicker = ref<HTMLInputElement>();
const uploading = ref(false);
let updateId: string | undefined;
let listSequence = 0;
let disposed = false;
function chooseUpdate(id: string) {
  updateId = id;
  updatePicker.value?.click();
}
function packageError(file: File | undefined) {
  if (!file) return translate('marAgentModels.connectorRequired');
  if (!file.name.toLowerCase().endsWith('.zip') || file.size > 2 * 1024 * 1024 || file.size === 0)
    return translate('marAgentModels.connectorUploadHint');
}
function selectPackage() {
  const picker = packagePicker.value;
  if (!picker) return;
  draft.file = picker.files?.[0];
  picker.value = '';
  void form.value?.validateField('file').catch(() => false);
}
async function publishUpdate() {
  const file = updatePicker.value?.files?.[0];
  const instanceId = updateId;
  updateId = undefined;
  if (updatePicker.value) updatePicker.value.value = '';
  if (!instanceId || !file || !props.writable || uploading.value) return;
  const message = packageError(file);
  if (message) {
    showMessage(message, 'error');
    return;
  }
  uploading.value = true;
  try {
    await service.upload(file, { instanceId });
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
  ...props.ownershipContext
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
// Custom packages report both binding aliases and field names. Only a write-only field
// can retain a missing value; a binding may share its name with an unrelated public option.
function savedFields(instance: ConnectorInstance, template: ConnectorTemplate | undefined) {
  if (template?.custom) {
    const fields = template.configSchema?.properties ?? {};
    return Object.fromEntries(
      Object.entries(instance.configured).filter(([key]) => fields[key]?.writeOnly)
    );
  }
  const { proxy, ...fields } = instance.configured;
  if (proxy) fields.socks5Url = true;
  return fields;
}
const configuredFields = computed<Readonly<Record<string, boolean>>>(() => {
  if (editing.value === undefined) return {};
  const branch = configSchema.value?.oneOf?.[branchIndex.value];
  const matchesStoredBranch = Object.entries(branch?.properties ?? {}).every(
    ([name, field]) => field.const === undefined || editing.value?.config[name] === field.const
  );
  if (!matchesStoredBranch) return {};
  const configured = savedFields(editing.value, selectedTemplate.value);
  if (
    editing.value.packageId === 'imagegen' &&
    draft.config.provider === 'BYTED_ARK' &&
    draft.config.url !== editing.value.config.url
  )
    delete configured.apiKey;
  return configured;
});
const rules = computed<FormRules>(() => {
  const result: FormRules = {
    ...props.ownershipRules,
    kind: [
      { required: true, message: translate('marAgentModels.connectorRequired'), trigger: 'change' }
    ],
    file: [
      {
        validator: (_rule, _value, callback) => {
          const error = packageError(draft.file);
          if (error) callback(new Error(error));
          else callback();
        },
        trigger: 'change'
      }
    ]
  };
  for (const [key, field] of activeFields.value) {
    if (field.const !== undefined || field.type !== 'string') continue;
    result[`config.${key}`] = [
      {
        validator: (_rule, value, callback) => {
          const current = typeof value === 'string' ? value : '';
          const required = requiredFields.value.has(key);
          const keepConfigured =
            field.writeOnly && configuredFields.value[key] === true && !current.length;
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
    if (requestId === listSequence) {
      instances.value = [];
      catalog.value = [];
      ready.value = false;
      showMessage(errorMessage(error), 'error', error);
    }
  } finally {
    if (requestId === listSequence) loading.value = false;
  }
}

function clearDraft(): void {
  draft.kind = '';
  draft.file = undefined;
  credentials.value = [];
  selectedTemplate.value = undefined;
  trust.value = false;
  draft.enabled = true;
  draft.defaultEnabled = true;
  draft.config = {};
}

async function startCreate() {
  const current = ++sequence;
  if (props.prepareOwnership) await props.prepareOwnership();
  if (current !== sequence || !props.writable) return;
  clearDraft();
  dialog.value = true;
}
function selectType(kind: string) {
  const template = builtIns.value.find((item) => item.id === kind);
  clearDraft();
  form.value?.clearValidate();
  draft.kind = kind;
  if (template) open(template);
  else sequence++;
}
// An owner switch is not a new template: retain public options, but never transfer
// typed secrets, proxies or a selected credential into a different ownership scope.
watch(
  () => {
    const owner = props.ownershipContext;
    return owner?.['ownerType'] === 'ORGANIZATION'
      ? `org:${owner['ownerOrganizationId']}`
      : `user:${owner?.['ownerUserId']}`;
  },
  () => {
    if (!dialog.value || editing.value || !selectedTemplate.value) return;
    for (const [key, field] of activeFields.value) {
      if (field.writeOnly || field.format === 'codex-credential') {
        delete draft.config[key];
        form.value?.clearValidate(`config.${key}`);
      }
    }
  }
);
function open(template: ConnectorTemplate, instance?: ConnectorInstance): void {
  const current = ++sequence;
  selectedTemplate.value = template;
  editing.value = instance;
  closeDetails();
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
  if (!props.writable || saving.value || duplicate.value) return;
  // Validation and network writes may outlive their dialog. Never borrow another editor's identity.
  const current = sequence;
  const instance = editing.value;
  const active = () => current === sequence && dialog.value && props.writable;
  saving.value = true;
  try {
    if (!(await form.value?.validate().catch(() => false)) || !active()) return;
    if (duplicate.value) return;
    const ownership = instance === undefined ? props.ownership?.() : undefined;
    if (installing.value && draft.file) {
      const upload = await service.upload(
        draft.file,
        ownership?.ownerType === 'ORGANIZATION'
          ? { organizationId: ownership.ownerOrganizationId }
          : {}
      );
      if (disposed) return;
      // Installation already committed. Never submit it again if configuration is cancelled or reload fails.
      const continueEditing = active();
      if (continueEditing) dialog.value = false;
      const next = sequence;
      showMessage(translate('marAgentModels.connectorUploaded'), 'success');
      await load();
      if (!continueEditing || next !== sequence || !props.writable || details.value) return;
      const created = instances.value.find((item) => item.id === upload.instanceId);
      const installed = created && templateFor(created);
      // A concurrent publish can replace code without changing the instance ID.
      if (installed && installed.version !== upload.version) {
        showMessage(translate('marAgentModels.connectorVersionChanged'), 'warning');
        return;
      }
      if (created && installed && !created.unavailable) open(installed, created);
      return;
    }
    if (!template) return;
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
    if (disposed || !props.writable) return;
    await service.remove(instance.id, instance.revision);
    if (!disposed) await load();
  } catch (error) {
    if (!disposed && error !== 'cancel' && error !== 'close')
      showMessage(errorMessage(error), 'error', error);
  }
}

function templateFor(instance: ConnectorInstance): ConnectorTemplate | undefined {
  return catalog.value.find((item) =>
    item.custom ? item.custom.instanceId === instance.id : item.id === instance.packageId
  );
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
function ownerLabel(instance: ConnectorInstance) {
  const owner = instance.ownership;
  return (
    props.ownershipLabel?.(owner) ??
    (owner.ownerType === 'PERSONAL'
      ? translate('marAgentModels.connectorOwnerPersonal')
      : translate('marAgentModels.connectorOwnerOrganization', {
          value0: owner.ownerOrganizationId
        }))
  );
}
const rows = computed(() =>
  instances.value.map((instance) => {
    const template = templateFor(instance);
    return {
      id: instance.id,
      instance,
      template,
      name: templateName(template) ?? instance.packageId,
      owner: ownerLabel(instance)
    };
  })
);
function configType(instance?: ConnectorInstance) {
  const config = instance?.config;
  const value = config?.provider === 'OPENAI' ? `OPENAI_${config.authType}` : config?.provider;
  return typeof value === 'string' && instance?.packageId === 'imagegen'
    ? translate(`connectors.options.${value}`)
    : '—';
}
function status(instance: ConnectorInstance) {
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
  if (!template) return key;
  const schema = template.configSchema;
  const field =
    schema?.properties?.[key] ??
    schema?.oneOf?.find((branch) => branch.properties[key])?.properties[key];
  if (!field) return key;
  return template.custom ? field['x-labelKey'] : translate(field['x-labelKey']);
}
const detailSecrets = computed(() => {
  const instance = details.value;
  if (!instance) return [];
  const fields = savedFields(instance, templateFor(instance));
  return Object.keys(fields).filter((key) => fields[key]);
});
watch(
  dialog,
  (open) => {
    if (!open) {
      sequence++;
      saving.value = false;
      editing.value = undefined;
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
  <section class="connector-management">
    <div class="mar-table-actions">
      <input
        type="file"
        hidden
        ref="updatePicker"
        accept=".zip,application/zip"
        :aria-label="translate('marAgentModels.connectorUpdate')"
        @change="publishUpdate"
      />
      <MarButton
        v-if="writable"
        type="primary"
        :disabled="!ready || loading || uploading"
        :icon="marIcon('plus')"
        @click="startCreate"
        >{{ translate('marAgentModels.connectorNew') }}</MarButton
      >
      <MarButton :icon="marIcon('refresh')" :disabled="loading" @click="load">{{
        translate('marAgentModels.refresh')
      }}</MarButton>
    </div>
    <MarTable
      :data="rows"
      row-key="id"
      class="clickable-rows"
      :aria-busy="loading"
      @row-click="details = $event.instance"
    >
      <template v-if="loading" #loading
        ><span role="progressbar" :aria-label="translate('common.loading')"
          ><MarBusyIndicator class="mar-read-loading-indicator" /></span
      ></template>
      <template v-if="ready && writable" #empty>{{
        translate('marAgentModels.connectorEmpty')
      }}</template>
      <MarTableColumn
        min-width="170"
        prop="name"
        sortable
        :label="translate('marAgentModels.connectorName')"
      >
        <template #default="{ row }"
          ><MarButton link @click="details = row.instance">{{ row.name }}</MarButton>
          <div v-if="row.template?.custom">
            {{ row.template.custom.sourceId }}
          </div></template
        >
      </MarTableColumn>
      <MarTableColumn min-width="96" :label="translate('marAgentModels.connectorVersion')"
        ><template #default="{ row }">{{ row.template?.version ?? '—' }}</template></MarTableColumn
      >
      <MarTableColumn min-width="95" :label="translate('marAgentModels.connectorType')"
        ><template #default="{ row }">{{
          row.template
            ? translate(
                row.template.custom
                  ? 'marAgentModels.connectorCustomType'
                  : 'marAgentModels.connectorBuiltIn'
              )
            : '—'
        }}</template></MarTableColumn
      >
      <MarTableColumn
        min-width="145"
        prop="owner"
        sortable
        :label="translate('marAgentModels.connectorOwnership')"
      />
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
          ><MarTag :type="row.instance[key] ? 'success' : 'info'" effect="plain">{{
            translate(row.instance[key] ? 'marAgentModels.enabled' : 'marAgentModels.disabled')
          }}</MarTag></template
        >
      </MarTableColumn>
      <MarTableColumn
        :min-width="catalog.some((item) => item.custom) ? 340 : 220"
        :label="translate('marAgentModels.actions')"
      >
        <template #default="{ row }">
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
            @click="chooseUpdate(row.id)"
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
      </MarTableColumn>
    </MarTable>
  </section>

  <MarDialog
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    v-if="dialog"
    v-model="dialog"
    :title="
      translate(editing ? 'marAgentModels.connectorEdit' : 'marAgentModels.connectorNewTitle')
    "
    width="min(620px, calc(100vw - 32px))"
  >
    <MarForm
      @submit.prevent="save"
      ref="form"
      :disabled="saving || !writable"
      :model="formModel"
      :rules="rules"
      label-position="top"
    >
      <template v-if="!editing">
        <MarFormItem prop="kind" :label="translate('marAgentModels.connectorKind')">
          <MarSelect
            :model-value="draft.kind"
            :placeholder="translate('marAgentModels.connectorKindPlaceholder')"
            :disabled="saving || !writable"
            :clear-icon="marIcon('clear-input')"
            :suffix-icon="marIcon('chevron-down')"
            @update:model-value="selectType"
          >
            <MarOption
              v-for="item in builtIns"
              :key="item.id"
              :label="translate(item.name)"
              :value="item.id"
            />
            <MarOption :value="customChoice" :label="translate('marAgentModels.connectorCustom')" />
          </MarSelect>
          <MarLink
            v-if="installing && documentationAvailable"
            :icon="marIcon('link')"
            :href="
              localizedDocsPath(
                i18n.global.locale.value,
                'runners/mar-agent#custom-connector-development'
              )
            "
            target="_blank"
            rel="noopener noreferrer"
            >{{ translate('marAgentModels.connectorGuide') }}</MarLink
          >
        </MarFormItem>
        <slot name="owner-picker" />
        <p v-if="duplicate" role="alert">{{ translate('marAgentModels.connectorDuplicate') }}</p>
        <MarFormItem
          v-if="installing"
          prop="file"
          :label="translate('marAgentModels.connectorPackage')"
        >
          <input
            type="file"
            hidden
            ref="packagePicker"
            accept=".zip,application/zip"
            @change="selectPackage"
          />
          <MarButton
            :icon="marIcon('upload')"
            :disabled="saving || !writable"
            @click="packagePicker?.click()"
            >{{ translate('marAgentModels.connectorChoose') }}</MarButton
          >
          <span class="package-name">{{ draft.file?.name }}</span>
          <div class="package-format">{{ translate('marAgentModels.connectorUploadHint') }}</div>
        </MarFormItem>
      </template>
      <template v-if="selectedTemplate && !duplicate">
        <MarFormItem :label="translate('marAgentModels.connectorAllowed')">
          <MarSwitch v-model="draft.enabled" :disabled="saving || !writable" />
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
          <MarSwitch v-model="draft.defaultEnabled" :disabled="saving || !writable" />
        </MarFormItem>
        <ConnectorConfigEditor
          v-if="configSchema"
          v-model="draft.config"
          :schema="configSchema"
          :custom="!!selectedTemplate?.custom"
          :configured="configuredFields"
          :required-fields="[...requiredFields]"
          :credentials="codexCredentials"
          :disabled="saving || !writable"
          @branch-change="form?.clearValidate()"
        /> </template
    ></MarForm>
    <template #footer>
      <MarButton @click="dialog = false">{{ translate('marAgentModels.cancel') }}</MarButton>
      <MarButton
        v-if="writable"
        type="primary"
        :disabled="duplicate"
        :loading="saving"
        @click="save"
        >{{
          translate(editing ? 'marAgentModels.save' : 'marAgentModels.connectorCreate')
        }}</MarButton
      >
    </template>
  </MarDialog>
  <MarDialog
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    v-if="details"
    :model-value="true"
    :title="translate('marAgentModels.connectorDetails')"
    width="min(720px, calc(100vw - 32px))"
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
        ownerLabel(details)
      }}</MarDescriptionsItem>
      <MarDescriptionsItem :label="translate('marAgentModels.connectorVersion')">{{
        templateFor(details)?.version ?? '—'
      }}</MarDescriptionsItem>
      <MarDescriptionsItem :label="translate('marAgentModels.connectorCapabilities')">{{
        templateFor(details)?.capabilities.join(' · ') ?? '—'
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
      <MarDescriptionsItem v-for="key in detailSecrets" :key="key" :label="fieldName(key)">{{
        translate('marAgentModels.connectorSecretConfigured')
      }}</MarDescriptionsItem>
    </MarDescriptions>
    <template #footer
      ><MarButton @click="closeDetails">{{
        translate('marAgentModels.close')
      }}</MarButton></template
    >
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
.package-name {
  margin-inline-start: 0.5rem;
  overflow-wrap: anywhere;
}
.package-format {
  width: 100%;
  color: var(--mar-text-secondary);
}
</style>
