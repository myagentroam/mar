<script setup lang="ts">
import '../../styles/region-retry-action.css';
import SettingsList from './SettingsList.vue';
import SettingsListItem from './SettingsListItem.vue';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarCheckbox } from '@myagentroam/mar-ui/checkbox';
import { MarDescriptions, MarDescriptionsItem } from '@myagentroam/mar-ui/descriptions';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarButton } from '@myagentroam/mar-ui/button';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { showMessage } from '../../service/message-feedback-service.js';

import { marIcon } from '@myagentroam/mar-ui/icons';
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { MarMessageBox } from '../../service/message-box-service.js';
import {
  formatGitRemoteUrl,
  gitCredentialInputSchema,
  gitCredentialUpdateSchema,
  parseGitRemoteUrl,
  type GitCredentialSummary,
  type PersonalGitSummary
} from '@myagentroam/protocol';
import { PersonalGitService } from '../../service/personal-git-service.js';
import { translate as t } from '../../service/locale-preference-service.js';
import { errorMessage } from '../../util/error-presentation.js';
import { MarLoadingPanel } from '@myagentroam/mar-ui/loading-panel';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MarRegionStatus } from '@myagentroam/mar-ui/region-status';

const props = defineProps<{
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
}>();
const service = new PersonalGitService(props.request);
const summary = ref<PersonalGitSummary>({ credentials: [] });
const loading = ref(false);
const ready = ref(false);
const failed = ref(false);
const retrying = ref(false);
const saving = ref(false);
const removingId = ref<string>();
const dialogOpen = ref(false);
const editing = ref<GitCredentialSummary>();
const detailOpen = ref(false);
const detail = ref<GitCredentialSummary>();
const credentialForm = ref<FormInstance>();
const emptyDraft = () => ({
  name: '',
  remoteUrl: '',
  protocol: 'HTTPS' as 'HTTPS' | 'SSH',
  username: '',
  commitName: '',
  commitEmail: '',
  secret: '',
  passphrase: '',
  clearPassphrase: false
});
const draft = ref(emptyDraft());
const lifetime = new AbortController();
let alive = true;
const draftProtocol = computed(() => remoteTarget()?.protocol ?? draft.value.protocol);
const credentialRules = computed<FormRules>(() =>
  Object.fromEntries(
    ['name', 'remoteUrl', 'username', 'commitName', 'commitEmail', 'secret', 'passphrase'].map(
      (field) => [
        field,
        [
          {
            validator: (_rule: unknown, _value: unknown, callback: (error?: Error) => void) =>
              callback(credentialFieldError(field))
          }
        ]
      ]
    )
  )
);
onMounted(() => {
  void load();
});
onUnmounted(() => {
  alive = false;
  lifetime.abort();
  draft.value = emptyDraft();
});

