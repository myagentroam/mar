<script setup lang="ts">
import { desktopHost } from '../../service/desktop-host.js';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import { composerHistoryDirection } from '../../service/composer-shortcut-service.js';
import { createLongTextAttachment } from '../../service/composer-paste-service.js';
import { showMessage } from '../../service/message-feedback-service.js';
import { translate } from '../../service/locale-preference-service.js';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import type { RunnerCommandState } from '../../model/workbench.js';
import type { ComposerSkillToken } from '../../model/workbench.js';
import type { ComposerReference } from '@myagentroam/protocol';
import {
  composerReferenceKey,
  composerReferenceLabel,
  composerReferenceDescription
} from '../../util/composer-reference.js';
import FileTypeIcon from '../workspace/FileTypeIcon.vue';
import { numberedQuotes } from '../../util/composer-quote.js';
import ComposerQuoteTag from './ComposerQuoteTag.vue';
import PromptCompletionEditor from './PromptCompletionEditor.vue';
import type { PromptCompletionBinding } from '../../service/prompt-completion-client-service.js';
import type {
  CompletionDraft,
  CompletionTrigger
} from '../../service/prompt-completion-service.js';

import { serializeComposerMessage } from '../../service/composer-skill-token-service.js';
import ComposerSecretPicker from './ComposerSecretPicker.vue';
import {
  withSecret,
  secretAtCursor,
  type SecretClient,
  type SecretOption
} from '../../service/composer-secret-service.js';
const secretPicker = ref<InstanceType<typeof ComposerSecretPicker>>();
const secretMatch = ref<ReturnType<typeof secretAtCursor>>();
const editorElement = ref<HTMLTextAreaElement>();
const completionEditor = ref<{
  restoreFocus(cursor?: number): void;
  replaceRange(start: number, end: number, text: string): boolean;
  replaceValue(text: string): string | undefined;
}>();
const composerElement = ref<HTMLElement>();
const mobileComposerHeight = ref(0);
let heightFrame: number | undefined;
let composerResizeObserver: ResizeObserver | undefined;

function focusEditor(cursor?: number): void {
  const contextKey = props.completion?.contextKey;
  void nextTick()
    .then(() => nextTick())
    .then(() => {
      if (props.completion?.contextKey !== contextKey) return;
      completionEditor.value?.restoreFocus(cursor);
    });
}

function focusAt(cursor: number): void {
  focusEditor(cursor);
}

function focus(): void {
  focusEditor();
}

function replaceRange(start: number, end: number, text: string): boolean {
  return completionEditor.value?.replaceRange(start, end, text) ?? false;
}

defineExpose({ editorElement, focusAt, focus, replaceRange });

const props = withDefaults(
  defineProps<{
    input: string;
    secretClient?: SecretClient | undefined;
    secretContext?: string | undefined;
    attachmentTarget?: string | undefined;
    placeholder: string;
    activityContext?: string | undefined;
    working: boolean;
    workingBusy?: boolean;
    workingLabel: string;
    elapsedLabel?: string;
    connectionLabel?: string;
    connectionBusy?: boolean;
    nodeOffline?: boolean;
    readonly: boolean;
    dropTarget: boolean;
    mobileViewport: boolean;
    commandStates: readonly RunnerCommandState[];
    loading?: boolean;
    submitting?: boolean;
    skillTokens: readonly ComposerSkillToken[];
    quoteTarget?: import('../../model/composer-quote.js').ComposerQuoteTarget | undefined;
    openQuoteFile?: ((path: string, line?: number, column?: number) => void) | undefined;
    fileReferences?: readonly ComposerReference[];
    completion?: PromptCompletionBinding | undefined;
    completionBlocked?: boolean;
  }>(),
  { fileReferences: () => [], workingBusy: true }
);
const busy = computed(() => props.loading || props.submitting);
const draftLocked = computed(() => props.readonly || props.submitting || props.loading);
// Select one display state without changing the underlying connection or Run state.
const status = computed(() => {
  if (props.submitting) return { label: translate('workbench.sending'), busy: true };
  if (props.connectionLabel)
    return { label: props.connectionLabel, busy: props.connectionBusy, offline: props.nodeOffline };
  if (props.working)
    return {
      label: props.workingLabel,
      busy: props.workingBusy,
      elapsed: props.elapsedLabel
    };
  return undefined;
});

