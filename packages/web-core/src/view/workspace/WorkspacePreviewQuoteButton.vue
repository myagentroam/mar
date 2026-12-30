<script setup lang="ts">
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarPopover } from '@myagentroam/mar-ui/popover';
import QuoteNoteInput from '../composer/QuoteNoteInput.vue';
import { computed, ref } from 'vue';
import { translate } from '../../service/locale-preference-service.js';

const props = withDefaults(
  defineProps<{
    readonly visible: boolean;
    readonly copyEnabled?: boolean;
    readonly quoteEnabled?: boolean;
    readonly anchor: DOMRect | undefined;
  }>(),
  { quoteEnabled: true }
);
const emit = defineEmits<{ quote: [note: string]; copy: []; focus: []; cancel: [] }>();

const noteInput = ref<InstanceType<typeof QuoteNoteInput>>();
defineExpose({ focus: (text: string | undefined) => noteInput.value?.focus(text) });
const virtualReference = computed(() => ({
  getBoundingClientRect: () => props.anchor ?? new DOMRect()
}));
</script>

<template>
  <MarPopover
    :outside-dismiss="false"
    :visible="props.visible && props.anchor !== undefined"
    :virtual-ref="virtualReference"
    placement="top-start"
    width="auto"
    :show-arrow="false"
    popper-class="mar-compact-popover"
    :popper-style="{
      padding: '0',
      minWidth: 'unset',
      overflow: 'hidden',
      pointerEvents: props.visible ? undefined : 'none'
    }"
  >
    <div
      class="workspace-preview-quote-actions"
      data-workspace-preview-quote-actions
      role="group"
      :aria-label="
        props.quoteEnabled ? translate('composer.quote') : translate('filePreviewContext.copy')
      "
      :inert="!props.visible"
      @pointerdown.prevent
    >
      <MarButton v-if="props.copyEnabled" text icon="copy" @click="emit('copy')">
        {{ translate('filePreviewContext.copy') }}
      </MarButton>
      <QuoteNoteInput
        ref="noteInput"
        v-if="props.visible && props.quoteEnabled"
        @focus="emit('focus')"
        @cancel="emit('cancel')"
        @confirm="emit('quote', $event)"
      />
    </div>
  </MarPopover>
</template>

<style scoped>
.workspace-preview-quote-actions {
  display: flex;
  align-items: center;
  max-width: calc(100vw - 1.5rem);
  gap: 0.25rem;
}

.workspace-preview-quote-actions :deep(.mar-ui-button) {
  --mar-ui-action-icon-size: 1em;
  margin: 0;
  justify-content: flex-start;
  border-radius: var(--mar-radius-surface);
}
</style>
