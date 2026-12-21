<script setup lang="ts">
import { computed, reactive, ref, onBeforeUnmount } from 'vue';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { translate as t } from '../../service/locale-preference-service.js';
import { errorCode } from '../../util/api-error.js';
import type { SecretClient, SecretOption } from '../../service/composer-secret-service.js';
const props = defineProps<{ client: SecretClient; initialName: string }>();
const emit = defineEmits<{ close: [option?: SecretOption] }>();
const draft = reactive({ name: props.initialName, value: '' });
const form = ref<FormInstance>();
const doing = ref(false);
const open = ref(true);
const dialog = ref<InstanceType<typeof MarDialog>>();
const failure = ref('');
const controller = new AbortController();
const rules = computed<FormRules>(() => ({
  value: [{ required: true, message: t('composerSecret.required'), trigger: 'change' }],
  name: [
    {
      pattern: /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u,
      message: t('composerSecret.invalid'),
      trigger: 'change'
    }
  ]
}));
async function save() {
  if (doing.value) return;
  doing.value = true;
  failure.value = '';
  try {
    if (!(await form.value?.validate().catch(() => false)) || controller.signal.aborted) return;
    const option = await props.client.create(draft, controller.signal);
    if (!controller.signal.aborted) emit('close', option);
  } catch (error) {
    const code = errorCode(error);
    failure.value =
      code === 'SECRET_ALREADY_EXISTS'
        ? 'duplicate'
        : code === 'SECRET_NAME_INVALID'
          ? 'invalid'
          : code === 'SECRET_VALUE_INVALID'
            ? 'required'
            : 'failed';
  } finally {
    doing.value = false;
  }
}
onBeforeUnmount(() => {
  controller.abort();
  draft.value = '';
});
</script>
<template>
  <MarDialog
    ref="dialog"
    v-if="open"
    v-model="open"
    append-to-body
    width="min(460px, calc(100vw - 32px))"
    :doing="doing"
    :title="t('composerSecret.create')"
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    @closed="emit('close')"
  >
    <p class="mar-form-hint secret-hint">{{ t('composerSecret.hint') }}</p>
    <MarForm
      ref="form"
      :model="draft"
      :rules="rules"
      :disabled="doing"
      label-position="top"
      @submit.prevent.stop="save"
    >
      <MarFormItem prop="value" :label="t('composerSecret.value')"
        ><MarInput
          v-model="draft.value"
          type="password"
          show-password
          autocomplete="new-password"
          autofocus
          @keydown.enter.prevent="save"
      /></MarFormItem>
      <MarFormItem prop="name" :label="t('composerSecret.name')"
        ><MarInput
          v-model="draft.name"
          :maxlength="128"
          autocomplete="off"
          :placeholder="t('composerSecret.placeholder')"
          @keydown.enter.prevent="save"
      /></MarFormItem>
      <p v-if="failure" role="alert" class="mar-form-hint">{{ t(`composerSecret.${failure}`) }}</p>
    </MarForm>
    <template #footer
      ><MarButton :disabled="doing" @click="dialog?.handleClose()">{{
        t('composerSecret.cancel')
      }}</MarButton
      ><MarButton type="primary" :loading="doing" @click="save">{{
        t('composerSecret.add')
      }}</MarButton></template
    >
  </MarDialog>
</template>
<style scoped>
.secret-hint {
  margin: 0 0 1rem;
  line-height: 1.6;
}
</style>
