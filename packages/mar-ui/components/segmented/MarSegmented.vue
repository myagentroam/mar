<script setup lang="ts" generic="Value extends string">
import { shallowRef, useId, useTemplateRef } from 'vue';

const props = defineProps<{
  options: readonly { value: Value; label: string; accessibleLabel?: string }[];
  label?: string;
  block?: boolean;
  compact?: boolean;
}>();
const model = defineModel<Value>({ required: true });
const emit = defineEmits<{ change: [value: Value] }>();
const name = useId();
const track = useTemplateRef('track');
// WebKit can move native radio focus without matching :focus-visible after a click.
const keyboardFocus = shallowRef(false);

function select(value: Value): void {
  if (value === model.value) return;
  model.value = value;
  emit('change', value);
}

function navigateToEdge(event: KeyboardEvent): void {
  if (event.key !== 'Home' && event.key !== 'End') return;
  const index = event.key === 'Home' ? 0 : props.options.length - 1;
  const radio = track.value?.querySelectorAll('input')[index];
  if (!radio) return;
  event.preventDefault();
  radio.focus();
  radio.click();
}
</script>

<template>
  <div
    ref="track"
    class="mar-segmented"
    :class="{ 'is-block': block, 'is-compact': compact }"
    role="radiogroup"
    :aria-label="label"
    :data-keyboard-focus="keyboardFocus || undefined"
    @keydown.left.right.up.down.home.end="keyboardFocus = true"
    @keydown="navigateToEdge"
    @pointerdown="keyboardFocus = false"
    @focusout="
      (event) => {
        if (!track?.contains(event.relatedTarget as Node | null)) keyboardFocus = false;
      }
    "
  >
    <label
      v-for="option in options"
      :key="option.value"
      class="mar-segmented-option"
      :class="{ 'is-selected': model === option.value }"
    >
      <span class="mar-segmented-indicator" aria-hidden="true"></span>
      <input
        type="radio"
        :name="name"
        :value="option.value"
        :checked="model === option.value"
        :aria-label="option.accessibleLabel"
        @change="select(option.value)"
      />
      <span class="mar-segmented-label">
        <slot name="prefix" :value="option.value" :selected="model === option.value" />
        {{ option.label }}
      </span>
    </label>
  </div>
</template>

<style scoped>
.mar-segmented {
  --mar-segmented-inset: 1px;
  --mar-segmented-border-width: 1px;
  position: relative;
  display: inline-flex;
  width: max-content;
  max-inline-size: 100%;
  min-block-size: var(--mar-ui-compact-control-size, 24px);
  gap: 2px;
  padding: var(--mar-segmented-inset);
  border: var(--mar-segmented-border-width) solid var(--mar-ui-border-default);
  border-radius: var(--mar-ui-radius-control);
  background: var(--mar-ui-bg-subtle);
  color: var(--mar-ui-text-secondary);
  font-size: var(--mar-ui-font-size-control);
  line-height: 1.4;
}
.mar-segmented.is-block {
  display: flex;
  width: 100%;
  min-width: 0;
}
.mar-segmented-option,
.mar-segmented-indicator {
  border-radius: calc(
    var(--mar-ui-radius-control) - var(--mar-segmented-border-width) - var(--mar-segmented-inset)
  );
}
.mar-segmented-option {
  position: relative;
  /* Keep the animated fill above the hover surface but below the inset focus ring. */
  isolation: isolate;
  display: grid;
  place-items: center;
  min-width: 0;
  padding-inline: var(--mar-ui-compact-option-padding-inline);
  color: inherit;
  font-size: inherit;
  font-weight: 400;
  white-space: normal;
  text-align: center;
  overflow-wrap: anywhere;
}
.is-block .mar-segmented-option {
  flex: 1 1 0;
  padding-inline: 4px;
}
.is-compact .mar-segmented-option {
  /* Keep the same outer height after reducing the track padding. */
  min-block-size: calc(var(--mar-ui-compact-control-size) + 2px);
  padding-inline: 0.25rem;
}
.mar-segmented-label {
  display: inline-flex;
  min-inline-size: 0;
  max-inline-size: 100%;
  align-items: center;
  gap: 8px;
  pointer-events: none;
}
.mar-segmented-option input {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  cursor: pointer;
}
.mar-segmented-option.is-selected {
  color: var(--mar-ui-text-primary);
}
@media (hover: hover) {
  .mar-segmented-option:has(> input:enabled):hover {
    color: var(--mar-ui-text-primary);
  }
  .mar-segmented-option:has(> input:enabled):not(.is-selected):hover {
    background: color-mix(in srgb, var(--mar-ui-fill-row-hover) 45%, transparent);
  }
}
.mar-segmented-option:not(.is-selected):has(> input:enabled:active) {
  background: var(--mar-ui-fill-row-hover);
  color: var(--mar-ui-text-primary);
}
.mar-segmented-option:has(> input:disabled) {
  color: var(--mar-ui-text-disabled);
}
.mar-segmented-option input:disabled {
  cursor: not-allowed;
}
.mar-segmented[data-keyboard-focus] .mar-segmented-option:focus-within,
.mar-segmented-option:has(:focus-visible:not(:where([data-mar-quiet-focus]))) {
  outline: 2px solid var(--mar-ui-control-focus);
  outline-offset: -2px;
}
.mar-segmented-indicator {
  position: absolute;
  inset: 0;
  z-index: -1;
  background: var(--mar-ui-fill-selection);
  pointer-events: none;
  opacity: 0;
  transform: scale(0.96);
}
.is-selected > .mar-segmented-indicator {
  opacity: 1;
  transform: none;
}
@media (prefers-reduced-motion: no-preference) {
  .mar-segmented-option {
    transition: background-color 100ms ease-out;
  }
  .mar-segmented-indicator {
    transition:
      opacity 100ms ease-out,
      transform 100ms ease-out;
  }
  .is-selected > .mar-segmented-indicator {
    transition-duration: 140ms;
  }
}
@media (forced-colors: active) {
  .mar-segmented-option.is-selected {
    text-decoration: underline;
  }
}
</style>
