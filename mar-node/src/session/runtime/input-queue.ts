/** Process-local Session FIFO. Both runtime domains claim the head synchronously;
 * a receiving item holds its position until preparation commits or rolls back. */
export class SessionInputQueue<
  T extends { id: string; sessionId: string; clientMessageId: string }
> {
  private readonly items = new Map<string, T>();
  private readonly order = new Map<string, string[]>();
  private readonly receiving = new Set<string>();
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
    const ids = this.order.get(from);
    if (!ids) return;
    this.order.delete(from);
    this.order.set(to, ids);
    for (const id of ids) this.update({ ...this.items.get(id)!, sessionId: to });
  }
  clear(sessionId: string, onRemoved?: (item: T) => void) {
    const ids = this.ids(sessionId);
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
