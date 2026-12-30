<script setup lang="ts">
// The selection owner keeps the snapshot and target. This field owns only unconfirmed text.
import { ref, nextTick, onMounted } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import { translate } from '../../service/locale-preference-service.js';
const props = defineProps<{ initial?: string | undefined; editing?: boolean }>();
const emit = defineEmits<{ confirm: [note: string]; cancel: []; focus: []; remove: [] }>();
const field = ref<HTMLTextAreaElement>();
// Wait until the popover has left its inert state. Do not move the reading viewport.
const selectedText = ref<string>();
function focus(source?: string) {
  selectedText.value = source;
  field.value?.focus({ preventScroll: true });
}
// Moving focus to an empty field clears the native selection. Keep Copy on the
// captured excerpt until the user starts typing; never intercept copying a note.
function copySource(event: ClipboardEvent) {
  if (note.value || !selectedText.value || !event.clipboardData) return;
  event.clipboardData.setData('text/plain', selectedText.value);
  event.preventDefault();
}
defineExpose({ focus });
onMounted(() => {
  if (props.editing) void nextTick(focus);
});
const note = ref(props.initial ?? '');
function keydown(event: KeyboardEvent) {
  // WebKit can report compositionend before the candidate-confirming Enter.
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    emit('cancel');
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    emit('confirm', note.value.trim());
  }
}
</script>
<template>
  <div class="quote-note-input" :class="{ editing }" data-file-escape-owner>
    <textarea
      ref="field"
      @keydown.stop="keydown"
      v-model="note"
      rows="1"
      maxlength="2000"
      :placeholder="translate('composer.quoteNote')"
      :aria-label="translate('composer.quoteNoteLabel')"
      @copy="copySource"
      @input="selectedText = undefined"
      @focus="emit('focus')"
      @pointerdown.stop
      @scroll.stop
    />
    <div v-if="editing" class="note-actions">
      <MarButton
        text
        circle
        icon="delete"
        :aria-label="translate('composer.removeAnnotation')"
        v-tooltip="translate('composer.removeAnnotation')"
        @click="emit('remove')"
      />
      <MarButton round @click="emit('cancel')">{{ translate('common.cancel') }}</MarButton>
      <MarButton type="primary" round @click="emit('confirm', note.trim())">{{
        translate('composer.saveQuoteNote')
      }}</MarButton>
    </div>
    <MarButton
      v-else
      text
      icon="quote"
      @pointerdown.prevent
      @click="emit('confirm', note.trim())"
      >{{ translate('composer.quote') }}</MarButton
    >
  </div>
</template>
<style scoped>
.quote-note-input {
  display: flex;
  align-items: center;
  min-width: 0;
  gap: 0.25rem;
  padding: 0.25rem;
}
textarea {
  box-sizing: border-box;
  resize: none;
  field-sizing: content;
  min-width: 0;
  width: min(14rem, 45vw);
  flex: 1 1 auto;
  max-height: 6rem;
  line-height: 1.5;
  background: transparent;
  color: var(--mar-text-primary);
  font-family: inherit;
  font-size: var(--mar-font-size-body);
  padding: 0.35rem 0.55rem;
  border: none;
  border-radius: var(--mar-radius-surface);
}
textarea::placeholder {
  color: var(--mar-text-secondary);
}
textarea:focus {
  background: var(--mar-fill-soft);
  outline: none;
}
textarea:focus-visible {
  box-shadow: inset 0 0 0 1px var(--mar-border-strong);
}
.quote-note-input :deep(.mar-ui-button) {
  --mar-ui-action-icon-size: 1em;
  margin: 0;
  flex: none;
}
.editing {
  flex-direction: column;
  align-items: stretch;
  padding: 0.5rem;
  gap: 0.55rem;
}
.editing :deep(.mar-ui-button--circle) {
  --mar-ui-action-icon-size: 1.15rem;
}
.editing textarea {
  width: 100%;
  max-height: min(9rem, 35dvh);
  background: transparent;
  box-shadow: none;
  padding: 0.3rem 0.45rem;
  user-select: text;
}
.note-actions {
  display: flex;
  align-items: center;
  gap: 0.45rem;
}
.note-actions :deep(.mar-ui-button:first-child) {
  margin-inline-end: auto;
}
.note-actions :deep(.mar-ui-button:first-child:hover) {
  color: var(--mar-color-danger-text);
}
@media (pointer: coarse) {
  textarea {
    font-size: max(16px, var(--mar-font-size-body));
  }
}
</style>
