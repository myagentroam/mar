<script setup lang="ts">
import { vMarLoading } from '@myagentroam/mar-ui/loading';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarButton } from '@myagentroam/mar-ui/button';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { showMessage } from '../../service/message-feedback-service.js';

import { onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { createSessionPromptService } from '../../service/session-prompt-service.js';
import { translate } from '../../service/locale-preference-service.js';
import { errorMessage } from '../../util/error-presentation.js';

const props = defineProps<{
  readonly nodeId: string;
  readonly sessionId: string;
  readonly request: <T>(path: string, init?: RequestInit) => Promise<T>;
}>();
const emit = defineEmits<{ close: [] }>();
const service = createSessionPromptService(props);
const formRef = ref<FormInstance>();
const form = reactive({ prompt: '' });
const loading = ref(true);
const saving = ref(false);
const ready = ref(false);
let disposed = false;
onBeforeUnmount(() => {
  disposed = true;
});
const fitsPromptLimit = (value: string) => value.trim().length <= 20_000;
const rules: FormRules = {
  prompt: [
    {
      validator: (_rule, value: string, callback) => {
        if (fitsPromptLimit(value)) callback();
        else callback(new Error(translate('generated.sessionPrompt.tooLong')));
      },
      trigger: 'blur'
    }
  ]
};
onMounted(async () => {
  try {
    const value = await service.read();
    if (!disposed) {
      form.prompt = value;
      ready.value = true;
    }
  } catch (error) {
    if (!disposed) showMessage(errorMessage(error), 'error', error);
  } finally {
    if (!disposed) loading.value = false;
  }
});
async function save(): Promise<void> {
  if (!ready.value || saving.value) return;
  saving.value = true;
  try {
    if (!(await formRef.value?.validate().catch(() => false))) return;
    await service.save(form.prompt);
    if (!disposed) emit('close');
  } catch (error) {
    if (!disposed) showMessage(errorMessage(error), 'error', error);
  } finally {
    if (!disposed) saving.value = false;
  }
}
</script>

<template>
  <MarDialog
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    :model-value="true"
    :title="translate('generated.sessionPrompt.title')"
    width="min(640px, calc(100vw - 32px))"
    append-to-body
    :close-on-click-modal="false"
    :before-close="
      (done: () => void) => {
        if (!saving) done();
      }
    "
    @closed="emit('close')"
  >
    <p class="session-prompt-description">{{ translate('generated.sessionPrompt.description') }}</p>
    <MarForm
      ref="formRef"
      v-mar-loading:region="loading"
      :model="form"
      :rules="rules"
      label-position="top"
      @submit.prevent="save"
    >
      <MarFormItem
        class="session-prompt-field"
        prop="prompt"
        :label="translate('generated.sessionPrompt.title')"
      >
        <MarInput
          v-model="form.prompt"
          type="textarea"
          :rows="10"
          :disabled="!ready || saving"
          :placeholder="translate('generated.sessionPrompt.placeholder')"
          @input="fitsPromptLimit($event) && formRef?.clearValidate('prompt')"
        />
        <!-- Match the localized error's wrapped height so blur never moves Save mid-click. -->
        <span class="session-prompt-error-space" aria-hidden="true">{{
          translate('generated.sessionPrompt.tooLong')
        }}</span>
      </MarFormItem>
    </MarForm>
    <template #footer>
      <MarButton :disabled="saving" @click="emit('close')">{{
        translate('generated.sessionPrompt.cancel')
      }}</MarButton>
      <MarButton type="primary" :disabled="!ready" :loading="saving" @click="save">{{
        translate('generated.sessionPrompt.save')
      }}</MarButton>
    </template>
  </MarDialog>
</template>

<style scoped>
.session-prompt-description {
  margin: 0 0 1rem;
  line-height: 1.6;
  color: var(--mar-text-secondary);
}
.session-prompt-field {
  margin-block-end: 0;
}
.session-prompt-error-space,
.session-prompt-field :deep(.mar-ui-form-item__error) {
  line-height: 1.5;
}
.session-prompt-error-space {
  flex-basis: 100%;
  font-size: var(--mar-ui-font-size-meta);
  visibility: hidden;
}
.session-prompt-field.mar-ui-form-item--invalid .session-prompt-error-space {
  display: none;
}
</style>
