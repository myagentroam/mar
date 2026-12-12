<script setup lang="ts">
import { onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarCheckbox } from '@myagentroam/mar-ui/checkbox';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarSelect, MarOption } from '@myagentroam/mar-ui/select';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import { MarTable, MarTableColumn } from '@myagentroam/mar-ui/table';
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
const loading = ref(false),
  creating = ref(false),
  busy = ref(false),
  secret = ref('');
const keys = ref<UserApiKey[]>([]),
  form = ref<FormInstance>();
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
let generation = 0;
let listSequence = 0;
let disposed = false;
async function load() {
  const current = ++listSequence;
  loading.value = true;
  try {
    const items = await service.list();
    if (current === listSequence) keys.value = items;
  } catch (error) {
    if (current === listSequence) {
      keys.value = [];
      showMessage(errorMessage(error), 'error', error);
    }
  } finally {
    if (current === listSequence) loading.value = false;
  }
}
// Issuance cannot be undone and the response is the only copy of the secret. Navigation
// still unmounts the page and invalidates the request through reset().
function requestClose(done: () => void) {
  if (!busy.value) done();
}
function reset() {
  generation++;
  busy.value = false;
  creating.value = false;
  secret.value = '';
  Object.assign(draft, { name: '', manage: false, days: 90 });
}
function expired(key: UserApiKey) {
  return key.expiresAt !== null && key.expiresAt <= Date.now();
}
async function act(action: 'create' | 'rotate' | 'revoke', id?: string) {
  if (busy.value) return;
  const current = generation;
  busy.value = true;
  try {
    let value = '';
    if (action === 'create') {
      if (!(await form.value?.validate().catch(() => false)) || current !== generation) return;
      value = await service.create({
        name: draft.name,
        expiresAt: draft.days ? Date.now() + draft.days * 86400000 : null,
        metadata: { connectors: draft.manage ? ['manage'] : [] }
      });
    } else if (id !== undefined) {
      await MarMessageBox.confirm(
        t(
          action === 'rotate'
            ? 'marAgentModels.keyRotateConfirm'
            : 'marAgentModels.keyRevokeConfirm'
        ),
        t('marAgentModels.keyTitle'),
        { type: 'warning', icon: marIcon('warning') }
      );
      if (current !== generation) return;
      if (action === 'rotate') value = await service.rotate(id);
      else await service.revoke(id);
    }
    if (disposed) return;
    if (current === generation) {
      reset();
      secret.value = value;
    }
    await load();
  } catch (error) {
    if (current === generation && error !== 'cancel' && error !== 'close')
      showMessage(errorMessage(error), 'error', error);
  } finally {
    if (current === generation) busy.value = false;
  }
}
onMounted(() => void load());
onBeforeUnmount(() => {
  disposed = true;
  listSequence++;
  reset();
});
</script>
<template>
  <section class="full settings-panel user-api-keys">
    <h2>{{ t('marAgentModels.keyTitle') }}</h2>
    <p class="key-summary">{{ t('marAgentModels.keySummary') }}</p>
    <div class="mar-table-actions">
      <MarButton
        type="primary"
        :icon="marIcon('plus')"
        :disabled="busy || loading"
        @click="creating = true"
        >{{ t('marAgentModels.keyCreate') }}</MarButton
      >
      <MarButton :icon="marIcon('refresh')" :disabled="busy || loading" @click="load">{{
        t('marAgentModels.refresh')
      }}</MarButton>
    </div>
    <MarTable :data="keys" row-key="id" :aria-busy="loading">
      <template v-if="loading" #loading
        ><span role="progressbar" :aria-label="t('common.loading')"
          ><MarBusyIndicator class="mar-read-loading-indicator" /></span
      ></template>
      <MarTableColumn sortable prop="name" min-width="140" :label="t('marAgentModels.keyName')" />
      <MarTableColumn min-width="160" :label="t('marAgentModels.keyPermissions')"
        ><template #default="{ row }">{{
          row.metadata.connectors?.includes('manage') ? t('marAgentModels.keyManage') : '—'
        }}</template></MarTableColumn
      >
      <MarTableColumn min-width="150" :label="t('marAgentModels.keyExpiry')"
        ><template #default="{ row }"
          ><MarTag v-if="row.revokedAt !== null || expired(row)" type="info" effect="plain">{{
            t(row.revokedAt !== null ? 'marAgentModels.keyRevoked' : 'marAgentModels.keyExpired')
          }}</MarTag
          ><template v-else>{{
            row.expiresAt === null
              ? t('marAgentModels.keyNever')
              : managementDateTime(row.expiresAt)
          }}</template></template
        ></MarTableColumn
      >
      <MarTableColumn min-width="210" :label="t('marAgentModels.actions')"
        ><template #default="{ row }"
          ><template v-if="row.revokedAt === null && !expired(row)"
            ><MarButton
              link
              :icon="marIcon('refresh')"
              :disabled="busy || loading"
              @click="act('rotate', row.id)"
              >{{ t('marAgentModels.keyRotate') }}</MarButton
            ><MarButton
              link
              type="danger"
              :icon="marIcon('delete')"
              :disabled="busy || loading"
              @click="act('revoke', row.id)"
              >{{ t('marAgentModels.keyRevoke') }}</MarButton
            ></template
          ></template
        ></MarTableColumn
      >
    </MarTable>
  </section>
  <MarDialog
    v-if="creating || secret"
    :model-value="true"
    :before-close="requestClose"
    :show-close="!busy"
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
      />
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
      <p>{{ t('marAgentModels.userKeyHint') }}</p>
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

<style scoped>
.user-api-keys {
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
}
.key-summary {
  color: var(--mar-text-secondary);
  margin: 0.5rem 0 1rem;
}
.mar-table-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-bottom: 0.5rem;
}
</style>
