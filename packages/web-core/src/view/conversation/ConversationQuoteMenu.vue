<script setup lang="ts">
import { useSelectionTouch } from '../../service/selection-touch-service.js';
import { MarPopover } from '@myagentroam/mar-ui/popover';
import {
  MarDropdown,
  MarDropdownItem,
  MarDropdownMenu,
  type MarDropdownInstance
} from '@myagentroam/mar-ui/dropdown';
import { MarButton } from '@myagentroam/mar-ui/button';
// Owns only this timeline's native selection and transient menus. Draft admission belongs to the supplied owner.
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  watch,
  watchEffect
} from 'vue';
import type { ComposerQuoteDraft } from '@myagentroam/protocol';
import type { ComposerQuoteTarget } from '../../model/composer-quote.js';
import { isSupportContextMenu, preventNativeContextMenu } from '../../util/context-menu.js';
import { translate } from '../../service/locale-preference-service.js';
import { createMobileLayerHistoryService } from '../../service/mobile-layer-history-service.js';
import { MarIcon } from '@myagentroam/mar-ui/icons';

const props = defineProps<{
  readonly root: HTMLElement | undefined;
  readonly target?: ComposerQuoteTarget | undefined;
  readonly contextKey?: string | undefined;
}>();
const emit = defineEmits<{ copy: [text: string] }>();
const mode = ref<'bubble' | 'menu'>();
const bubbleActions = ref<HTMLElement>();
const menuActions = ref<HTMLElement>();
const activeActions = computed(() =>
  mode.value === 'bubble'
    ? bubbleActions.value
    : mode.value === 'menu'
      ? menuActions.value
      : undefined
);
const menu = ref<MarDropdownInstance>();
const emptyRect = {
  x: 0,
  y: 0,
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
  width: 0,
  height: 0,
  toJSON: () => ({})
} as DOMRect;
const bubbleAnchor = ref(emptyRect);
const bubbleReference = computed(() => {
  const rect = bubbleAnchor.value;
  return { getBoundingClientRect: () => rect };
});
interface TimelineSelection {
  readonly root: HTMLElement;
  readonly range: Range;
  readonly text: string;
}
interface SelectedText extends TimelineSelection {
  readonly body?: HTMLElement;
  readonly quote?: Extract<ComposerQuoteDraft, { source: 'assistant' }>;
  readonly receive?: NonNullable<ReturnType<ComposerQuoteTarget['capture']>>;
}
let attachedRoot: HTMLElement | undefined;
const selected = shallowRef<SelectedText>();
let selectionPointer: number | undefined;
let dismissedRange: Range | undefined;
let menuRequest = 0;
let touchOrigin: SelectedText | undefined;
const touch = useSelectionTouch(() => props.root, inspectSelection);
const mobileMenuHistory = createMobileLayerHistoryService({
  isOpen: () => mode.value === 'menu',
  close: dismiss
});

function dismiss(): void {
  touch.cancel();
  menuRequest += 1;
  touchOrigin = undefined;
  dismissedRange = selected.value?.range ?? dismissedRange;
  selected.value = undefined;
  mode.value = undefined;
}
function dismissMenuIfOpen(): void {
  if (mode.value === 'menu') dismiss();
}
watch([() => props.contextKey, () => props.root], () => {
  dismiss();
  selectionPointer = undefined;
  dismissedRange = undefined;
});
watchEffect(() => {
  const value = selected.value;
  if (!value?.quote || props.target?.capture()) return;
  if (mode.value === 'menu')
    selected.value = { root: value.root, range: value.range, text: value.text };
  else dismiss();
});
function sameRange(range: Range, previous: Range | undefined): boolean {
  return (
    previous !== undefined &&
    range.startContainer === previous.startContainer &&
    range.startOffset === previous.startOffset &&
    range.endContainer === previous.endContainer &&
    range.endOffset === previous.endOffset
  );
}
function readSelection(): TimelineSelection | undefined {
  const root = props.root;
  const selection = window.getSelection();
  if (!root || !selection || selection.rangeCount !== 1 || selection.isCollapsed) return undefined;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return undefined;
  const text = selection.toString();
  return text ? { root, range: range.cloneRange(), text } : undefined;
}

