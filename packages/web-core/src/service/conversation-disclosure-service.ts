import { computed, reactive, watch, watchEffect, type Ref } from 'vue';
import type { ConversationHistoryReadingAnchor } from '../model/workbench.js';
import { conversationToolEntries } from '../util/conversation-presentation.js';
import type { ConversationProcessBlock } from '../util/conversation-work-process.js';
import { entryKey } from '../util/conversation-render-window.js';

/** Disclosure belongs to the timeline, not the lifetime of a mounted row. The
 * scheduler, render window and process heading must agree about the open body. */
export function createConversationDisclosure(
  blocks: Ref<ConversationProcessBlock[]>,
  synchronized: Ref<boolean>,
  anchor: () => ConversationHistoryReadingAnchor | undefined
) {
  const reasoningDisclosure = reactive<Record<string, boolean>>({});
  const groupedItemDisclosure = reactive<Record<string, boolean>>({});
  const manual = reactive(new Map<string, boolean>());
  const defaults = reactive(new Map<string, boolean>());
  let focused: string | undefined;
  const hit = computed(() => {
    const target = anchor();
    if (!target) return;
    for (const block of blocks.value) {
      const entry = block.entries.find(
        ({ turn, displayItem: item }) =>
          turn.id === target.segmentId &&
          (item.type === 'item'
            ? item.id === target.itemId
            : item.type === 'subagent_group' &&
              item.items.some((child) => child.id === target.itemId))
      );
      if (entry)
        return {
          block,
          key: entryKey(entry),
          group: entry.displayItem.type === 'subagent_group' ? entry.displayItem.id : undefined
        };
    }
  });
  watch(
    [anchor, () => hit.value?.group],
    ([target, group]) => {
      // Paging must not reopen a manually closed search result.
      if (!target || !hit.value) return;
      manual.delete(hit.value.block.id);
      if (group !== undefined) {
        groupedItemDisclosure['group:' + group] = true;
        groupedItemDisclosure[target.itemId] = true;
      }
    },
    { immediate: true }
  );

  watch(
    [blocks, synchronized],
    ([next, ready]) => {
      const present = new Set<string>();
      for (const block of next) {
        if (!block.groupId) continue;
        present.add(block.id);
        if (!defaults.has(block.id) || (ready && focused !== block.id))
          defaults.set(block.id, block.active);
      }
      for (const id of defaults.keys())
        if (!present.has(id)) {
          defaults.delete(id);
          manual.delete(id);
          if (focused === id) focused = undefined;
        }
    },
    { immediate: true }
  );
  function focusBody(block: ConversationProcessBlock, inside: boolean) {
    if (inside) focused = block.id;
    else if (focused === block.id) {
      focused = undefined;
      if (synchronized.value) defaults.set(block.id, block.active);
    }
  }
  function isOpen(id: string) {
    return manual.get(id) ?? (hit.value?.block.id === id ? true : defaults.get(id));
  }

  // Eviction is not a collapse. Release descendants when the logical parent
  // closes or leaves the projection, including rows currently off screen.
  watchEffect(() => {
    const reasoning = Object.keys(reasoningDisclosure);
    const grouped = Object.keys(groupedItemDisclosure);
    if (!reasoning.length && !grouped.length) return;
    const retained = new Set<string>();
    for (const block of blocks.value) {
      if (block.groupId && !isOpen(block.id)) continue;
      for (const { displayItem: item } of block.entries) {
        if (
          item.type === 'read_group' ||
          item.type === 'tool_group' ||
          item.type === 'subagent_group' ||
          item.type === 'command_group'
        ) {
          const group = 'group:' + item.id;
          retained.add(group);
          if (!groupedItemDisclosure[group]) continue;
          const children =
            item.type === 'read_group' || item.type === 'tool_group'
              ? conversationToolEntries(item.items)
              : item.items;
          for (const child of children) retained.add(child.id);
        } else {
          retained.add(item.id);
          retained.add('tool:' + item.id);
        }
      }
    }
    for (const id of reasoning) if (!retained.has(id)) delete reasoningDisclosure[id];
    for (const id of grouped) if (!retained.has(id)) delete groupedItemDisclosure[id];
  });
  return {
    reasoningDisclosure,
    groupedItemDisclosure,
    hit,
    isOpen,
    focusBody,
    toggle: (id: string, open: boolean) => manual.set(id, open)
  };
}