// Only retain an outgoing badge within its own conversation. The keyed transition
// mounts the next status at its final height without remounting the editor.
const badge = shallowRef(status.value);
watch([() => props.activityContext, status], ([context, value], [previous]) => {
  if (value || context !== previous) badge.value = value;
});

function requestCompletion(
  draft: CompletionDraft,
  signal: AbortSignal,
  trigger: CompletionTrigger
) {
  if (!props.completion)
    return Promise.reject(new DOMException('Prompt completion was cancelled.', 'AbortError'));
  return props.completion.request(draft, signal, undefined, trigger);
}

function replaceBody(body: string): boolean {
  const value = completionEditor.value?.replaceValue(body);
  if (value === undefined) return false;
  // A successful recall can replace the draft with identical text.
  secretMatch.value = undefined;
  emit('update:input', value);
  return true;
}

// Clipboard permission may resolve after a pane switch, submission, or another paste.
let pasteRequest = 0;
watch([() => props.attachmentTarget, draftLocked], () => {
  pasteRequest += 1;
});

async function pasteTextAsAttachment(editor: HTMLTextAreaElement): Promise<void> {
  const request = ++pasteRequest;
  const current = () =>
    request === pasteRequest &&
    editor === editorElement.value &&
    editor.isConnected &&
    !draftLocked.value;
  let text: string;
  try {
    text = await navigator.clipboard.readText();
  } catch {
    if (current())
      showMessage(
        translate(
          desktopHost() ? 'composer.desktopClipboardReadFailed' : 'composer.clipboardReadFailed'
        ),
        'warning'
      );
    return;
  }
  if (!current()) return;
  if (!text) {
    showMessage(translate('composer.clipboardEmpty'), 'warning');
    return;
  }
  emit('attachText', [createLongTextAttachment(text)]);
}

watch([() => props.secretClient?.key, () => props.secretContext, draftLocked], () => {
  secretMatch.value = undefined;
});
watch(
  () => props.input,
  (body) => {
    if (body !== secretMatch.value?.body) secretMatch.value = undefined;
  }
);
async function closeSecret(option?: SecretOption) {
  const match = secretMatch.value,
    client = props.secretClient,
    context = props.secretContext;
  secretMatch.value = undefined;
  await nextTick();
  if (
    !match ||
    client?.key !== props.secretClient?.key ||
    context !== props.secretContext ||
    draftLocked.value ||
    match.body !== props.input
  )
    return;
  if (!option) {
    focusAt(match.end);
    return;
  }
  const next = withSecret(props.fileReferences, {
    type: 'secret',
    name: option.name,
    ...(option.temporaryId ? { temporaryId: option.temporaryId } : {})
  });
  // Check the final encoded size before consuming the user's query.
  try {
    serializeComposerMessage(
      props.skillTokens,
      match.body.slice(0, match.start) + match.body.slice(match.end),
      next
    );
  } catch {
    showMessage(translate('errors.COMPOSER_TAG_INVALID'), 'warning');
    focusAt(match.end);
    return;
  }
  if (!replaceRange(match.start, match.end, '')) return;
  emit('update:fileReferences', next);
  focusAt(match.start);
}
// Pair history arrows here, before any picker sees a cursor event. Alt can be
// released first, and even a history boundary produces a native keyup.
const historyArrows = new Set<string>();
function onKeydown(event: KeyboardEvent): void {
  if (!event.repeat) historyArrows.delete(event.key);
  if (composerHistoryDirection(event)) historyArrows.add(event.key);
  // Standalone shares dispatch Escape through this event even while a send is pending.
  if (event.isComposing || event.keyCode === 229 || (draftLocked.value && event.key !== 'Escape'))
    return;
  if (!event.defaultPrevented && secretPicker.value?.handle(event)) {
    event.preventDefault();
    return;
  }
  const editor = editorElement.value;
  if (
    editor &&
    props.attachmentTarget !== undefined &&
    !event.defaultPrevented &&
    event.ctrlKey &&
    event.altKey &&
    !event.shiftKey &&
    !event.metaKey &&
    !event.getModifierState('AltGraph') &&
    event.code === 'KeyV'
  ) {
    event.preventDefault();
    if (!event.repeat) void pasteTextAsAttachment(editor);
    return;
  }
  if (
    editor !== undefined &&
    event.key === 'Backspace' &&
    editor.value.length === 0 &&
    editor.selectionStart === 0 &&
    editor.selectionEnd === 0 &&
    (props.skillTokens.length > 0 || props.fileReferences.length > 0)
  ) {
    event.preventDefault();
    if (props.fileReferences.length > 0)
      emit('removeReference', composerReferenceKey(props.fileReferences.at(-1)!));
    else emit('removeSkill', props.skillTokens.at(-1)!.name);
    return;
  }
  emit('keydown', event, replaceBody);
}

