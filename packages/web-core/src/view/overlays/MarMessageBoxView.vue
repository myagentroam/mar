<script setup lang="ts">
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { marUiLocaleKey } from '@myagentroam/mar-ui/locale';
import marEn from '@myagentroam/mar-ui/locale/en';
import marZhCn from '@myagentroam/mar-ui/locale/zh-cn';
import {
  computed,
  nextTick,
  onBeforeUnmount,
  provide,
  ref,
  useId,
  useTemplateRef,
  type VNode
} from 'vue';
import {
  submissionError,
  submissionUnknown,
  useDialogSubmission
} from '../../service/dialog-submission.js';
import { errorMessage } from '../../util/error-presentation.js';
import { createMobileLayerHistoryService } from '../../service/mobile-layer-history-service.js';
import { localePreferenceService } from '../../service/locale-preference-service.js';
import type {
  MarMessageBoxAction,
  MarAlertOptions,
  MarConfirmOptions,
  MarMessageBoxVariant
} from '../../service/message-box-service.js';

/** Presents confirmation and prompt state. The MessageBox service owns the request promise. */
const props = defineProps<{
  readonly message: string | VNode;
  readonly title: string;
  readonly options: MarConfirmOptions | MarAlertOptions;
  readonly variant: MarMessageBoxVariant;
}>();
const emit = defineEmits<{ finish: [action: MarMessageBoxAction, value?: string] }>();
const { locale } = localePreferenceService();
const locales = { 'en-US': marEn, 'zh-CN': marZhCn };
provide(
  marUiLocaleKey,
  computed(() => locales[locale.value])
);

const { doing, run } = useDialogSubmission();
const danger = computed(() => props.variant === 'confirm' && props.options.type === 'danger');
const alertIcon = computed(() =>
  props.variant === 'alert' && props.options.type !== 'danger' ? props.options.type : undefined
);
const open = ref(true);
const closing = ref(false);
const value = ref(props.options.inputValue ?? '');
const error = ref('');
const unknown = ref(false);
const id = useId();
const input = useTemplateRef<InstanceType<typeof MarInput>>('input');
const cancelAction = useTemplateRef<InstanceType<typeof MarButton>>('cancelAction');
const dialog = useTemplateRef<InstanceType<typeof MarDialog>>('dialog');
const history = createMobileLayerHistoryService({
  isOpen: () => open.value,
  close: () => dialog.value?.handleClose()
});
onBeforeUnmount(() => {
  open.value = false;
  history.dispose();
});

// MarDialog focuses the reading panel. Only a fresh Enter on that panel may
// accept a normal action; Tab-selected buttons keep their native behavior.
function confirmFromPanel(event: KeyboardEvent) {
  if (
    props.variant === 'prompt' ||
    danger.value ||
    event.defaultPrevented ||
    event.isComposing ||
    event.repeat
  )
    return;
  event.preventDefault();
  void submit();
}

function show(options: FocusOptions) {
  history.start();
  if (props.variant === 'prompt') input.value?.focus({ preventScroll: true });
  else if (danger.value) cancelAction.value?.focus(options);
}

function settle(action: MarMessageBoxAction) {
  if (!open.value || doing.value) return;
  open.value = false;
  history.dispose();
  emit('finish', action, value.value);
}

async function submit() {
  // A dialog can still receive form submissions while its exit animation runs.
  if (!open.value || closing.value || doing.value || unknown.value || props.options.signal?.aborted)
    return;
  if (props.variant === 'confirm' && props.options.submit) {
    error.value = '';
    try {
      if (!(await run(props.options.submit))) return;
    } catch (cause) {
      if (cause === 'cancel') return settle('cancel');
      if (open.value && !props.options.signal?.aborted) {
        unknown.value = submissionUnknown(cause);
        error.value = submissionError(cause, props.options.submitError ?? errorMessage);
        await nextTick();
        cancelAction.value?.focus({ preventScroll: true });
      }
      return;
    }
  }
  if (props.variant === 'prompt') {
    const { inputPattern, inputValidator, inputErrorMessage } = props.options;
    if (inputPattern) inputPattern.lastIndex = 0;
    const result =
      inputPattern && !inputPattern.test(value.value) ? false : inputValidator?.(value.value);
    if (result === false || typeof result === 'string') {
      error.value =
        (typeof result === 'string' && result) ||
        inputErrorMessage ||
        locales[locale.value].invalidField;
      input.value?.focus({ preventScroll: true });
      return;
    }
  }
  settle('confirm');
}