function apply(value: PersonalGitSummary): void {
  if (!alive) return;
  // A write returns the full snapshot and supersedes any outstanding refresh.
  summary.value = value;
  loading.value = false;
  retrying.value = false;
  failed.value = false;
  ready.value = true;
}
async function load(retry = false): Promise<void> {
  if (loading.value || saving.value || removingId.value !== undefined) return;
  retrying.value = retry;
  loading.value = true;
  failed.value = false;
  const previous = summary.value;
  try {
    const result = await service.read();
    if (summary.value === previous) apply(result);
  } catch {
    if (alive && summary.value === previous) {
      failed.value = true;
      loading.value = false;
      retrying.value = false;
    }
  }
}
function openCredential(value?: GitCredentialSummary): void {
  closeCredentialDetail();
  draft.value =
    value === undefined
      ? emptyDraft()
      : {
          ...emptyDraft(),
          ...value,
          remoteUrl: formatGitRemoteUrl(value),
          secret: '',
          passphrase: ''
        };
  editing.value = value;
  dialogOpen.value = true;
}
function closeCredential(): void {
  dialogOpen.value = false;
  draft.value = emptyDraft();
  editing.value = undefined;
}
function openCredentialDetail(value: GitCredentialSummary, event?: MouseEvent): void {
  if (loading.value || saving.value || removingId.value !== undefined) return;
  if (event?.currentTarget instanceof HTMLElement) {
    const selection = event.currentTarget.ownerDocument.getSelection();
    if (selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true))
      return;
  }
  detail.value = value;
  detailOpen.value = true;
}
function closeCredentialDetail(): void {
  detailOpen.value = false;
  detail.value = undefined;
}
function remoteTarget() {
  try {
    return parseGitRemoteUrl(draft.value.remoteUrl);
  } catch {
    return undefined;
  }
}
function changeRemote(): void {
  const remote = remoteTarget();
  if (
    remote === undefined ||
    remote.protocol === draft.value.protocol ||
    editing.value !== undefined
  )
    return;
  draft.value.protocol = remote.protocol;
  draft.value.secret = '';
  draft.value.passphrase = '';
  draft.value.clearPassphrase = false;
}
function credentialInput(): Record<string, unknown> {
  const value = draft.value;
  const remote = remoteTarget();
  return {
    name: value.name,
    protocol: remote?.protocol ?? value.protocol,
    host: remote?.host ?? '',
    port: remote?.port ?? (value.protocol === 'SSH' ? 22 : 443),
    pathPrefix: remote?.pathPrefix ?? '',
    username: remote?.protocol === 'SSH' ? (remote.username ?? '') : value.username,
    commitName: value.commitName,
    commitEmail: value.commitEmail,
    ...(editing.value === undefined || value.secret.length > 0 ? { secret: value.secret } : {}),
    ...((remote?.protocol ?? value.protocol) !== 'SSH'
      ? {}
      : value.clearPassphrase
        ? { passphrase: null }
        : value.passphrase.length > 0
          ? { passphrase: value.passphrase }
          : {})
  };
}
function credentialFieldError(field: string): Error | undefined {
  const remote = remoteTarget();
  if (
    field === 'remoteUrl' &&
    (remote === undefined ||
      (editing.value !== undefined && remote.protocol !== editing.value.protocol))
  )
    return new Error(t('personalGit.remoteInvalid'));
  const parsed = (
    editing.value === undefined ? gitCredentialInputSchema : gitCredentialUpdateSchema
  ).safeParse(credentialInput());
  if (parsed.success) return undefined;
  const issueMatches = parsed.error.issues.some((issue) => {
    const path = String(issue.path[0]);
    return field === 'remoteUrl'
      ? ['protocol', 'host', 'port', 'pathPrefix'].includes(path)
      : path === field;
  });
  if (!issueMatches) return undefined;
  const message = {
    name: 'nameInvalid',
    remoteUrl: 'remoteInvalid',
    username: 'usernameInvalid',
    commitName: 'identityInvalid',
    commitEmail: 'identityInvalid',
    secret: 'secretInvalid',
    passphrase: 'passphraseInvalid'
  }[field];
  return message === undefined ? undefined : new Error(t(`personalGit.${message}`));
}
async function saveCredential(): Promise<void> {
  if (saving.value || removingId.value !== undefined) return;
  saving.value = true;
  try {
    if (!(await credentialForm.value?.validate().catch(() => false)) || !alive) return;
    const parsed = (
      editing.value === undefined ? gitCredentialInputSchema : gitCredentialUpdateSchema
    ).safeParse(credentialInput());
    if (!parsed.success) return;
    const result =
      editing.value === undefined
        ? await service.createCredential(parsed.data)
        : await service.updateCredential(editing.value.id, parsed.data);
    if (!alive) return;
    apply(result);
    closeCredential();
    showMessage(t('personalGit.saved'), 'success');
  } catch (error) {
    if (alive) showMessage(errorMessage(error), 'error', error);
  } finally {
    if (alive) saving.value = false;
  }
}
async function removeCredential(value: GitCredentialSummary): Promise<void> {
  if (saving.value || removingId.value !== undefined) return;
  try {
    await MarMessageBox.confirm(
      t('personalGit.removeConfirm', { name: value.name }),
      t('personalGit.removeTitle'),
      {
        type: 'danger',
        confirmButtonText: t('personalGit.remove'),
        signal: lifetime.signal,
        submit: async (deadline) => {
          removingId.value = value.id;
          try {
            const result = await service.removeCredential(value.id);
            if (alive && !deadline.aborted) apply(result);
          } finally {
            removingId.value = undefined;
          }
        }
      }
    );
    if (alive && detail.value?.id === value.id) closeCredentialDetail();
  } catch (error) {
    if (alive && error !== 'cancel') showMessage(errorMessage(error), 'error', error);
  }
}
</script>