function onEditorInput(event?: InputEvent, source?: 'keyboard' | 'paste'): void {
  const editor = editorElement.value;
  if (editor === undefined) return;
  const inputSource = source ?? (event?.inputType === 'insertFromPaste' ? 'paste' : 'keyboard');
  emit('update:input', editor.value);
  if (event?.isComposing) return;
  secretMatch.value =
    props.secretClient && inputSource === 'keyboard' ? secretAtCursor(editor) : undefined;
  emit('input', editor.selectionStart, inputSource);
}

// A read-only textarea still allows selection. Reconcile a moved caret only after
// editing resumes, without reopening dismissed pickers on an unchanged draft.
let lockedCursor: number | undefined;
watch(
  [draftLocked, () => props.input],
  ([locked, input], [wasLocked, previousInput]) => {
    const editor = editorElement.value;
    if (input !== previousInput) lockedCursor = undefined;
    else if (locked) lockedCursor = editor?.selectionStart;
    else if (
      wasLocked &&
      editor &&
      document.activeElement === editor &&
      lockedCursor !== undefined &&
      editor.selectionStart !== lockedCursor
    )
      emit('cursor', editor.selectionStart);
  },
  { flush: 'post' }
);

function forgetSecret(id: string) {
  emit(
    'update:fileReferences',
    props.fileReferences.filter((item) => item.type !== 'secret' || item.temporaryId !== id)
  );
}
function dismissPickers() {
  secretMatch.value = undefined;
  emit('dismissPickers');
}
function onComposerFocusOut(event: FocusEvent) {
  if (event.relatedTarget instanceof Node && composerElement.value?.contains(event.relatedTarget))
    return;
  // Secret dialogs move focus outside the composer but still own the pending selection.
  if (!secretPicker.value?.ownsDialog) dismissPickers();
}
function dismissSelectedPickers() {
  const editor = editorElement.value;
  if (!editor || editor.selectionStart === editor.selectionEnd) return false;
  dismissPickers();
  return true;
}
function onEditorCursor(event: MouseEvent | KeyboardEvent): void {
  if (draftLocked.value) return;
  if (event instanceof KeyboardEvent) {
    if (historyArrows.delete(event.key) || event.isComposing || event.keyCode === 229) return;
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key))
      return;
  }
  const editor = editorElement.value;
  if (dismissSelectedPickers()) return;
  if (editor && props.secretClient) secretMatch.value = secretAtCursor(editor);
  if (editor !== undefined) emit('cursor', editor.selectionStart);
}

