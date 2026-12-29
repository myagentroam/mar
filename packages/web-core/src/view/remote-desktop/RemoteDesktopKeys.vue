<script setup lang="ts">
import { computed, ref } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarOption, MarSelect } from '@myagentroam/mar-ui/select';
import { translate } from '../../service/locale-preference-service.js';
import type { VncKey } from '../../service/vnc-client.js';

// Selections stay local until Send. Unmounting the keyboard discards the draft.
const emit = defineEmits<{ send: [keys: readonly VncKey[]] }>();
const props = defineProps<{ backend: 'ULTRAVNC' | 'MACVNC' | 'TIGERVNC_X0' }>();
const expanded = ref(false);
const modifiers = computed(() => [
  { code: 'ControlLeft', keysym: 0xffe3, label: 'ctrl' },
  // Bundled macVNC treats XK_Alt_L as Command and XK_Mode_switch as Option.
  props.backend === 'MACVNC'
    ? { code: 'AltLeft', keysym: 0xff7e, label: 'option' }
    : { code: 'AltLeft', keysym: 0xffe9, label: 'alt' },
  { code: 'ShiftLeft', keysym: 0xffe1, label: 'shift' },
  {
    code: 'MetaLeft',
    keysym: 0xffeb,
    label:
      props.backend === 'MACVNC' ? 'command' : props.backend === 'ULTRAVNC' ? 'win' : 'superKey'
  }
]);
const special = {
  Escape: 0xff1b,
  Tab: 0xff09,
  Delete: 0xffff,
  Enter: 0xff0d,
  Backspace: 0xff08,
  Space: 0x20,
  Insert: 0xff63,
  Home: 0xff50,
  End: 0xff57,
  PageUp: 0xff55,
  PageDown: 0xff56,
  ArrowLeft: 0xff51,
  ArrowUp: 0xff52,
  ArrowRight: 0xff53,
  ArrowDown: 0xff54,
  PrintScreen: 0xff61,
  Pause: 0xff13
};
const keys = computed(() => [
  ...Object.entries(special).map(([code, keysym]) => ({
    code,
    keysym,
    label: translate(`remoteDesktop.key${code}`)
  })),
  ...Array.from({ length: 12 }, (_, i) => ({
    code: `F${i + 1}`,
    keysym: 0xffbe + i,
    label: `F${i + 1}`
  })),
  ...Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', (label) => ({
    code: /[0-9]/.test(label) ? `Digit${label}` : `Key${label}`,
    keysym: label.toLowerCase().charCodeAt(0),
    label
  }))
]);
const selected = ref(new Set<string>());
const main = ref('Escape');
const available = computed(() => [
  ...modifiers.value.map((key) => ({ ...key, label: translate(`remoteDesktop.${key.label}`) })),
  ...keys.value
]);
function lookup(code: string) {
  return available.value.find((key) => key.code === code)!;
}
const chord = computed(() => [
  ...modifiers.value.filter((key) => selected.value.has(key.code)).map((key) => lookup(key.code)),
  lookup(main.value)
]);
// Use the target's backend, not the browser platform. Presets never include draft modifiers.
const presets = computed(() => {
  const meta = 'MetaLeft',
    alt = 'AltLeft';
  const codes =
    props.backend === 'MACVNC'
      ? [
          [meta, 'Tab'],
          [meta, alt, 'Escape'],
          [meta, 'Space']
        ]
      : props.backend === 'ULTRAVNC'
        ? [
            [alt, 'Tab'],
            ['ControlLeft', 'ShiftLeft', 'Escape'],
            [meta],
            [meta, 'KeyR'],
            [meta, 'KeyD']
          ]
        : [[alt, 'Tab'], [meta], [alt, 'F2']];
  return codes.map((group) => group.map(lookup));
});
function label(keys: readonly { label: string }[]) {
  return keys.map((key) => key.label).join('+');
}
function toggleCustom() {
  selected.value.clear();
  main.value = 'Escape';
  expanded.value = !expanded.value;
}
function toggle(code: string) {
  if (selected.value.has(code)) selected.value.delete(code);
  else selected.value.add(code);
}
function send() {
  emit('send', chord.value);
  selected.value.clear();
}
</script>

<template>
  <div class="desktop-keys" role="group" :aria-label="translate('remoteDesktop.shortcuts')">
    <MarButton
      v-for="preset in presets"
      :key="label(preset)"
      data-testid="desktop-preset"
      @click="emit('send', preset)"
      >{{ label(preset) }}</MarButton
    >
    <MarButton data-testid="desktop-custom" :aria-expanded="expanded" @click="toggleCustom">{{
      translate(expanded ? 'remoteDesktop.collapseKeys' : 'remoteDesktop.customKeys')
    }}</MarButton>
    <div v-if="expanded" class="custom-keys">
      <div class="key-row">
        <MarButton
          v-for="key in modifiers"
          :key="key.code"
          :aria-pressed="selected.has(key.code)"
          :type="selected.has(key.code) ? 'primary' : 'default'"
          @click="toggle(key.code)"
          >{{ translate(`remoteDesktop.${key.label}`) }}</MarButton
        >
      </div>
      <div class="key-row">
        <MarSelect
          v-model="main"
          class="main-key"
          data-testid="desktop-main-key"
          :aria-label="translate('remoteDesktop.mainKey')"
        >
          <MarOption v-for="key in keys" :key="key.code" :value="key.code" :label="key.label" />
        </MarSelect>
        <MarButton data-testid="desktop-send-key" @click="send">{{
          translate('remoteDesktop.sendKey', { keys: label(chord) })
        }}</MarButton>
      </div>
    </div>
  </div>
</template>

<style scoped>
.desktop-keys,
.custom-keys,
.key-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.375rem;
  min-width: 0;
}
.desktop-keys,
.custom-keys {
  flex-basis: 100%;
}
.main-key {
  width: 8rem;
}
.key-row :deep(.mar-ui-button) {
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
  height: auto;
  min-height: var(--mar-compact-control-size);
}
.desktop-keys :deep(.mar-ui-button + .mar-ui-button) {
  margin-left: 0;
}
</style>
