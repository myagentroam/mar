<script setup lang="ts">
import { createListReadFeedback } from '../../service/management-page-feedback.js';
import ManagementReadFailure from './ManagementReadFailure.vue';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarAlert } from '@myagentroam/mar-ui/alert';
import { MarInputNumber } from '@myagentroam/mar-ui/input-number';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarSelect, MarOption } from '@myagentroam/mar-ui/select';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarSwitch } from '@myagentroam/mar-ui/switch';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { showMessage } from '../../service/message-feedback-service.js';

import { MarIcon, marIcon } from '@myagentroam/mar-ui/icons';
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { createManagementFormService } from '../../service/management-form-service.js';
import { translate } from '../../service/locale-preference-service';
import {
  createSystemConfigurationService,
  type SystemSettingDefinition
} from '../../service/system-configuration-service';
import { errorMessage } from '../../util/workbench-presentation';
import SearxngPreferences from './SearxngPreferences.vue';
import MailTemplateManagement from './MailTemplateManagement.vue';
const props = defineProps<{
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly writable: boolean;
  readonly settings?: readonly SystemSettingDefinition[];
}>();
const service = createSystemConfigurationService(props.request, props.settings);
const urlForm = ref<FormInstance>();
const smtpForm = ref<FormInstance>();
const smtpValidationError = ref('');
const smtpDialogOpen = ref(false);
const smtpSetting = service.settings.find((setting) => setting.key === 'mail-smtp')!;
const smtpEnabled = ref(false);
const smtpModel = reactive({
  host: '',
  port: 587,
  tls: 'STARTTLS' as 'TLS' | 'STARTTLS',
  from: '',
  fromName: '',
  username: '',
  password: ''
});
let savedSmtpUsername = '';
const smtpRules: FormRules = {
  host: [
    {
      required: true,
      pattern: /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/u,
      message: translate('generated.systemConfigurationPage.smtpHostInvalid'),
      trigger: 'blur'
    }
  ],
  port: [
    {
      type: 'integer',
      min: 1,
      max: 65535,
      required: true,
      message: translate('generated.systemConfigurationPage.smtpPortInvalid'),
      trigger: 'change'
    }
  ],
  tls: [{ required: true, trigger: 'change' }],
  from: [
    {
      required: true,
      pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/u,
      message: translate('generated.systemConfigurationPage.smtpFromInvalid'),
      trigger: 'blur'
    }
  ],
  fromName: [
    {
      max: 128,
      pattern: /^[^\r\n]*$/u,
      message: translate('generated.systemConfigurationPage.smtpFromNameInvalid'),
      trigger: 'blur'
    }
  ],
  username: [
    {
      max: 320,
      pattern: /^[^\r\n]*$/u,
      message: translate('generated.systemConfigurationPage.smtpUsernameInvalid'),
      trigger: 'blur'
    }
  ],
  password: [
    {
      validator: (_rule, value: unknown, callback) =>
        callback(
          typeof value === 'string' &&
            value.length <= 1024 &&
            (smtpModel.username === ''
              ? value === ''
              : value !== '' || smtpModel.username === savedSmtpUsername)
            ? undefined
            : new Error(translate('generated.systemConfigurationPage.smtpPasswordInvalid'))
        ),
      trigger: 'blur'
    }
  ]
};
const urlRules: FormRules = {
  url: [
    {
      validator: (_rule, value: unknown, callback) => {
        const setting = service.settings.find((item) => item.key === service.editingKey.value);
        callback(
          setting && service.validValue(setting, value)
            ? undefined
            : new Error(
                translate(
                  setting?.type === 'registry'
                    ? 'generated.systemConfigurationPage.nodeUpgradeRegistryInvalid'
                    : 'generated.systemConfigurationPage.htmlPreviewOriginInvalid'
                )
              )
        );
      },
      trigger: 'change'
    }
  ]
};
const { snapshot, drafts, editingKey, savingKey, loading, beginEdit, cancelEdit } = service;
const { saving, submit, confirm, isActive } = createManagementFormService(
  () => props.writable,
  () => loading.value || savingKey.value !== null
);
const pending = computed(() => saving.value || savingKey.value !== null);
watch(
  () => props.writable,
  (allowed) => {
    if (!allowed && editingKey.value === 'searxng') {
      // Revocation invalidates the draft even when the submitted write is still settling.
      editingKey.value = null;
      drafts.value = { ...snapshot.value };
    }
  },
  { flush: 'sync' }
);
async function saveSearch(config: string) {
  if (!props.writable || pending.value || editingKey.value !== 'searxng') return;
  service.setDraft('searxng', config);
  if (drafts.value.searxngConfiguration !== config) {
    showMessage(translate('generated.systemConfigurationPage.searchTooLarge'), 'error');
    return;
  }
  await persist('searxng');
}

