<script setup lang="ts">
// Only projects the current draft onto mounted content. Geometry and transient highlights
// belong to this layer; source identity and positioning remain with each surface.
import { computed, ref, shallowRef, watch, onBeforeUnmount } from 'vue';
import { MarPopover } from '@myagentroam/mar-ui/popover';
import { MarButton } from '@myagentroam/mar-ui/button';
import type { ComposerQuoteTarget, SourceQuote, QuoteAnchor } from '../../model/composer-quote.js';
import { translate } from '../../service/locale-preference-service.js';
import QuoteNoteInput from './QuoteNoteInput.vue';
import { numberedQuotes } from '../../util/composer-quote.js';

const props = defineProps<{
  target: ComposerQuoteTarget | undefined;
  source: SourceQuote['source'];
  selection?: Range | undefined;
  root: HTMLElement | undefined;
  resolve: (quote: SourceQuote) => QuoteAnchor | undefined;
}>();
const layer = ref<HTMLElement>();
const quotes = computed(() =>
  numberedQuotes(props.target?.references?.() ?? []).filter(
    ({ quote }) => quote.source === props.source
  )
);
type Pin = { quote: SourceQuote; number: number; range?: Range | undefined };
type Group = { top: number; pins: Pin[] };
const groups = shallowRef<Group[]>([]);
const active = shallowRef<Pin>();
const hovered = shallowRef<Pin>();
// Capture only for the active marker. Changes to draft admission must also update the open editor.
const receive = computed(() => (active.value ? props.target?.capture() : undefined));
function close() {
  active.value = undefined;
}
function show(pin: Pin) {
  if (active.value?.quote === pin.quote) return close();
  active.value = pin;
}
function save(note: string, remove = false) {
  const original = active.value?.quote;
  if (original && receive.value?.({ ...original, note: note || undefined }, { original, remove }))
    close();
}
function measure() {
  const root = props.root;
  if (!layer.value || !root || !root.isConnected) return;
  const bounds = layer.value.getBoundingClientRect();
  const points = quotes.value
    .flatMap(({ quote, number }) => {
      const anchor = props.resolve(quote);
      if (!anchor) return [];
      const top = anchor.top - bounds.top;
      return top < -1 || top >= bounds.height
        ? []
        : [{ top, pin: { quote, number, range: anchor.range } }];
    })
    .sort((a, b) => a.top - b.top);
  const result: Group[] = [];
  for (const { top, pin } of points) {
    const prev = result.at(-1);
    if (prev && top - prev.top < 25) prev.pins.push(pin);
    else result.push({ top, pins: [pin] });
  }
  groups.value = result;
  if (active.value && !points.some((p) => p.pin.quote === active.value?.quote)) close();
}
let frame: number | undefined;
function schedule() {
  if (frame === undefined)
    frame = requestAnimationFrame(() => {
      frame = undefined;
      measure();
    });
}
watch(
  [() => props.root, quotes, () => props.resolve],
  ([root, items], _, cleanup) => {
    groups.value = [];
    hovered.value = undefined;
    close();
    if (!root || !items.length) return;
    const observer = new MutationObserver((records) => {
      if (records.some((r) => !layer.value?.contains(r.target))) schedule();
    });
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    const resize = new ResizeObserver(schedule);
    resize.observe(root);
    if (props.source !== 'assistant') root.addEventListener('scroll', schedule, true);
    schedule();
    cleanup(() => {
      observer.disconnect();
      resize.disconnect();
      root.removeEventListener('scroll', schedule, true);
    });
  },
  { immediate: true, flush: 'post' }
);
watch(
  () => props.target?.locator,
  (locator, _, cleanup) => {
    if (locator)
      cleanup(
        locator.register((quote) => {
          if (quote.source !== props.source) return false;
          const point = props.resolve(quote);
          if (!point) return false;
          const element = point.range?.startContainer.parentElement;
          element?.scrollIntoView({ block: 'center', inline: 'nearest' });
          const pin = groups.value.flatMap((g) => g.pins).find((p) => p.quote.id === quote.id);
          if (pin && active.value?.quote !== pin.quote) show(pin);
          return true;
        })
      );
  },
  { immediate: true }
);
onBeforeUnmount(() => {
  if (frame !== undefined) cancelAnimationFrame(frame);
});
// Multiple panes can have highlights at once. Remove only the range this instance contributed.
watch(
  () => props.selection ?? active.value?.range ?? hovered.value?.range,
  (range, _, cleanup) => {
    if (!range || !CSS.highlights || typeof Highlight === 'undefined') return;
    const key = 'mar-quote-focus';
    const highlight = CSS.highlights.get(key) ?? new Highlight();
    highlight.add(range);
    CSS.highlights.set(key, highlight);
    cleanup(() => {
      highlight.delete(range);
      if (!highlight.size) CSS.highlights.delete(key);
    });
  }
);
</script>
<template>
  <div ref="layer" class="quote-annotations" :data-source="source" @click.stop>
    <MarPopover
      v-for="group in groups"
      :key="group.pins[0]!.quote.id"
      :visible="group.pins.some((p) => p.quote === active?.quote)"
      :placement="group.top < 120 ? 'bottom-end' : 'top-end'"
      popper-class="mar-compact-popover"
      :popper-style="{ padding: '0', minWidth: 'unset' }"
      width="auto"
      :show-arrow="false"
      @update:visible="!$event && close()"
    >
      <template #reference>
        <button
          type="button"
          class="quote-pin"
          :class="{
            stacked: group.pins.length > 1,
            selected: group.pins.some((p) => p.quote === active?.quote)
          }"
          :style="{ top: 'clamp(0px,' + group.top + 'px,100% - 24px)' }"
          :aria-label="
            translate('composer.quoteNumber', {
              number: group.pins.map((p) => p.number).join(', ')
            })
          "
          @mouseenter="hovered = group.pins[0]"
          @mouseleave="hovered = undefined"
          @focus="hovered = group.pins[0]"
          @blur="hovered = undefined"
          @click="show(group.pins[0]!)"
          @keydown.esc.stop="close"
        >
          {{ group.pins[0]!.number
          }}<small v-if="group.pins.length > 1">+{{ group.pins.length - 1 }}</small>
        </button>
      </template>
      <div
        v-if="active && group.pins.some((p) => p.quote === active?.quote)"
        class="quote-detail"
        data-file-escape-owner
        @keydown.esc.stop="close"
      >
        <div v-if="group.pins.length > 1" class="quote-heading">
          <MarButton
            v-for="p in group.pins"
            :key="p.quote.id"
            text
            :aria-pressed="p.quote === active.quote"
            :aria-label="translate('composer.quoteNumber', { number: p.number })"
            @click="p.quote !== active.quote && show(p)"
            >{{ p.number }}</MarButton
          >
        </div>

        <QuoteNoteInput
          v-if="receive"
          :key="active.quote.id"
          :initial="active.quote.note"
          editing
          @remove="save('', true)"
          @confirm="save"
          @cancel="close"
        />
        <div v-else class="readonly-note">{{ active.quote.note || active.quote.text }}</div>
      </div>
    </MarPopover>
  </div>
