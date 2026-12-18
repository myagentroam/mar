<script setup lang="ts">
// The invoking browser owns page input and clipboard actions.
import { computed, onMounted, ref } from 'vue';
import {
  MarDropdown,
  MarDropdownItem,
  MarDropdownMenu,
  type MarDropdownInstance
} from '@myagentroam/mar-ui/dropdown';
import type { MarIconName } from '@myagentroam/mar-ui/icons';
import type { BrowserContextOptions } from '@myagentroam/protocol';
import { translate as t } from '../../service/locale-preference-service.js';

type Command = 'copy' | 'paste' | 'copyLink' | 'openLink' | 'back' | 'forward' | 'reload';

const props = defineProps<{
  options: BrowserContextOptions;
  anchor: DOMRect;
  canGoBack: boolean;
  canGoForward: boolean;
  canOpenTab: boolean;
  keyboard: boolean;
  showIcons?: boolean;
}>();
const itemIcon = (icon: MarIconName) => (props.showIcons ? { icon } : {});
const emit = defineEmits<{
  command: [command: Command];
  close: [];
}>();
const menu = ref<MarDropdownInstance>();
const virtualReference = { getBoundingClientRect: () => props.anchor };
const clipboard = computed(() => navigator.clipboard);
const modifier = /Mac/i.test(navigator.platform) ? '⌘' : 'Ctrl+';
onMounted(() => menu.value?.handleOpen());
</script>

<template>
  <!-- @vue-generic {Command} -->
  <MarDropdown
    ref="menu"
    trigger="contextmenu"
    virtual-triggering
    :virtual-ref="virtualReference"
    popper-class="browser-context-menu"
    placement="bottom-start"
    :offset="0"
    :initial-focus="keyboard ? 'item' : 'menu'"
    @command="emit('command', $event)"
    @visible-change="!$event && emit('close')"
  >
    <template #dropdown>
      <MarDropdownMenu :aria-label="t('browser.contextMenu')">
        <template v-if="options.link">
          <MarDropdownItem command="openLink" :disabled="!canOpenTab">{{
            t('browser.contextOpenLink')
          }}</MarDropdownItem>
          <MarDropdownItem command="copyLink">{{ t('browser.contextCopyLink') }}</MarDropdownItem>
        </template>
        <MarDropdownItem
          command="copy"
          v-bind="itemIcon('copy')"
          :disabled="!options.copy"
          :divided="!!options.link"
        >
          <span>{{ t('browser.contextCopy') }}</span>
          <kbd aria-hidden="true">{{ modifier }}C</kbd>
        </MarDropdownItem>
        <MarDropdownItem
          command="paste"
          v-bind="itemIcon('paste')"
          :disabled="!options.paste || !clipboard?.readText"
        >
          <span>{{ t('browser.contextPaste') }}</span>
          <kbd aria-hidden="true">{{ modifier }}V</kbd>
        </MarDropdownItem>
        <MarDropdownItem
          command="back"
          v-bind="itemIcon('chevron-left')"
          divided
          :disabled="!canGoBack"
          >{{ t('browser.back') }}</MarDropdownItem
        >
        <MarDropdownItem
          command="forward"
          v-bind="itemIcon('chevron-right')"
          :disabled="!canGoForward"
          >{{ t('browser.forward') }}</MarDropdownItem
        >
        <MarDropdownItem command="reload" v-bind="itemIcon('refresh')">{{
          t('browser.reload')
        }}</MarDropdownItem>
      </MarDropdownMenu>
    </template>
  </MarDropdown>
</template>

<style>
.browser-context-menu.mar-ui-popup {
  min-inline-size: min(13rem, var(--mar-ui-popup-width-limit));
}
.browser-context-menu:focus {
  /* Pointer opening focuses the container only, so arrow keys can enter the menu. */
  outline: none;
}
.browser-context-menu kbd {
  margin-inline-start: auto;
  font: inherit;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.browser-context-menu button:enabled kbd {
  color: var(--mar-ui-text-secondary);
}
</style>
