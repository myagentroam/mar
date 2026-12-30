<script setup lang="ts">
import { isAccessDenied } from '../../util/api-error.js';
import ManagementReadFailure from './ManagementReadFailure.vue';
import SettingsList from './SettingsList.vue';
import SettingsListItem from './SettingsListItem.vue';
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { MarLoadingPanel } from '@myagentroam/mar-ui/loading-panel';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarCheckbox } from '@myagentroam/mar-ui/checkbox';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarSelect, MarOption } from '@myagentroam/mar-ui/select';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import { MarTag } from '@myagentroam/mar-ui/tag';
import { marIcon } from '@myagentroam/mar-ui/icons';
import type { UserApiKey } from '@myagentroam/protocol';
import { createUserApiKeyService } from '../../service/user-api-key-service.js';
import { translate as t } from '../../service/locale-preference-service.js';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { MarMessageBox } from '../../service/message-box-service.js';
import { showMessage } from '../../service/message-feedback-service.js';
import { errorMessage } from '../../util/error-presentation.js';
import { managementDateTime } from '../../util/time-presentation.js';
const props = defineProps<{ request: <T>(path: string, init?: RequestInit) => Promise<T> }>();
const service = createUserApiKeyService(props.request);
// The page owns key metadata; only the current issuance dialog may hold a secret.
const initial = ref(true);
const failed = ref(false);
const loading = ref(true),
  creating = ref(false),
  busy = ref(false),
  secret = ref('');
const keys = ref<UserApiKey[]>([]),
  form = ref<FormInstance>();