function endsInReply(body: HTMLElement, range: Range): boolean {
  if (
    body.contains(range.endContainer) ||
    range.endContainer.childNodes[range.endOffset - 1] === body
  )
    return true;
  // A native paragraph selection can end at offset zero in the following timestamp.
  // Only accept its leading edge: no intervening content or controls may be selected.
  if (range.endOffset !== 0) return false;
  let end = range.endContainer;
  while (end.parentNode && !end.previousSibling) end = end.parentNode;
  return end.previousSibling === body;
}

function withQuote(value: TimelineSelection, origin?: SelectedText): SelectedText {
  const { root, range, text } = value;
  const start =
    range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as Element)
      : range.startContainer.parentElement;
  const next = range.startContainer.childNodes[range.startOffset];
  // A selection around the entire body can store its endpoints in the parent element.
  const body =
    start?.closest<HTMLElement>('[data-quote-message-id]') ??
    (next instanceof HTMLElement && next.hasAttribute('data-quote-message-id') ? next : undefined);
  const messageId = body?.dataset.quoteMessageId;
  // Copy follows the timeline selection; a draft reference must come from reply text, not preview UI.
  if (
    !body ||
    !messageId ||
    !root.contains(body) ||
    !endsInReply(body, range) ||
    !text.trim() ||
    [
      ...body.querySelectorAll(
        'a,img,button,input,textarea,select,[contenteditable],[hidden],summary'
      )
    ].some((element) => range.intersectsNode(element))
  )
    return value;
  // Copy-only selections never acquire a draft. A held menu cannot switch receivers.
  const receive = origin ? origin.receive : props.target?.capture();
  if (!receive || (origin && origin.body !== body)) return value;
  return {
    ...value,
    body,
    receive,
    quote: {
      type: 'quote',
      source: 'assistant',
      label: translate('composer.quoteAssistant'),
      text,
      messageId,
      ...(body.dataset.quoteTimestamp ? { timestamp: body.dataset.quoteTimestamp } : {}),
      ...(body.dataset.quoteStreaming === 'true' ? { streaming: true } : {})
    }
  };
}
function inspectSelection(): void {
  // Keep the original receiver even if a handle temporarily crosses a reply boundary.
  if (touchOrigin && selected.value) {
    const current = readSelection();
    if (current && adjustedSelection(selected.value, current)) {
      selected.value = withQuote(current, touchOrigin);
      return;
    }
  }
  if (mode.value === 'menu' && menuActions.value?.contains(document.activeElement)) return;
  if (touch.active || selectionPointer !== undefined) {
    // Re-selecting the same text is allowed after an actual selection change during the drag.
    if (dismissedRange) {
      const selection = window.getSelection();
      if (!selection?.rangeCount || !sameRange(selection.getRangeAt(0), dismissedRange))
        dismissedRange = undefined;
    }
    return;
  }
  const selection = readSelection();
  const value = selection && withQuote(selection);
  if (!value?.quote || !value.receive) {
    const current = selected.value;
    if (
      mode.value === 'menu' &&
      value &&
      current &&
      value.root === current.root &&
      value.text === current.text &&
      sameRange(value.range, current.range)
    ) {
      selected.value = value;
      return;
    }
    dismiss();
    dismissedRange = undefined;
    return;
  }
  if (
    sameRange(value.range, dismissedRange) ||
    (sameRange(value.range, selected.value?.range) &&
      value.quote.text === selected.value?.quote?.text)
  )
    return;
  dismissedRange = undefined;
  selected.value = value;
  bubbleAnchor.value = value.range.getClientRects()[0] ?? value.range.getBoundingClientRect();
  mode.value = 'bubble';
}
// Ignore unrelated replacements; native handle edits overlap the preceding range.
function adjustedSelection(previous: TimelineSelection, current: TimelineSelection): boolean {
  const { range } = previous;
  return (
    !range.collapsed &&
    !sameRange(range, current.range) &&
    range.compareBoundaryPoints(Range.START_TO_END, current.range) > 0 &&
    range.compareBoundaryPoints(Range.END_TO_START, current.range) < 0
  );
}

