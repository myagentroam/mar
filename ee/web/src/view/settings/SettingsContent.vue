<script setup lang="ts">
import { createListReadFeedback } from '@myagentroam/web-core/management-page';
import ManagementReadFailure from '@myagentroam/web-core/ManagementReadFailure.vue';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
import { MarButton } from '@myagentroam/mar-ui/button';
import { showMessage } from '@myagentroam/web-core/message-feedback';

import { marIcon } from '@myagentroam/mar-ui/icons';
import { MarMessageBox, useMessageBoxSignal } from '@myagentroam/web-core/MessageBoxService';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import type { SettingsSection, UserSessionSummary, QuickPrompt } from '@/model/workbench';
import { oauthErrorMessage } from '@/util/oauth-callback';
import { translate } from '@/service/locale-preference-service';
import SharedSettingsContent from '@myagentroam/web-core/SettingsContent.vue';
defineOptions({ inheritAttrs: false });
const props = defineProps<{
  readonly section: SettingsSection;
  readonly username?: string | undefined;
  readonly sessions: readonly UserSessionSummary[];
  readonly newPassword: string;
  readonly passwordValidationError: string;
  readonly loading: boolean;
  readonly changePassword: (input: {
    readonly currentPassword: string;
    readonly password: string;
    readonly confirmation: string;
  }) => Promise<boolean>;
  readonly formatSessionTime: (value: number) => string;
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly edition?: 'COMMUNITY' | 'ENTERPRISE';
  readonly managementWritable?: boolean;
  readonly quickPrompts: readonly QuickPrompt[];
  readonly quickPromptsLoading: boolean;
  readonly quickPromptsFailed: boolean;
  readonly refreshQuickPrompts: () => Promise<void>;
}>();

