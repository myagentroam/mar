<script setup lang="ts" generic="Value extends RadioValue">
import { provide, ref, useId } from 'vue';
import { useMarFormControl } from '../form/form-context.js';
import { radioGroupKey, type RadioValue } from './radio-context.js';

const props = withDefaults(
  defineProps<{
    modelValue?: Value | readonly string[] | undefined;
    id?: string;
    disabled?: boolean | undefined;
  }>(),
  { disabled: undefined }
);
const emit = defineEmits<{ 'update:modelValue': [value: Value]; change: [value: Value] }>();
const field = useMarFormControl({ id: () => props.id, disabled: () => props.disabled });
// WebKit moves native radio focus on arrow keys without matching :focus-visible.
const arrowFocus = ref(false);

provide(radioGroupKey, {
  name: useId(),
  disabled: () => field.disabled.value,
  checked: (value) => props.modelValue === value,
  select(value) {
    emit('update:modelValue', value as Value);
    emit('change', value as Value);
  }
});
</script>

<template>
  <div
    :id="field.id.value"
    class="mar-ui-radio-group"
    :data-arrow-focus="arrowFocus || undefined"
    role="radiogroup"
    @keydown.left.right.up.down="arrowFocus = true"
    @pointerdown="arrowFocus = false"
    :aria-invalid="field.ariaInvalid($attrs['aria-invalid'])"
    :aria-describedby="field.describedBy($attrs['aria-describedby'])"
    @focusout="
      (e) => {
        if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) {
          arrowFocus = false;
          field.blur();
        }
      }
    "
  >
    <slot />
  </div>
</template>

<style scoped>
.mar-ui-radio-group {
  display: flex;
  flex-wrap: wrap;
  gap: 0 1rem;
}
.mar-ui-radio-group:has(> :deep(.mar-ui-radio--button)) {
  gap: 0;
  flex-wrap: nowrap;
}
.mar-ui-radio-group[data-arrow-focus] :deep(.mar-ui-radio:not(.mar-ui-radio--button) input:focus) {
  outline: 2px solid var(--mar-ui-control-focus);
  outline-offset: 2px;
}
.mar-ui-radio-group[data-arrow-focus] :deep(.mar-ui-radio--button input:focus + label) {
  outline: 2px solid var(--mar-ui-control-focus);
  outline-offset: -2px;
}
</style>