function syncMobileComposerHeight(): void {
  mobileComposerHeight.value = props.mobileViewport
    ? (composerElement.value?.getBoundingClientRect().height ?? 0)
    : 0;
}

onMounted(() => {
  // Resizing the host also resizes the observed conversation viewport. Commit
  // outside the observer delivery so the two boxes settle in separate passes.
  composerResizeObserver = new ResizeObserver(() => {
    if (!props.mobileViewport || heightFrame !== undefined) return;
    heightFrame = requestAnimationFrame(() => {
      heightFrame = undefined;
      syncMobileComposerHeight();
    });
  });
  if (composerElement.value !== undefined) composerResizeObserver.observe(composerElement.value);
  syncMobileComposerHeight();
});

watch(
  () => props.mobileViewport,
  () => void nextTick(syncMobileComposerHeight)
);

onBeforeUnmount(() => {
  composerResizeObserver?.disconnect();
  if (heightFrame !== undefined) cancelAnimationFrame(heightFrame);
});

const emit = defineEmits<{
  'update:input': [value: string];
  submit: [];
  input: [cursor: number, source: 'keyboard' | 'paste'];
  keydown: [event: KeyboardEvent, replaceBody: (body: string) => boolean];
  cursor: [cursor: number];
  dismissPickers: [];
  paste: [event: ClipboardEvent];
  attachText: [files: File[]];
  dragenter: [event: DragEvent];
  dragleave: [event: DragEvent];
  drop: [event: DragEvent];
  closeCommand: [state: RunnerCommandState];
  removeSkill: [name: string];
  removeReference: [key: string];
  'update:fileReferences': [references: readonly ComposerReference[]];
}>();
const quoteNumbers = computed(() => {
  const numbers = new Map<string, number>();
  for (const { quote, number } of numberedQuotes(props.fileReferences))
    numbers.set(quote.id, number);
  return numbers;
});
</script>

