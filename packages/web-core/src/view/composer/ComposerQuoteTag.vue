<script setup lang="ts">
import { MarPopover } from '@myagentroam/mar-ui/popover';
// Owns only preview visibility; removal and the saved reference remain with the draft owner.
import { computed, ref } from 'vue';
import { vClickOutside } from '@myagentroam/mar-ui/click-outside';
import type { ComposerReference } from '@myagentroam/protocol';
import { translate } from '../../service/locale-preference-service.js';
import { composerReferenceLabel } from '../../util/composer-reference.js';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { showMessage } from '../../service/message-feedback-service.js';
import { MarButton } from '@myagentroam/mar-ui/button';
import QuoteExcerpt from './QuoteExcerpt.vue';

const props = defineProps<{
  readonly reference: Extract<ComposerReference, { type: 'quote' }>;
  readonly target?: import('../../model/composer-quote.js').ComposerQuoteTarget | undefined;
  readonly number?: number;
  readonly openFile?: ((path: string, line?: number, column?: number) => void) | undefined;
  readonly disabled: boolean;
}>();
const emit = defineEmits<{ remove: [] }>();
// Gate delayed native hover/focus events after an explicit dismissal.
const open = ref(false);
const popover = ref<InstanceType<typeof MarPopover>>();
const content = ref<HTMLElement>();
function close(): void {
  open.value = false;
  popover.value?.hide();
}
function locate() {
  const q = props.reference;
  if (q.source === 'browser') return;
  close();
  if (props.target?.locator?.reveal(q)) return;
  if (q.source !== 'assistant' && props.target?.openGitSource?.(q)) return;
  if (
    q.source === 'file' &&
    q.origin === 'WORKING_TREE' &&
    !q.worktreePath &&
    q.repositoryPath === undefined &&
    props.openFile
  ) {
    props.openFile(q.path, q.startLine, q.startColumn);
    return;
  }
  showMessage(translate('composer.quoteUnavailable'), 'warning');
}
const summary = computed(() => composerReferenceLabel(props.reference));
</script>

<template>
  <span v-click-outside:[content]="close" class="composer-quote-tag composer-file-reference-state">
    <MarPopover
      :outside-dismiss="false"
      ref="popover"
      v-model:visible="open"
      :disabled="!open"
      :trigger="['hover', 'focus']"
      :show-after="0"
      :hide-after="220"
      placement="top-start"
      popper-class="mar-content-popover"
      :width="420"
      :show-arrow="false"
      :popper-style="{ maxWidth: 'calc(100vw - 2rem)' }"
    >
      <template #reference>
        <button
          class="quote-tag-preview"
          type="button"
          :aria-label="translate('composer.previewQuote', { name: summary })"
          @mouseenter="open = true"
          @focus="open = true"
          @click="open = true"
          @keydown.esc.stop="close"
        >
          <MarIcon name="quote" />
          <span v-if="number && reference.source !== 'browser'" class="quote-tag-number">{{
            number
          }}</span>
          <span class="quote-tag-summary">{{ summary }}</span>
        </button>
      </template>
      <div
        ref="content"
        class="quote-tag-content"
        role="region"
        :aria-label="translate('composer.quote')"
        tabindex="0"
        @keydown.esc.stop="close"
      >
        <QuoteExcerpt :reference="reference" />
        <MarButton v-if="target && reference.source !== 'browser'" link @click="locate">{{
          translate('composer.locateQuote')
        }}</MarButton>
      </div>
    </MarPopover>
    <button
      class="quote-tag-remove mar-icon-action mar-icon-action--inline"
      type="button"
      :disabled="disabled"
      v-tooltip="translate('composer.removeQuote', { name: summary })"
      :aria-label="translate('composer.removeQuote', { name: summary })"
      @click="emit('remove')"
    >
      <MarIcon name="close" />
    </button>
  </span>
</template>

<style scoped>
.composer-quote-tag {
  display: inline-flex;
  align-items: stretch;
  min-width: 0;
  max-width: min(18rem, 100%);
  border: 1px solid var(--mar-border-default);
  border-radius: 999px;
  background: var(--mar-fill-soft);
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-meta);
}
.composer-quote-tag > :deep(.mar-ui-popover__reference) {
  min-inline-size: 0;
}
.quote-tag-preview,
.quote-tag-remove {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  min-width: 0;
  padding: 0.2rem 0.45rem;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.quote-tag-number {
  display: inline-grid;
  place-items: center;
  flex: none;
  box-sizing: border-box;
  font-size: var(--mar-font-size-nano);
  min-width: 1.4em;
  height: 1.4em;
  padding-inline: 0.2em;
  border: 1px solid var(--mar-border-strong);
  border-radius: 999px;
  color: var(--mar-text-secondary);
  line-height: 1;
}
.quote-tag-summary {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.quote-tag-preview svg,
.quote-tag-remove {
  flex-shrink: 0;
}
.quote-tag-remove {
  --mar-action-hover-color: var(--mar-text-primary);
  border-radius: var(--mar-radius-control);
  padding-inline: 0.25rem;
  margin-right: 0.2rem;
}
.composer-quote-tag:hover {
  background: var(--mar-fill-row-hover);
}
.quote-tag-content {
  max-height: min(24rem, 55dvh);
  overflow: auto;
  overscroll-behavior: contain;
}
</style>