const listFeedback = createListReadFeedback();

const rows = computed(() =>
  service.settings.map((setting) => ({
    ...setting,
    name: translate(setting.nameKey),
    description: translate(setting.descriptionKey)
  }))
);
watch(smtpDialogOpen, (open) => {
  smtpValidationError.value = '';
  if (!open) {
    smtpModel.password = '';
    savedSmtpUsername = '';
    cancelEdit('mail-smtp');
  }
});
function numberDraft(field: string): number | undefined {
  const value = drafts.value[field];
  return typeof value === 'number' ? value : undefined;
}

function urlDraft(field: string): string {
  const value = drafts.value[field];
  return typeof value === 'string' ? value : '';
}

function openSmtpDialog(): void {
  if (!props.writable) return;
  beginEdit('mail-smtp');
  if (editingKey.value !== 'mail-smtp') return;
  const config = JSON.parse(String(snapshot.value.smtpConfiguration)) as Partial<typeof smtpModel>;
  smtpEnabled.value = Object.keys(config).length > 0;
  Object.assign(smtpModel, {
    host: config.host ?? '',
    port: config.port ?? 587,
    tls: config.tls ?? 'STARTTLS',
    from: config.from ?? '',
    fromName: config.fromName ?? '',
    username: config.username ?? '',
    password: ''
  });
  savedSmtpUsername = config.username ?? '';
  smtpDialogOpen.value = editingKey.value === 'mail-smtp';
}

async function load(): Promise<void> {
  try {
    await service.load();
    if (isActive()) listFeedback.succeeded();
  } catch (error) {
    if (!isActive()) return;
    listFeedback.rejected(error);
  }
}

async function save(key: string): Promise<void> {
  if (!props.writable || pending.value || editingKey.value !== key) return;
  if (key === 'html-preview-origin' || key === 'node-upgrade-registry')
    return submit(urlForm, undefined, () => persist(key));
  if (key !== 'mail-smtp') return persist(key);
  smtpValidationError.value = '';
  if (smtpEnabled.value) {
    return submit(smtpForm, smtpDialogOpen, async () => {
      const config = JSON.stringify({ ...smtpModel });
      if (!service.validValue(smtpSetting, config)) {
        smtpValidationError.value = translate('generated.systemConfigurationPage.smtpInvalid');
        return;
      }
      service.setDraft(key, config);
      await persist(key);
    });
  }
  if (snapshot.value.smtpConfiguration !== '{}') {
    try {
      if (
        !(await confirm(
          translate('generated.systemConfigurationPage.smtpDisableConfirmation'),
          translate('generated.systemConfigurationPage.smtpDisableTitle'),
          {
            type: 'danger',
            submit: async () => {
              if (!smtpDialogOpen.value || smtpEnabled.value || editingKey.value !== key)
                throw 'cancel';
              service.setDraft(key, '{}');
              if (!(await service.save(key))) throw 'cancel';
            },
            confirmButtonText: translate('generated.systemConfigurationPage.smtpDisableTitle'),
            cancelButtonText: translate('common.cancel')
          }
        ))
      )
        return;
      smtpDialogOpen.value = false;
      showMessage(
        translate('generated.systemConfigurationPage.systemConfigurationSaved'),
        'success'
      );
      return;
    } catch (error) {
      if (error !== 'cancel' && error !== 'close') saveError(error);
      return;
    }
  }
  if (!smtpDialogOpen.value || smtpEnabled.value || editingKey.value !== key) return;
  service.setDraft(key, '{}');
  await persist(key);
}

async function persist(key: string): Promise<void> {
  try {
    if ((await service.save(key)) && isActive()) {
      if (key === 'mail-smtp') smtpDialogOpen.value = false;
      showMessage(
        translate('generated.systemConfigurationPage.systemConfigurationSaved'),
        'success'
      );
    }
  } catch (error) {
    saveError(error);
  }
}
function saveError(error: unknown) {
  if (!isActive()) return;
  showMessage(
    error instanceof Error
      ? errorMessage(error)
      : translate('generated.systemConfigurationPage.unableToSaveSystemConfiguration'),
    'error',
    error
  );
}

