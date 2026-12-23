<script setup lang="ts">
import '@myagentroam/mar-ui/surface-chrome.css';
import './composer-candidate-picker.css';
import { computed, watch, ref, onMounted, onBeforeUnmount, nextTick } from 'vue';
import { MarMessageBox } from '../../service/message-box-service.js';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { consoleKeyboardShortcutService } from '../../service/console-keyboard-shortcut-service.js';
import { composerSendKeys, composerStopKeys } from '../../service/console-shortcut-keys.js';
import { translate as t } from '../../service/locale-preference-service.js';
import { formatDateTime } from '../../util/time-presentation.js';
import type { SecretClient, SecretOption } from '../../service/composer-secret-service.js';
import ComposerSecretDialog from './ComposerSecretDialog.vue';
const props = defineProps<{
  client: SecretClient;
  editor: HTMLTextAreaElement;
  query: string;
  mobile: boolean;
}>();
const emit = defineEmits<{ deleted: [id: string]; close: [option?: SecretOption] }>();
const options = ref<SecretOption[]>([]),
  loading = ref(true),
  failed = ref(false),
  dialog = ref(false),
  active = ref(0),
  picker = ref<HTMLElement>();
const controller = new AbortController();
const now = ref(Date.now());
let confirmingRemoval = false;
let tick: ReturnType<typeof setInterval> | undefined;
const visible = computed(() =>
  options.value.filter(
    (item) =>
      (!item.expiresAt || item.expiresAt > now.value) &&
      item.name.toLowerCase().includes(props.query.toLowerCase())
  )
);
function remaining(expiresAt: number) {
  const minutes = Math.max(1, Math.ceil((expiresAt - now.value) / 60000));
  return minutes >= 60
    ? t('composerSecret.hours', { count: Math.floor(minutes / 60) })
    : t('composerSecret.minutes', { count: minutes });
}
watch([() => props.query, options], () => {
  active.value = props.query && visible.value.length ? 1 : 0;
  revealActive();
});
function refreshExpiry() {
  const selected = visible.value[active.value - 1];
  now.value = Date.now();
  if (selected) active.value = visible.value.indexOf(selected) + 1;
}
function revealActive() {
  void nextTick(() =>
    picker.value?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  );
}
async function remove(option: SecretOption) {
  const id = option.temporaryId ?? option.shadowedTemporaryId;
  if (!id) return;
  try {
    confirmingRemoval = true;
    await MarMessageBox.confirm(
      t(option.shadowedTemporaryId ? 'composerSecret.confirmShadowed' : 'composerSecret.confirm', {
        name: option.name
      }),
      t('composerSecret.deleteTitle'),
      {
        type: 'danger',
        confirmButtonText: t('composerSecret.delete'),
        signal: controller.signal,
        submit: async (signal) => {
          await props.client.remove(id, signal);
        },
        submitError: () => t('composerSecret.deleteFailed')
      }
    );
    if (controller.signal.aborted) return;
    options.value = options.value
      .filter((item) => item.temporaryId !== id)
      .map((item) =>
        item.shadowedTemporaryId === id
          ? { name: item.name, ...(item.scope ? { scope: item.scope } : {}) }
          : item
      );
    emit('deleted', id);
  } catch {
    return;
  } finally {
    confirmingRemoval = false;
    if (!controller.signal.aborted) props.editor.focus({ preventScroll: true });
  }
}
function choose(index: number) {
  if (index === 0) dialog.value = true;
  else {
    const option = visible.value[index - 1];
    if (!option || (option.expiresAt !== undefined && option.expiresAt <= Date.now())) {
      refreshExpiry();
      return;
    }
    emit('close', option);
  }
}
function handle(event: KeyboardEvent) {
  if (event.isComposing || dialog.value) return false;
  if (event.key === 'Escape') emit('close');
  else if (event.key === 'Enter' && !props.mobile && !event.shiftKey && !event.altKey)
    choose(active.value);
  else if (
    ['ArrowUp', 'ArrowDown'].includes(event.key) &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey
  ) {
    const n = visible.value.length + 1;
    active.value = (active.value + n + (event.key === 'ArrowUp' ? -1 : 1)) % n;
    revealActive();
  } else return false;
  return true;
}
defineExpose({
  handle,
  get ownsDialog() {
    return dialog.value || confirmingRemoval;
  }
});
let release: (() => void) | undefined;
onMounted(() => {
  release = consoleKeyboardShortcutService.register({
    command: 'composer.secretPicker',
    scope: 'pane',
    owner: () => props.editor,
    priority: 120,
    keys: [...composerSendKeys, ...composerStopKeys],
    when: () => !dialog.value,
    execute: (event) => (handle(event) ? 'HANDLED' : 'IGNORED')
  });
  tick = setInterval(refreshExpiry, 60000);
  void props.client
    .list(controller.signal)
    .then((result) => (options.value = result))
    .catch(() => (failed.value = true))
    .finally(() => (loading.value = false));
});
onBeforeUnmount(() => {
  clearInterval(tick);
  release?.();
  controller.abort();
});
</script>
<template>
  <ComposerSecretDialog
    v-if="dialog"
    :client="client"
    :initial-name="query"
    @close="emit('close', $event)"
  />
  <div
    v-else
    ref="picker"
    class="command-picker mar-composer-candidate-picker mar-compact-overlay secret-picker"
    role="listbox"
    :aria-label="t('composerSecret.picker')"
  >
    <button
      type="button"
      role="option"
      :aria-selected="active === 0"
      @mousemove="active = 0"
      @mousedown.prevent
      @click="choose(0)"
    >
      <MarIcon name="plus" /><span>{{ t('composerSecret.create') }}</span>
    </button>
    <p v-if="loading" role="status">{{ t('composerSecret.loading') }}</p>
    <p v-else-if="failed" role="alert">{{ t('composerSecret.loadFailed') }}</p>
    <template v-for="(option, index) in visible" :key="option.temporaryId ?? option.name">
      <p
        v-if="index === 0 || !!option.temporaryId !== !!visible[index - 1]?.temporaryId"
        class="mar-composer-candidate-heading"
      >
        {{ t(option.temporaryId ? 'composerSecret.temporary' : 'composerSecret.environment') }}
      </p>
      <div class="secret-row" role="presentation" @mousemove="active = index + 1">
        <button
          type="button"
          role="option"
          :aria-selected="active === index + 1"
          @mousedown.prevent
          @click="choose(index + 1)"
        >
          <MarIcon name="secret" /><span v-tooltip="option.name" class="candidate-name">{{
            option.name
          }}</span
          ><span
            class="candidate-meta secret-expiry"
            v-if="option.expiresAt"
            v-tooltip="t('composerSecret.expires', { time: formatDateTime(option.expiresAt) })"
            >{{ remaining(option.expiresAt) }}</span
          >
          <span v-else-if="option.scope" class="candidate-meta">{{
            t(`composerSecret.scope.${option.scope}`)
          }}</span>
        </button>
        <button
          v-if="option.temporaryId || option.shadowedTemporaryId"
          type="button"
          class="secret-remove mar-icon-button mar-icon-action mar-icon-action--inline"
          v-tooltip="
            option.shadowedTemporaryId
              ? t('composerSecret.deleteShadowed', { name: option.name })
              : t('composerSecret.deleteTitle')
          "
          :aria-label="
            t(
              option.shadowedTemporaryId
                ? 'composerSecret.deleteShadowed'
                : 'composerSecret.deleteNamed',
              { name: option.name }
            )
          "
          @mousedown.prevent
          @click="remove(option)"
        >
          <MarIcon name="close" />
        </button>
      </div>
    </template>
  </div>
</template>
<style scoped>
.secret-row {
  display: flex;
  align-items: center;
  border-radius: var(--mar-ui-menu-row-radius);
}
.secret-picker > [role='option'][aria-selected='false'] {
  background: transparent;
}
.secret-row:has(> [aria-selected='true']) {
  background: var(--mar-fill-selection);
}
.secret-picker .secret-row > [role='option'] {
  flex: 1;
  background: transparent;
}
.secret-remove {
  display: inline-grid;
  place-items: center;
  flex: none;
  width: 24px;
  height: 24px;
  margin-inline-end: var(--mar-ui-menu-inset);
  font-size: 14px;
}
.secret-picker {
  container-type: inline-size;
}
.secret-picker [role='option'] {
  grid-template-columns: auto minmax(0, 1fr) auto;
}
.secret-picker .candidate-meta {
  max-width: 40vw;
}
@container (max-width: 21rem) {
  .secret-picker .secret-expiry {
    grid-column: 2/-1;
    max-width: 100%;
  }
  .secret-picker [role='option'] {
    row-gap: 0;
  }
}
</style>