const order = ref<'ascending' | 'descending'>();
const sortedKeys = computed(() => {
  if (!order.value) return keys.value;
  const direction = order.value === 'ascending' ? 1 : -1;
  return [...keys.value].sort((a, b) =>
    a.name < b.name ? -direction : a.name > b.name ? direction : 0
  );
});
function sortByName() {
  order.value = !order.value ? 'ascending' : order.value === 'ascending' ? 'descending' : undefined;
}
const draft = reactive({ name: '', manage: false, days: 90 });
const rules: FormRules = {
  name: [
    {
      required: true,
      whitespace: true,
      message: t('marAgentModels.connectorRequired'),
      trigger: 'blur'
    }
  ]
};
let lifetime = new AbortController();
let listSequence = 0;
async function load(afterWrite = false) {
  const refreshing = !initial.value && !failed.value;
  const current = ++listSequence;
  loading.value = !afterWrite;
  try {
    const items = await service.list();
    if (current !== listSequence) return;
    failed.value = false;
    keys.value = items.filter((key) => key.revokedAt === null);
  } catch (error) {
    if (current !== listSequence) return;
    const denied = isAccessDenied(error);
    if (denied) {
      lifetime.abort();
      lifetime = new AbortController();
      reset();
    }
    if (refreshing && !denied) {
      if (!afterWrite) showMessage(t('common.refreshFailed'), 'error', error);
    } else {
      keys.value = [];
      failed.value = true;
    }
  } finally {
    if (current === listSequence) {
      loading.value = false;
      initial.value = false;
    }
  }
}
async function copySecret() {
  try {
    await navigator.clipboard.writeText(secret.value);
    showMessage(t('marAgentModels.keyCopied'), 'info');
  } catch {
    showMessage(t('marAgentModels.keyCopyFailed'), 'error');
  }
}
function reset() {
  busy.value = false;
  creating.value = false;
  secret.value = '';
  Object.assign(draft, { name: '', manage: false, days: 90 });
}
function expired(key: UserApiKey) {
  return key.expiresAt !== null && key.expiresAt <= Date.now();
}
async function act(action: 'create' | 'rotate' | 'revoke', key?: UserApiKey) {
  if (busy.value) return;
  const { signal } = lifetime;
  busy.value = true;
  try {
    let value = '';
    if (action === 'create') {
      if (!(await form.value?.validate().catch(() => false)) || signal.aborted) return;
      const issued = await service.create({
        name: draft.name,
        expiresAt: draft.days ? Date.now() + draft.days * 86400000 : null,
        metadata: { connectors: draft.manage ? ['manage'] : [] }
      });
      if (signal.aborted) return;
      keys.value = [issued.key, ...keys.value.filter((row) => row.id !== issued.key.id)];
      value = issued.secret;
    } else if (key) {
      const { id, name } = key;
      await MarMessageBox.confirm(
        t(
          action === 'rotate'
            ? 'marAgentModels.keyRotateConfirm'
            : 'marAgentModels.keyRevokeConfirm',
          { name }
        ),
        t(action === 'rotate' ? 'marAgentModels.rotateTitle' : 'marAgentModels.revokeKeyTitle'),
        {
          type: 'danger',
          confirmButtonText: t(
            action === 'rotate' ? 'marAgentModels.keyRotate' : 'marAgentModels.keyRevoke'
          ),
          signal,
          submit: async () => {
            if (action === 'rotate') value = await service.rotate(id);
            else await service.revoke(id);
          }
        }
      );
    }
    if (signal.aborted) return;
    if (key && action === 'revoke') keys.value = keys.value.filter((row) => row.id !== key.id);
    reset();
    secret.value = value;
  } catch (error) {
    if (!signal.aborted && error !== 'cancel' && error !== 'close')
      showMessage(errorMessage(error), 'error', error);
    return;
  } finally {
    if (!signal.aborted) busy.value = false;
  }
  if (!signal.aborted) {
    if (action === 'revoke') showMessage(t('common.keyRevoked'), 'success');
    void load(true);
  }
}
onMounted(() => void load());
onBeforeUnmount(() => {
  lifetime.abort();
  listSequence++;
  reset();
});
</script>
<template>
  <MarLoadingPanel class="user-api-keys" :loading="initial" variant="page">
    <SettingsList
      :title="t('marAgentModels.keyTitle')"
      :summary="t('marAgentModels.keySummary')"
      :create-label="t('marAgentModels.keyCreate')"
      :disabled="busy || initial"
      :refreshing="!initial && !failed && loading"
      :count="keys.length"
      :empty-text="!loading && !failed ? t('settings.keysEmpty') : ''"
      @create="creating = true"
      @refresh="load()"
    >
      <template #tools>
        <MarButton
          v-if="keys.length > 1"
          link
          :disabled="busy"
          :icon="
            marIcon(
              order === 'descending'
                ? 'arrow-down'
                : order === 'ascending'
                  ? 'arrow-up'
                  : 'chevron-down'
            )
          "
          :aria-label="
            t(
              order === 'descending'
                ? 'settings.keysDescending'
                : order === 'ascending'
                  ? 'settings.keysAscending'
                  : 'settings.keysSortName'
            )
          "
          @click="sortByName"
          >{{ t('marAgentModels.keyName') }}</MarButton
        >
      </template>
      <template #status>
        <ManagementReadFailure
          v-if="failed"
          :retrying="loading"
          :message="t('settings.keysLoadFailed')"
          @retry="load()"
        />
      </template>
      <SettingsListItem v-for="row in sortedKeys" :key="row.id">
        <template #heading>
          <span>{{ row.name }}</span>
          <MarTag v-if="expired(row)" type="info" effect="plain">
            {{ t('marAgentModels.keyExpired') }}
          </MarTag>
        </template>
        <template v-if="!expired(row)" #actions>
          <MarButton link :icon="marIcon('swap')" :disabled="busy" @click="act('rotate', row)">
            {{ t('marAgentModels.keyRotate') }}
          </MarButton>
          <MarButton
            link
            type="danger"
            :icon="marIcon('delete')"
            :disabled="busy"
            @click="act('revoke', row)"
          >
            {{ t('marAgentModels.keyRevoke') }}
          </MarButton>
        </template>
        <dl class="mar-settings-credential-meta">
          <div>
            <dt>{{ t('marAgentModels.keyPermissions') }}</dt>
            <dd>
              {{
                row.metadata.connectors?.includes('manage') ? t('marAgentModels.keyManage') : '—'
              }}
            </dd>
          </div>
          <div v-if="!expired(row)">
            <dt>{{ t('marAgentModels.keyExpiry') }}</dt>
            <dd>
              {{
                row.expiresAt === null
                  ? t('marAgentModels.keyNever')
                  : managementDateTime(row.expiresAt)
              }}
            </dd>
          </div>
        </dl>
      </SettingsListItem>
    </SettingsList>
  </MarLoadingPanel>
  <MarDialog
    v-if="creating || secret"
    :model-value="true"
    :doing="busy"
    @update:model-value="reset"
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    :title="t(creating ? 'marAgentModels.keyCreate' : 'marAgentModels.keyTitle')"
    width="min(500px, calc(100vw - 32px))"
  >
    <template v-if="secret">
      <p>{{ t('marAgentModels.keyOnce') }}</p>
      <MarInput
        :model-value="secret"
        readonly
        autocomplete="off"
        :aria-label="t('marAgentModels.keyValue')"
      >
        <template #append>
          <MarButton
            :icon="marIcon('copy')"
            :aria-label="t('marAgentModels.keyCopy')"
            @click="copySecret"
          />
        </template>
      </MarInput>
    </template>
    <MarForm
      v-else-if="creating"
      ref="form"
      :disabled="busy"
      :model="draft"
      :rules="rules"
      label-position="top"
      @submit.prevent="act('create')"
    >
      <MarFormItem :label="t('marAgentModels.keyName')" prop="name"
        ><MarInput v-model="draft.name" maxlength="80" autocomplete="off"
      /></MarFormItem>
      <MarFormItem :label="t('marAgentModels.keyExpiry')"
        ><MarSelect
          v-model="draft.days"
          :suffix-icon="marIcon('chevron-down')"
          :clear-icon="marIcon('clear-input')"
          ><MarOption
            v-for="days in [30, 90, 365, 0]"
            :key="days"
            :value="days"
            :label="
              days ? t('marAgentModels.keyDays', { value0: days }) : t('marAgentModels.keyNever')
            " /></MarSelect
      ></MarFormItem>
      <MarFormItem :label="t('marAgentModels.keyPermissions')"
        ><MarCheckbox v-model="draft.manage">{{
          t('marAgentModels.keyManage')
        }}</MarCheckbox></MarFormItem
      >
      <p v-if="busy" role="status">{{ t('marAgentModels.keyCreating') }}</p>
    </MarForm>
    <template #footer
      ><MarButton v-if="creating" :disabled="busy" @click="reset">{{
        t('marAgentModels.cancel')
      }}</MarButton
      ><MarButton v-if="creating" type="primary" :loading="busy" @click="act('create')">{{
        t('marAgentModels.keyCreate')
      }}</MarButton
      ><MarButton v-else @click="reset">{{ t('marAgentModels.close') }}</MarButton></template
    >
  </MarDialog>
</template>
