<script setup lang="ts">
import { createListReadFeedback } from '../../service/management-page-feedback.js';
import ManagementReadFailure from './ManagementReadFailure.vue';
import ManagementScope from '../settings/ManagementScope.vue';
import { createOwnershipFilter } from '../settings/ownership-filter.js';
import '../../styles/management-detail.css';
import { computed, onBeforeUnmount, onMounted, reactive, ref, useId, watch } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import { MarDescriptions, MarDescriptionsItem } from '@myagentroam/mar-ui/descriptions';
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
  ConnectorConfigSchema,
  ConnectorCreate,
  ConnectorInstance,
  ConnectorTemplate,
  ResourceOwnership
} from '@myagentroam/protocol';
import { connectorUploadLimits } from '@myagentroam/protocol';
import { createConnectorManagementService } from '../../service/connector-management-service.js';
import { createCodexCredentialManagementService } from '../../service/codex-credential-management-service.js';
import type { CodexCredentialSummary } from '@myagentroam/protocol';
import {
  networkProxySelectionFrom,
  proxySelectionError,
  type NetworkProxySelection
} from '../../model/network-proxy-selection.js';
import type { NetworkProxyReference } from '@myagentroam/protocol';
import ConnectorConfigEditor from './ConnectorConfigEditor.vue';
import { translate, localizedDocsPath, i18n } from '../../service/locale-preference-service';
import { showMessage } from '../../service/message-feedback-service';
import { MarMessageBox } from '../../service/message-box-service';
import { errorMessage } from '../../util/workbench-presentation';

const props = defineProps<{
  organizationScope?: boolean;
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
  writable: boolean;
  ownership?: (() => ResourceOwnership | undefined) | undefined;
  ownershipContext?: Readonly<Record<string, unknown>> | undefined;
  ownershipRules?: FormRules | undefined;
  prepareOwnership?: (() => Promise<void>) | undefined;
  ownershipLabel?: ((ownership: ResourceOwnership) => string) | undefined;
}>();
const {
  scopes: managementScopes,
  scope: managementScope,
  matches
} = createOwnershipFilter(() => props.organizationScope === true);

