<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import MiniAppIcon from './MiniAppIcon.vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarCheckbox } from '@myagentroam/mar-ui/checkbox';
import { translate as t } from '../../service/locale-preference-service.js';
import type { useAppShortcuts } from '../../service/mini-apps/app-shortcuts.js';
import { chord, conflict } from '../../service/mini-apps/shortcut-keys.js';

const { model } = defineProps<{ model: NonNullable<ReturnType<typeof useAppShortcuts>> }>();
const id = model.editing.value;
const row = computed(() => model.rows.value.find((r) => r.id === id));
const binding = shallowRef(row.value?.binding);
const entry = computed(() => row.value?.app.published);
const key = ref(binding.value?.key ?? '');
const preferred = ref(!!binding.value?.separate);
// A release can change the available surfaces while the dialog is open.
const separate = computed(() => !entry.value?.widget || (!!entry.value.app && preferred.value));
const editable = computed(
  () => !!row.value?.app.enabled && !!(entry.value?.widget || entry.value?.app)
);
const listening = ref(false),
  saving = ref(false),
  error = ref('');
const recorder = ref<InstanceType<typeof MarButton>>();
const changed = computed(
  () =>
    key.value !== (binding.value?.key ?? '') ||
    (!!key.value && separate.value !== binding.value?.separate)
);
// Registration receipts and unrelated writes must not reset an in-progress edit.
watch([model.ready, () => row.value?.binding], ([ready, latest]) => {
  if (
    !ready ||
    (latest?.key === binding.value?.key && latest?.separate === binding.value?.separate)
  )
    return;
  const pending = listening.value || changed.value;
  stop();
  binding.value = latest;
  key.value = latest?.key ?? '';
  preferred.value = !!latest?.separate;
  error.value = pending && !saving.value ? t('keyboardShortcuts.updated') : '';
});
function stop() {
  if (!listening.value) return;
  listening.value = false;
  model.record();
}
function close() {
  stop();
  if (model.editing.value === id) model.editing.value = '';
}
let pointerRecording = false;
function listen(event: MouseEvent) {
  if (listening.value) return stop();
  error.value = '';
  pointerRecording = event.detail > 0;
  recorder.value?.focus();
  listening.value = true;
  model.record(accept);
}
function finishRecording() {
  stop();
  // A captured key can promote pointer focus to a keyboard ring. Keep Tab navigation intact.
  if (pointerRecording) recorder.value?.ref?.blur();
}
function accept(value: string) {
  if (!listening.value) return;
  error.value = conflict(value);
  if (!error.value) {
    key.value = value;
    finishRecording();
  }
}
function capture(e: KeyboardEvent) {
  if (!listening.value) return;
  if (e.key === 'Tab') return stop();
  e.stopPropagation();
  if (e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
  if (e.repeat) return;
  if (e.key === 'Escape') {
    error.value = '';
    return finishRecording();
  }
  if (!['Alt', 'Shift', 'Control', 'Meta'].includes(e.key)) accept(chord(e) ?? '');
}
function clear(event: MouseEvent) {
  stop();
  key.value = '';
  error.value = '';
  if (!event.detail) recorder.value?.focus();
}
async function save() {
  if (!row.value || saving.value || listening.value || !changed.value) return;
  saving.value = true;
  error.value = await model.save(
    row.value.app,
    key.value ? { key: key.value, separate: separate.value } : null
  );
  saving.value = false;
  if (!error.value) close();
}
watch(
  row,
  (value) => {
    if (!value) close();
    else if (!editable.value) stop();
  },
  { immediate: true }
);
onBeforeUnmount(close);
</script>
<template>
  <MarDialog
    v-if="row"
    :model-value="true"
    append-to-body
    :title="t('keyboardShortcuts.configure')"
    width="min(420px, calc(100vw - 32px))"
    :close-locked="saving"
    @update:model-value="!$event && close()"
    @vue:mounted="mountMobileDialogReturn"
    @vue:before-unmount="unmountMobileDialogReturn"
  >
    <div class="binding">
      <div class="line">
        <div class="app">
          <span class="app-icon"><MiniAppIcon :app="row.app" :size="24" /></span
          ><strong>{{ row.name }}</strong>
        </div>
        <div class="recorder" :class="{ listening }">
          <MarButton
            ref="recorder"
            text
            :disabled="saving || !editable"
            :aria-pressed="listening"
            @click="listen"
            @keydown="capture"
            @blur="stop"
            >{{
              listening ? t('keyboardShortcuts.record') : key || t('keyboardShortcuts.configure')
            }}</MarButton
          >
          <button
            v-if="key && !listening"
            type="button"
            class="mar-icon-action clear"
            :aria-label="t('keyboardShortcuts.clearKey')"
            :disabled="saving"
            @click="clear"
          >
            <MarIcon name="close" aria-hidden="true" />
          </button>
        </div>
      </div>
      <div v-if="error || model.failure.value" role="alert">{{ error || model.failure.value }}</div>
      <div v-else-if="listening" class="hint">{{ t('keyboardShortcuts.hint') }}</div>
      <MarCheckbox
        class="separate"
        v-if="entry?.widget && entry.app"
        v-model="preferred"
        :disabled="saving"
        @update:model-value="error = ''"
        >{{ t('keyboardShortcuts.separate') }}</MarCheckbox
      >
      <div v-if="separate && model.global && key" class="hint">
        {{ t('keyboardShortcuts.warning') }}
      </div>
      <div v-if="(row.binding && !changed) || row.existing" class="line">
        <span v-if="row.binding && !changed" role="status" class="hint">{{ row.status }}</span>
        <MarButton v-if="row.retry && !changed" :disabled="saving" @click="model.retry(id)">{{
          t('keyboardShortcuts.retryKey')
        }}</MarButton>
        <MarButton v-if="row.existing" :disabled="saving" @click="model.show(id)">{{
          t('keyboardShortcuts.showWindow')
        }}</MarButton>
      </div>
    </div>
    <template #footer
      ><MarButton :disabled="saving" @click="close">{{
        t('keyboardShortcuts.cancelKey')
      }}</MarButton
      ><MarButton
        type="primary"
        :loading="saving"
        :disabled="!model.ready.value || !changed || listening || (!!key && !editable)"
        @click="save"
        >{{ t('keyboardShortcuts.applyKey') }}</MarButton
      ></template
    >
  </MarDialog>
</template>
<style scoped>
.binding {
  display: grid;
  gap: 14px;
  overflow-wrap: anywhere;
}
.line,
.app,
.recorder {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.line {
  flex-wrap: wrap;
  justify-content: space-between;
}
.app {
  flex: 1 1 105px;
}
.app-icon {
  flex: none;
  width: 24px;
  height: 24px;
}
.app strong {
  font-weight: 600;
}
.recorder {
  gap: 0;
  border: 1px solid var(--mar-border-default);
  border-radius: var(--mar-radius-control);
  min-width: 116px;
}
@media (hover: hover) {
  .recorder:hover:where(:has(button:enabled)) {
    background: var(--mar-ui-fill-row-hover);
    border-color: var(--mar-ui-border-medium);
  }
}
.recorder.listening {
  border-color: var(--mar-ui-control-primary-bg);
}
.recorder .mar-ui-button {
  --mar-ui-button-hover-bg: transparent;
  --mar-ui-button-active-bg: transparent;
  flex: 1;
  min-width: 0;
  font-weight: 500;
}
.separate {
  justify-self: end;
}
.recorder .clear {
  display: inline-grid;
  place-items: center;
  padding: 0;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  margin-inline-end: 6px;
  background: var(--mar-border-default);
}
@media (hover: hover) {
  .recorder .clear:enabled:hover {
    background: var(--mar-ui-text-secondary);
    color: var(--mar-bg-panel);
  }
}
.recorder .clear:enabled:active {
  background: var(--mar-ui-text-primary);
  color: var(--mar-bg-panel);
}
.clear svg {
  width: 14px;
  height: 14px;
}
[role='alert'] {
  color: var(--mar-color-danger-text);
  font-size: var(--mar-font-size-detail);
}
.hint {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-detail);
}
</style>
