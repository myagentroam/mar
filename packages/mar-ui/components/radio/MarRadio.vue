<script setup lang="ts">
import '../form/choice.css';
import { computed, inject, nextTick, useId } from 'vue';
import { radioGroupKey, type RadioValue } from './radio-context.js';

defineOptions({ inheritAttrs: false });
const props = defineProps<{ value: RadioValue; disabled?: boolean; button?: boolean }>();
const group = inject(radioGroupKey, undefined);
const id = useId();
const checked = computed(() => group?.checked(props.value) ?? false);

async function change(event: Event) {
  const input = event.currentTarget as HTMLInputElement;
  if (!input.checked) return;
  group?.select(props.value);
  await nextTick();
  // A rejected controlled update must restore the previous native radio in the group.
  if (!checked.value) {
    input.checked = false;
    const previous = input
      .closest('[role=radiogroup]')
      ?.querySelector<HTMLInputElement>('[data-checked=true]');
    if (previous) previous.checked = true;
  }
}
</script>

<template>
  <span
    class="mar-ui-radio mar-ui-choice"
    :class="[button && 'mar-ui-radio--button', $attrs.class]"
    :style="$attrs.style"
  >
    <input
      v-bind="{ ...$attrs, class: undefined, style: undefined }"
      :id="id"
      type="radio"
      :name="group?.name"
      :checked="checked"
      :data-checked="checked"
      :disabled="disabled || group?.disabled()"
      @change="change"
    />
    <label :for="id"><slot /></label>
  </span>
</template>

<style scoped>
.mar-ui-radio {
  position: relative;
  display: inline-flex;
  min-block-size: var(--mar-ui-compact-control-size, 24px);
  color: var(--mar-ui-text-primary);
  font-size: var(--mar-ui-font-size-control);
}
input {
  font-size: inherit;
  inline-size: var(--mar-ui-choice-size);
  block-size: var(--mar-ui-choice-size);
  margin: 0;
  flex: none;
}
/* Keep native rendering in forced colors so the checked dot stays visible. */
@media not (forced-colors: active) {
  .mar-ui-radio:not(.mar-ui-radio--button) input {
    -webkit-appearance: none;
    appearance: none;
    box-sizing: border-box;
    padding: 3px;
    border: 1px solid var(--mar-ui-choice-edge);
    border-radius: 50%;
    background: transparent content-box;
  }
  .mar-ui-radio:not(.mar-ui-radio--button) input:checked {
    border-color: var(--mar-ui-control-primary-bg);
    background-color: var(--mar-ui-control-primary-bg);
  }
  .mar-ui-radio:not(.mar-ui-radio--button) input:disabled {
    border-color: var(--mar-ui-border-subtle);
  }
  .mar-ui-radio:not(.mar-ui-radio--button) input:disabled:checked {
    background-color: var(--mar-ui-text-disabled);
  }
}
label,
input {
  cursor: pointer;
}
label {
  font-size: inherit;
  font-weight: 400;
}
input:disabled,
input:disabled + label {
  color: var(--mar-ui-text-disabled);
  cursor: not-allowed;
}
.mar-ui-radio--button {
  min-inline-size: 0;
  align-items: stretch;
}
.mar-ui-radio--button input {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  opacity: 0;
}
.mar-ui-radio--button label {
  display: grid;
  flex: 1;
  min-inline-size: 0;
  text-align: center;
  place-items: center;
  min-block-size: var(--mar-ui-compact-control-size, 24px);
  padding-inline: var(--mar-ui-compact-option-padding-inline);
  line-height: 1.35;
  border: 1px solid var(--mar-ui-input-border);
  background: var(--mar-ui-bg-panel);
}
.mar-ui-radio--button + .mar-ui-radio--button label {
  border-inline-start: 0;
}
.mar-ui-radio--button:first-child label {
  border-start-start-radius: var(--mar-ui-radius-control);
  border-end-start-radius: var(--mar-ui-radius-control);
}
.mar-ui-radio--button:last-child label {
  border-start-end-radius: var(--mar-ui-radius-control);
  border-end-end-radius: var(--mar-ui-radius-control);
}
.mar-ui-radio--button input:enabled + label {
  color: var(--mar-ui-text-secondary);
}
.mar-ui-radio--button input:enabled:not(:checked) + label:active {
  background: var(--mar-ui-fill-row-hover);
  color: var(--mar-ui-text-primary);
}
@media (hover: hover) {
  .mar-ui-radio--button input:enabled:not(:checked) + label:hover {
    color: var(--mar-ui-text-primary);
    background: var(--mar-ui-fill-row-hover);
  }
}
.mar-ui-radio--button input:enabled:checked + label {
  color: var(--mar-ui-text-primary);
}
.mar-ui-radio--button input:checked + label {
  background: var(--mar-ui-fill-selection);
}
.mar-ui-radio--button input:focus-visible:not(:where([data-mar-quiet-focus])) + label {
  outline: 2px solid var(--mar-ui-control-focus);
  outline-offset: -2px;
}
@media (forced-colors: active) {
  .mar-ui-radio--button input:checked + label {
    text-decoration: underline;
  }
}
</style>
