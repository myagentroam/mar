import { onScopeDispose, shallowReactive, type Ref } from 'vue';

/** A check belongs to one installed catalog version, not just its stable row ID. */
export function createCatalogUpdateService<T extends { readonly id: string }>(
  items: Ref<readonly T[]>,
  version: (item: T) => string,
  read: (id: string) => Promise<string | undefined>
) {
  const pending = shallowReactive(new Map<string, { from: string }>());
  const available = shallowReactive(new Map<string, { from: string; to: string }>());
  onScopeDispose(() => pending.clear());

  function latest(item: T) {
    const update = available.get(item.id);
    return update?.from === version(item) ? update.to : undefined;
  }

  function checking(item: T) {
    return pending.get(item.id)?.from === version(item);
  }

  async function check(item: T) {
    if (checking(item)) return;
    const { id } = item;
    const from = version(item);
    // A refreshed row may return to the same version before its first check completes.
    const request = { from };
    pending.set(id, request);
    const current = () =>
      pending.get(id) === request &&
      items.value.some((row) => row.id === id && version(row) === from);
    try {
      const to = await read(id);
      if (!current()) return;
      if (to) available.set(id, { from, to });
      else available.delete(id);
      return !!to;
    } catch (error) {
      if (current()) throw error;
    } finally {
      if (pending.get(id) === request) pending.delete(id);
    }
  }

  return { latest, checking, check, clear: (id: string) => available.delete(id) };
}
