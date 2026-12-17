import { shallowRef, ref, type ObjectDirective } from 'vue';
import type { Conversation, ConversationProject, ConversationPinMove } from '@myagentroam/protocol';

// Vue can detach a keyed row while sorting. Preserve only focus held immediately
// before the DOM patch, never the focus from the start of an async request.
const focused = new WeakMap<HTMLElement, HTMLElement>();
export const vPinOrderFocus: ObjectDirective<HTMLElement, boolean> = {
  beforeUpdate(list, { value }) {
    const active = list.ownerDocument.activeElement;
    if (value && active instanceof HTMLElement && list.contains(active)) focused.set(list, active);
  },
  updated(list) {
    const active = focused.get(list);
    focused.delete(list);
    const doc = list.ownerDocument;
    if (!active || !list.contains(active)) return;
    if (doc.activeElement === doc.body) active.focus({ preventScroll: true });
    if (doc.activeElement === active) active.scrollIntoView({ block: 'nearest' });
  }
};

type Pin = Conversation | ConversationProject;
type Position = ConversationPinMove['position'];
function key(pin: Pin) {
  return 'nodeId' in pin ? JSON.stringify([pin.projectId, pin.nodeId, pin.id]) : pin.id;
}
function address({ nodeId, id }: Conversation) {
  return { nodeId, id };
}

/** Drag and menu moves share the same scoped, ID-based operation. A project
 * header still accepts a chat as a membership change, never as a pin move. */
export function useConversationPinOrder(
  enabled: (pin: Pin) => boolean,
  save: (move: ConversationPinMove) => Promise<void>
) {
  const source = shallowRef<Pin>();
  const marker = shallowRef<{ key: string; position: Position }>();
  const saving = ref(false);
  function canMove(pin?: Pin): pin is Pin {
    return !!pin && pin.pinnedAt !== null && !saving.value && enabled(pin);
  }
  function start(event: DragEvent, pin?: Pin) {
    if (!event.dataTransfer || !canMove(pin)) return;
    source.value = pin;
    if (!('nodeId' in pin)) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('application/x-myagentroam-project', pin.id);
    }
  }
  function clear() {
    marker.value = undefined;
  }
  function end() {
    source.value = undefined;
    clear();
  }
  function projectDrag() {
    return !!source.value && !('nodeId' in source.value);
  }
  function operation(
    from: Pin | undefined,
    to: Pin | undefined,
    position: Position
  ): ConversationPinMove | undefined {
    if (!canMove(from) || !canMove(to) || key(from) === key(to)) return;
    if ('nodeId' in from) {
      if ('nodeId' in to && from.projectId === to.projectId)
        return {
          kind: 'conversation',
          projectId: from.projectId,
          source: address(from),
          target: address(to),
          position
        };
    } else if (!('nodeId' in to))
      return { kind: 'project', source: from.id, target: to.id, position };
  }
  function over(event: DragEvent, pin?: Pin) {
    if (!pin || !operation(source.value, pin, 'before')) return clear();
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    marker.value = {
      key: key(pin),
      position: event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
    };
  }
  async function move(from: Pin | undefined, to: Pin | undefined, position: Position) {
    const input = operation(from, to, position);
    end();
    if (!input) return;
    saving.value = true;
    try {
      await save(input);
    } finally {
      saving.value = false;
    }
  }
  function drop(event: DragEvent, pin?: Pin) {
    if (!pin || marker.value?.key !== key(pin)) return end();
    event.preventDefault();
    void move(source.value, pin, marker.value.position);
  }
  function classes(pin?: Pin) {
    if (!pin) return;
    const position = marker.value?.key === key(pin) ? marker.value.position : undefined;
    return {
      'pin-dragging': source.value && key(source.value) === key(pin),
      'pin-before': position === 'before',
      'pin-after': position === 'after'
    };
  }
  return { saving, start, over, drop, clear, end, classes, projectDrag, canMove, move };
}
