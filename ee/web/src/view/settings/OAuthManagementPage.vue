<script setup lang="ts">
import { createListReadFeedback } from '@myagentroam/web-core/management-page';
import ManagementReadFailure from '@myagentroam/web-core/ManagementReadFailure.vue';
import ManagementDetailButton from '@myagentroam/web-core/ManagementDetailButton.vue';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarCheckbox } from '@myagentroam/mar-ui/checkbox';
import { MarDescriptions, MarDescriptionsItem } from '@myagentroam/mar-ui/descriptions';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import { MarSelect, MarOption } from '@myagentroam/mar-ui/select';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarButton } from '@myagentroam/mar-ui/button';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '@myagentroam/web-core/MobileDialogReturnService';
import { showMessage } from '@myagentroam/web-core/message-feedback';

import { marIcon } from '@myagentroam/mar-ui/icons';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { MarMessageBox } from '@myagentroam/web-core/MessageBoxService';
import {
  newOAuthProviderDraft,
  oauthProviderInput,
  type OAuthProviderDraft
} from '@/service/enterprise-management-service';
import {
  managementUrlValues,
  replaceManagementUrlValues
} from '@myagentroam/web-core/management-url';
import { oauthErrorMessage } from '@/util/oauth-callback';
import { translate } from '@/service/locale-preference-service';
interface OAuthProvider extends Omit<OAuthProviderDraft, 'clientSecret' | 'callbackUri'> {
  enabled: boolean;
  testedAt: number | null;
}
const props = defineProps<{
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly writable: boolean;
}>();
const providers = ref<readonly OAuthProvider[]>([]);
const loading = ref(false);
const listFeedback = createListReadFeedback();
let loadSequence = 0;
const lifetime = new AbortController();
const saving = ref(false);
const open = ref(false);
const editing = ref(false);
const providerDetailsOpen = ref(false);
const providerDetails = ref<OAuthProvider>();
const form = ref(newOAuthProviderDraft('', window.location.origin));
const callbackUri = computed(
  () => `${window.location.origin}/api/oauth/${encodeURIComponent(form.value.providerKey)}/callback`
);
const keyword = ref('');
const formRef = ref<FormInstance>();
const httpsEndpointValidator = (
  _rule: unknown,
  input: unknown,
  callback: (error?: Error) => void
) => {
  try {
    const url = new URL(String(input ?? ''));
    url.protocol === 'https:'
      ? callback()
      : callback(new Error(translate('generated.oAuthManagementPage.oAuthURLsMustUseHTTPS')));
  } catch {
    callback(new Error(translate('generated.oAuthManagementPage.enterAValidOAuthURL')));
  }
};
keyword.value = managementUrlValues('oauth', ['keyword']).keyword ?? '';
watch(keyword, () => replaceManagementUrlValues('oauth', { keyword: keyword.value }));
const rules = computed<FormRules>(() => ({
  providerKey: [
    {
      required: true,
      whitespace: true,
      message: translate('generated.oAuthManagementPage.enterAProviderKey'),
      trigger: 'blur'
    },
    {
      pattern: /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/,
      message: translate('generated.oAuthManagementPage.theProviderKeyCanContainOnlyLowercase'),
      trigger: 'blur'
    }
  ],
  name: [
    {
      required: true,
      whitespace: true,
      message: translate('generated.oAuthManagementPage.enterADisplayName'),
      trigger: 'blur'
    },
    {
      max: 128,
      message: translate('generated.oAuthManagementPage.theDisplayNameCannotExceed128Characters'),
      trigger: 'blur'
    }
  ],
  clientId: [
    {
      required: true,
      whitespace: true,
      message: translate('generated.oAuthManagementPage.enterTheClientID'),
      trigger: 'blur'
    },
    {
      max: 512,
      message: translate('generated.oAuthManagementPage.theClientIDCannotExceed512Characters'),
      trigger: 'blur'
    }
  ],
  clientSecret: [
    {
      validator: (_rule, value, callback) => {
        if (!editing.value && String(value ?? '').trim() === '')
          callback(new Error(translate('generated.oAuthManagementPage.enterTheClientSecret')));
        else callback();
      },
      trigger: 'blur'
    }
  ],
  authorizationEndpoint: [
    {
      required: true,
      message: translate('generated.oAuthManagementPage.enterTheAuthorizationURL'),
      trigger: 'blur'
    },
    { validator: httpsEndpointValidator, trigger: 'blur' }
  ],
  tokenEndpoint: [
    {
      required: true,
      message: translate('generated.oAuthManagementPage.enterTheTokenURL'),
      trigger: 'blur'
    },
    { validator: httpsEndpointValidator, trigger: 'blur' }
  ],
  userinfoEndpoint: [
    {
      required: true,
      message: translate('generated.oAuthManagementPage.enterTheUserInfoURL'),
      trigger: 'blur'
    },
    { validator: httpsEndpointValidator, trigger: 'blur' }
  ],
  scopes: [
    {
      validator: (_rule, input, callback) =>
        Array.isArray(input) && input.length <= 32 && input.every((item) => item.length <= 128)
          ? callback()
          : callback(
              new Error(translate('generated.oAuthManagementPage.scopesCanContainUpTo32Entries'))
            ),
      trigger: 'blur'
    }
  ],
  pkceMode: [
    {
      required: true,
      message: translate('generated.oAuthManagementPage.selectAPKCEMode'),
      trigger: 'change'
    }
  ],
  tokenAuthMethod: [
    {
      required: true,
      message: translate('generated.oAuthManagementPage.selectHowToSendTheClientSecret'),
      trigger: 'change'
    }
  ],
  'mappings.externalUserId': [
    {
      required: true,
      message: translate('generated.oAuthManagementPage.enterTheExternalUserIDJSONPointer'),
      trigger: 'blur'
    },
    {
      pattern: /^(?:\/(?:[^~/]|~[01])*)+$/,
      message: translate('generated.oAuthManagementPage.enterAValidJSONPointerSuchAs'),
      trigger: 'blur'
    }
  ],
  'mappings.email': [
    {
      pattern: /^(?:|(?:\/(?:[^~/]|~[01])*)+)$/,
      message: translate('generated.oAuthManagementPage.enterAValidJSONPointer'),
      trigger: 'blur'
    }
  ],
  'mappings.displayName': [
    {
      pattern: /^(?:|(?:\/(?:[^~/]|~[01])*)+)$/,
      message: translate('generated.oAuthManagementPage.enterAValidJSONPointer2'),
      trigger: 'blur'
    }
  ]
}));
const filteredProviders = computed(() => {
  const value = keyword.value.trim().toLowerCase();
  return value === ''
    ? providers.value
    : providers.value.filter((provider) =>
        `${provider.name} ${provider.providerKey}`.toLowerCase().includes(value)
      );
});
// OAuth providers are a complete configuration snapshot; local search never slices the collection.
async function load(afterWrite = false): Promise<void> {
  if (lifetime.signal.aborted) return;
  const current = ++loadSequence;
  loading.value = !afterWrite;
  try {
    const result = await props.request<{ providers: readonly OAuthProvider[] }>(
      '/api/oauth-providers'
    );
    if (current !== loadSequence) return;
    providers.value = result.providers;
    listFeedback.succeeded();
  } catch (error) {
    if (current !== loadSequence) return;
    listFeedback.rejected(error, afterWrite);
    if (listFeedback.failed.value) {
      providers.value = [];
    }
  } finally {
    if (current === loadSequence) loading.value = false;
  }
}
function create(): void {
  saving.value = false;
  editing.value = false;
  form.value = newOAuthProviderDraft('', window.location.origin);
  open.value = true;
}
function edit(provider: OAuthProvider): void {
  saving.value = false;
  editing.value = true;
  form.value = {
    ...newOAuthProviderDraft(provider.providerKey, window.location.origin),
    ...provider,
    clientSecret: '',
    scopes: [...provider.scopes],
    mappings: { ...provider.mappings }
  };
  open.value = true;
}
function openProviderDetails(provider: OAuthProvider): void {
  providerDetails.value = provider;
  providerDetailsOpen.value = true;
}
function providerStatusLabel(provider: OAuthProvider): string {
  return provider.enabled
    ? translate('generated.oAuthManagementPage.enabled')
    : provider.testedAt === null
      ? translate('generated.oAuthManagementPage.untested')
      : translate('generated.oAuthManagementPage.disabled');
}
function providerCallbackUri(provider: OAuthProvider): string {
  return `${window.location.origin}/api/oauth/${encodeURIComponent(provider.providerKey)}/callback`;
}
async function save(): Promise<void> {
  if (saving.value || !props.writable || !open.value) return;
  const draft = form.value;
  saving.value = true;
  try {
    if (
      !(await formRef.value?.validate().catch(() => false)) ||
      lifetime.signal.aborted ||
      !props.writable ||
      !open.value ||
      form.value !== draft
    )
      return;
    const payload = oauthProviderInput(draft);
    await props.request(
      editing.value
        ? `/api/oauth-providers/${encodeURIComponent(draft.providerKey)}`
        : '/api/oauth-providers',
      { method: editing.value ? 'PUT' : 'POST', body: JSON.stringify(payload) }
    );
    if (lifetime.signal.aborted) return;
    if (form.value === draft) open.value = false;
  } catch (error) {
    if (lifetime.signal.aborted) return;
    showMessage(
      oauthErrorMessage(
        error,
        translate('generated.oAuthManagementPage.unableToSaveOAuthProvider')
      ),
      'error',
      error
    );
    return;
  } finally {
    if (form.value === draft) saving.value = false;
  }
  showMessage(
    translate('generated.oAuthManagementPage.oAuthProviderSavedTestItBeforeEnabling'),
    'success'
  );
  void load(true);
}
const testing = ref(new Set<string>());
async function test(provider: OAuthProvider): Promise<void> {
  if (!props.writable || testing.value.has(provider.providerKey)) return;
  testing.value.add(provider.providerKey);
  try {
    await props.request(`/api/oauth-providers/${encodeURIComponent(provider.providerKey)}/test`, {
      method: 'POST'
    });
  } catch (error) {
    showMessage(
      oauthErrorMessage(
        error,
        translate('generated.oAuthManagementPage.oAuthConfigurationTestFailed')
      ),
      'error',
      error
    );
    return;
  } finally {
    testing.value.delete(provider.providerKey);
  }
  if (lifetime.signal.aborted) return;
  showMessage(translate('generated.oAuthManagementPage.configurationTestPassed'), 'success');
  void load(true);
}
async function confirmProviderStatusChange(provider: OAuthProvider): Promise<void> {
  try {
    await MarMessageBox.confirm(
      provider.enabled
        ? translate('generated.oAuthManagementPage.confirmDisableOAuthProvider', {
            value0: provider.name
          })
        : translate('generated.oAuthManagementPage.confirmEnableOAuthProvider', {
            value0: provider.name
          }),
      translate('generated.oAuthManagementPage.updateOAuthProviderStatus'),
      {
        signal: lifetime.signal,
        submit: async () => {
          if (!props.writable) throw 'cancel';
          await props.request(
            `/api/oauth-providers/${encodeURIComponent(provider.providerKey)}/enabled`,
            { method: 'POST', body: JSON.stringify({ enabled: !provider.enabled }) }
          );
        },
        submitError: (error) =>
          oauthErrorMessage(
            error,
            translate('generated.oAuthManagementPage.unableToUpdateProviderStatus')
          ),
        confirmButtonText: provider.enabled
          ? translate('generated.oAuthManagementPage.disable')
          : translate('generated.oAuthManagementPage.enable'),
        cancelButtonText: translate('generated.oAuthManagementPage.cancel')
      }
    );
  } catch {
    return;
  }
  if (!lifetime.signal.aborted) {
    showMessage(translate('common.saved'), 'success');
    void load(true);
  }
}
async function remove(provider: OAuthProvider): Promise<void> {
  try {
    await MarMessageBox.confirm(
      translate('generated.oAuthManagementPage.deleteOAuthProvider', { value0: provider.name }),
      translate('generated.oAuthManagementPage.deleteOAuthProvider2'),
      {
        type: 'danger',
        signal: lifetime.signal,
        submit: async () => {
          if (!props.writable) throw 'cancel';
          try {
            await props.request(
              `/api/oauth-providers/${encodeURIComponent(provider.providerKey)}`,
              { method: 'DELETE' }
            );
          } catch (error) {
            if (lifetime.signal.aborted) showMessage(removalError(provider, error), 'error', error);
            throw error;
          }
        },
        submitError: (error) => removalError(provider, error),
        confirmButtonText: translate('generated.oAuthManagementPage.delete'),
        cancelButtonText: translate('generated.oAuthManagementPage.cancel')
      }
    );
  } catch (error) {
    if (!lifetime.signal.aborted && error !== 'cancel')
      showMessage(
        oauthErrorMessage(
          error,
          translate('generated.oAuthManagementPage.unableToDeleteOAuthProvider')
        ),
        'error',
        error
      );
    return;
  }
  if (!lifetime.signal.aborted) {
    providers.value = providers.value.filter((row) => row.providerKey !== provider.providerKey);
    showMessage(translate('common.deleted'), 'success');
    void load(true);
  }
}
function removalError(provider: OAuthProvider, error: unknown) {
  return translate('oauthRemoval.failed', {
    name: provider.name,
    error: oauthErrorMessage(
      error,
      translate('generated.oAuthManagementPage.unableToDeleteOAuthProvider')
    )
  });
}
onMounted(() => {
  void load();
});
onBeforeUnmount(() => {
  lifetime.abort();
  loadSequence += 1;
});
</script>
<template>
  <section class="mar-management-page mar-management-list oauth-management">
    <div class="mar-filter-row">
      <label class="mar-filter-field"
        ><span>{{ translate('generated.oAuthManagementPage.provider') }}</span
        ><MarInput
          v-model="keyword"
          clearable
          :placeholder="translate('generated.oAuthManagementPage.enterAProviderNameOrKey')"
          :clear-icon="marIcon('clear-input')"
      /></label>
    </div>
    <div class="mar-table-actions">
      <MarButton :icon="marIcon('refresh')" :disabled="loading" @click="load()">{{
        translate('generated.oAuthManagementPage.refresh')
      }}</MarButton>
      <MarButton type="primary" :icon="marIcon('plus')" :disabled="!writable" @click="create">{{
        translate('generated.oAuthManagementPage.addProvider')
      }}</MarButton>
    </div>
    <p v-if="listFeedback.stale.value" class="mar-list-stale" role="status">
      {{ translate('common.listStale') }}
    </p>
    <MarTable
      :aria-busy="loading"
      :data="filteredProviders"
      class="clickable-rows oauth-provider-table"
      row-key="providerKey"
      @row-click="openProviderDetails"
    >
      <template v-if="listFeedback.failed.value" #empty
        ><ManagementReadFailure @retry="load()"
      /></template>
      <template v-if="loading" #loading
        ><span role="progressbar" :aria-label="translate('common.loading')"
          ><MarBusyIndicator class="mar-read-loading-indicator" /></span
      ></template>
      <MarTableColumn
        prop="name"
        min-width="160"
        :label="translate('generated.oAuthManagementPage.provider2')"
      >
        <template #default="{ row }">
          <ManagementDetailButton @open="openProviderDetails(row)">{{
            row.name
          }}</ManagementDetailButton>
        </template> </MarTableColumn
      ><MarTableColumn
        prop="providerKey"
        min-width="150"
        :label="translate('generated.oAuthManagementPage.providerKey')"
        ><template #default="{ row }"
          ><code>{{ row.providerKey }}</code></template
        ></MarTableColumn
      ><MarTableColumn
        :label="translate('generated.oAuthManagementPage.autoProvisioning')"
        width="160"
        ><template #default="{ row }">{{
          row.autoProvisioningEnabled
            ? translate('generated.oAuthManagementPage.rootOrganizationMEMBER')
            : translate('generated.oAuthManagementPage.off')
        }}</template></MarTableColumn
      ><MarTableColumn :label="translate('generated.oAuthManagementPage.status')" width="110"
        ><template #default="{ row }"
          ><MarTag
            :type="row.enabled ? 'success' : row.testedAt === null ? 'warning' : 'info'"
            effect="plain"
            >{{ providerStatusLabel(row) }}</MarTag
          ></template
        ></MarTableColumn
      ><MarTableColumn :label="translate('generated.oAuthManagementPage.actions')" min-width="288"
        ><template #default="{ row }"
          ><div class="mar-row-actions" @click.stop>
            <MarButton
              link
              :icon="marIcon('edit')"
              :disabled="!writable || testing.has(row.providerKey)"
              @click="edit(row)"
              >{{ translate('generated.oAuthManagementPage.edit') }}</MarButton
            ><MarButton
              link
              :icon="marIcon('connection')"
              :disabled="!writable || testing.has(row.providerKey)"
              :loading="testing.has(row.providerKey)"
              @click="test(row)"
              >{{ translate('generated.oAuthManagementPage.test') }}</MarButton
            ><MarButton
              link
              :icon="marIcon('power')"
              :disabled="
                !writable || testing.has(row.providerKey) || (!row.enabled && row.testedAt === null)
              "
              @click="confirmProviderStatusChange(row)"
              >{{
                row.enabled
                  ? translate('generated.oAuthManagementPage.disable')
                  : translate('generated.oAuthManagementPage.enable')
              }}</MarButton
            ><MarButton
              link
              type="danger"
              :icon="marIcon('delete')"
              :disabled="!writable || testing.has(row.providerKey)"
              @click="remove(row)"
              >{{ translate('generated.oAuthManagementPage.delete2') }}</MarButton
            >
          </div></template
        ></MarTableColumn
      ></MarTable
    >
    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="providerDetailsOpen && providerDetails"
      v-model="providerDetailsOpen"
      :title="providerDetails.name"
      width="min(720px, calc(100vw - 32px))"
      @closed="providerDetails = undefined"
    >
      <MarDescriptions :column="1" border>
        <MarDescriptionsItem :label="translate('generated.oAuthManagementPage.providerKey')">
          <code>{{ providerDetails.providerKey }}</code>
        </MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('generated.oAuthManagementPage.callbackURL')">
          <code>{{ providerCallbackUri(providerDetails) }}</code>
        </MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('common.clientId')">
          <code>{{ providerDetails.clientId }}</code>
        </MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('generated.oAuthManagementPage.authorizationURL')">
          <code>{{ providerDetails.authorizationEndpoint }}</code>
        </MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('generated.oAuthManagementPage.tokenURL')">
          <code>{{ providerDetails.tokenEndpoint }}</code>
        </MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('generated.oAuthManagementPage.userInfoURL')">
          <code>{{ providerDetails.userinfoEndpoint }}</code>
        </MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('generated.oAuthManagementPage.scopesOnePerLine')">
          {{ providerDetails.scopes.join(', ') }}
        </MarDescriptionsItem>
        <MarDescriptionsItem
          :label="translate('generated.oAuthManagementPage.externalUserIDJSONPointer')"
        >
          <code>{{ providerDetails.mappings.externalUserId }}</code>
        </MarDescriptionsItem>
        <MarDescriptionsItem
          :label="translate('generated.oAuthManagementPage.emailJSONPointerOptional')"
        >
          <code>{{ providerDetails.mappings.email || '-' }}</code>
        </MarDescriptionsItem>
        <MarDescriptionsItem
          :label="translate('generated.oAuthManagementPage.nameJSONPointerOptional')"
        >
          <code>{{ providerDetails.mappings.displayName || '-' }}</code>
        </MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('common.pkce')">
          {{ providerDetails.pkceMode }}
        </MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('generated.oAuthManagementPage.autoProvisioning')">
          {{
            providerDetails.autoProvisioningEnabled
              ? translate('generated.oAuthManagementPage.rootOrganizationMEMBER')
              : translate('generated.oAuthManagementPage.off')
          }}
        </MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('generated.oAuthManagementPage.status')">
          {{ providerStatusLabel(providerDetails) }}
        </MarDescriptionsItem>
      </MarDescriptions>
      <template #footer>
        <MarButton @click="providerDetailsOpen = false">{{ translate('common.close') }}</MarButton>
      </template>
    </MarDialog>
    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="open"
      v-model="open"
      :doing="saving"
      :title="
        editing
          ? translate('generated.oAuthManagementPage.editOAuthProvider')
          : translate('generated.oAuthManagementPage.addOAuthProvider')
      "
      width="min(680px, calc(100vw - 32px))"
      ><MarForm
        ref="formRef"
        :model="form"
        :rules="rules"
        :disabled="saving || !writable"
        label-position="top"
        scroll-to-error
        class="oauth-form mar-ui-form-grid"
        ><MarFormItem
          :label="translate('generated.oAuthManagementPage.providerKey2')"
          prop="providerKey"
          ><MarInput
            v-model="form.providerKey"
            :disabled="editing || saving || !writable"
            :placeholder="
              translate('generated.oAuthManagementPage.forExampleFeishu')
            " /></MarFormItem
        ><MarFormItem :label="translate('generated.oAuthManagementPage.displayName')" prop="name"
          ><MarInput
            v-model="form.name"
            :placeholder="
              translate('generated.oAuthManagementPage.enterADisplayName2')
            " /></MarFormItem
        ><MarFormItem class="wide" :label="translate('generated.oAuthManagementPage.callbackURL')"
          ><MarInput :model-value="callbackUri" readonly /></MarFormItem
        ><MarFormItem :label="translate('common.clientId')" prop="clientId"
          ><MarInput
            v-model="form.clientId"
            :placeholder="
              translate('generated.oAuthManagementPage.enterTheClientID2')
            " /></MarFormItem
        ><MarFormItem :label="translate('common.clientSecret')" prop="clientSecret"
          ><MarInput
            v-model="form.clientSecret"
            autocomplete="off"
            :placeholder="
              editing
                ? translate('generated.oAuthManagementPage.leaveBlankToKeepTheCurrentValue')
                : translate('generated.oAuthManagementPage.required')
            " /></MarFormItem
        ><MarFormItem
          class="wide"
          :label="translate('generated.oAuthManagementPage.authorizationURL')"
          prop="authorizationEndpoint"
          ><MarInput
            v-model="form.authorizationEndpoint"
            :placeholder="
              translate('generated.oAuthManagementPage.enterTheOAuthAuthorizationURL')
            " /></MarFormItem
        ><MarFormItem
          class="wide"
          :label="translate('generated.oAuthManagementPage.tokenURL')"
          prop="tokenEndpoint"
          ><MarInput
            v-model="form.tokenEndpoint"
            :placeholder="
              translate('generated.oAuthManagementPage.enterTheOAuthTokenURL')
            " /></MarFormItem
        ><MarFormItem
          class="wide"
          :label="translate('generated.oAuthManagementPage.userInfoURL')"
          prop="userinfoEndpoint"
          ><MarInput
            v-model="form.userinfoEndpoint"
            :placeholder="
              translate('generated.oAuthManagementPage.enterTheOAuthUserInfoURL')
            " /></MarFormItem
        ><MarFormItem
          :label="translate('generated.oAuthManagementPage.scopesOnePerLine')"
          prop="scopes"
          ><MarInput
            :model-value="form.scopes.join('\n')"
            :placeholder="translate('generated.oAuthManagementPage.enterOneScopePerLine')"
            type="textarea"
            :rows="2"
            @update:model-value="form.scopes = $event.split(/\s+/)" /></MarFormItem
        ><MarFormItem
          :label="translate('generated.oAuthManagementPage.externalUserIDJSONPointer')"
          prop="mappings.externalUserId"
          ><MarInput
            v-model="form.mappings.externalUserId"
            :placeholder="translate('common.jsonPointerExample')" /></MarFormItem
        ><MarFormItem
          :label="translate('generated.oAuthManagementPage.emailJSONPointerOptional')"
          prop="mappings.email"
          ><MarInput
            v-model="form.mappings.email"
            :placeholder="
              translate('generated.oAuthManagementPage.leaveBlankToSkipExistingAccountMatching')
            " /></MarFormItem
        ><MarFormItem
          :label="translate('generated.oAuthManagementPage.nameJSONPointerOptional')"
          prop="mappings.displayName"
          ><MarInput
            v-model="form.mappings.displayName"
            :placeholder="
              translate('generated.oAuthManagementPage.forExampleDataName')
            " /></MarFormItem
        ><MarFormItem :label="translate('common.pkce')" prop="pkceMode"
          ><MarSelect
            v-model="form.pkceMode"
            :placeholder="translate('generated.oAuthManagementPage.selectAPKCEMode2')"
            :clear-icon="marIcon('clear-input')"
            :suffix-icon="marIcon('chevron-down')"
            ><MarOption
              :label="translate('generated.oAuthManagementPage.required2')"
              value="REQUIRED" /><MarOption
              :label="translate('generated.oAuthManagementPage.supported')"
              value="SUPPORTED" /><MarOption
              :label="translate('generated.oAuthManagementPage.disabled2')"
              value="DISABLED" /></MarSelect></MarFormItem
        ><MarFormItem
          :label="translate('generated.oAuthManagementPage.clientSecretMethod')"
          prop="tokenAuthMethod"
          ><MarSelect
            v-model="form.tokenAuthMethod"
            :placeholder="translate('generated.oAuthManagementPage.selectAMethod')"
            :clear-icon="marIcon('clear-input')"
            :suffix-icon="marIcon('chevron-down')"
            ><MarOption
              :label="translate('common.httpBasic')"
              value="client_secret_basic" /><MarOption
              :label="translate('common.postBody')"
              value="client_secret_post" /><MarOption
              :label="translate('common.jsonBody')"
              value="client_secret_json" /></MarSelect></MarFormItem
        ><MarFormItem class="wide"
          ><MarCheckbox v-model="form.autoProvisioningEnabled">{{
            translate('generated.oAuthManagementPage.allowAutoProvisioningNewUsersAreCreated')
          }}</MarCheckbox></MarFormItem
        ></MarForm
      ><template #footer
        ><MarButton :disabled="saving" @click="open = false">{{
          translate('generated.oAuthManagementPage.cancel2')
        }}</MarButton
        ><MarButton type="primary" :loading="saving" :disabled="!writable" @click="save">{{
          translate('generated.oAuthManagementPage.saveAndDisable')
        }}</MarButton></template
      ></MarDialog
    >
  </section>
</template>
<style scoped>
code {
  font-size: var(--mar-font-size-meta);
  color: var(--mar-text-secondary);
}
.oauth-form {
  grid-template-columns: 1fr 1fr;
  column-gap: 12px;
}
.oauth-form .wide {
  grid-column: 1/-1;
}
@media (max-width: 767px) {
  .oauth-form {
    grid-template-columns: 1fr;
  }
  .oauth-form .wide {
    grid-column: auto;
  }
}
</style>