<template>
  <form
    class="composer-host"
    :style="
      mobileViewport ? { '--mobile-composer-height': `${mobileComposerHeight}px` } : undefined
    "
    @submit.prevent="emit('submit')"
  >
    <div ref="composerElement" class="composer" @focusout="onComposerFocusOut">
      <Transition
        :key="activityContext ?? ''"
        name="working"
        persisted
        @after-leave="badge = undefined"
      >
        <span
          v-if="badge"
          v-show="status"
          :aria-hidden="!status || undefined"
          class="composer-working"
          :class="{ 'is-disconnected': badge.offline }"
        >
          <MarBusyIndicator v-if="badge.busy" class="composer-busy-indicator" />
          <MarIcon v-else-if="badge.offline" name="connection-off" aria-hidden="true" />
          <span role="status" aria-live="polite">{{ badge.label }}</span>
          <span v-if="badge.elapsed" class="composer-elapsed">{{ badge.elapsed }}</span>
        </span>
      </Transition>
      <div
        :class="[
          'composer-shell',
          {
            readonly,
            'has-working': status !== undefined,
            'composer-drop-target': dropTarget
          }
        ]"
        @dragenter.prevent="emit('dragenter', $event)"
        @dragleave="emit('dragleave', $event)"
        @dragover.prevent
        @drop.prevent="emit('drop', $event)"
        @paste="emit('paste', $event)"
      >
        <slot name="queue" />
        <slot name="attachments" />
        <div
          v-if="commandStates.length || skillTokens.length || fileReferences.length"
          class="composer-command-states"
        >
          <button
            v-tooltip="state.detail !== state.label ? state.detail : undefined"
            v-for="state in commandStates"
            :key="state.commandId"
            :aria-label="state.detail ?? state.label"
            class="composer-command-state"
            type="button"
            :disabled="!state.closable || draftLocked"
            @click="emit('closeCommand', state)"
          >
            <span>{{ state.label }}</span
            ><MarIcon v-if="state.closable" name="close" />
          </button>
          <button
            v-tooltip="
              token.available
                ? token.skillFilePath
                : translate('composer.skillUnavailableToken', { name: token.name })
            "
            v-for="token in skillTokens"
            :key="token.name"
            class="composer-command-state composer-skill-state"
            :class="{ unavailable: !token.available }"
            type="button"
            :disabled="draftLocked"
            :aria-label="translate('composer.removeSkill', { name: token.name })"
            @click="emit('removeSkill', token.name)"
          >
            <MarIcon name="collection" />
            <span>{{ token.name }}</span
            ><MarIcon name="close" />
          </button>
          <template v-for="reference in fileReferences" :key="composerReferenceKey(reference)">
            <ComposerQuoteTag
              v-if="reference.type === 'quote'"
              :reference="reference"
              :target="quoteTarget"
              :open-file="openQuoteFile"
              :number="quoteNumbers.get(reference.id) ?? 0"
              :disabled="draftLocked"
              @remove="emit('removeReference', composerReferenceKey(reference))"
            />
            <button
              v-else
              v-tooltip="composerReferenceDescription(reference)"
              class="composer-command-state composer-file-reference-state"
              type="button"
              :disabled="draftLocked"
              :aria-label="
                translate(
                  reference.type === 'secret'
                    ? 'composerSecret.remove'
                    : reference.type === 'session'
                      ? 'composer.removeSessionReference'
                      : 'composer.removeFileReference',
                  { name: reference.type === 'secret' ? reference.name : reference.label }
                )
              "
              @click="emit('removeReference', composerReferenceKey(reference))"
            >
              <MarIcon v-if="reference.type === 'secret'" name="secret" /><MarIcon
                v-else-if="reference.type === 'session'"
                name="recent-sessions"
              />
              <FileTypeIcon
                v-else
                :name="reference.path"
                :kind="reference.type === 'directory' ? 'DIRECTORY' : 'FILE'"
              />
              <span class="composer-reference-label">{{ composerReferenceLabel(reference) }}</span
              ><MarIcon name="close" />
            </button>
          </template>
        </div>
        <PromptCompletionEditor
          ref="completionEditor"
          :enabled="completion?.enabled === true"
          :blocked="readonly || busy || completionBlocked || !!secretMatch"
          :context-key="completion?.contextKey ?? ''"
          :automatic-key="completion?.automaticKey"
          :automatic-terminal-key="completion?.automaticTerminalKey"
          :read-context-revision="completion?.readContextRevision"
          :placeholder="placeholder"
          :request="requestCompletion"
        >
          <textarea
            ref="editorElement"
            class="composer-input"
            :value="input"
            :readonly="draftLocked"
            :aria-label="translate('generated.conversationComposer.message')"
            :placeholder="placeholder"
            enterkeyhint="enter"
            @input="onEditorInput"
            @keydown="onKeydown"
            @select="dismissSelectedPickers"
            @click="onEditorCursor"
            @keyup="onEditorCursor"
          />
        </PromptCompletionEditor>
        <slot name="toolbar" />
        <ComposerSecretPicker
          v-if="!draftLocked && secretClient && secretMatch && editorElement"
          ref="secretPicker"
          :client="secretClient"
          :editor="editorElement"
          :query="secretMatch.query"
          :mobile="mobileViewport"
          @deleted="forgetSecret"
          @close="closeSecret"
        />
        <slot v-else-if="!draftLocked" name="picker" />
      </div>
    </div>
  </form>
</template>

<style scoped>
@media (min-width: 768px) {
  /* Keep the full-width canvas while aligning the editor, status and pickers with the timeline. */
  :global(.conversation-scroll-region:not(.is-empty) + .composer-host > .composer) {
    --composer-padding-inline: max(
      var(--mar-conversation-gutter),
      (100% - var(--mar-conversation-column-max)) / 2
    );
  }

  :global(.conversation-scroll-region.is-empty + .composer-host) {
    box-sizing: border-box;
    width: min(calc(100% - 2rem), 45rem);
    align-self: center;
    margin-bottom: auto;
  }
  :global(.conversation-scroll-region.is-empty + .composer-host > .composer) {
    background: transparent;
  }
}

