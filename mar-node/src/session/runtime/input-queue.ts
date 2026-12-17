/** Process-local Session FIFO. Both runtime domains claim the head synchronously;
 * a receiving item holds its position until preparation commits or rolls back. */
export class SessionInputQueue<
  T extends { id: string; sessionId: string; clientMessageId: string }
> {
  private readonly items = new Map<string, T>();
  private readonly order = new Map<string, string[]>();
  private readonly receiving = new Set<string>();
  // Content changes advance snapshots without invalidating an outstanding sort.
  private readonly revisions = new Map<
    string,
    { version: number; orderVersion: number; paused: boolean; controlVersion?: number }
  >();
  private revision(id: string) {
    let state = this.revisions.get(id);
    if (!state) {
      state = { version: 0, orderVersion: 0, paused: false };
      this.revisions.set(id, state);
    }
    return state;
  }
  version(id: string) {
    return this.revisions.get(id)?.version ?? 0;
  }
  paused(id: string) {
    return this.revisions.get(id)?.paused ?? false;
  }
  controlVersion(id: string) {
    return this.revisions.get(id)?.controlVersion;
  }
  pauseVersion(id: string) {
    return this.paused(id) ? this.controlVersion(id) : undefined;
  }
  bump(id: string, orderChanged = true) {
    const state = this.revision(id);
    state.version++;
    if (orderChanged) state.orderVersion = state.version;
    return state.version;
  }
  pause(id: string) {
    const state = this.revision(id);
    state.paused = true;
    state.controlVersion = this.bump(id, false);
  }
  resume(id: string, expected = this.pauseVersion(id)) {
    const state = this.revisions.get(id);
    if (!state?.paused || state.controlVersion !== expected) return false;
    state.paused = false;
    state.controlVersion = this.bump(id, false);
    return true;
  }
  reorderAtVersion(id: string, expected: number, ids: readonly string[]) {
    const current = this.ids(id);
    if (current.some((key) => this.isReceiving(key))) throw new Error('QUEUE_ITEM_RECEIVING');
    const members = new Set(ids);
    if (
      !Number.isInteger(expected) ||
      expected < (this.revisions.get(id)?.orderVersion ?? 0) ||
      expected > this.version(id) ||
      current.length !== ids.length ||
      members.size !== ids.length ||
      current.some((key) => !members.has(key))
    )
      throw new Error('QUEUE_VERSION_CONFLICT');
    if (ids.some((key) => this.get(key)?.sessionId !== id)) throw new Error('QUEUE_ITEM_INVALID');
    this.reorder(id, ids);
    this.bump(
      id,
      current.some((key, index) => key !== ids[index])
    );
  }
  get size() {
    return this.items.size;
  }
  get pendingCount() {
    return this.items.size + this.receiving.size;
  }
  sessions() {
    return this.order.keys();
  }
  ids(sessionId: string): readonly string[] {
    return this.order.get(sessionId) ?? [];
  }
  get(id: string) {
    return this.items.get(id);
  }
  isReceiving(id: string) {
    return this.receiving.has(id);
  }
  reserve(id: string) {
    this.receiving.add(id);
    return () => {
      this.receiving.delete(id);
    };
  }
  reorder(sessionId: string, ids: readonly string[]) {
    this.order.set(sessionId, [...ids]);
  }
  update(item: T) {
    this.items.set(item.id, item);
  }
  rekey(from: string, to: string) {
    const revision = this.revisions.get(from);
    if (revision) {
      this.revisions.delete(from);
      this.revisions.set(to, revision);
    }
    const ids = this.order.get(from);
    if (!ids) return;
    this.order.delete(from);
    this.order.set(to, ids);
    for (const id of ids) this.update({ ...this.items.get(id)!, sessionId: to });
  }
  clear(sessionId: string, onRemoved?: (item: T) => void) {
    const ids = this.ids(sessionId);
    this.revisions.delete(sessionId);
    this.order.delete(sessionId);
    for (const id of ids) {
      const item = this.items.get(id)!;
      this.items.delete(id);
      onRemoved?.(item);
    }
    return ids;
  }
  enqueue(item: T) {
    this.items.set(item.id, item);
    this.order.set(item.sessionId, [...(this.order.get(item.sessionId) ?? []), item.id]);
  }
  find(sessionId: string, clientMessageId: string) {
    return this.order
      .get(sessionId)
      ?.find((id) => this.items.get(id)?.clientMessageId === clientMessageId);
  }
  head(sessionId: string) {
    const id = this.order.get(sessionId)?.[0];
    if (id === undefined || this.receiving.has(id)) return;
    return this.items.get(id);
  }
  take(item: T) {
    const queue = this.order.get(item.sessionId);
    if (queue?.[0] !== item.id) throw new Error('QUEUE_ITEM_INVALID');
    if (queue.length === 1) this.order.delete(item.sessionId);
    else this.order.set(item.sessionId, queue.slice(1));
    this.items.delete(item.id);
  }
  remove(item: T) {
    const ids = this.order.get(item.sessionId)?.filter((id) => id !== item.id);
    if (ids?.length) this.order.set(item.sessionId, ids);
    else this.order.delete(item.sessionId);
    this.items.delete(item.id);
  }
}