</template>
<style scoped>
.quote-annotations {
  position: absolute;
  inset: 0;
  pointer-events: none;
  user-select: none;
  z-index: 3;
}
.quote-pin {
  position: absolute;
  inset-inline-end: 5px;
  pointer-events: auto;
  cursor: pointer;
  min-width: 24px;
  height: 24px;
  padding: 0 6px;
  border: 1px solid var(--mar-border-strong);
  border-radius: 10px 10px 10px 3px;
  color: var(--mar-text-secondary);
  background: var(--mar-overlay-surface);
  font-size: var(--mar-font-size-meta);
  font-weight: 600;
  line-height: 1;
}
.quote-pin.stacked {
  box-shadow: -3px 2px 0 var(--mar-border-strong);
}
.quote-pin:is(:hover, :focus-visible, .selected) {
  background: var(--mar-conversation-activity-fill);
  color: var(--mar-conversation-activity-on-fill);
}
.quote-detail {
  pointer-events: auto;
  width: min(19rem, calc(100vw - 2rem));
  max-height: 60dvh;
  overflow: auto;
}
.readonly-note {
  padding: 0.8rem;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  user-select: text;
}
.quote-heading {
  padding: 0.4rem 0.5rem 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
}
.quote-heading [aria-pressed='true'] {
  background: var(--mar-fill-selection);
}
</style>
<style>
::highlight(mar-quote-focus) {
  background-color: color-mix(in srgb, var(--mar-conversation-activity-fill) 32%, transparent);
  text-decoration: underline;
}
</style>
