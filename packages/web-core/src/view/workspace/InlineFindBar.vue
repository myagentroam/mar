<script setup lang="ts">
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarButton } from '@myagentroam/mar-ui/button';
import { marIcon } from '@myagentroam/mar-ui/icons';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { translate } from '../../service/locale-preference-service.js';
import { consoleKeyboardShortcutService } from '../../service/console-keyboard-shortcut-service.js';
import { fileKeys, findNavigationKeys } from '../../service/console-shortcut-keys.js';

defineProps<{
  readonly modelValue: string;
  readonly current: number;
  readonly total: number;
  readonly truncated: boolean;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: string];
  previous: [];
  next: [];
  close: [];
}>();
const input = ref<{ focus?: () => void; select?: () => void }>();
const root = ref<HTMLElement>();
let unregister: (() => void)[] = [];

async function focus(): Promise<void> {
  await nextTick();
  input.value?.focus?.();
  input.value?.select?.();
}

defineExpose({ focus });
onMounted(() => {
  const owner = () => root.value?.querySelector('input') ?? undefined;
  unregister = [
    consoleKeyboardShortcutService.register({
      command: 'filePreview.findNext',
      scope: 'file-preview',
      priority: 130,
      owner,
      keys: findNavigationKeys,
      when: () => true,
      execute: (event) => {
        if (event.shiftKey) emit('previous');
        else emit('next');
        return 'HANDLED';
      }
    }),
    consoleKeyboardShortcutService.register({
      command: 'filePreview.dismissFind',
      scope: 'file-preview',
      priority: 130,
      owner,
      keys: fileKeys.dismiss,
      when: () => true,
      execute: () => {
        emit('close');
        return 'HANDLED';
      }
    })
  ];
  void focus();
});
onBeforeUnmount(() => {
  unregister.forEach((release) => release());
  unregister = [];
});
</script>

<template>
  <div ref="root" class="inline-find-row">
    <div
      class="inline-find-bar mar-find-bar"
      role="search"
      :aria-label="translate('inlineFind.label')"
    >
      <MarInput
        ref="input"
        :model-value="modelValue"
        :placeholder="translate('inlineFind.placeholder')"
        clearable
        @update:model-value="emit('update:modelValue', $event)"
        :clear-icon="marIcon('clear-input')"
      >
        <template #prefix><MarIcon name="search" /></template>
      </MarInput>
      <div class="mar-find-tools">
        <span class="inline-find-count mar-find-count" aria-live="polite"
          >{{ current }} / {{ total }}{{ truncated ? '+' : '' }}</span
        >
        <div class="mar-find-actions">
          <MarButton
            class="mar-icon-action"
            v-tooltip="translate('inlineFind.previous')"
            text
            :disabled="total === 0"
            :aria-label="translate('inlineFind.previous')"
            @click="emit('previous')"
            ><MarIcon name="chevron-up"
          /></MarButton>
          <MarButton
            class="mar-icon-action"
            v-tooltip="translate('inlineFind.next')"
            text
            :disabled="total === 0"
            :aria-label="translate('inlineFind.next')"
            @click="emit('next')"
            ><MarIcon name="chevron-down"
          /></MarButton>
          <MarButton
            class="mar-icon-action"
            v-tooltip="translate('inlineFind.close')"
            text
            :aria-label="translate('inlineFind.close')"
            @click="emit('close')"
            ><MarIcon name="close"
          /></MarButton>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.inline-find-row {
  display: flex;
  justify-content: flex-end;
  border-bottom: 1px solid var(--mar-workbench-divider);
  background: var(--mar-bg-panel);
  padding: 0.3rem 0.75rem;
}
.inline-find-bar {
  width: min(25rem, 100%);
}
.inline-find-count {
  min-inline-size: 3.4em;
  max-inline-size: 7em;
}
</style>
