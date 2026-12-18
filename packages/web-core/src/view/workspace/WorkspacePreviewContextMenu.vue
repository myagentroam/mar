<script setup lang="ts">
import {
  MarDropdown,
  MarDropdownItem,
  MarDropdownMenu,
  type DropdownPoint,
  type MarDropdownInstance
} from '@myagentroam/mar-ui/dropdown';
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { translate } from '../../service/locale-preference-service.js';
import { consoleKeyboardShortcutService } from '../../service/console-keyboard-shortcut-service.js';
import { createMobileLayerHistoryService } from '../../service/mobile-layer-history-service.js';

const props = defineProps<{
  readonly copyEnabled?: boolean;
  readonly pasteEnabled: boolean;
  readonly selectAllEnabled?: boolean;
  readonly quoteEnabled?: boolean;
  readonly reloadEnabled?: boolean;
}>();
const emit = defineEmits<{
  copy: [];
  paste: [];
  reload: [];
  selectAll: [];
  quote: [];
  'visible-change': [visible: boolean];
  focusin: [event: FocusEvent];
}>();
const menu = ref<MarDropdownInstance>();
const actions = ref<HTMLElement>();
const visible = ref(false);
let openVersion = 0;
const mobileLayerHistory = createMobileLayerHistoryService({
  isOpen: () => visible.value,
  close
});

async function openAt(anchor: DropdownPoint, origin: HTMLElement): Promise<void> {
  const version = ++openVersion;
  // Move an open menu in place; a close would discard the preview's newly captured selection.
  visible.value = true;
  await nextTick();
  if (version === openVersion && visible.value) await menu.value?.handleOpenAt(anchor, origin);
}

function close(): void {
  openVersion++;
  menu.value?.handleClose();
  visible.value = false;
}

function visibleChange(value: boolean): void {
  visible.value = value;
  emit('visible-change', value);
}

type PreviewCommand = 'copy' | 'paste' | 'reload' | 'selectAll' | 'quote';

function command(value: PreviewCommand): void {
  if (value === 'copy') emit('copy');
  else if (value === 'paste') emit('paste');
  else if (value === 'selectAll') emit('selectAll');
  else if (value === 'quote') emit('quote');
  else emit('reload');
}

let unregisterEscape: (() => void) | undefined;
onMounted(() => {
  unregisterEscape = consoleKeyboardShortcutService.register({
    command: 'filePreview.dismissMenu',
    priority: 150,
    scope: 'overlay',
    modalOwner: () => actions.value,
    allowedInBlockedScopes: ['file-preview'],
    keys: [{ key: 'Escape' }],
    when: () => visible.value,
    execute: () => {
      close();
      return 'HANDLED';
    }
  });
  mobileLayerHistory.start();
});
onBeforeUnmount(() => {
  unregisterEscape?.();
  mobileLayerHistory.dispose();
});
defineExpose({ openAt, close });
</script>

<template>
  <!-- @vue-generic {PreviewCommand} -->
  <MarDropdown
    v-if="visible"
    ref="menu"
    trigger="contextmenu"
    virtual-triggering
    placement="bottom-start"
    @command="command"
    @visible-change="visibleChange"
  >
    <template #dropdown>
      <div
        ref="actions"
        class="preview-context-actions"
        @focusin="emit('focusin', $event)"
        @pointerdown.stop.prevent
      >
        <MarDropdownMenu>
          <MarDropdownItem command="copy" icon="copy" :disabled="!props.copyEnabled">{{
            translate('filePreviewContext.copy')
          }}</MarDropdownItem>
          <MarDropdownItem command="paste" icon="paste" :disabled="!props.pasteEnabled">{{
            translate('filePreviewContext.paste')
          }}</MarDropdownItem>
          <MarDropdownItem command="selectAll" icon="menu" :disabled="!props.selectAllEnabled">{{
            translate('composer.selectAll')
          }}</MarDropdownItem>
          <MarDropdownItem command="quote" icon="quote" :disabled="!props.quoteEnabled">{{
            translate('composer.quote')
          }}</MarDropdownItem>
          <MarDropdownItem
            command="reload"
            divided
            icon="refresh"
            :disabled="!props.reloadEnabled"
            >{{ translate('filePreviewContext.reload') }}</MarDropdownItem
          >
        </MarDropdownMenu>
      </div>
    </template>
  </MarDropdown>
</template>

<style scoped>
.preview-context-actions {
  display: contents;
}
</style>
