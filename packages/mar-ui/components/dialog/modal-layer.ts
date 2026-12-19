import { nextTick, shallowReactive } from 'vue';

export type DialogDismissResult = 'closed' | 'cancelled' | 'blocked';
interface Layer {
  readonly dialog: HTMLDialogElement;
  readonly key: symbol;
  readonly dismiss: () => Promise<DialogDismissResult>;
}

// Native opening order can differ from DOM order and does not depend on focus.
const layers = new WeakMap<Document, Map<HTMLDialogElement, Layer>>();
function stack(document: Document) {
  let entries = layers.get(document);
  if (!entries)
    layers.set(document, (entries = shallowReactive(new Map<HTMLDialogElement, Layer>())));
  return entries;
}

export function openModal(dialog: HTMLDialogElement, dismiss: Layer['dismiss']): void {
  dialog.showModal();
  const entries = stack(dialog.ownerDocument);
  entries.delete(dialog);
  entries.set(dialog, { dialog, key: Symbol(), dismiss });
}

export function closeModal(dialog: HTMLDialogElement): void {
  stack(dialog.ownerDocument).delete(dialog);
  dialog.close();
}

export function getMarDialogLayer(document: Document): Pick<Layer, 'dialog' | 'key'> | undefined {
  return Array.from(stack(document).values()).at(-1);
}

export function getActiveMarDialog(document: Document): HTMLDialogElement | undefined {
  return Array.from(stack(document).keys()).findLast(
    (dialog) => dialog.isConnected && dialog.open && !dialog.hasAttribute('data-closing')
  );
}

/** Only dismiss the original stack. A new confirmation or reopened owner belongs to another action. */
export async function dismissMarDialogs(
  document: Document,
  current: () => boolean
): Promise<DialogDismissResult> {
  const entries = stack(document);
  for (const layer of Array.from(entries.values()).reverse()) {
    if (!current()) return 'cancelled';
    if (!entries.has(layer.dialog)) continue;
    if (getMarDialogLayer(document) !== layer) return 'blocked';
    const result = await layer.dismiss();
    if (result !== 'closed') return result;
    await nextTick();
  }
  return entries.size ? 'blocked' : 'closed';
}
