<script setup lang="ts">
import { ref } from 'vue';
import { MarButton } from '../button/index.js';
import '../../styles/feedback-close.css';
import { MarIcon } from '../../icons/index.js';
import { useMarUiLocale } from '../../locale/index.js';

withDefaults(
  defineProps<{
    title?: string;
    description?: string;
    type?: 'success' | 'warning' | 'info' | 'error';
    showIcon?: boolean;
    closable?: boolean;
  }>(),
  { type: 'info', closable: true }
);
const emit = defineEmits<{ close: [event: MouseEvent] }>();
const locale = useMarUiLocale();
const dismissed = ref(false);
</script>

<template>
  <div v-if="!dismissed" class="mar-ui-alert" :data-type="type" role="alert">
    <MarIcon v-if="showIcon" :name="type" class="mar-ui-alert__icon" />
    <div class="mar-ui-alert__content">
      <div v-if="title || $slots.title" class="mar-ui-alert__title">
        <slot name="title">{{ title }}</slot>
      </div>
      <div v-if="description || $slots.default" class="mar-ui-alert__description">
        <slot>{{ description }}</slot>
      </div>
    </div>
    <MarButton
      v-if="closable"
      class="mar-ui-feedback-close mar-icon-action"
      text
      icon="close"
      :disabled="false"
      :aria-label="locale.close"
      @click="
        dismissed = true;
        emit('close', $event);
      "
    />
  </div>
</template>

<style scoped>
.mar-ui-alert {
  --alert-fg: var(--mar-ui-text-secondary);
  --alert-bg: var(--mar-ui-fill-subtle);
  display: flex;
  align-items: flex-start;
  gap: 8px;
  inline-size: 100%;
  padding: 8px 12px;
  border-radius: var(--mar-ui-radius-control);
  background: var(--alert-bg);
  color: var(--alert-fg);
  font-size: var(--mar-ui-font-size-body);
  line-height: 1.5;
}
.mar-ui-alert:has(> .mar-ui-alert__icon) {
  padding-inline-start: 8px;
}
.mar-ui-alert:has(> .mar-ui-feedback-close) {
  padding-inline-end: 8px;
}
[data-type='success'] {
  --alert-fg: var(--mar-ui-color-success-text);
  --alert-bg: var(--mar-ui-color-success-bg);
}
[data-type='warning'] {
  --alert-fg: var(--mar-ui-color-warning-text);
  --alert-bg: var(--mar-ui-color-warning-bg);
}
[data-type='error'] {
  --alert-fg: var(--mar-ui-color-danger-text);
  --alert-bg: var(--mar-ui-color-danger-bg);
}
.mar-ui-alert__icon {
  flex: none;
  /* Match the close target's column without enlarging the glyph. */
  inline-size: max(24px, 1.5em);
  block-size: 16px;
  margin-block-start: calc(0.75em - 8px);
}
.mar-ui-alert__content {
  min-inline-size: 0;
  flex: 1;
  overflow-wrap: anywhere;
}
.mar-ui-alert__title {
  font-weight: 500;
}
.mar-ui-alert__title:has(+ .mar-ui-alert__description) {
  font-weight: 600;
}
.mar-ui-alert__title + .mar-ui-alert__description {
  margin-block-start: 2px;
  font-weight: 400;
}
</style>