function runAction(command: string): void {
  const value = selected.value;
  const current = readSelection();
  // The final handle movement can precede selectionchange. Recheck it at activation.
  const follow =
    mode.value === 'bubble' ||
    (touchOrigin && value && current && adjustedSelection(value, current));
  dismiss();
  if (
    !value ||
    !current ||
    value.root !== current.root ||
    (!follow && (!sameRange(current.range, value.range) || current.text !== value.text))
  )
    return;
  dismissedRange = current.range;
  if (command === 'copy') {
    emit('copy', current.text);
    return;
  }
  const next = withQuote(current, value);
  if (
    value.quote &&
    next.quote &&
    value.body === next.body &&
    value.quote.messageId === next.quote.messageId
  )
    value.receive?.(next.quote);
}

function restoreSelection(value: SelectedText): void {
  const range = value.range;
  const selection = window.getSelection();
  if (
    !selection ||
    range.collapsed ||
    !value.root.isConnected ||
    props.root !== value.root ||
    !value.root.contains(range.commonAncestorContainer)
  )
    return;
  if (selection.rangeCount && !selection.isCollapsed) return;
  selection.removeAllRanges();
  selection.addRange(range);
}

function restoreFocusedSelection(event: FocusEvent): void {
  const value = selected.value;
  if (mode.value !== 'menu' || !value) return;
  const target = event.target;
  if (
    target === value.root ||
    (target instanceof Node && Boolean(menuActions.value?.contains(target)))
  )
    restoreSelection(value);
}

async function openMenu(value: SelectedText, point: { x: number; y: number }): Promise<void> {
  const request = ++menuRequest;
  selected.value = value;
  selectionPointer = undefined;
  dismissedRange = undefined;
  mode.value = 'menu';
  await nextTick();
  const isCurrentRequest = () =>
    menuRequest === request &&
    mode.value === 'menu' &&
    props.root === value.root &&
    value.root.isConnected;
  if (!isCurrentRequest()) return;
  const dropdown = menu.value;
  if (!dropdown) return;
  await dropdown.handleOpenAt({ clientX: point.x, clientY: point.y }, value.root);
  if (isCurrentRequest()) restoreSelection(value);
}

function contextMenu(event: MouseEvent): void {
  if (
    !event.cancelable ||
    event.defaultPrevented ||
    !isSupportContextMenu() ||
    typeof navigator.clipboard?.writeText !== 'function' ||
    !(event.target instanceof Element) ||
    !props.root?.contains(event.target) ||
    event.target.closest(
      'a,img,button,input,textarea,select,[contenteditable]:not([contenteditable="false"])'
    )
  )
    return dismissMenuIfOpen();
  const value = readSelection();
  if (!value) return dismissMenuIfOpen();
  if (!preventNativeContextMenu(event)) return dismissMenuIfOpen();
  event.stopPropagation();
  // Bind the draft now. Only the selected text can change while the touch is held.
  const origin = withQuote(value);
  const point = { x: event.clientX, y: event.clientY };
  const held = touch.active;
  const fromTouch = held || ('pointerType' in event && event.pointerType === 'touch');
  touch.open(() => {
    const current = held ? readSelection() : origin;
    if (!current || current.root !== origin.root) return;
    const snapshot = held ? withQuote(current, origin) : origin;
    touchOrigin = fromTouch ? snapshot : undefined;
    void openMenu(snapshot, point);
  });
}
function pointerDown(event: PointerEvent): void {
  if (event.button !== 0 || !(event.target instanceof Node)) return;
  // A new primary gesture can recover from a release outside the document, even with a new ID.
  if (selectionPointer !== undefined && selectionPointer !== event.pointerId && !event.isPrimary)
    return;
  selectionPointer = undefined;
  if (activeActions.value?.contains(event.target)) return;
  dismiss();
  if (props.root?.contains(event.target)) selectionPointer = event.pointerId;
}
function finishSelection(event: PointerEvent): void {
  if (event.pointerId === selectionPointer) {
    selectionPointer = undefined;
    inspectSelection();
  }
}
function windowBlur(): void {
  selectionPointer = undefined;
  dismiss();
}
function keydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && mode.value !== 'menu') dismiss();
}

