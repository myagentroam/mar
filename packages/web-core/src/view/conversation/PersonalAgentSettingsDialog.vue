<script setup lang="ts">
import { ref, useId } from 'vue';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarSwitch } from '@myagentroam/mar-ui/switch';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { translate } from '../../service/locale-preference-service.js';
const props = defineProps<{ autoHandle: boolean; saving: boolean }>();
const emit = defineEmits<{ save: [enabled: boolean]; cancel: [] }>();
const enabled = ref(props.autoHandle);
const toggleId = useId();
const descriptionId = useId();
</script>
<template>
  <MarDialog
    :model-value="true"
    :title="translate('conversations.assistantSettings')"
    width="min(460px, calc(100vw - 32px))"
    :doing="saving"
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    @close="emit('cancel')"
  >
    <div class="setting-row">
      <label :for="toggleId">{{ translate('conversations.autoHandle') }}</label
      ><MarSwitch
        :id="toggleId"
        v-model="enabled"
        :aria-describedby="descriptionId"
        :disabled="saving"
      />
    </div>
    <p :id="descriptionId" class="setting-description">
      {{ translate('conversations.autoHandleDescription') }}
    </p>
    <template #footer>
      <MarButton :disabled="saving" @click="emit('cancel')">{{
        translate('conversations.cancel')
      }}</MarButton>
      <MarButton
        type="primary"
        :disabled="saving || enabled === autoHandle"
        :loading="saving"
        @click="emit('save', enabled)"
        >{{ translate('conversations.saveSettings') }}</MarButton
      >
    </template>
  </MarDialog>
</template>
<style scoped>
.setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  color: var(--mar-text-primary);
  font-weight: 500;
}
.setting-description {
  margin: 0.5rem 0 0;
  color: var(--mar-text-secondary);
  line-height: 1.6;
}
</style>