const MessageBody = () => props.message;
</script>

<template>
  <MarDialog
    block-external-dismiss
    v-if="open"
    ref="dialog"
    :model-value="open"
    :doing="doing"
    :title="title"
    :aria-describedby="`${id}-message`"
    :close-on-click-modal="variant !== 'alert'"
    :close-on-press-escape="variant !== 'alert'"
    :append-to-body="options.mountTarget === undefined"
    align-center
    class="mar-message-box"
    :class="[options.customClass, { 'mar-message-box--confirm': variant === 'confirm' }]"
    width="min(420px, calc(100vw - 32px))"
    @focus="show"
    @keydown.enter.self.exact="confirmFromPanel"
    @close="closing = true"
    @keydown.esc="options.mountTarget && $event.stopPropagation()"
    @update:model-value="settle('close')"
  >
    <div :id="`${id}-message`" class="mar-message-box__message" :data-tone="alertIcon">
      <MarIcon v-if="alertIcon" :name="alertIcon" class="mar-message-box__icon" />
      <div :class="{ 'mar-message-box__text': typeof message === 'string' }"><MessageBody /></div>
    </div>
    <form
      v-if="variant === 'prompt'"
      :id="id"
      class="mar-ui-form"
      novalidate
      @submit.prevent="submit"
    >
      <MarInput
        ref="input"
        v-model="value"
        :type="options.inputType ?? 'text'"
        :placeholder="options.inputPlaceholder"
        :aria-label="options.inputAriaLabel ?? options.inputPlaceholder ?? title"
        :aria-invalid="error ? 'true' : undefined"
        :aria-describedby="error ? `${id}-error` : undefined"
        @input="error = ''"
      />
      <p v-if="error" :id="`${id}-error`" class="mar-message-box__error" role="alert">
        {{ error }}
      </p>
    </form>
    <p
      v-if="variant === 'confirm' && error"
      :id="`${id}-error`"
      class="mar-message-box__error"
      role="alert"
    >
      {{ error }}
    </p>
    <template #footer>
      <MarButton
        v-if="variant !== 'alert'"
        ref="cancelAction"
        :aria-describedby="variant === 'confirm' && error ? `${id}-error` : undefined"
        :disabled="doing"
        @click="settle('cancel')"
      >
        {{ options.cancelButtonText ?? locales[locale].messageBox.cancel }}
      </MarButton>
      <MarButton
        :disabled="unknown"
        :loading="doing"
        :type="danger ? 'danger' : 'primary'"
        :native-type="variant === 'prompt' ? 'submit' : 'button'"
        :form="variant === 'prompt' ? id : undefined"
        @click="variant !== 'prompt' && submit()"
      >
        {{ options.confirmButtonText ?? locales[locale].messageBox.confirm }}
      </MarButton>
    </template>
  </MarDialog>
</template>

<style scoped>
:global(.mar-message-box--confirm > .mar-ui-dialog__footer) {
  border-block-start: 0;
  padding-block-start: 4px;
}
.mar-message-box__text {
  white-space: pre-line;
}
.mar-message-box__message {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  color: var(--mar-ui-text-secondary);
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.mar-message-box__message > div {
  min-width: 0;
}
.mar-message-box__message :deep(p:first-child) {
  margin-block-start: 0;
}
.mar-message-box__message :deep(p:last-child) {
  margin-block-end: 0;
}
.mar-message-box__message + form {
  margin-block-start: 12px;
}
.mar-message-box__icon {
  flex: none;
  --icon-size: 18px;
  inline-size: var(--icon-size);
  block-size: var(--icon-size);
  margin-block-start: calc((1lh - var(--icon-size)) / 2);
  color: var(--mar-ui-text-secondary);
}
[data-tone='warning'] > .mar-message-box__icon {
  color: var(--mar-ui-control-color-warning);
}
[data-tone='error'] > .mar-message-box__icon,
.mar-message-box__error {
  color: var(--mar-ui-control-color-danger);
}
[data-tone='success'] > .mar-message-box__icon {
  color: var(--mar-ui-control-color-success);
}
.mar-message-box__error {
  margin-block: 6px 0;
  overflow-wrap: anywhere;
  font-size: var(--mar-ui-font-size-meta);
  line-height: 1.5;
}
</style>