.composer-host {
  flex: 0 0 auto;
  min-height: 0;
}

.composer {
  --composer-padding-inline: 0.8rem;
  --composer-padding-block-start: 0.4rem;
  --composer-surface: var(--mar-surface-composer);
  position: relative;
  z-index: 3;
  background: var(--mar-conversation-canvas);
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-body);
  padding: var(--composer-padding-block-start) var(--composer-padding-inline) 0.75rem;
}

@media (forced-colors: none) {
  /* Let the native scrollbar handle drags beside the overlapping status badge. */
  :global(.under-header + .composer-host:has(> .composer > .composer-working)) {
    pointer-events: none;
  }
  :global(.under-header + .composer-host > .composer:has(> .composer-working)) {
    background: transparent;
  }
  .composer-working + .composer-shell {
    pointer-events: auto;
  }
}

.composer:has(> .composer-drop-target) {
  --composer-active-boundary: var(--mar-text-muted);
}

.composer:has(.composer-input:focus) {
  --composer-active-boundary: var(--mar-conversation-activity-fg);
}

.composer-input {
  width: 100%;
  min-height: 4.8rem;
  max-height: 12rem;
  box-sizing: border-box;
  overflow-y: auto;
  border: 0;
  background: transparent;
  outline: none;
  padding: 0.55rem 0.7rem;
  color: var(--mar-text-primary);
  font: inherit;
  font-size: var(--mar-font-size-input);
  caret-color: var(--mar-text-primary);
  line-height: 1.55;
  resize: none;
}

.composer-input::placeholder {
  color: var(--mar-text-secondary);
  opacity: 1;
}

.composer-working {
  position: relative;
  z-index: 2;
  --working-height: 1.3rem;
  --working-gap: 0.4rem;
  display: flex;
  width: fit-content;
  min-height: var(--working-height);
  max-width: min(18rem, calc(100% - 2.7rem));
  align-items: center;
  gap: 0.34rem;
  margin: 0 0 var(--working-gap) calc(0.8rem + 1px);
  overflow: hidden;
  color: var(--mar-conversation-activity-fg);
  pointer-events: none;
  white-space: nowrap;
  isolation: isolate;
  font-size: var(--mar-font-size-meta);
  font-weight: 600;
  line-height: 1;
}

/* Keep the outgoing badge in the scroll overlap until it is transparent.
   Submission, availability of controls and live announcements change immediately. */
@media (prefers-reduced-motion: no-preference) {
  .working-enter-active,
  .working-leave-active {
    transition:
      opacity var(--mar-motion-duration-collapse) ease-out,
      margin-block-start var(--mar-motion-duration-fast) ease-out;
  }
  .working-enter-from,
  .working-leave-to {
    /* The editor stays anchored; release the badge's space as it fades. */
    margin-block-start: calc(-1 * (var(--working-height) + var(--working-gap)));
    opacity: 0;
  }
}
.composer-elapsed {
  color: var(--mar-text-secondary);
  font-weight: 400;
}

.composer-working.is-disconnected {
  color: var(--mar-text-secondary);
}

.composer-working > .composer-busy-indicator {
  width: 10px;
  height: 10px;
  border-width: 1.5px;
  color: inherit;
}

/* Keep the centered draft in place when its status appears. */
:global(
  .conversation-scroll-region.is-workspace-welcome + .composer-host > .composer > .composer-working
),
:global(.conversation-create-panel > .composer-host > .composer > .composer-working) {
  position: absolute;
  inset-block-end: calc(100% - var(--composer-padding-block-start));
  inset-inline-start: var(--composer-padding-inline);
}

