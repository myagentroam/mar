const COALESCE_MS = 200;
const MAX_BATCH_BYTES = 16 * 1024;

interface Batch<T> {
  latest: T;
  text: string;
  bytes: number;
  readonly timer: NodeJS.Timeout;
}

/** One fixed window per stream owner. Adapters define stream identity and publish the latest envelope. */
export class TextDeltaBuffer<T> {
  private readonly batches = new Map<string, Batch<T>>();

  constructor(
    private readonly sameStream: (previous: T, next: T) => boolean,
    private readonly publish: (key: string, latest: T, text: string) => void
  ) {}

  enqueue(key: string, context: T, text: string): void {
    if (!text) return;
    const batch = this.batches.get(key);
    const bytes = Buffer.byteLength(text);
    if (batch && this.sameStream(batch.latest, context)) {
      batch.latest = context;
      batch.text += text;
      batch.bytes += bytes;
      if (batch.bytes >= MAX_BATCH_BYTES) this.flush(key);
      return;
    }
    if (batch) this.flush(key);
    if (bytes >= MAX_BATCH_BYTES) return this.publish(key, context, text);
    this.batches.set(key, {
      latest: context,
      text,
      bytes,
      timer: setTimeout(() => this.flush(key), COALESCE_MS)
    });
  }

  flush(key: string): void {
    const batch = this.batches.get(key);
    if (!batch) return;
    clearTimeout(batch.timer);
    this.batches.delete(key);
    this.publish(key, batch.latest, batch.text);
  }

  clear(): void {
    for (const batch of this.batches.values()) clearTimeout(batch.timer);
    this.batches.clear();
  }
}
