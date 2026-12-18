<script setup lang="ts">
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarForm, MarFormItem, type FormInstance, type FormRules } from '@myagentroam/mar-ui/form';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarButton } from '@myagentroam/mar-ui/button';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { ref } from 'vue';
import { channelDisplayNameSchema } from '@myagentroam/protocol';
import { translate } from '../../service/locale-preference-service.js';
const props = defineProps<{ initialName?: string; editing?: boolean }>();
const emit = defineEmits<{ confirm: [name: string]; cancel: [] }>();
const form = ref<FormInstance>();
const values = ref({ name: props.initialName ?? '' });
const rules: FormRules = {
  name: [
    {
      validator: (_rule, value, done) =>
        done(
          channelDisplayNameSchema.safeParse(value).success
            ? undefined
            : new Error(translate('sessionShare.nameRequired'))
        ),
      trigger: 'blur'
    }
  ]
};
async function submit(): Promise<void> {
  if (await form.value?.validate().catch(() => false)) emit('confirm', values.value.name);
}
</script>
<template>
  <MarDialog
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    :model-value="true"
    :title="translate(editing ? 'sessionShare.editName' : 'sessionShare.setName')"
    width="min(420px, calc(100vw - 32px))"
    @close="emit('cancel')"
  >
    <MarForm
      ref="form"
      :model="values"
      :rules="rules"
      label-position="top"
      @submit.prevent="submit"
    >
      <MarFormItem
        v-slot="{ errorId }"
        prop="name"
        :label="translate('sessionShare.name')"
        class="share-name-field"
      >
        <MarInput v-model="values.name" autofocus :maxlength="80" />
        <!-- Reserve the localized error height so blur cannot move Cancel mid-click. -->
        <span v-if="!errorId" class="mar-form-error share-name-error-space" aria-hidden="true">{{
          translate('sessionShare.nameRequired')
        }}</span>
      </MarFormItem>
    </MarForm>
    <template #footer
      ><MarButton @click="emit('cancel')">{{ translate('sessionShare.cancel') }}</MarButton
      ><MarButton type="primary" @click="submit">{{
        translate(editing ? 'sessionShare.saveName' : 'sessionShare.confirmName')
      }}</MarButton></template
    >
  </MarDialog>
</template>

<style scoped>
.share-name-field {
  margin-block-end: 0;
}
.share-name-error-space {
  visibility: hidden;
}
</style>
