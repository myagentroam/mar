<script setup lang="ts">
// The selection owner keeps the snapshot and target. This field owns only unconfirmed text.
import { ref } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import { translate } from '../../service/locale-preference-service.js';
const props = defineProps<{ initial?: string | undefined; editing?: boolean }>();
const emit = defineEmits<{ confirm: [note: string]; cancel: []; focus: [] }>();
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
  <div class="quote-note-input" data-file-escape-owner @keydown.stop="keydown">
    <textarea
      v-model="note"
      rows="1"
      maxlength="2000"
      :placeholder="translate('composer.quoteNote')"
      :aria-label="translate('composer.quoteNoteLabel')"
      @focus="emit('focus')"
      @pointerdown.stop
      @scroll.stop
    />
    <MarButton
      text
      :icon="editing ? 'check' : 'quote'"
      @pointerdown.prevent
      @click="emit('confirm', note.trim())"
      >{{ translate(editing ? 'composer.saveQuoteNote' : 'composer.quote') }}</MarButton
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
@media (pointer: coarse) {
  textarea {
    font-size: max(16px, var(--mar-font-size-body));
  }
}
</style>
