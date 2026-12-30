<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarCheckbox } from '@myagentroam/mar-ui/checkbox';
import { translate as t } from '../../service/locale-preference-service.js';
import { useAppShortcuts } from '../../service/mini-apps/app-shortcuts.js';
import { chord, conflict } from '../../service/mini-apps/shortcut-keys.js';
import type { AppBinding } from '../../service/desktop-host.js';
const model = useAppShortcuts();
type Row = NonNullable<typeof model>['rows']['value'][number];
const root = ref<HTMLElement>(),
  draft = ref<AppBinding>(),
  editing = model?.editing ?? ref(''),
  listening = ref(false),
  error = ref(''),
  saving = ref(false);
function begin(row: Row) {
  stop();
  editing.value = row.id;
  error.value = '';
  draft.value = {
    key: row.binding?.key ?? '',
    separate: !row.app.published?.widget || !!(row.app.published.app && row.binding?.separate)
  };
}
function stop() {
  if (!listening.value) return;
  listening.value = false;
  model?.record();
  window.removeEventListener('keydown', capture, true);
  window.removeEventListener('blur', stop);
}
function cancel() {
  stop();
  editing.value = '';
  draft.value = undefined;
  error.value = '';
}
function accept(key: string) {
  if (!draft.value || !listening.value) return;
  error.value = conflict(key);
  if (!error.value) {
    draft.value.key = key;
    stop();
  }
}
function capture(e: KeyboardEvent) {
  if (e.key === 'Tab') {
    stop();
    return;
  }
  e.stopImmediatePropagation();
  if (e.isComposing || e.keyCode === 229 || e.repeat) return;
  e.preventDefault();
  if (e.key === 'Escape') return cancel();
  if (['Alt', 'Shift', 'Control', 'Meta'].includes(e.key)) return;
  accept(chord(e) ?? '');
}
function listen(row: Row) {
  if (listening.value) return cancel();
  if (editing.value !== row.id) begin(row);
  listening.value = true;
  model?.record(accept);
  window.addEventListener('keydown', capture, true);
  window.addEventListener('blur', stop);
}
async function save(row: Row, binding: AppBinding | null) {
  if (!model || saving.value) return;
  stop();
  if (editing.value !== row.id) begin(row);
  saving.value = true;
  const result = await model.save(row.app, binding ? { ...binding } : null);
  saving.value = false;
  if (editing.value !== row.id) return;
  if (result) error.value = result;
  else cancel();
}
if (model) {
  watch(
    () => model.rows.value.map((r) => r.id),
    (ids) => {
      if (!ids.includes(editing.value)) cancel();
    }
  );
  watch(
    model.target,
    async (id) => {
      if (!id) return;
      await nextTick();
      const row = Array.from(
        root.value?.querySelectorAll<HTMLElement>('[data-shortcut]') ?? []
      ).find((el) => el.dataset.shortcut === id);
      row?.focus();
      model.target.value = '';
    },
    { immediate: true, flush: 'post' }
  );
}
onBeforeUnmount(cancel);
</script>
<template>
  <section
    v-if="model && (model.rows.value.length || model.failure.value)"
    ref="root"
    class="shortcut-group"
    aria-labelledby="shortcut-apps"
  >
    <h3 id="shortcut-apps">{{ t('keyboardShortcuts.apps') }}</h3>
    <p class="account-summary">{{ t('keyboardShortcuts.hint') }}</p>
    <p v-if="model.failure.value" role="alert">{{ model.failure.value }}</p>
    <div
      v-for="row in model.rows.value"
      :key="row.id"
      :data-shortcut="row.id"
      tabindex="-1"
      class="app-key"
      role="group"
      :aria-label="row.name"
    >
      <div class="app-name">
        <strong>{{ row.name }}</strong>
        <div role="status">{{ row.binding?.key }} {{ row.status }}</div>
      </div>
      <MarButton
        :disabled="
          saving || !row.app.enabled || (!row.app.published?.app && !row.app.published?.widget)
        "
        @click="listen(row)"
        @focusout="stop"
        >{{
          editing === row.id && listening
            ? t('keyboardShortcuts.record')
            : (editing === row.id && draft?.key) || t('keyboardShortcuts.configure')
        }}</MarButton
      >
      <MarCheckbox
        :model-value="
          editing === row.id
            ? !!draft?.separate
            : (row.binding?.separate ?? !row.app.published?.widget)
        "
        :disabled="
          saving || !row.app.enabled || !row.app.published?.app || !row.app.published?.widget
        "
        @update:model-value="
          (value) => {
            if (editing !== row.id) begin(row);
            if (draft) draft.separate = !!value;
          }
        "
        >{{ t('keyboardShortcuts.separate') }}</MarCheckbox
      >
      <MarButton v-if="row.binding" :disabled="saving" @click="save(row, null)">{{
        t('keyboardShortcuts.clearKey')
      }}</MarButton>
      <MarButton v-if="row.existing" @click="model.show(row.id)">{{
        t('keyboardShortcuts.showWindow')
      }}</MarButton>
      <template v-if="editing === row.id && draft">
        <MarButton
          :disabled="saving || !draft.key || listening || !row.app.enabled"
          @click="save(row, draft)"
          >{{ t('keyboardShortcuts.applyKey') }}</MarButton
        >
        <MarButton :disabled="saving" @click="cancel">{{
          t('keyboardShortcuts.cancelKey')
        }}</MarButton>
        <div v-if="draft.separate && model.global" class="hint">
          {{ t('keyboardShortcuts.warning') }}
        </div>
        <div v-if="error" class="hint" role="alert">{{ error }}</div>
      </template>
      <MarButton
        v-else-if="row.retry && row.binding"
        :disabled="saving"
        @click="model.retry(row.id)"
        >{{ t('keyboardShortcuts.retryKey') }}</MarButton
      >
    </div>
  </section>
</template>
<style scoped>
h3 {
  margin: 0;
  padding-bottom: 0.45rem;
  border-bottom: 1px solid var(--mar-border-subtle);
  font-size: var(--mar-font-size-body);
  font-weight: 600;
}
.app-key {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 12px 0;
  border-bottom: 1px solid var(--mar-border-subtle);
  overflow-wrap: anywhere;
}
.app-name {
  flex: 1 1 160px;
  min-width: 0;
}
.app-name div,
.hint {
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-detail);
}
.hint {
  flex-basis: 100%;
}
</style>