// The list owns manageable instances. The catalog supplies creation choices and editor schemas only.
const service = createConnectorManagementService(props.request);
const credentialService = createCodexCredentialManagementService(props.request);
const catalog = ref<readonly ConnectorTemplate[]>([]);
const instances = ref<readonly ConnectorInstance[]>([]);
const credentials = ref<readonly CodexCredentialSummary[]>([]);
const loading = ref(false);
const listFeedback = createListReadFeedback();
const ready = listFeedback.ready;
const saving = ref(false);
const dialog = ref(false);
const builtIns = computed(() => catalog.value.filter((item) => !item.custom));
const selectedTemplate = ref<ConnectorTemplate>();
const customChoice = ':custom';
const installing = computed(() => draft.kind === customChoice);
// A ZIP request publishes immediately; dismissal cannot undo a submitted upload.
let lifetime = new AbortController();
const duplicate = computed(
  () =>
    !editing.value &&
    !installing.value &&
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
const openingId = ref<string>();
// Keep sensitive baselines local to the current editor, never on a row or details object.
let savedProxies: Record<string, string> = {};
let savedReferences: Record<string, NetworkProxyReference> = {};
// A new template, owner or authentication branch must not reuse inactive proxy drafts.
const configEpoch = ref(0);
const selections = ref<Record<string, NetworkProxySelection>>({});
const proxyOwnership = computed(() => {
  try {
    return editing.value?.ownership ?? props.ownership?.();
  } catch {
    return null;
  }
});
function changeProxy(key: string, selection: NetworkProxySelection) {
  selections.value[key] = selection;
  draft.config[key] = selection.kind === 'INLINE' ? selection.socks5Url : null;
  // Both resource and direct modes store null in config, so switching between them may not trigger field validation.
  if (selection.kind === 'DIRECT' || (selection.kind === 'RESOURCE' && selection.reference.id))
    form.value?.clearValidate('config.' + key);
}

function cancelOpening() {
  if (!openingId.value) return;
  sequence++;
  openingId.value = undefined;
}
watch(
  () => props.writable,
  (writable) => {
    if (!writable) {
      cancelOpening();
      dialog.value = false;
    }
  },
  { flush: 'sync' }
);
const documentationAvailable = useDocumentationAvailability();
const packagePicker = ref<HTMLInputElement>();
const packageHintId = useId();
const updatingId = ref<string>();
let listSequence = 0;
let disposed = false;
function chooseUpdate(instanceId: string) {
  if (!props.writable) return;
  cancelOpening();
  clearDraft();
  sequence++;
  updatingId.value = instanceId;
  draft.kind = customChoice;
  dialog.value = true;
}
function packageError(file: File | undefined) {
  if (!file) return translate('marAgentModels.connectorRequired');
  if (
    !file.name.toLowerCase().endsWith('.zip') ||
    file.size > connectorUploadLimits.bytes ||
    file.size === 0
  )
    return translate('marAgentModels.connectorUploadHint');
}
function selectPackage() {
  const picker = packagePicker.value;
  if (!picker) return;
  draft.file = picker.files?.[0];
  picker.value = '';
  void form.value?.validateField('file').catch(() => false);
}
const codexCredentials = computed(() =>
  credentials.value.filter((credential) => credential.type === 'CODEX_OAUTH')
);
const configSchema = computed(() => selectedTemplate.value?.configSchema);
const formModel = computed(() => ({
  ...draft,
  ...props.ownershipContext
}));
function matchingBranch(
  schema: ConnectorConfigSchema | undefined,
  values: Record<string, string | boolean | null>
) {
  return schema?.oneOf?.find((branch) =>
    Object.entries(branch.properties).every(
      ([key, field]) => field.const === undefined || values[key] === field.const
    )
  );
}
const currentBranch = computed(
  () => matchingBranch(configSchema.value, draft.config) ?? configSchema.value?.oneOf?.[0]
);
const requiredFields = computed(
  () => new Set(currentBranch.value?.required ?? configSchema.value?.required ?? [])
);
const activeFields = computed(() =>
  Object.entries(currentBranch.value?.properties ?? configSchema.value?.properties ?? {})
);
// Custom packages report both binding aliases and field names. Only a write-only field
// can retain a missing value; a binding may share its name with an unrelated public option.
function savedFields(instance: ConnectorInstance, template: ConnectorTemplate | undefined) {
  if (template?.custom) {
    const fields =
      matchingBranch(template.configSchema, instance.config)?.properties ??
      template.configSchema?.properties ??
      {};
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
  if (currentBranch.value !== matchingBranch(configSchema.value, editing.value.config)) return {};
  return savedFields(editing.value, selectedTemplate.value);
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
          const selection = selections.value[key];
          if (field.format === 'socks5-url' && selection) {
            const error = proxySelectionError(selection);
            if (error) return callback(new Error(translate(error)));
            if (selection.kind === 'RESOURCE') return callback();
          }
          const current = typeof value === 'string' ? value : '';
          const required = requiredFields.value.has(key);
          const keepConfigured =
            field.writeOnly &&
            field.format !== 'socks5-url' &&
            configuredFields.value[key] === true &&
            !current.length;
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
          if (current.length > 0 && field.writeOnly && field.enum && !field.enum.includes(current))
            return callback(new Error(translate('marAgentModels.connectorValueInvalid')));
          callback();
        },
        trigger: ['blur', 'change']
      }
    ];
  }
  return result;
});

// Only an explicit refresh supersedes an editor. Earlier writes may finish during a new read.
function refresh() {
  cancelOpening();
  return load();
}

async function load(afterWrite = false): Promise<void> {
  const requestId = ++listSequence;
  loading.value = !afterWrite;
  try {
    const [templates, configured] = await Promise.all([service.catalog(), service.instances()]);
    if (requestId !== listSequence) return;
    catalog.value = templates;
    instances.value = configured;
    listFeedback.succeeded();
  } catch (error) {
    if (requestId === listSequence) {
      listFeedback.rejected(error, afterWrite);
      if (listFeedback.failed.value) {
        lifetime.abort();
        lifetime = new AbortController();
        sequence++;
        openingId.value = undefined;
        dialog.value = false;
        closeDetails();
        catalog.value = [];
        instances.value = [];
      }
    }
  } finally {
    if (requestId === listSequence) loading.value = false;
  }
}