<template>
  <MarLoadingPanel
    class="personal-git-settings"
    :loading="loading && !ready && !retrying"
    variant="page"
  >
    <SettingsList
      :title="t('personalGit.title')"
      :summary="t('personalGit.summary')"
      :create-label="t('personalGit.add')"
      :disabled="saving || removingId !== undefined || (loading && (!ready || retrying))"
      :refreshing="loading && ready && !retrying"
      :count="summary.credentials.length"
      :empty-text="ready && !failed && !loading ? t('personalGit.empty') : ''"
      @refresh="load()"
      @create="openCredential()"
    >
      <template #status>
        <MarRegionStatus v-if="failed || retrying" class="git-read-status">
          <span v-if="!retrying" role="status">{{ t('personalGit.loadFailed') }}</span>
          <MarButton
            class="mar-region-retry-action"
            link
            :disabled="saving || removingId !== undefined"
            :aria-disabled="retrying || undefined"
            :aria-busy="retrying || undefined"
            :aria-label="retrying ? t('common.loading') : undefined"
            @click="load(true)"
          >
            <MarBusyIndicator v-if="retrying" class="mar-read-loading-indicator" />
            <template v-else>{{ t('common.retry') }}</template>
          </MarButton>
        </MarRegionStatus>
      </template>
      <SettingsListItem
        v-for="row in summary.credentials"
        :key="row.id"
        class="git-credential"
        @click="openCredentialDetail(row, $event)"
      >
        <template #heading>
          <MarButton
            link
            class="git-name"
            :disabled="loading || saving || removingId !== undefined"
            @click.stop="openCredentialDetail(row)"
            >{{ row.name }}</MarButton
          >
        </template>
        <template #actions>
          <MarButton
            link
            :icon="marIcon('edit')"
            :disabled="loading || saving || removingId !== undefined"
            @click.stop="openCredential(row)"
            >{{ t('personalGit.edit') }}</MarButton
          >
          <MarButton
            link
            type="danger"
            :icon="marIcon('delete')"
            :disabled="loading || saving || removingId !== undefined"
            :loading="removingId === row.id"
            @click.stop="removeCredential(row)"
            >{{ t('personalGit.remove') }}</MarButton
          >
        </template>
        <code class="git-scope">{{ formatGitRemoteUrl(row) }}</code>
        <dl class="mar-settings-credential-meta">
          <div>
            <dt>{{ t('personalGit.username') }}</dt>
            <dd>{{ row.username }}</dd>
          </div>
          <div>
            <dt>{{ t('personalGit.identity') }}</dt>
            <dd v-if="row.commitName">{{ row.commitName }} &lt;{{ row.commitEmail }}&gt;</dd>
            <dd v-else>{{ t('personalGit.identityEmpty') }}</dd>
          </div>
        </dl>
      </SettingsListItem>
    </SettingsList>
    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="detailOpen && detail"
      v-model="detailOpen"
      :title="t('personalGit.detail')"
      width="min(720px, calc(100vw - 32px))"
      append-to-body
      @closed="closeCredentialDetail"
    >
      <MarDescriptions :column="1" border>
        <MarDescriptionsItem :label="t('personalGit.credentialId')">{{
          detail.id
        }}</MarDescriptionsItem>
        <MarDescriptionsItem :label="t('personalGit.name')">{{ detail.name }}</MarDescriptionsItem>
        <MarDescriptionsItem :label="t('personalGit.remote')"
          ><code class="git-scope">{{ formatGitRemoteUrl(detail) }}</code></MarDescriptionsItem
        >
        <MarDescriptionsItem
          v-if="detail.protocol === 'HTTPS'"
          :label="t('personalGit.username')"
          >{{ detail.username }}</MarDescriptionsItem
        >
        <MarDescriptionsItem :label="t('personalGit.identity')"
          ><template v-if="detail.commitName"
            >{{ detail.commitName }} &lt;{{ detail.commitEmail }}&gt;</template
          ><span v-else>{{ t('personalGit.identityEmpty') }}</span></MarDescriptionsItem
        >
        <MarDescriptionsItem :label="t('personalGit.secretStatus')"
          ><MarTag :type="detail.hasSecret ? 'success' : 'info'">{{
            t(detail.hasSecret ? 'personalGit.configured' : 'personalGit.notConfigured')
          }}</MarTag></MarDescriptionsItem
        >
        <MarDescriptionsItem
          v-if="detail.protocol === 'SSH'"
          :label="t('personalGit.passphraseStatus')"
          ><MarTag :type="detail.hasPassphrase ? 'success' : 'info'">{{
            t(detail.hasPassphrase ? 'personalGit.configured' : 'personalGit.notConfigured')
          }}</MarTag></MarDescriptionsItem
        >
      </MarDescriptions>
      <template #footer>
        <div class="detail-close">
          <MarButton :disabled="saving" @click="closeCredentialDetail">{{
            t('personalGit.close')
          }}</MarButton>
        </div>
      </template>
    </MarDialog>
    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="dialogOpen"
      v-model="dialogOpen"
      :title="t(editing ? 'personalGit.editCredential' : 'personalGit.add')"
      width="min(620px, calc(100vw - 32px))"
      append-to-body
      :doing="saving"
      @closed="closeCredential"
    >
      <MarForm
        ref="credentialForm"
        :model="draft"
        :rules="credentialRules"
        label-position="top"
        :disabled="saving"
        @submit.prevent="saveCredential"
      >
        <MarFormItem prop="name" :label="t('personalGit.name')"
          ><MarInput v-model="draft.name" :placeholder="t('personalGit.nameHint')" :maxlength="320"
        /></MarFormItem>
        <MarFormItem prop="remoteUrl" :label="t('personalGit.remote')"
          ><MarInput
            v-model="draft.remoteUrl"
            :placeholder="t('personalGit.remoteHint')"
            :maxlength="2048"
            :validate-event="false"
            @change="changeRemote"
        /></MarFormItem>
        <MarFormItem
          v-if="draftProtocol === 'HTTPS'"
          prop="username"
          :label="t('personalGit.username')"
          ><MarInput
            v-model="draft.username"
            :placeholder="t('personalGit.usernameHint')"
            :maxlength="320"
            autocomplete="off"
        /></MarFormItem>
        <section class="git-identity-fields">
          <p class="git-form-group-title">{{ t('personalGit.identity') }}</p>
          <p class="git-hint">{{ t('personalGit.identityHint') }}</p>
          <div class="git-field-pair">
            <MarFormItem prop="commitName" :label="t('personalGit.commitName')"
              ><MarInput
                v-model="draft.commitName"
                :placeholder="t('personalGit.namePlaceholder')"
                :maxlength="320"
            /></MarFormItem>
            <MarFormItem prop="commitEmail" :label="t('personalGit.email')"
              ><MarInput
                v-model="draft.commitEmail"
                :placeholder="t('personalGit.emailPlaceholder')"
                :maxlength="320"
            /></MarFormItem>
          </div>
        </section>
        <MarFormItem
          prop="secret"
          :label="t(draftProtocol === 'SSH' ? 'personalGit.privateKey' : 'personalGit.password')"
        >
          <MarInput
            v-model="draft.secret"
            :type="draftProtocol === 'SSH' ? 'textarea' : 'password'"
            :rows="5"
            :placeholder="
              t(
                editing
                  ? 'personalGit.keepSecret'
                  : draftProtocol === 'SSH'
                    ? 'personalGit.keyHint'
                    : 'personalGit.secretHint'
              )
            "
            autocomplete="new-password"
            :maxlength="32768"
          />
        </MarFormItem>
        <template v-if="draftProtocol === 'SSH'">
          <MarFormItem prop="passphrase" :label="t('personalGit.passphrase')"
            ><MarInput
              v-model="draft.passphrase"
              type="password"
              :disabled="draft.clearPassphrase"
              :placeholder="
                t(
                  editing?.hasPassphrase
                    ? 'personalGit.keepPassphrase'
                    : 'personalGit.passphraseHint'
                )
              "
              autocomplete="new-password"
              :maxlength="4096"
          /></MarFormItem>
          <MarCheckbox v-if="editing?.hasPassphrase" v-model="draft.clearPassphrase">{{
            t('personalGit.clearPassphrase')
          }}</MarCheckbox>
          <p class="git-hint">{{ t('personalGit.sshNotice') }}</p>
        </template>
        <p class="git-hint">{{ t('personalGit.secretNotice') }}</p>
      </MarForm>
      <template #footer
        ><MarButton :disabled="saving" @click="closeCredential">{{
          t('personalGit.cancel')
        }}</MarButton
        ><MarButton type="primary" :loading="saving" @click="saveCredential">{{
          t('personalGit.save')
        }}</MarButton></template
      >
    </MarDialog>
  </MarLoadingPanel>