.composer-shell {
  display: grid;
  /* Long draft content must not widen the shared column and clip the toolbar actions. */
  grid-template-columns: minmax(0, 1fr);
  gap: 0;
  overflow: hidden;
  border: 1px solid var(--composer-active-boundary, var(--mar-border-default));
  border-radius: calc(var(--mar-radius-surface) + 4px);
  background: var(--composer-surface);
  box-shadow: none;
}

.composer-shell:not(.composer-drop-target):has(.composer-input:focus) {
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--composer-active-boundary) 14%, transparent);
}

.composer-shell.composer-drop-target {
  outline: var(--mar-drop-import-width) dashed var(--mar-drop-indicator);
  outline-offset: calc(-1px - var(--mar-drop-import-width));
  background: var(--mar-fill-selection);
}

.composer-shell.composer-drop-target .composer-input {
  background: transparent;
}

.composer-shell.readonly {
  position: relative;
  background: var(--mar-bg-page);
}

.composer-shell.readonly .composer-input {
  cursor: not-allowed;
  background: var(--mar-bg-page);
}

.composer-shell .composer-input {
  min-height: 96px !important;
  border-radius: 0;
  box-shadow: none;
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-input);
  line-height: 1.55;
  padding: 0.75rem 0.8rem 0.25rem;
}

@media (min-width: 768px) {
  /* Keep empty drafts stable even when a long placeholder wraps in a split pane. */
  .composer-input:not(:placeholder-shown) {
    field-sizing: content;
    max-height: min(192px, 25dvh);
  }
}

.composer-shell .composer-input:focus {
  box-shadow: none;
}

.composer-command-states {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
  padding: 0.45rem 0.55rem 0;
}

.composer-command-state {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  border: 1px solid var(--mar-border-default);
  border-radius: 999px;
  background: var(--mar-fill-soft);
  color: var(--mar-text-primary);
  padding: 0.2rem 0.5rem;
  font-size: var(--mar-font-size-meta);
}

.composer-command-state.composer-file-reference-state {
  min-width: 0;
  max-width: min(18rem, 100%);
}

.composer-reference-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.composer-command-state.composer-file-reference-state > :not(.composer-reference-label) {
  flex-shrink: 0;
}

.composer-command-state:not(:disabled) {
  cursor: pointer;
}

.composer-command-state:not(:disabled):hover {
  background: var(--mar-fill-row-hover);
}

.composer-skill-state {
  border-color: var(--mar-color-success-text);
  background: var(--mar-color-success-bg);
  color: var(--mar-color-success-text);
}

.composer-skill-state:not(:disabled):hover {
  background: var(--mar-fill-row-hover);
}

.composer-skill-state.unavailable {
  border-color: var(--mar-color-warning-accent);
  background: var(--mar-color-warning-bg);
  color: var(--mar-color-warning-text);
}
</style>

<style scoped>
@media (max-width: 767px) {
  .composer-host {
    width: 100%;
    block-size: var(--mobile-composer-height, auto);
  }

  :global(.conversation-scroll-region.is-workspace-welcome + .composer-host),
  :global(.conversation-create-panel > .composer-host) {
    /* New conversations keep the Composer in flow and share the spare space with the welcome. */
    --mobile-composer-position: relative;
    block-size: auto;
    margin-block-end: auto;
  }

  .composer {
    --composer-padding-inline: 0.6rem;
    --composer-padding-block-start: 0.35rem;
    position: var(--mobile-composer-position, fixed);
    z-index: 6;
    right: 0;
    bottom: 0;
    left: 0;
    padding: var(--composer-padding-block-start) var(--composer-padding-inline)
      calc(0.55rem + env(safe-area-inset-bottom));
  }
}

@media (max-width: 460px) {
  .composer {
    grid-template-columns: 1fr;
  }

  .composer :deep(button) {
    justify-self: end;
  }
}
</style>