function attachRoot(root: HTMLElement | undefined): void {
  if (attachedRoot === root) return;
  attachedRoot?.removeEventListener('contextmenu', contextMenu);
  attachedRoot?.removeEventListener('focusin', restoreFocusedSelection);
  attachedRoot = root;
  attachedRoot?.addEventListener('contextmenu', contextMenu);
  attachedRoot?.addEventListener('focusin', restoreFocusedSelection);
}

watch(() => props.root, attachRoot, { flush: 'post', immediate: true });
onMounted(() => {
  mobileMenuHistory.start();
  document.addEventListener('selectionchange', inspectSelection);
  // Observe the whole gesture even if an inner control consumes a pointer event.
  document.addEventListener('pointerdown', pointerDown, true);
  document.addEventListener('pointerup', finishSelection, true);
  document.addEventListener('pointercancel', finishSelection, true);
  document.addEventListener('keydown', keydown);
  document.addEventListener('scroll', dismiss, true);
  window.addEventListener('blur', windowBlur);
});
onBeforeUnmount(() => {
  mobileMenuHistory.dispose();
  attachRoot(undefined);
  document.removeEventListener('selectionchange', inspectSelection);
  document.removeEventListener('pointerdown', pointerDown, true);
  document.removeEventListener('pointerup', finishSelection, true);
  document.removeEventListener('pointercancel', finishSelection, true);
  document.removeEventListener('keydown', keydown);
  document.removeEventListener('scroll', dismiss, true);
  window.removeEventListener('blur', windowBlur);
});
</script>

<template>
  <MarPopover
    :outside-dismiss="false"
    :visible="mode === 'bubble'"
    :virtual-ref="bubbleReference"
    placement="top-start"
    width="auto"
    :show-arrow="false"
    popper-class="mar-compact-popover"
    :popper-style="{
      padding: '0',
      minWidth: 'unset',
      overflow: 'hidden',
      pointerEvents: mode === 'bubble' ? undefined : 'none'
    }"
  >
    <div
      ref="bubbleActions"
      class="quote-actions"
      role="group"
      :aria-label="translate('composer.quote')"
      :inert="mode !== 'bubble'"
      @pointerdown.prevent
    >
      <MarButton text icon="quote" @click="runAction('quote')">
        {{ translate('composer.quote') }}
      </MarButton>
    </div>
  </MarPopover>
  <MarDropdown
    v-if="mode === 'menu'"
    ref="menu"
    virtual-triggering
    trigger="contextmenu"
    @command="runAction"
    @visible-change="
      (visible: boolean) => {
        if (!visible && mode === 'menu') dismiss();
      }
    "
  >
    <template #dropdown>
      <div
        ref="menuActions"
        class="quote-context-menu"
        @pointerdown.prevent
        @focusin="restoreFocusedSelection"
      >
        <MarDropdownMenu
          :aria-label="translate(selected?.quote ? 'composer.quote' : 'filePreviewContext.copy')"
        >
          <MarDropdownItem command="copy"
            ><MarIcon name="copy" />{{ translate('filePreviewContext.copy') }}</MarDropdownItem
          >
          <MarDropdownItem v-if="selected?.quote" command="quote"
            ><MarIcon name="quote" />{{ translate('composer.quote') }}</MarDropdownItem
          >
        </MarDropdownMenu>
      </div>
    </template>
  </MarDropdown>
</template>

<style scoped>
.quote-context-menu {
  /* The virtual trigger must not shift the timeline and trigger scroll dismissal. */
  display: contents;
}
.quote-actions {
  display: flex;
  gap: 0.25rem;
}
.quote-actions .mar-ui-button {
  --mar-ui-action-icon-size: 1em;
  margin: 0;
  justify-content: flex-start;
  border-radius: var(--mar-radius-surface);
}
</style>
