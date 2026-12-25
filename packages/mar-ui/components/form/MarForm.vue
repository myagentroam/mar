<script setup lang="ts">
import { provide, useTemplateRef } from 'vue';
import { formKey, type Field, type FormItemProp, type FormRules } from './form-context.js';
import './form.css';

// Owns the live field registry and explicit validation; items own their individual errors.
const props = defineProps<{
  model?: object;
  rules?: FormRules | undefined;
  disabled?: boolean;
  labelPosition?: 'top' | 'left' | 'right';
  labelWidth?: string | number;
  hideRequiredAsterisk?: boolean;
  scrollToError?: boolean;
}>();
const emit = defineEmits<{
  validate: [prop: FormItemProp, valid: boolean, message: string];
}>();
const fields = new Set<Field>();
const form = useTemplateRef<HTMLFormElement>('form');
provide(formKey, {
  model: () => props.model,
  rules: () => props.rules,
  disabled: () => props.disabled,
  register(field) {
    fields.add(field);
    return () => fields.delete(field);
  },
  report: (...args) => emit('validate', ...args)
});

function selected(prop?: FormItemProp) {
  const key = Array.isArray(prop) ? prop.join('.') : prop;
  return [...fields].filter((field) => field.key() && (!key || field.key() === key));
}

function revealFirstError() {
  const item = form.value?.querySelector('.mar-ui-form-item--invalid');
  if (!item || props.disabled) return;
  item.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus({ preventScroll: true });
  item.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

async function validateField(prop?: FormItemProp) {
  const errors: Record<string, string> = {};
  for (const field of selected(prop)) {
    const message = await field.validate();
    const key = field.key();
    if (message && key) errors[key] = message;
  }
  if (Object.keys(errors).length) {
    // A submitter may keep the controls disabled until it receives the validation result.
    if (prop === undefined && props.scrollToError && form.value?.isConnected)
      requestAnimationFrame(revealFirstError);
    throw errors;
  }
  return true;
}

defineExpose({
  validate: () => validateField(),
  validateField,
  clearValidate: (prop?: FormItemProp) => selected(prop).forEach((field) => field.clear())
});
</script>

<template>
  <form
    ref="form"
    @submit.prevent
    class="mar-ui-form"
    :class="[
      `mar-ui-form--${labelPosition ?? 'right'}`,
      {
        'mar-ui-form--hide-required': hideRequiredAsterisk,
        'mar-ui-form--scroll-to-error': scrollToError
      }
    ]"
    :style="{
      '--mar-ui-form-label-width': typeof labelWidth === 'number' ? `${labelWidth}px` : labelWidth
    }"
  >
    <slot />
  </form>
</template>
