<script setup lang="ts">
import { computed, ref, useId } from 'vue';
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
const titleButton = ref<HTMLButtonElement>();
const anchored = computed(
  () =>
    props.reference.target.messageRef !== undefined || props.reference.target.itemId !== undefined
);
const actionKey = computed(() =>
  anchored.value
    ? 'generated.conversationReference.openMessage'
    : 'generated.conversationReference.openSession'
);

function activateCard(event: MouseEvent): void {
  const card = event.currentTarget;
  if (!(card instanceof HTMLElement) || event.defaultPrevented) return;
  if (event.target instanceof Element && event.target.closest('button')) return;
  // A drag ending inside the card may also dispatch a click; leave its selection intact.
  const selection = card.ownerDocument.getSelection();
  if (selection && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(card)) return;
  emit('open', 'aside');
}

function openContextMenu(event: MouseEvent): void {
  const title = titleButton.value;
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
    @click="activateCard"
    @contextmenu="openContextMenu"
  >
    <header class="reference-header">
      <button
        ref="titleButton"
        type="button"
        class="reference-open"
        :aria-label="translate(actionKey, { title: reference.title })"
        :aria-describedby="reference.timestamp !== undefined ? dateId : undefined"
        @click="emit('open', 'aside')"
      >
        <span class="reference-heading">
          <span class="reference-title">{{ reference.title }}</span>
          <time
            v-if="reference.timestamp !== undefined"
            :id="dateId"
            :datetime="new Date(reference.timestamp).toISOString()"
            >{{ absoluteMessageTime(reference.timestamp) }}</time
          >
        </span>
      </button>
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
            <MarDropdownItem command="aside">{{
              translate(
                anchored
                  ? 'generated.conversationReference.openMessageAside'
                  : 'generated.conversationReference.openSessionAside'
              )
            }}</MarDropdownItem>
            <MarDropdownItem command="main">{{
              translate(
                anchored
                  ? 'generated.conversationReference.openMessageMain'
                  : 'generated.conversationReference.openSessionMain'
              )
            }}</MarDropdownItem>
            <MarDropdownItem :disabled="reference.excerpt === undefined" command="copy">{{
              translate('generated.conversationReference.copyExcerpt')
            }}</MarDropdownItem>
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
  </article>
</template>

<style scoped>
.session-reference-card {
  min-inline-size: 0;
  margin-block: 0.75rem;
  border: 1px solid var(--mar-border-default);
  border-radius: var(--mar-radius-control);
  background: var(--mar-fill-subtle);
  cursor: pointer;
}

.reference-header {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  padding-inline-end: 0.375rem;
  border-block-end: 1px solid var(--mar-border-default);
  border-start-start-radius: calc(var(--mar-radius-control) - 1px);
  border-start-end-radius: calc(var(--mar-radius-control) - 1px);
  background: var(--mar-fill-muted);
}

.reference-open {
  align-self: stretch;
  min-inline-size: 0;
  padding: 0.625rem 0.75rem;
  border: 0;
  border-start-start-radius: inherit;
  background: transparent;
  color: var(--mar-text-primary);
  font: inherit;
  line-height: 1.45;
  text-align: start;
  cursor: pointer;
}

@media (hover: hover) {
  .session-reference-card:hover:not(
      :has(.reference-more:hover, .reference-more[aria-expanded='true'])
    )
    .reference-header {
    background: var(--mar-fill-row-hover);
  }
}

.reference-open:active {
  background: var(--mar-fill-row-hover);
}

.reference-open:focus-visible {
  outline-offset: -2px;
}

.reference-heading {
  display: grid;
  gap: 0.125rem;
  overflow-wrap: anywhere;
}

.reference-title {
  font-weight: 600;
}

.reference-heading time {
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
  padding: 0.625rem 0.75rem;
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
