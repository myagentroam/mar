<script setup lang="ts">
import ManagementReadFailure from '@myagentroam/web-core/ManagementReadFailure.vue';
import ManagementDetailButton from '@myagentroam/web-core/ManagementDetailButton.vue';
import '@myagentroam/web-core/management-detail.css';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarAlert } from '@myagentroam/mar-ui/alert';
import OrganizationPicker from '@myagentroam/web-core/OrganizationPicker.vue';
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
import { watchManagementPageFailure } from '@myagentroam/web-core/management-page';
import { showMessage } from '@myagentroam/web-core/message-feedback';

import { MarIcon, marIcon } from '@myagentroam/mar-ui/icons';
import { computed, nextTick, onMounted, onUnmounted, ref, useId, watch } from 'vue';
import { MarMessageBox } from '@myagentroam/web-core/MessageBoxService';
import {
  organizationCascaderOptions,
  organizationPath,
  roleLabel,
  type EnterpriseRole,
  type OrganizationSummary
} from '@/service/enterprise-management-service';
import {
  managementUrlValues,
  replaceManagementUrlValues
} from '@myagentroam/web-core/management-url';
import { translate } from '@/service/locale-preference-service';
import { errorMessage } from '@myagentroam/web-core/workbench-presentation';
import { createUserManagementService } from '@/service/user-management-service';
import ManagementPagination from '@myagentroam/web-core/ManagementPagination.vue';

interface EnterpriseUser {
  id: number;
  username: string;
  email: string | null;
  nickname: string | null;
  role: EnterpriseRole;
  organizationId: number;
  fixedAdmin: boolean;
  enabled: boolean;
}
interface UserDeletionSummary {
  username: string;
  tasks: number;
  models: number;
  connectors: number;
  credentials: number;
  secrets: number;
  apps: number;
  projects: number;
  conversations: number;
  subscriptions: number;
  proxies: number;
  organizationId: number | null;
  role: string | null;
  sessions: number;
  externalIdentities: number;
  grants: number;
  personalNodes: number;
  personalWorkspaces: number;
}
const props = defineProps<{
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
  readonly writable: boolean;
  readonly admin: boolean;
  readonly actorId?: number;
}>();
const organizations = ref<readonly OrganizationSummary[]>([]);
const organizationsLoading = ref(false);
const userOpen = ref(false);
const editingUser = ref<EnterpriseUser>();
const userDetail = ref<EnterpriseUser>();
const userFormRef = ref<FormInstance>();
const createUserTrigger = ref<InstanceType<typeof MarButton>>();
const savingUser = ref(false);
const lifetime = new AbortController();
let disposed = false;
let returningFromCreation = false;
watch(
  userOpen,
  (open) => {
    if (open) returningFromCreation = editingUser.value === undefined;
  },
  { flush: 'sync' }
);
function isCurrentUserDialog(): boolean {
  return !disposed && userOpen.value;
}
function restoreCreateFocus(): void {
  if (!returningFromCreation) return;
  void nextTick(() => {
    if (!disposed && !userOpen.value && credentials.value === undefined)
      createUserTrigger.value?.focus();
  });
}
const userForm = ref<{
  username: string;
  email: string;
  nickname: string;
  role: EnterpriseRole;
  organizationId: number;
}>({ username: '', email: '', nickname: '', role: 'MEMBER', organizationId: 1 });
const credentialResults = ref<{ titleKey: string; username: string; password: string }[]>([]);
const credentials = computed(() => credentialResults.value[0]);
const credentialSequence = ref(0);
function dismissCredentials(): void {
  credentialResults.value.shift();
  credentialSequence.value += 1;
}
const keyword = ref('');
const roleFilterLabel = useId();
const enabledFilterLabel = useId();
const roleFilter = ref<EnterpriseRole>();
const organizationFilter = ref<number>();
const enabledFilter = ref<boolean>();
const sortBy = ref<string>();
const sortOrder = ref<'asc' | 'desc'>();
const initialFilters = managementUrlValues('users', ['keyword', 'role', 'organization', 'status']);
keyword.value = initialFilters.keyword ?? '';
roleFilter.value = initialFilters.role as EnterpriseRole | undefined;
organizationFilter.value = initialFilters.organization
  ? Number(initialFilters.organization)
  : undefined;