onMounted(() => {
  void load();
});
</script>
<template>
  <section class="mar-management-page">
    <div class="mar-table-actions">
      <MarButton :icon="marIcon('refresh')" :disabled="loading || pending" @click="load">{{
        translate('generated.systemConfigurationPage.refresh')
      }}</MarButton>
    </div>
    <MarTable :data="listFeedback.ready.value ? rows : []" row-key="key" :aria-busy="loading">
      <template v-if="listFeedback.failed.value" #empty
        ><ManagementReadFailure @retry="load()"
      /></template>
      <template v-if="loading" #loading
        ><span role="progressbar" :aria-label="translate('common.loading')"
          ><MarBusyIndicator class="mar-read-loading-indicator" /></span
      ></template>
      <MarTableColumn
        prop="name"
        :label="translate('generated.systemConfigurationPage.setting')"
        min-width="180"
      />
      <MarTableColumn
        prop="description"
        :label="translate('generated.systemConfigurationPage.description')"
        min-width="320"
      />
      <MarTableColumn :label="translate('generated.systemConfigurationPage.value')" min-width="180">
        <template #default="{ row }">
          <MarInputNumber
            v-if="row.type === 'number' && editingKey === row.key"
            :model-value="numberDraft(row.field)"
            :placeholder="
              row.placeholderKey === undefined ? undefined : translate(row.placeholderKey)
            "
            :min="row.min"
            :max="row.max"
            :disabled="pending || !writable"
            @update:model-value="service.setDraft(row.key, $event)"
            ><template #decrease-icon><MarIcon name="subtract" /></template
            ><template #increase-icon><MarIcon name="plus" /></template
          ></MarInputNumber>
          <span v-else-if="row.type === 'number'">{{ snapshot[row.field] }}</span>
          <MarForm
            v-else-if="(row.type === 'origin' || row.type === 'registry') && editingKey === row.key"
            ref="urlForm"
            scroll-to-error
            :disabled="pending || !writable"
            @submit.prevent="save(row.key)"
            :model="{ url: drafts[row.field] }"
            :rules="urlRules"
          >
            <MarFormItem prop="url" class="url-setting-form">
              <MarInput
                :model-value="urlDraft(row.field)"
                :aria-label="row.name"
                autocomplete="off"
                inputmode="url"
                :placeholder="
                  row.type === 'registry' ? row.initialValue : translate(row.placeholderKey)
                "
                @update:model-value="service.setDraft(row.key, $event)"
              />
            </MarFormItem>
            <MarButton
              v-if="row.type === 'registry'"
              link
              native-type="button"
              :disabled="!writable || pending || drafts[row.field] === row.initialValue"
              @click="service.setDraft(row.key, row.initialValue)"
              >{{ translate('generated.systemConfigurationPage.restoreRegistry') }}</MarButton
            >
          </MarForm>
          <span v-else-if="row.type === 'registry'" class="registry-value">{{
            snapshot[row.field]
          }}</span>
          <span v-else-if="row.type === 'origin'">{{
            snapshot[row.field] ||
            translate('generated.systemConfigurationPage.htmlPreviewCurrentOrigin')
          }}</span>
          <span v-else-if="row.type === 'json'">-</span>
          <MarSwitch
            v-else
            :model-value="drafts[row.field] === true"
            :disabled="editingKey !== row.key || !writable || pending"
            @update:model-value="service.setDraft(row.key, $event)"
          />
        </template>
      </MarTableColumn>
      <MarTableColumn
        :label="translate('generated.systemConfigurationPage.actions')"
        min-width="220"
      >
        <template #default="{ row }">
          <MarButton
            v-if="row.key === 'searxng'"
            link
            :icon="marIcon('edit')"
            :disabled="!writable || loading || pending || editingKey !== null"
            @click="beginEdit(row.key)"
            >{{ translate('generated.systemConfigurationPage.searchConfigure') }}</MarButton
          >
          <MarButton
            v-else-if="editingKey !== row.key || row.type === 'json'"
            link
            :icon="marIcon('edit')"
            :disabled="!writable || pending || editingKey !== null"
            @click="row.type === 'json' ? openSmtpDialog() : beginEdit(row.key)"
          >
            {{ translate('generated.systemConfigurationPage.edit') }}
          </MarButton>
          <template v-else>
            <MarButton
              link
              type="primary"
              :icon="marIcon('check')"
              :loading="savingKey === row.key"
              :disabled="!writable || pending"
              @click="save(row.key)"
            >
              {{ translate('generated.systemConfigurationPage.save') }}
            </MarButton>
            <MarButton
              link
              :icon="marIcon('close')"
              :disabled="pending"
              @click="cancelEdit(row.key)"
            >
              {{ translate('common.cancel') }}
            </MarButton>
          </template>
        </template>
      </MarTableColumn>
    </MarTable>
    <SearxngPreferences
      v-if="editingKey === 'searxng'"
      :request="request"
      :initial="String(snapshot.searxngConfiguration ?? '{}')"
      :pending="pending"
      :writable="writable"
      @cancel="cancelEdit('searxng')"
      @save="saveSearch"
    />
    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="smtpDialogOpen"
      v-model="smtpDialogOpen"
      :title="translate('generated.systemConfigurationPage.smtp')"
      width="min(620px, calc(100vw - 32px))"
      :doing="pending"
      append-to-body
    >
      <div class="smtp-toggle">
        <span>{{ translate('generated.systemConfigurationPage.smtpEnable') }}</span>
        <MarSwitch
          v-model="smtpEnabled"
          :disabled="pending || !writable"
          :aria-label="translate('generated.systemConfigurationPage.smtpEnable')"
        />
      </div>
      <MarForm
        v-if="smtpEnabled"
        ref="smtpForm"
        :disabled="pending || !writable"
        @submit.prevent="save('mail-smtp')"
        scroll-to-error
        :model="smtpModel"
        :rules="smtpRules"
        label-position="top"
        class="smtp-form"
      >
        <MarAlert
          v-if="smtpValidationError"
          :title="smtpValidationError"
          type="error"
          :closable="false"
        />
        <MarFormItem :label="translate('generated.systemConfigurationPage.smtpHost')" prop="host">
          <MarInput v-model="smtpModel.host" maxlength="253" autocomplete="off" />
        </MarFormItem>
        <div class="smtp-form__pair mar-ui-form-grid">
          <MarFormItem :label="translate('generated.systemConfigurationPage.smtpPort')" prop="port">
            <MarInputNumber
              v-model="smtpModel.port"
              :aria-label="translate('generated.systemConfigurationPage.smtpPort')"
              :min="1"
              :max="65535"
              :controls="false"
            />
          </MarFormItem>
          <MarFormItem :label="translate('generated.systemConfigurationPage.smtpTls')" prop="tls">
            <MarSelect
              v-model="smtpModel.tls"
              :clear-icon="marIcon('clear-input')"
              :suffix-icon="marIcon('chevron-down')"
            >
              <MarOption label="STARTTLS" value="STARTTLS" />
              <MarOption label="TLS" value="TLS" />
            </MarSelect>
          </MarFormItem>
        </div>
        <MarFormItem :label="translate('generated.systemConfigurationPage.smtpFrom')" prop="from">
          <MarInput v-model="smtpModel.from" maxlength="320" autocomplete="off" />
        </MarFormItem>
        <MarFormItem
          :label="translate('generated.systemConfigurationPage.smtpFromName')"
          prop="fromName"
        >
          <MarInput v-model="smtpModel.fromName" maxlength="128" autocomplete="off" />
        </MarFormItem>
        <MarFormItem
          :label="translate('generated.systemConfigurationPage.smtpUsername')"
          prop="username"
        >
          <MarInput v-model="smtpModel.username" maxlength="320" autocomplete="off" />
        </MarFormItem>
        <MarFormItem
          :label="translate('generated.systemConfigurationPage.smtpPassword')"
          prop="password"
        >
          <MarInput
            v-model="smtpModel.password"
            type="password"
            maxlength="1024"
            autocomplete="new-password"
            :placeholder="
              savedSmtpUsername === smtpModel.username && savedSmtpUsername
                ? translate('generated.systemConfigurationPage.smtpPasswordKeep')
                : undefined
            "
          />
        </MarFormItem>
      </MarForm>
      <div class="smtp-template-row">
        <MailTemplateManagement :request="request" :writable="writable && !pending" />
      </div>
      <p class="smtp-dialog-hint">
        {{ translate('generated.systemConfigurationPage.smtpDialogHint') }}
      </p>
      <template #footer>
        <MarButton :disabled="pending" @click="smtpDialogOpen = false">
          {{ translate('common.cancel') }}
        </MarButton>
        <MarButton
          type="primary"
          :disabled="!writable || pending"
          :loading="savingKey === 'mail-smtp'"
          @click="save('mail-smtp')"
        >
          {{ translate('generated.systemConfigurationPage.save') }}
        </MarButton>
      </template>
    </MarDialog>
  </section>
</template>

<style scoped>
.registry-value {
  overflow-wrap: anywhere;
  white-space: normal;
}
.url-setting-form + .mar-ui-button {
  margin-block-start: 6px;
}
.url-setting-form {
  margin-bottom: 0;
}
.smtp-toggle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 0 16px;
}
.smtp-form__pair {
  grid-template-columns: repeat(2, minmax(0, 1fr));
  column-gap: 16px;
}
.smtp-form__pair :deep(.mar-ui-input-number),
.smtp-form__pair :deep(.mar-ui-select) {
  width: 100%;
}
.smtp-form__pair :deep(.mar-ui-input-number input) {
  text-align: left;
}
.smtp-template-row {
  margin: 4px 0 12px;
}
.smtp-dialog-hint {
  margin: 0;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  line-height: 1.5;
}
</style>
