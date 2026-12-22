<script setup lang="ts">
import { translate } from '../../service/locale-preference-service.js';
import { composerSendKeys, shortcutKeyLabel } from '../../service/console-shortcut-keys.js';

defineProps<{
  readonly mobileViewport: boolean;
  readonly disabled: boolean;
  readonly steer: boolean;
}>();
</script>

<template>
  <span v-if="!mobileViewport && !disabled" class="composer-hint">
    <span class="composer-keyboard-hint">{{
      steer
        ? translate('generated.composerToolbar.enterToSendCtrlEnterToSteer', {
            send: shortcutKeyLabel(composerSendKeys[0]),
            steer: shortcutKeyLabel(composerSendKeys[1])
          })
        : translate('generated.composerToolbar.enterToSendShiftAltEnterFor', {
            send: shortcutKeyLabel(composerSendKeys[0])
          })
    }}</span>
  </span>
</template>

<style scoped>
.composer-hint {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  flex-shrink: 0;
  margin-inline-start: auto;
  white-space: nowrap;
}

@container (max-width: 680px) {
  .composer-hint {
    display: none;
  }
}
</style>