function clearDraft(): void {
  configEpoch.value++;
  updatingId.value = undefined;
  draft.kind = '';
  savedProxies = {};
  savedReferences = {};
  selections.value = {};
  draft.file = undefined;
  credentials.value = [];
  selectedTemplate.value = undefined;
  draft.enabled = true;
  draft.defaultEnabled = true;
  draft.config = {};
}

async function startCreate() {
  cancelOpening();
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
    configEpoch.value++;
    for (const [key, field] of activeFields.value) {
      if (field.writeOnly || field.format === 'codex-credential') {
        delete draft.config[key];
        delete selections.value[key];
        form.value?.clearValidate(`config.${key}`);
      }
    }
  }
);
function restoreProxies() {
  configEpoch.value++;
  selections.value = {};
  for (const [key, field] of activeFields.value) {
    if (field.format === 'socks5-url' && configuredFields.value[key])
      changeProxy(
        key,
        networkProxySelectionFrom({
          socks5Url: savedProxies[key],
          networkProxy: savedReferences[key]
        })
      );
  }
}
function changeBranch() {
  restoreProxies();
  form.value?.clearValidate();
}
// Opening details via either the row or its keyboard action supersedes a pending editor.
watch(details, cancelOpening, { flush: 'sync' });
async function open(template: ConnectorTemplate, instance?: ConnectorInstance): Promise<void> {
  if (!props.writable) return;
  cancelOpening();
  const current = ++sequence;
  if (instance) {
    const saved = savedFields(instance, template);
    const schema = template.configSchema;
    const fields = matchingBranch(schema, instance.config)?.properties ?? schema?.properties ?? {};
    const proxies = Object.keys(fields).filter(
      (key) => fields[key]?.format === 'socks5-url' && saved[key]
    );
    if (proxies.length) {
      openingId.value = instance.id;
      try {
        const result = await service.connectionDetails(instance.id);
        if (current !== sequence) return;
        const latest = instances.value.find((item) => item.id === instance.id);
        if (
          !latest ||
          latest.unavailable ||
          latest.revision !== instance.revision ||
          templateFor(latest)?.version !== template.version ||
          result.revision !== instance.revision ||
          proxies.some((key) => !result.proxies[key] && !result.networkProxies?.[key])
        ) {
          showMessage(translate('marAgentModels.connectorRefreshRequired'), 'warning');
          return;
        }
        savedProxies = result.proxies;
        savedReferences = result.networkProxies ?? {};
      } catch (error) {
        if (current === sequence) showMessage(errorMessage(error), 'error', error);
        return;
      } finally {
        if (current === sequence) openingId.value = undefined;
      }
    }
  }
  selectedTemplate.value = template;
  editing.value = instance;
  closeDetails();
  if (instance) {
    draft.enabled = instance.enabled;
    draft.defaultEnabled = instance.defaultEnabled;
    draft.config = { ...instance.config };
    restoreProxies();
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
    if (updatingId.value) {
      if (!draft.file) return;
      await service.upload(draft.file, { instanceId: updatingId.value });
      if (active()) {
        dialog.value = false;
        showMessage(translate('marAgentModels.connectorUpdated'), 'success');
      }
      if (!disposed) void load(true);
      return;
    }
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
      await load(true);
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
    const networkProxyIds: Record<string, string> = {};
    for (const [key, field] of activeFields.value) {
      if (field.const !== undefined) config[key] = field.const;
      else if (field.format === 'socks5-url') {
        const selected = selections.value[key];
        if (selected?.kind === 'RESOURCE') {
          if (!configuredFields.value[key] || selected.reference.id !== savedReferences[key]?.id)
            networkProxyIds[key] = selected.reference.id;
          continue;
        }
        const proxy = selected?.kind === 'INLINE' ? selected.socks5Url.trim() : null;
        if (proxy !== (configuredFields.value[key] ? savedProxies[key] : null)) config[key] = proxy;
      } else if (field.writeOnly) {
        const entered = draft.config[key];
        if (typeof entered === 'string' && entered.length > 0) config[key] = entered;
        else if (instance === undefined && requiredFields.value.has(key)) config[key] = null;
      } else if (draft.config[key] !== undefined) config[key] = draft.config[key]!;
    }
    if (instance === undefined) {
      const input: ConnectorCreate = {
        packageId: template.id,
        configVersion: template.configVersion,
        enabled: draft.enabled,
        defaultEnabled: draft.defaultEnabled,
        config,
        ...(Object.keys(networkProxyIds).length ? { networkProxyIds } : {}),
        ...(ownership === undefined ? {} : { ownership })
      };
      await service.create(input);
      if (active()) managementScope.value = ownership?.ownerType ?? 'PERSONAL';
    } else {
      await service.update(instance.id, {
        expectedRevision: instance.revision,
        ...(template.custom ? { expectedVersion: template.version } : {}),
        configVersion: template.configVersion,
        enabled: draft.enabled,
        defaultEnabled: draft.defaultEnabled,
        config,
        ...(Object.keys(networkProxyIds).length ? { networkProxyIds } : {})
      });
    }
    if (active()) {
      dialog.value = false;
      showMessage(translate('marAgentModels.connectorSaved'), 'success');
    }
    if (!disposed) void load(true);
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
      translate('marAgentModels.connectorRemoveConfirm', { name: instance.packageId }),
      translate('marAgentModels.connectorRemoveTitle'),
      {
        type: 'danger',
        confirmButtonText: translate('marAgentModels.remove'),
        signal: lifetime.signal,
        submit: async () => {
          if (!props.writable) throw 'cancel';
          await service.remove(instance.id, instance.revision);
        }
      }
    );
    if (!disposed) {
      instances.value = instances.value.filter((row) => row.id !== instance.id);
      showMessage(translate('common.deleted'), 'success');
      void load(true);
    }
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
  instances.value.filter(matches).map((instance) => {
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
function status(instance: ConnectorInstance) {
  if (instance.unavailable) return 'marAgentModels.connectorUnavailable';
  if (instance.pendingConfiguration) return 'marAgentModels.connectorPending';
  return 'marAgentModels.connectorSecretConfigured';
}
function closeDetails() {
  details.value = undefined;
}
const detailFields = computed(() => {
  const instance = details.value;
  if (!instance) return [];
  const template = templateFor(instance);
  const schema = template?.configSchema;
  const definitions =
    matchingBranch(schema, instance.config)?.properties ?? schema?.properties ?? {};
  const saved = savedFields(instance, template);
  const values = { ...instance.config };
  // Bindings can use aliases. Show each configured field only once, never its credential reference.
  for (const [key, field] of Object.entries(definitions)) {
    if ((field.writeOnly && saved[key]) || (field.format === 'codex-credential' && values[key]))
      values[key] = translate('marAgentModels.connectorSecretConfigured');
  }
  return Object.entries(values).map(([key, value]) => {
    const field = definitions[key];
    const label = !field
      ? key
      : template?.custom
        ? field['x-labelKey']
        : translate(field['x-labelKey']);
    const option = `connectors.options.${value}`;
    const localized =
      !template?.custom && (field?.const !== undefined || field?.enum) && i18n.global.te(option);
    return { key, label, value: localized ? translate(option) : value };
  });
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
  lifetime.abort();
  sequence++;
  listSequence++;
  disposed = true;
  clearDraft();
});
</script>

<template>
  <section class="connector-management">
    <ManagementScope v-model="managementScope" resource="connector" :scopes="managementScopes" />
    <div class="mar-table-actions">
      <MarButton :icon="marIcon('refresh')" :disabled="loading" @click="refresh">{{
        translate('marAgentModels.refresh')
      }}</MarButton>
      <MarButton
        v-if="writable"
        type="primary"
        :disabled="!ready"
        :icon="marIcon('plus')"
        @click="startCreate"
        >{{ translate('marAgentModels.connectorNew') }}</MarButton
      >
    </div>
    <p v-if="listFeedback.stale.value" class="mar-list-stale" role="status">
      {{ translate('common.listStale') }}
    </p>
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
      <template v-if="listFeedback.failed.value" #empty
        ><ManagementReadFailure @retry="refresh()"
      /></template>
      <template v-else-if="ready && writable" #empty>{{
        translate('marAgentModels.connectorEmpty')
      }}</template>
      <MarTableColumn
        min-width="170"
        prop="name"
        sortable
        :label="translate('marAgentModels.connectorName')"
      >
        <template #default="{ row }">
          <MarButton link class="connector-name" @click="details = row.instance">{{
            row.name
          }}</MarButton>
        </template>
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
            key === 'enabled' ? 'marAgentModels.enabled' : 'marAgentModels.connectorDefaultEnabled'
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
          <div class="mar-row-actions" @click.stop="cancelOpening">
            <MarButton
              v-if="writable && row.template && !row.instance.unavailable"
              :loading="openingId === row.id"
              link
              :icon="marIcon('edit')"
              @click.stop="open(row.template, row.instance)"
              >{{ translate('marAgentModels.edit') }}</MarButton
            >
            <MarButton
              v-if="writable && row.template?.custom"
              link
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
          </div>
        </template>
      </MarTableColumn>
    </MarTable>
  </section>

  <MarDialog
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    v-if="dialog"
    v-model="dialog"
    :doing="saving"
    :title="
      translate(
        updatingId
          ? 'marAgentModels.connectorUpdate'
          : editing
            ? 'marAgentModels.connectorEdit'
            : 'marAgentModels.connectorNew'
      )
    "
    width="min(620px, calc(100vw - 32px))"
  >
    <MarForm
      @submit.prevent="save"
      ref="form"
      scroll-to-error
      :disabled="saving || !writable"
      :model="formModel"
      :rules="rules"
      label-position="top"
    >
      <template v-if="!updatingId && !editing">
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
      </template>
      <MarFormItem
        v-if="installing"
        v-slot="{ errorId }"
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
          :aria-invalid="errorId ? true : undefined"
          :aria-describedby="errorId ? [packageHintId, errorId].join(' ') : packageHintId"
          @click="packagePicker?.click()"
          >{{ translate('marAgentModels.connectorChoose') }}</MarButton
        >
        <span class="package-name">{{ draft.file?.name }}</span>
        <div :id="packageHintId" class="mar-form-hint">
          {{ translate('marAgentModels.connectorUploadHint') }}
        </div>
      </MarFormItem>
      <template v-if="selectedTemplate && !duplicate">
        <MarFormItem :label="translate('marAgentModels.enabled')">
          <MarSwitch v-model="draft.enabled" :disabled="saving || !writable" />
        </MarFormItem>
        <MarFormItem :label="translate('marAgentModels.connectorDefaultEnabled')">
          <MarSwitch v-model="draft.defaultEnabled" :disabled="saving || !writable" />
        </MarFormItem>
        <ConnectorConfigEditor
          v-if="configSchema"
          :key="configEpoch"
          v-model="draft.config"
          :request="request"
          :ownership="proxyOwnership"
          :ownership-label="ownershipLabel"
          :selections="selections"
          @proxy="changeProxy"
          :schema="configSchema"
          :custom="!!selectedTemplate?.custom"
          :configured="configuredFields"
          :required-fields="[...requiredFields]"
          :credentials="codexCredentials"
          :disabled="saving || !writable"
          @branch-change="changeBranch"
        /> </template
    ></MarForm>
    <template #footer>
      <MarButton :disabled="saving" @click="dialog = false">{{
        translate('marAgentModels.cancel')
      }}</MarButton>
      <MarButton
        v-if="writable"
        type="primary"
        :disabled="duplicate"
        :loading="saving"
        @click="save"
        >{{
          translate(
            updatingId
              ? 'marAgentModels.connectorUpdate'
              : editing
                ? 'marAgentModels.save'
                : 'marAgentModels.connectorCreate'
          )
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
    <MarDescriptions class="mar-detail-descriptions" :column="1" border>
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
      <MarDescriptionsItem
        v-for="key in ['enabled', 'defaultEnabled'] as const"
        :key="key"
        :label="
          translate(
            key === 'enabled' ? 'marAgentModels.enabled' : 'marAgentModels.connectorDefaultEnabled'
          )
        "
      >
        <MarTag :type="details[key] ? 'success' : 'info'" effect="plain">{{
          translate(details[key] ? 'marAgentModels.enabled' : 'marAgentModels.disabled')
        }}</MarTag>
      </MarDescriptionsItem>
      <MarDescriptionsItem v-for="field in detailFields" :key="field.key" :label="field.label">
        {{ field.value }}
      </MarDescriptionsItem>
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
  --management-scope-parent-gap: 0.75rem;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--management-scope-parent-gap);
  min-width: 0;
}
.connector-name {
  --mar-ui-button-fg: var(--mar-ui-text-primary);
  --mar-ui-button-hover-fg: var(--mar-ui-button-fg);
  font: inherit;
}
.mar-row-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.75rem;
}
.package-name {
  margin-inline-start: 0.5rem;
  overflow-wrap: anywhere;
}
</style>