enabledFilter.value =
  initialFilters.status === 'enabled'
    ? true
    : initialFilters.status === 'disabled'
      ? false
      : undefined;
const usersPage = createUserManagementService<EnterpriseUser>({
  request: props.request,
  endpoint: '/api/enterprise/users',
  query: () => ({
    keyword: keyword.value,
    role: roleFilter.value,
    organizationId: organizationFilter.value,
    status:
      enabledFilter.value === undefined ? undefined : enabledFilter.value ? 'enabled' : 'disabled',
    sortBy: sortBy.value,
    sortOrder: sortOrder.value
  })
});
watchManagementPageFailure(usersPage);
const tableLoading = computed(
  () => organizationsLoading.value || (usersPage.loading.value && !usersPage.loadingMore.value)
);
let loadSequence = 0;
watch([keyword, roleFilter, organizationFilter, enabledFilter], () => {
  replaceManagementUrlValues('users', {
    keyword: keyword.value,
    role: roleFilter.value,
    organization: organizationFilter.value,
    status:
      enabledFilter.value === undefined ? undefined : enabledFilter.value ? 'enabled' : 'disabled'
  });
  void usersPage.load(true);
});
const userRules = computed<FormRules>(() => ({
  username: [
    {
      required: true,
      whitespace: true,
      message: translate('generated.organizationUserManagementPage.enterAUsername'),
      trigger: 'blur'
    },
    {
      max: 80,
      message: translate(
        'generated.organizationUserManagementPage.theUsernameCannotExceed80Characters'
      ),
      trigger: 'blur'
    }
  ],
  email: [
    {
      type: 'email',
      message: translate('generated.organizationUserManagementPage.enterAValidEmailAddress'),
      trigger: 'blur'
    },
    {
      max: 254,
      message: translate(
        'generated.organizationUserManagementPage.theEmailAddressCannotExceed254Characters'
      ),
      trigger: 'blur'
    }
  ],
  nickname: [
    {
      max: 80,
      message: translate(
        'generated.organizationUserManagementPage.theDisplayNameCannotExceed80Characters'
      ),
      trigger: 'blur'
    }
  ],
  role: [
    {
      required: true,
      message: translate('generated.organizationUserManagementPage.selectARole'),
      trigger: 'change'
    }
  ],
  organizationId: [
    {
      required: true,
      message: translate('generated.organizationUserManagementPage.selectAnOrganization'),
      trigger: 'change'
    }
  ]
}));
const roles = computed<readonly EnterpriseRole[]>(() =>
  props.admin ? ['ADMIN', 'ORG_ADMIN', 'MEMBER'] : ['ORG_ADMIN', 'MEMBER']
);
const path = (id: number) => organizationPath(organizations.value, id);
function openUserDetail(user: EnterpriseUser): void {
  userDetail.value = user;
}
const organizationOptions = computed(() => organizationCascaderOptions(organizations.value));
async function load(afterWrite = false): Promise<void> {
  if (disposed) return;
  const current = ++loadSequence;
  organizationsLoading.value = !afterWrite;
  let organizationFailure: { error: unknown } | undefined;
  try {
    const organizationResult = await props.request<{
      organizations: readonly OrganizationSummary[];
    }>('/api/organizations');
    if (current === loadSequence) organizations.value = organizationResult.organizations;
  } catch (error) {
    organizationFailure = { error };
  } finally {
    if (current === loadSequence) organizationsLoading.value = false;
  }
  if (current !== loadSequence) return;
  if (afterWrite) return usersPage.reloadAfterWrite();
  await usersPage.load(true);
  if (current === loadSequence && organizationFailure && !usersPage.failure.value) {
    const { error } = organizationFailure;
    showMessage(
      error instanceof Error
        ? errorMessage(error)
        : translate('generated.organizationUserManagementPage.unableToLoadOrganizationsAndUsers'),
      'error',
      error
    );
  }
}
function changeSort(input: { readonly prop?: string; readonly order?: string | null }): void {
  sortBy.value = input.order ? input.prop : undefined;
  sortOrder.value =
    input.order === 'descending' ? 'desc' : input.order === 'ascending' ? 'asc' : undefined;
  void usersPage.load(true);
}
async function createUser(draft: typeof userForm.value): Promise<void> {
  try {
    const result = await props.request<{ user: EnterpriseUser; temporaryPassword: string }>(
      '/api/enterprise/users',
      {
        method: 'POST',
        body: JSON.stringify({
          ...draft,
          email: draft.email || undefined,
          nickname: draft.nickname || undefined
        })
      }
    );
    if (disposed) return;
    // UI cancellation cannot revoke a successful write or discard its one-time credentials.
    credentialResults.value.push({
      titleKey: 'generated.organizationUserManagementPage.userCreated',
      username: result.user.username,
      password: result.temporaryPassword
    });
    if (isCurrentUserDialog()) userOpen.value = false;
    void load(true);
  } catch (error) {
    if (!isCurrentUserDialog()) return;
    showMessage(
      error instanceof Error
        ? errorMessage(error)
        : translate('generated.organizationUserManagementPage.unableToCreateUser'),
      'error',
      error
    );
  }
}
function openCreateUser(): void {
  editingUser.value = undefined;
  userForm.value = { username: '', email: '', nickname: '', role: 'MEMBER', organizationId: 1 };
  userOpen.value = true;
}
function openEditUser(user: EnterpriseUser): void {
  editingUser.value = user;
  userForm.value = {
    username: user.username,
    email: user.email ?? '',
    nickname: user.nickname ?? '',
    role: user.role,
    organizationId: user.organizationId
  };
  userOpen.value = true;
}
async function saveUser(): Promise<void> {
  if (!isCurrentUserDialog() || savingUser.value || !props.writable) return;
  savingUser.value = true;
  try {
    const target = editingUser.value;
    const valid = await userFormRef.value?.validate().catch(() => false);
    if (!valid || !isCurrentUserDialog() || !props.writable) return;
    const draft = { ...userForm.value };
    if (!target) return await createUser(draft);
    const userId = target.id;
    try {
      await props.request(`/api/enterprise/users/${userId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          email: draft.email || null,
          nickname: draft.nickname || null,
          role: draft.role,
          organizationId: draft.organizationId
        })
      });
    } catch (error) {
      if (!isCurrentUserDialog()) return;
      showMessage(
        error instanceof Error
          ? errorMessage(error)
          : translate('generated.organizationUserManagementPage.unableToUpdateUser'),
        'error',
        error
      );
      return;
    }
    if (isCurrentUserDialog()) {
      userOpen.value = false;
      editingUser.value = undefined;
      showMessage(translate('generated.organizationUserManagementPage.userUpdated'), 'success');
    }
  } finally {
    savingUser.value = false;
  }
  if (!disposed) void load(true);
}
async function resetPassword(user: EnterpriseUser): Promise<void> {
  let password = '';
  try {
    await MarMessageBox.confirm(
      translate(
        'generated.organizationUserManagementPage.resetThePasswordForExistingSessionsWill',
        { value0: user.username }
      ),
      translate('generated.organizationUserManagementPage.resetPassword'),
      {
        type: 'danger',
        signal: lifetime.signal,
        submit: async () => {
          if (!props.writable) throw 'cancel';
          const result = await props.request<{ temporaryPassword: string }>(
            `/api/management/users/${user.id}/reset-password`,
            { method: 'POST' }
          );
          password = result.temporaryPassword;
        },
        confirmButtonText: translate('generated.organizationUserManagementPage.resetPassword2'),
        cancelButtonText: translate('generated.organizationUserManagementPage.cancel')
      }
    );
    credentialResults.value.push({
      titleKey: 'generated.organizationUserManagementPage.passwordReset',
      username: user.username,
      password
    });
  } catch (error) {
    if (error !== 'cancel') showMessage(errorMessage(error), 'error', error);
  }
}
async function copyCredentials(): Promise<void> {
  if (credentials.value === undefined) return;
  try {
    if (navigator.clipboard?.writeText === undefined) throw new Error('CLIPBOARD_UNAVAILABLE');
    await navigator.clipboard.writeText(
      translate('generated.organizationUserManagementPage.usernamePassword', {
        value0: credentials.value.username,
        value1: credentials.value.password
      })
    );
    showMessage(
      translate('generated.organizationUserManagementPage.usernameAndPasswordCopied'),
      'info'
    );
  } catch {
    showMessage(
      translate('generated.organizationUserManagementPage.unableToAccessTheClipboardCopyThe'),
      'error'
    );
  }
}
async function changeStatus(user: EnterpriseUser) {
  const enabled = !user.enabled;
  const label = translate(
    enabled
      ? 'generated.organizationUserManagementPage.restore'
      : 'generated.organizationUserManagementPage.suspend'
  );
  try {
    await MarMessageBox.confirm(
      translate(
        enabled
          ? 'generated.organizationUserManagementPage.restoreConfirm'
          : 'generated.organizationUserManagementPage.suspendConfirm',
        { value0: user.username }
      ),
      label,
      {
        confirmButtonText: label,
        signal: lifetime.signal,
        ...(!enabled ? { type: 'danger' as const } : {})
      }
    );
    if (disposed || !props.writable) return;
    await props.request('/api/enterprise/users/' + user.id + '/status', {
      method: 'PATCH',
      body: JSON.stringify({ enabled })
    });
    if (!disposed) showMessage(translate('common.saved'), 'success');
  } catch (error) {
    if (error === 'cancel' || error === 'close' || disposed) return;
    showMessage(errorMessage(error), 'error', error);
  }
  if (!disposed) void load(true);
}
async function removeUser(user: EnterpriseUser): Promise<void> {
  try {
    const { summary } = await props.request<{ summary: UserDeletionSummary }>(
      `/api/management/users/${user.id}/deletion-summary`
    );
    await MarMessageBox.confirm(
      translate(
        'generated.organizationUserManagementPage.deletingRemovesPersonalNodesPersonalWorkspacesSessions',
        {
          value0: summary.username,
          value1: summary.personalNodes,
          value2: summary.personalWorkspaces,
          value3: summary.sessions,
          value4: summary.externalIdentities,
          value5: summary.grants,
          value6: summary.tasks,
          value7: summary.models,
          value8: summary.connectors,
          value9: summary.credentials,
          value10: summary.secrets,
          value11: summary.apps,
          value12: summary.conversations,
          value13: summary.projects,
          value14: summary.proxies,
          value15: summary.subscriptions
        }
      ),
      translate('generated.organizationUserManagementPage.deleteUser'),
      {
        type: 'danger',
        signal: lifetime.signal,
        submit: async () => {
          if (!props.writable) throw 'cancel';
          await props.request(`/api/management/users/${user.id}`, {
            method: 'DELETE',
            body: JSON.stringify(summary)
          });
        },
        confirmButtonText: translate('generated.organizationUserManagementPage.deleteUser2'),
        cancelButtonText: translate('generated.organizationUserManagementPage.cancel2')
      }
    );
    if (disposed) return;
    showMessage(translate('common.deleted'), 'success');
    void load(true);
  } catch (error) {
    if (error !== 'cancel') showMessage(errorMessage(error), 'error', error);
  }
}
onMounted(() => {
  usersPage.start();
  void load();
});
onUnmounted(() => {
  disposed = true;
  lifetime.abort();
  loadSequence += 1;
  usersPage.dispose();
});
</script>

<template>
  <section class="mar-management-page mar-management-list">
    <div class="mar-filter-row">
      <label class="mar-filter-field"
        ><span>{{ translate('generated.organizationUserManagementPage.user') }}</span
        ><MarInput
          v-model="keyword"
          clearable
          :placeholder="
            translate('generated.organizationUserManagementPage.enterAUsernameEmailOrDisplayName')
          "
          :clear-icon="marIcon('clear-input')"
      /></label>
      <label class="mar-filter-field"
        ><span :id="roleFilterLabel">{{
          translate('generated.organizationUserManagementPage.role')
        }}</span
        ><MarSelect
          v-model="roleFilter"
          :aria-labelledby="roleFilterLabel"
          clearable
          :placeholder="translate('generated.organizationUserManagementPage.selectARole2')"
          ><MarOption
            v-for="role in roles"
            :key="role"
            :label="roleLabel(role)"
            :value="role" /></MarSelect
      ></label>
      <label class="mar-filter-field"
        ><span>{{ translate('generated.organizationUserManagementPage.organization2') }}</span
        ><OrganizationPicker
          v-model="organizationFilter"
          clearable
          :placeholder="translate('generated.organizationUserManagementPage.selectAnOrganization2')"
          :options="organizationOptions"
      /></label>
      <label class="mar-filter-field"
        ><span :id="enabledFilterLabel">{{
          translate('generated.organizationUserManagementPage.status')
        }}</span
        ><MarSelect
          v-model="enabledFilter"
          :aria-labelledby="enabledFilterLabel"
          clearable
          :placeholder="translate('generated.organizationUserManagementPage.selectAStatus')"
          ><MarOption
            :label="translate('generated.organizationUserManagementPage.enabled')"
            :value="true" /><MarOption
            :label="translate('generated.organizationUserManagementPage.disabled')"
            :value="false" /></MarSelect
      ></label>
    </div>
    <div class="mar-table-actions">
      <MarButton :icon="marIcon('refresh')" :disabled="tableLoading" @click="load()">{{
        translate('generated.organizationUserManagementPage.refresh')
      }}</MarButton>
      <MarButton
        type="primary"
        :icon="marIcon('plus')"
        ref="createUserTrigger"
        :disabled="!writable"
        @click="openCreateUser"
        >{{ translate('generated.organizationUserManagementPage.createUser') }}</MarButton
      >
    </div>
    <p v-if="usersPage.failure.value?.background" class="mar-list-stale" role="status">
      {{ translate('common.listStale') }}
    </p>
    <MarTable
      :aria-busy="tableLoading"
      class="clickable-rows"
      :data="usersPage.items.value"
      row-key="id"
      @row-click="openUserDetail"
      @sort-change="changeSort"
    >
      <template v-if="usersPage.initialFailure.value" #empty
        ><ManagementReadFailure @retry="usersPage.retry"
      /></template>
      <template v-if="tableLoading" #loading
        ><span role="progressbar" :aria-label="translate('common.loading')"
          ><MarBusyIndicator class="mar-read-loading-indicator" /></span
      ></template>
      <MarTableColumn
        prop="username"
        :label="translate('generated.organizationUserManagementPage.user2')"
        sortable="custom"
        min-width="120"
      >
        <template #default="{ row }">
          <ManagementDetailButton @open="openUserDetail(row)">{{
            row.username
          }}</ManagementDetailButton>
        </template>
      </MarTableColumn>
      <MarTableColumn
        prop="email"
        :label="translate('generated.organizationUserManagementPage.email')"
        sortable="custom"
        min-width="160"
      />
      <MarTableColumn
        prop="nickname"
        :label="translate('generated.organizationUserManagementPage.displayName')"
        sortable="custom"
        min-width="140"
      />
      <MarTableColumn
        :label="translate('generated.organizationUserManagementPage.role2')"
        width="190"
        ><template #default="{ row }">{{ roleLabel(row.role) }}</template></MarTableColumn
      >
      <MarTableColumn
        :label="translate('generated.organizationUserManagementPage.organization3')"
        min-width="210"
        ><template #default="{ row }">{{ path(row.organizationId) }}</template></MarTableColumn
      >
      <MarTableColumn
        :label="translate('generated.organizationUserManagementPage.status2')"
        width="100"
        ><template #default="{ row }"
          ><MarTag :type="row.enabled ? 'success' : 'info'" effect="plain">{{
            row.enabled
              ? translate('generated.organizationUserManagementPage.enabled2')
              : translate('generated.organizationUserManagementPage.disabled2')
          }}</MarTag></template
        ></MarTableColumn
      >
      <MarTableColumn
        :label="translate('generated.organizationUserManagementPage.actions2')"
        :width="usersPage.mobileViewport.value ? undefined : 320"
        :min-width="usersPage.mobileViewport.value ? 272 : undefined"
        ><template #default="{ row }"
          ><div class="mar-row-actions mar-row-actions--wrap" @click.stop>
            <MarButton
              link
              :icon="marIcon('edit')"
              :disabled="!writable"
              @click="openEditUser(row)"
              >{{ translate('generated.organizationUserManagementPage.edit2') }}</MarButton
            ><MarButton
              v-if="admin && row.enabled"
              link
              :icon="marIcon('key')"
              :disabled="!writable || row.fixedAdmin"
              @click="resetPassword(row)"
              >{{ translate('generated.organizationUserManagementPage.resetPassword3') }}</MarButton
            ><MarButton
              v-if="!row.fixedAdmin && row.id !== actorId && (admin || row.role === 'MEMBER')"
              link
              :disabled="!writable"
              @click="changeStatus(row)"
            >
              {{
                translate(
                  row.enabled
                    ? 'generated.organizationUserManagementPage.suspend'
                    : 'generated.organizationUserManagementPage.restore'
                )
              }}
            </MarButton>
            <MarButton
              v-if="admin && !row.enabled && !row.fixedAdmin"
              link
              type="danger"
              :icon="marIcon('delete')"
              :disabled="!writable || row.fixedAdmin"
              @click="removeUser(row)"
              >{{ translate('generated.organizationUserManagementPage.delete2') }}</MarButton
            >
          </div></template
        ></MarTableColumn
      >
    </MarTable>
    <ManagementPagination
      :total="usersPage.total.value"
      :has-more="usersPage.hasMore.value"
      :loading="usersPage.loading.value"
      :loading-more="usersPage.loadingMore.value"
      :page="usersPage.page.value"
      :mobile="usersPage.mobileViewport.value"
      :mobile-visible-count="usersPage.mobileVisibleCount.value"
      @page="usersPage.setPage"
      :failed="usersPage.failure.value !== undefined"
      :incremental-failed="usersPage.failure.value?.incremental === true"
      :error="usersPage.failure.value?.error"
      :context-key="usersPage.contextKey.value"
      @retry="usersPage.retry"
      @load-more="usersPage.loadMore"
    />
    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="userOpen"
      v-model="userOpen"
      :doing="savingUser"
      @close="userOpen = false"
      @close-auto-focus="restoreCreateFocus"
      :title="
        editingUser === undefined
          ? translate('generated.organizationUserManagementPage.createUser2')
          : translate('generated.organizationUserManagementPage.editUser')
      "
      width="min(480px, calc(100vw - 32px))"
      ><MarForm
        ref="userFormRef"
        scroll-to-error
        :model="userForm"
        :rules="userRules"
        label-position="top"
        ><MarFormItem
          :label="translate('generated.organizationUserManagementPage.username')"
          prop="username"
          ><MarInput
            v-model="userForm.username"
            :placeholder="translate('generated.organizationUserManagementPage.enterAUsername2')"
            :disabled="savingUser || editingUser !== undefined" /></MarFormItem
        ><MarFormItem
          :label="translate('generated.organizationUserManagementPage.email2')"
          prop="email"
          ><MarInput
            v-model="userForm.email"
            :disabled="savingUser"
            :placeholder="
              translate('generated.organizationUserManagementPage.enterAnEmailAddressOptional')
            " /></MarFormItem
        ><MarFormItem
          :label="translate('generated.organizationUserManagementPage.displayName2')"
          prop="nickname"
          ><MarInput
            v-model="userForm.nickname"
            :disabled="savingUser"
            :placeholder="
              translate('generated.organizationUserManagementPage.enterADisplayNameOptional')
            " /></MarFormItem
        ><MarFormItem
          :label="translate('generated.organizationUserManagementPage.role3')"
          prop="role"
          ><MarSelect
            v-model="userForm.role"
            :disabled="savingUser || editingUser?.fixedAdmin"
            :placeholder="translate('generated.organizationUserManagementPage.selectARole3')"
            :clear-icon="marIcon('clear-input')"
            :suffix-icon="marIcon('chevron-down')"
            ><MarOption
              v-for="role in roles"
              :key="role"
              :label="roleLabel(role)"
              :value="role" /></MarSelect></MarFormItem
        ><MarFormItem
          :label="translate('generated.organizationUserManagementPage.organization4')"
          prop="organizationId"
          ><label class="user-form-organization">
            <span class="user-form-organization__name">{{
              translate('generated.organizationUserManagementPage.organization4')
            }}</span>
            <OrganizationPicker
              v-model="userForm.organizationId"
              :disabled="savingUser || userForm.role === 'ADMIN'"
              :placeholder="
                translate('generated.organizationUserManagementPage.selectAnOrganization3')
              "
              :options="organizationOptions"
            /> </label></MarFormItem></MarForm
      ><template #footer
        ><MarButton :disabled="savingUser" @click="userOpen = false">{{
          translate('generated.organizationUserManagementPage.cancel5')
        }}</MarButton
        ><MarButton type="primary" :disabled="!writable" :loading="savingUser" @click="saveUser">{{
          editingUser === undefined
            ? translate('generated.organizationUserManagementPage.createUser3')
            : translate('generated.organizationUserManagementPage.save2')
        }}</MarButton></template
      ></MarDialog
    >
    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="credentials !== undefined"
      :key="credentialSequence"
      :model-value="credentials !== undefined"
      :title="translate(credentials.titleKey)"
      width="min(440px, calc(100vw - 32px))"
      @close="dismissCredentials"
      ><MarAlert
        :title="
          translate(
            'generated.organizationUserManagementPage.temporaryCredentialsAreShownOnlyOnceThe'
          )
        "
        type="warning"
        :closable="false"
        show-icon
        ><template #icon><MarIcon name="warning" /></template
      ></MarAlert>
      <MarDescriptions
        v-if="credentials"
        class="credential-details mar-detail-descriptions"
        :column="1"
        border
      >
        <MarDescriptionsItem
          :label="translate('generated.organizationUserManagementPage.username2')"
          ><code>{{ credentials.username }}</code></MarDescriptionsItem
        >
        <MarDescriptionsItem
          :label="translate('generated.organizationUserManagementPage.temporaryPassword')"
          ><code>{{ credentials.password }}</code></MarDescriptionsItem
        >
      </MarDescriptions>
      <template #footer
        ><MarButton @click="copyCredentials">{{
          translate('generated.organizationUserManagementPage.copyUsernameAndPassword')
        }}</MarButton
        ><MarButton type="primary" @click="dismissCredentials">{{
          translate('generated.organizationUserManagementPage.done')
        }}</MarButton></template
      >
    </MarDialog>
    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="userDetail !== undefined"
      :model-value="true"
      :title="translate('generated.organizationUserManagementPage.userDetails')"
      width="min(720px, calc(100vw - 32px))"
      @update:model-value="userDetail = undefined"
    >
      <MarDescriptions class="mar-detail-descriptions" :column="1" border>
        <MarDescriptionsItem :label="translate('common.userId')">{{
          userDetail.id
        }}</MarDescriptionsItem>
        <MarDescriptionsItem :label="translate('generated.organizationUserManagementPage.user2')">{{
          userDetail.username
        }}</MarDescriptionsItem>
        <MarDescriptionsItem
          :label="translate('generated.organizationUserManagementPage.email2')"
          >{{ userDetail.email ?? '-' }}</MarDescriptionsItem
        >
        <MarDescriptionsItem
          :label="translate('generated.organizationUserManagementPage.displayName')"
          >{{ userDetail.nickname ?? '-' }}</MarDescriptionsItem
        >
        <MarDescriptionsItem :label="translate('generated.organizationUserManagementPage.role2')">{{
          roleLabel(userDetail.role)
        }}</MarDescriptionsItem>
        <MarDescriptionsItem
          :label="translate('generated.organizationUserManagementPage.organization3')"
          >{{ path(userDetail.organizationId) }}</MarDescriptionsItem
        >
        <MarDescriptionsItem :label="translate('generated.organizationUserManagementPage.status2')"
          ><MarTag :type="userDetail.enabled ? 'success' : 'info'" effect="plain">{{
            userDetail.enabled
              ? translate('generated.organizationUserManagementPage.enabled2')
              : translate('generated.organizationUserManagementPage.disabled2')
          }}</MarTag></MarDescriptionsItem
        >
      </MarDescriptions>
    </MarDialog>
  </section>
</template>

<style scoped>
.user-form-organization {
  width: 100%;
}

.user-form-organization__name {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
.credential-details {
  margin-top: 12px;
}
.credential-details code {
  font-size: var(--mar-font-size-meta);
  overflow-wrap: anywhere;
}
</style>
