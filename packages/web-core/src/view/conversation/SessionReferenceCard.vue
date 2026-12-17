<script setup lang="ts">
import { computed, ref, useId, useTemplateRef } from 'vue';
import { MarButton } from '@myagentroam/mar-ui/button';
import {
  MarDropdown,
  MarDropdownItem,
  MarDropdownMenu,
  type MarDropdownInstance
} from '@myagentroam/mar-ui/dropdown';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { translate } from '../../service/locale-preference-service.js';
import { showMessage } from '../../service/message-feedback-service.js';
import { copyConversationMessage } from '../../service/workbench-conversation-copy-service.js';
import { isSupportContextMenu, preventNativeContextMenu } from '../../util/context-menu.js';
import type { SessionReference, SessionReferencePane } from '../../util/session-reference.js';
import { absoluteMessageTime } from '../../util/time-presentation.js';

// Owns card gestures and snapshot actions. Opening only emits a navigation intent to the host.
const props = defineProps<{ readonly reference: SessionReference }>();
const emit = defineEmits<{ open: [pane: SessionReferencePane] }>();
type Command = SessionReferencePane | 'copy';
const dateId = useId();
const menu = ref<MarDropdownInstance>();
const titleButton = useTemplateRef<InstanceType<typeof MarButton>>('titleButton');
const anchored = computed(
  () =>
    props.reference.target.messageRef !== undefined || props.reference.target.itemId !== undefined
);
const actionKey = computed(() =>
  anchored.value
    ? 'generated.conversationReference.openMessage'
    : 'generated.conversationReference.openSession'
);

function openContextMenu(event: MouseEvent): void {
  const title = titleButton.value?.ref;
  const dropdown = menu.value;
  if (!title || !dropdown || !isSupportContextMenu()) return;
  // Give selected text to the conversation's existing text menu or the browser.
  const selection = title.ownerDocument.getSelection();
  if ((selection && !selection.isCollapsed) || !preventNativeContextMenu(event)) return;
  event.stopPropagation();
  const origin = event.target instanceof Element ? event.target.closest('button') : null;
  void dropdown.handleOpenAt({ clientX: event.clientX, clientY: event.clientY }, origin ?? title);
}

function runCommand(command: Command): void {
  if (command !== 'copy') {
    emit('open', command);
  } else if (props.reference.excerpt !== undefined) {
    // This is the stored preview, not a read of the original message.
    void copyConversationMessage(
      props.reference.excerpt,
      () => showMessage(translate('generated.conversationReference.excerptCopied'), 'success'),
      showMessage
    );
  }
}
</script>

<template>
  <article
    class="session-reference-card"
    data-session-reference-card
    @contextmenu="openContextMenu"
  >
    <header class="reference-header">
      <MarButton
        ref="titleButton"
        link
        type="primary"
        class="reference-open"
        :aria-label="translate(actionKey, { title: reference.title })"
        :aria-describedby="reference.timestamp !== undefined ? dateId : undefined"
        @click="emit('open', 'aside')"
        >{{ reference.title }}</MarButton
      >

      <!-- @vue-generic {Command} -->
      <MarDropdown ref="menu" :persistent="false" placement="bottom-end" @command="runCommand">
        <button
          type="button"
          class="reference-more mar-icon-action mar-icon-button"
          :aria-label="
            translate('generated.conversationReference.actions', { title: reference.title })
          "
        >
          <MarIcon name="more" aria-hidden="true" />
        </button>
        <template #dropdown>
          <MarDropdownMenu
            :aria-label="
              translate('generated.conversationReference.actions', { title: reference.title })
            "
          >
            <MarDropdownItem command="aside" icon="split">{{
              translate('sessionGroups.openAside')
            }}</MarDropdownItem>
            <MarDropdownItem command="main" icon="conversation">{{
              translate('sessionGroups.openMain')
            }}</MarDropdownItem>
            <MarDropdownItem
              :disabled="reference.excerpt === undefined"
              command="copy"
              icon="copy"
              >{{ translate('generated.conversationReference.copyExcerpt') }}</MarDropdownItem
            >
          </MarDropdownMenu>
        </template>
      </MarDropdown>
    </header>
    <p v-if="reference.excerpt !== undefined" class="reference-excerpt" dir="auto">
      {{ reference.excerpt }}
    </p>
    <p v-else class="reference-empty">
      {{
        translate(
          anchored
            ? 'generated.conversationReference.noExcerpt'
            : 'generated.conversationReference.sessionOnly'
        )
      }}
    </p>
    <time
      v-if="reference.timestamp !== undefined"
      :id="dateId"
      :datetime="new Date(reference.timestamp).toISOString()"
      >{{ absoluteMessageTime(reference.timestamp) }}</time
    >
  </article>
</template>

<style scoped>
.session-reference-card {
  min-inline-size: 0;
  margin-block: 0.5rem;
  border: 1px solid var(--mar-border-default);
  border-radius: var(--mar-radius-control);
  background: var(--mar-fill-subtle);
}

.reference-header {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  column-gap: 0.375rem;
  padding: 0.125rem 0.25rem 0.125rem 0.625rem;
  border-block-end: 1px solid var(--mar-border-default);
  border-start-start-radius: calc(var(--mar-radius-control) - 1px);
  border-start-end-radius: calc(var(--mar-radius-control) - 1px);
  background: var(--mar-fill-muted);
}

.reference-open {
  justify-self: start;
  max-inline-size: 100%;
  min-inline-size: 0;
  min-block-size: var(--mar-compact-control-size);
  font-size: inherit;
  font-weight: 600;
  text-align: start;
}

.session-reference-card time {
  display: block;
  inline-size: fit-content;
  margin-inline: 0.625rem;
  padding-block-end: 0.375rem;
  overflow-wrap: anywhere;
  line-height: 1.35;
  color: var(--mar-text-muted);
  font-size: var(--mar-font-size-meta);
  font-variant-numeric: tabular-nums;
}

.reference-more {
  display: inline-grid;
  place-items: center;
  block-size: var(--mar-compact-control-size);
}

.session-reference-card :is(.reference-excerpt, .reference-empty) {
  margin: 0;
  padding: 0.375rem 0.625rem;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.reference-excerpt {
  white-space: pre-wrap;
  cursor: text;
}

.reference-empty {
  color: var(--mar-text-secondary);
}
</style>
