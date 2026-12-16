import { MemoryError } from './memory-error.js';
import { randomUUID } from 'node:crypto';
import {
  memoryPageSchema,
  memoryRecallSchema,
  memorySettlementSchema,
  type MemoryReady,
  type MemoryRead
} from '@myagentroam/protocol';
import { cueLimit, rankCues, reviewCandidates } from './memory-cues.js';
import type { MemoryService } from './memory-service.js';
import type { MemoryOwner, MemorySource } from './memory-store.js';

interface MemoryHistory {
  read: (s: MemoryOwner, input: MemoryRead) => Promise<unknown>;
}
interface MemoryRecallScope extends MemoryOwner {
  expires: number;
  signal: AbortSignal;
}
/** Only the authenticated execution receives a recall handle. No browser or model specifies the user. */
export class MemoryRuntime {
  private readonly scopes = new Map<string, MemoryRecallScope>();
  private timer?: NodeJS.Timeout;
  private running: Promise<void> | undefined;
  constructor(
    private readonly memory: MemoryService,
    private readonly history: MemoryHistory
  ) {}
  start() {
    this.timer = setInterval(() => {
      if (!this.running)
        this.running = this.drain()
          .catch(() => undefined)
          .finally(() => {
            this.running = undefined;
          });
    }, 15000);
    this.timer.unref();
  }
  async close() {
    clearInterval(this.timer);
    this.memory.stop();
    this.scopes.clear();
    await this.running;
  }
  async prepare(userId: number, s: { nodeId: string; conversationId: string }) {
    const signal = this.memory.signal;
    if (!(await this.memory.configuration()).enabled) return undefined;
    const { summary } = await this.memory.store.read(userId);
    const progressId = await this.memory.store.prepareSource(userId, s);
    if (!progressId || signal.aborted) return undefined;
    const recallId = randomUUID();
    this.scopes.set(recallId, { ...s, userId, signal, expires: Date.now() + 86400000 });
    return { summary, recallId, progressId };
  }
  /** Called before the durable change acknowledgement, independently of directory projection. */
  async report(node: string, change: MemoryReady) {
    const { recallId } = change.memory;
    if (this.scopes.get(recallId)?.nodeId === node) this.scopes.delete(recallId);
    await this.memory.store.reportSource(node, change);
  }
  async recall(nodeId: string, payload: unknown) {
    const data = memoryRecallSchema
      .extend({ recallId: memorySettlementSchema.shape.recallId })
      .parse(payload);
    const scope = this.scopes.get(data.recallId);
    if (!scope || scope.nodeId !== nodeId) throw new MemoryError('MEMORY_DISABLED');
    // Settlement, configuration changes and expiry can end the execution while
    // local lookup or a remote source read is pending. Cleanup runs independently.
    const requireActive = () => {
      if (scope.signal.aborted || scope.expires <= Date.now() || !this.scopes.has(data.recallId))
        throw new MemoryError('MEMORY_DISABLED');
    };
    requireActive();
    const { userId } = scope;
    const items = await this.memory.store.index(userId);
    requireActive();
    const hits = rankCues(
      items.filter(
        (c) =>
          (!data.from || c.occurredAt >= Date.parse(data.from)) &&
          (!data.to || c.occurredAt < Date.parse(data.to))
      ),
      data.keywords
    ).slice(0, 5);
    const cues = await this.memory.store.bodies(userId, hits);
    requireActive();
    const results = await Promise.all(
      cues.map(async (cue) => {
        // The cue is user-owned. The independently authorized source may no longer be readable.
        const fallback = { cue: cue.content, occurredAt: cue.occurredAt };
        if (!cue.attached) return fallback;
        const source = { conversationId: cue.conversationId, nodeId: cue.nodeId };
        const raw = await this.history
          .read(
            { userId, ...source },
            { kind: 'recall', conversationId: cue.conversationId, refs: cue.messages }
          )
          .catch(() => undefined);
        if (raw === undefined) return fallback;
        const { data: page } = memoryPageSchema.safeParse(raw);
        // A surviving assistant reply alone cannot substantiate a rolled-back user input.
        if (!page || !cue.messages.every((id) => page.messages.some((m) => m.id === id)))
          return fallback;
        const excerpts = page.messages
          .filter((m) => cue.messages.includes(m.id))
          .map((m) => ({ role: m.role, text: m.text.slice(0, 1200) }));
        return excerpts.length ? { ...source, occurredAt: cue.occurredAt, excerpts } : fallback;
      })
    );
    requireActive();
    return { results };
  }
  private async drain() {
    for (const [key, s] of this.scopes)
      if (s.expires <= Date.now() || s.signal.aborted) this.scopes.delete(key);
    const signal = this.memory.signal;
    const rows = await this.memory.store.pendingSources(Date.now() - 30000);
    if (!rows.length) return;
    const cfg = await this.memory.configuration();
    if (!cfg.enabled || !cfg.modelId) return;
    for (const s of rows) {
      signal.throwIfAborted();
      try {
        await this.learn(s, cfg.modelId, signal, cfg.reasoningEffort);
      } catch {
        await this.memory.store.deferSource(s);
      }
    }
  }
  async learn(
    s: MemorySource,
    model: string,
    signal: AbortSignal,
    effort: import('@myagentroam/protocol').MemoryConfiguration['reasoningEffort']
  ) {
    const page = memoryPageSchema.parse(
      await this.history.read(s, {
        kind: 'learn',
        conversationId: s.conversationId,
        position: s.position,
        upper: s.upper
      })
    );
    if (!page.position || page.position === s.position) throw new Error('MEMORY_POSITION_INVALID');
    const before = await this.memory.store.read(s.userId);
    const users = page.messages.filter((m) => m.role === 'user');
    const items = users.length ? await this.memory.store.index(s.userId) : [];
    const candidates = await this.memory.store.bodies(
      s.userId,
      reviewCandidates(items, users.map((m) => m.text).join(' '))
    );
    signal.throwIfAborted();
    if (!(await this.memory.store.claimSource(s))) return;
    const result = users.length
      ? await this.memory.dream.learn(
          s.userId,
          model,
          AbortSignal.any([signal, AbortSignal.timeout(90000)]),
          before.summary,
          { candidates, messages: page.messages, remaining: Math.max(0, cueLimit - items.length) },
          effort
        )
      : { summary: null, create: [], update: [], retire: [] };
    await this.memory.store.commit(s.userId, before, result.summary, signal, (db) =>
      this.memory.store.saveBatch(db, s, page.position, candidates, result)
    );
  }
}