</template>

<style scoped>
.git-read-status {
  padding-block: 0.5rem;
}
.git-credential .git-scope {
  margin-block-end: 0.25rem;
  font-size: var(--mar-font-size-detail);
  font-family: var(--mar-font-mono);
  color: var(--mar-text-secondary);
}
.git-hint {
  color: var(--mar-text-secondary);
  line-height: 1.6;
}
.git-credential {
  cursor: pointer;
}
.git-name.mar-ui-button {
  --mar-ui-button-fg: var(--mar-text-primary);
  max-inline-size: 100%;
  min-inline-size: 0;
  font: inherit;
  text-align: start;
}
.git-form-group-title {
  margin: 0 0 8px;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-body);
  font-weight: 500;
}
.git-identity-fields {
  margin-bottom: 18px;
}
.git-field-pair {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 16px;
}
.git-scope {
  display: block;
  overflow-wrap: anywhere;
}
.detail-close {
  display: flex;
  flex-wrap: wrap;
}
.detail-close {
  justify-content: flex-end;
}
small {
  color: var(--mar-text-secondary);
}
@media (max-width: 600px) {
  .git-credential .mar-settings-credential-meta {
    flex-direction: column;
  }
  .git-field-pair {
    grid-template-columns: minmax(0, 1fr);
    gap: 0;
  }
}
</style>
