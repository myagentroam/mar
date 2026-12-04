<script setup lang="ts">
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
const anchor = ref(emptyRect);
const virtualReference = computed(() => ({ getBoundingClientRect: () => anchor.value }));
interface SelectedMessage {
  readonly body: HTMLElement;
  readonly range: Range;
  readonly text: string;
  readonly quote?: ComposerQuoteDraft;
  readonly receive?: NonNullable<ReturnType<ComposerQuoteTarget['capture']>>;
}
let attachedRoot: HTMLElement | undefined;
const selected = shallowRef<SelectedMessage>();
let selectionPointer: number | undefined;
let dismissedRange: Range | undefined;
let menuRequest = 0;
const mobileMenuHistory = createMobileLayerHistoryService({
  isOpen: () => mode.value === 'menu',
  close: dismiss
});

function dismiss(): void {
  menuRequest += 1;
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
    selected.value = { body: value.body, range: value.range, text: value.text };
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
function readSelection(): SelectedMessage | undefined {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount !== 1 || selection.isCollapsed || !props.root)
    return undefined;
  const range = selection.getRangeAt(0);
  const start =
    range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as Element)
      : range.startContainer.parentElement;
  const body = start?.closest<HTMLElement>('[data-context-message-source]');
  if (!body || !props.root.contains(body) || !body.contains(range.endContainer)) return undefined;
  const source = body.dataset.contextMessageSource;
  if (source !== 'assistant' && source !== 'user') return undefined;
  if (source === 'user') {
    const textBody = start?.closest<HTMLElement>('.conversation-message');
    if (!textBody || !body.contains(textBody) || !textBody.contains(range.endContainer))
      return undefined;
  }
  const text = selection.toString();
  if (!text.trim()) return undefined;
  // Links, images, rendered controls and collapsed content are not quotation text.
  if (
    [...body.querySelectorAll('a,img,button,input,textarea,select,[hidden],summary')].some(
      (element) => range.intersectsNode(element)
    )
  )
    return undefined;
  const receive = source === 'assistant' ? props.target?.capture() : undefined;
  const quote =
    source === 'assistant' && receive
      ? {
          type: 'quote' as const,
          source: 'assistant' as const,
          label: translate('composer.quoteAssistant'),
          text,
          messageId: body.dataset.quoteMessageId!,
          ...(body.dataset.quoteTimestamp ? { timestamp: body.dataset.quoteTimestamp } : {}),
          ...(body.dataset.quoteStreaming === 'true' ? { streaming: true } : {})
        }
      : undefined;
  return {
    body,
    range: range.cloneRange(),
    text,
    ...(quote && receive ? { quote, receive } : {})
  };
}
function inspectSelection(): void {
  // A focused context menu owns its explicit snapshot; the bubble follows the live selection.
  if (mode.value === 'menu' && menuActions.value?.contains(document.activeElement)) return;
  if (selectionPointer !== undefined) {
    // Re-selecting the same text is allowed after an actual selection change during the drag.
    if (dismissedRange) {
      const selection = window.getSelection();
      if (!selection?.rangeCount || !sameRange(selection.getRangeAt(0), dismissedRange))
        dismissedRange = undefined;
    }
    return;
  }
  const value = readSelection();
  if (!value?.quote || !value.receive) {
    const current = selected.value;
    if (
      mode.value === 'menu' &&
      value &&
      current &&
      value.body === current.body &&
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
function quote(): void {
  const value = selected.value;
  const current = readSelection();
  dismiss();
  // Native selectionchange is queued, so activation can precede its notification.
  if (
    value &&
    value.quote &&
    value.receive &&
    current &&
    current.quote &&
    value.body === current.body &&
    current.body.isConnected &&
    props.root?.contains(current.body) &&
    sameRange(current.range, value.range) &&
    current.quote.text === value.quote.text
  )
    value.receive(current.quote);
}
function copy(): void {
  const value = selected.value;
  const current = readSelection();
  dismiss();
  if (
    value &&
    current &&
    value.body === current.body &&
    value.text === current.text &&
    sameRange(current.range, value.range) &&
    value.body.isConnected &&
    props.root?.contains(value.body)
  )
    emit('copy', current.text);
}

function restoreSelection(value: SelectedMessage): void {
  const range = value.range;
  const selection = window.getSelection();
  if (
    !selection ||
    !value.body.isConnected ||
    !props.root?.contains(value.body) ||
    !value.body.contains(range.startContainer) ||
    !value.body.contains(range.endContainer)
  )
    return;
  if (selection.rangeCount && !selection.isCollapsed) {
    if (sameRange(selection.getRangeAt(0), range)) return;
    return;
  }
  selection.removeAllRanges();
  selection.addRange(range);
}

function restoreFocusedSelection(event: FocusEvent): void {
  const value = selected.value;
  if (mode.value !== 'menu' || !value) return;
  const target = event.target;
  if (
    target === value.body ||
    (target instanceof Node && Boolean(menuActions.value?.contains(target)))
  )
    restoreSelection(value);
}

async function openMenu(value: SelectedMessage, point?: { x: number; y: number }): Promise<void> {
  const request = ++menuRequest;
  selected.value = value;
  selectionPointer = undefined;
  dismissedRange = undefined;
  const rect = value.range.getBoundingClientRect();
  anchor.value = point
    ? new DOMRect(point.x, point.y, 0, 0)
    : new DOMRect(rect.left, rect.top, rect.width, rect.height);
  mode.value = 'menu';
  await nextTick();
  const isCurrentRequest = () => menuRequest === request && mode.value === 'menu';
  if (!isCurrentRequest() || !value.body.isConnected || !props.root?.contains(value.body)) return;
  const dropdown = menu.value;
  if (!dropdown) return;
  await dropdown.handleOpenAt(
    point ? { clientX: point.x, clientY: point.y } : value.body,
    value.body
  );
  if (!isCurrentRequest() || !value.body.isConnected || !props.root?.contains(value.body)) return;
  restoreSelection(value);
}

function contextMenu(event: MouseEvent): void {
  const pointerType = (event as PointerEvent).pointerType;
  if (pointerType !== 'mouse') return dismissMenuIfOpen();
  if (
    !event.cancelable ||
    event.defaultPrevented ||
    !isSupportContextMenu() ||
    typeof navigator.clipboard?.writeText !== 'function' ||
    !(event.target instanceof Element) ||
    !props.root?.contains(event.target) ||
    event.target.closest('a,img,button,input,textarea,select,summary')
  )
    return dismissMenuIfOpen();
  const value = readSelection();
  if (!value?.body.contains(event.target)) return dismissMenuIfOpen();
  if (!preventNativeContextMenu(event)) return dismissMenuIfOpen();
  event.stopPropagation();
  const rects = [...value.range.getClientRects()];
  // Selection-handle and keyboard events need not point inside painted text.
  const atSelection = rects.some(
    (rect) =>
      event.clientX >= rect.left &&
      event.clientX <= rect.right &&
      event.clientY >= rect.top &&
      event.clientY <= rect.bottom
  );
  const rect = atSelection ? undefined : (rects[0] ?? value.range.getBoundingClientRect());
  void openMenu(
    value,
    rect ? { x: rect.left, y: rect.bottom } : { x: event.clientX, y: event.clientY }
  );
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
  if (event.key === 'Escape') {
    if (mode.value !== 'menu') dismiss();
    return;
  }
  if (
    event.defaultPrevented ||
    !event.cancelable ||
    typeof navigator.clipboard?.writeText !== 'function' ||
    (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey))
  )
    return;
  const value = readSelection();
  const active = document.activeElement;
  if (
    !value ||
    (active !== document.body && active !== value.body && !value.body.contains(active)) ||
    (active instanceof HTMLElement &&
      (active.matches('input,textarea,select,button,[contenteditable="true"]') ||
        active.isContentEditable))
  )
    return;
  event.preventDefault();
  if (!event.defaultPrevented) return;
  event.stopPropagation();
  void openMenu(value);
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
      <MarButton text icon="quote" @click="quote">
        {{ translate('composer.quote') }}
      </MarButton>
    </div>
  </MarPopover>
  <MarDropdown
    v-if="mode === 'menu'"
    ref="menu"
    virtual-triggering
    :virtual-ref="virtualReference"
    trigger="contextmenu"
    placement="bottom-start"
    :offset="12"
    @command="(command: string) => (command === 'copy' ? copy() : quote())"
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
