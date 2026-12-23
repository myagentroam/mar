<script setup lang="ts">
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../service/mobile-dialog-return-service.js';
import { ref } from 'vue';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarMessage } from '@myagentroam/mar-ui/message';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { useMarUiLocale } from '@myagentroam/mar-ui/locale';
import type { MiniAppFeedbackOptions } from './mini-app-feedback.js';
const props = defineProps<{ kind: string; options: MiniAppFeedbackOptions; source: string }>();
const emit = defineEmits<{ finish: [value: unknown] }>();
const locale = useMarUiLocale();
const visible = ref(true);
const text = ref(props.options.value ?? '');
let result: unknown = props.kind === 'confirm' ? false : null;
function choose(value: unknown) {
  if (!visible.value) return;
  result = value;
  visible.value = false;
}
</script>
<template>
  <div v-if="kind === 'toast'" class="mini-app-toast">
    <MarMessage
      :message="source ? source + ' · ' + options.message : (options.message ?? '')"
      :duration="3000"
      :type="options.tone ?? 'info'"
      @close="emit('finish', undefined)"
    />
  </div>
  <MarDialog
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
    v-else
    v-model="visible"
    :title="options.title || source || locale.messageBox.confirm"
    :width="420"
    @closed="emit('finish', result)"
  >
    <div v-if="source"><MarIcon name="tool" /> {{ source }}</div>
    <p v-if="options.message">{{ options.message }}</p>
    <MarInput
      v-if="kind === 'prompt'"
      v-model="text"
      autofocus
      :aria-label="options.title"
      :placeholder="options.placeholder ?? ''"
      v-bind="options.maxLength ? { maxlength: options.maxLength } : {}"
    />
    <div v-if="kind === 'actionSheet'" class="mini-app-actions">
      <MarButton
        v-for="action in options.actions"
        :key="action.id"
        :type="action.tone === 'danger' ? 'danger' : 'default'"
        @click="choose(action.id)"
        >{{ action.label }}</MarButton
      >
    </div>
    <template #footer>
      <MarButton
        v-if="kind !== 'dialog' || options.actions"
        :autofocus="options.destructive === true"
        @click="visible = false"
        >{{ options.cancelText || locale.messageBox.cancel }}</MarButton
      >
      <template v-if="kind === 'dialog' && options.actions"
        ><MarButton
          v-for="action in options.actions"
          :key="action.id"
          :type="action.tone === 'danger' ? 'danger' : 'default'"
          @click="choose(action.id)"
          >{{ action.label }}</MarButton
        ></template
      >
      <MarButton
        v-else-if="kind !== 'actionSheet'"
        :type="options.destructive ? 'danger' : 'primary'"
        @click="choose(kind === 'prompt' ? text : kind === 'confirm' ? true : 'ok')"
        >{{ options.confirmText || locale.messageBox.confirm }}</MarButton
      >
    </template>
  </MarDialog>
</template>
<style scoped>
.mini-app-actions {
  display: grid;
  gap: 8px;
}
.mini-app-toast {
  position: fixed;
  inset-block-start: 1rem;
  inset-inline: 0;
  display: flex;
  justify-content: center;
  pointer-events: none;
  z-index: 1000;
}
.mini-app-toast > * {
  pointer-events: auto;
}
</style>