const webVersion = __MAR_WEB_VERSION__;
const sharedProps = computed(() => ({
  section: props.section,
  managementWritable: props.managementWritable,
  username: props.username,
  sessions: props.sessions,
  newPassword: props.newPassword,
  passwordValidationError: props.passwordValidationError,
  loading: props.loading,
  changePassword: props.changePassword,
  formatSessionTime: props.formatSessionTime,
  request: props.request,
  quickPrompts: props.quickPrompts,
  quickPromptsLoading: props.quickPromptsLoading,
  quickPromptsFailed: props.quickPromptsFailed,
  refreshQuickPrompts: props.refreshQuickPrompts
}));
interface OAuthBinding {
  readonly providerKey: string;
  readonly name: string;
  readonly bound: boolean;
  readonly externalUserId: string | null;
}
const oauthBindings = ref<readonly OAuthBinding[]>([]);
const oauthLoading = ref(false);
const bindingFeedback = createListReadFeedback();
let oauthLoadSequence = 0;
let oauthActive = false;
watch(
  () => [props.section, props.edition] as const,
  ([section, edition]) => {
    oauthActive = section === 'account' && edition === 'ENTERPRISE';
    if (oauthActive) void loadOAuthBindings();
    else {
      oauthLoadSequence++;
      oauthLoading.value = false;
      oauthBindings.value = [];
      bindingFeedback.reset();
    }
  },
  { immediate: true }
);
onBeforeUnmount(() => {
  oauthActive = false;
  oauthLoadSequence++;
});
async function loadOAuthBindings(afterWrite = false): Promise<void> {
  if (!oauthActive) return;
  const sequence = ++oauthLoadSequence;
  oauthLoading.value = !afterWrite;
  try {
    const bindings = (
      await props.request<{ bindings: readonly OAuthBinding[] }>('/api/oauth-bindings')
    ).bindings;
    if (sequence !== oauthLoadSequence) return;
    oauthBindings.value = bindings;
    bindingFeedback.succeeded();
  } catch (error) {
    if (sequence === oauthLoadSequence) {
      bindingFeedback.rejected(error, afterWrite);
      if (bindingFeedback.failed.value) {
        oauthBindings.value = [];
      }
    }
  } finally {
    if (sequence === oauthLoadSequence) oauthLoading.value = false;
  }
}
async function refreshOAuthBindings(): Promise<void> {
  if (oauthLoading.value) return;
  await loadOAuthBindings();
}
async function bindOAuth(provider: OAuthBinding): Promise<void> {
  try {
    const result = await props.request<{ authorizationUrl: string }>(
      `/api/oauth-bindings/${encodeURIComponent(provider.providerKey)}/begin`,
      { method: 'POST' }
    );
    window.location.assign(result.authorizationUrl);
  } catch (error) {
    showMessage(
      oauthErrorMessage(error, translate('generated.settingsContent.unableToStartOAuthBinding')),
      'error',
      error
    );
  }
}
const dialogSignal = useMessageBoxSignal(
  () => props.section,
  () => props.edition
);
async function unbindOAuth(provider: OAuthBinding): Promise<void> {
  const signal = dialogSignal();
  try {
    await MarMessageBox.confirm(
      translate('generated.settingsContent.unbindFromTheCurrentAccount', { value0: provider.name }),
      translate('generated.settingsContent.unbindOAuth'),
      { signal, type: 'danger', confirmButtonText: translate('generated.settingsContent.unbind') }
    );
    if (signal.aborted) return;
    await props.request(`/api/oauth-bindings/${encodeURIComponent(provider.providerKey)}`, {
      method: 'DELETE'
    });
    if (signal.aborted) return;
    showMessage(translate('generated.settingsContent.oAuthBindingRemoved'), 'success');
    oauthBindings.value = oauthBindings.value.map((row) =>
      row.providerKey === provider.providerKey
        ? { ...row, bound: false, externalUserId: null }
        : row
    );
    void loadOAuthBindings(true);
  } catch (error) {
    if (!signal.aborted && error !== 'cancel')
      showMessage(
        oauthErrorMessage(error, translate('generated.settingsContent.unableToRemoveOAuthBinding')),
        'error',
        error
      );
  }
}
</script>
<template>
  <SharedSettingsContent v-bind="{ ...sharedProps, ...$attrs }" :web-version="webVersion">
    <template #account-identity>
      <section
        v-if="edition === 'ENTERPRISE'"
        class="oauth-bindings"
        :aria-label="translate('generated.settingsContent.oAuthAccountBindings')"
      >
        <div class="admin-sessions-heading">
          <h3>{{ translate('generated.settingsContent.oAuthAccountBindings2') }}</h3>
          <MarButton
            v-tooltip="translate('generated.settingsContent.refresh')"
            class="mar-icon-action"
            :icon="marIcon('refresh')"
            :disabled="oauthLoading"
            :aria-label="translate('generated.settingsContent.refresh')"
            text
            @click="refreshOAuthBindings"
          />
        </div>
        <MarTable :aria-busy="oauthLoading" :data="oauthBindings" row-key="providerKey">
          <template v-if="bindingFeedback.failed.value" #empty
            ><ManagementReadFailure @retry="refreshOAuthBindings()"
          /></template>
          <template v-if="oauthLoading" #loading>
            <span role="progressbar" :aria-label="translate('common.loading')">
              <MarBusyIndicator class="mar-read-loading-indicator" />
            </span>
          </template>
          <MarTableColumn
            prop="name"
            :label="translate('generated.settingsContent.identityProvider')"
          />
          <MarTableColumn :label="translate('generated.settingsContent.status')" width="110">
            <template #default="{ row }">
              <MarTag :type="row.bound ? 'success' : 'info'" effect="light">
                {{
                  row.bound
                    ? translate('generated.settingsContent.bound')
                    : translate('generated.settingsContent.notBound')
                }}
              </MarTag>
            </template>
          </MarTableColumn>
          <MarTableColumn :label="translate('generated.settingsContent.actions')" width="120">
            <template #default="{ row }">
              <MarButton
                v-if="!row.bound"
                link
                :icon="marIcon('link')"
                :disabled="managementWritable !== true || oauthLoading"
                @click="bindOAuth(row)"
                >{{ translate('generated.settingsContent.bind') }}</MarButton
              >
              <MarButton
                v-else
                link
                type="danger"
                :icon="marIcon('unlock')"
                :disabled="managementWritable !== true || oauthLoading"
                @click="unbindOAuth(row)"
                >{{ translate('generated.settingsContent.unbind') }}</MarButton
              >
            </template>
          </MarTableColumn>
        </MarTable>
      </section>
    </template>
  </SharedSettingsContent>
</template>
<style scoped>
.admin-sessions-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.45rem;
}

.admin-sessions-heading h3 {
  margin: 0;
  font-size: var(--mar-font-size-body);
}
</style>
