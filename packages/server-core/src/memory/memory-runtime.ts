import { MemoryError } from './memory-error.js';
import { randomUUID } from 'node:crypto';
import {
  safePublicError,
  memoryPageSchema,
  memoryRecallSchema,
  memorySettlementSchema,
  type MemoryReady,
  type MemoryRead
} from '@myagentroam/protocol';
import { cueLimit, rankCues, reviewCandidates } from './memory-cues.js';
import type { MemoryService } from './memory-service.js';
import { memoryQuietMs, type MemoryOwner, type MemorySource } from './memory-store.js';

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
    private readonly history: MemoryHistory,
    private readonly onFailure?: (failure: {
      stage: 'poll' | 'learn';
      code: string;
      nodeId?: string;
    }) => void
  ) {}
  start() {
    this.timer = setInterval(() => {
      if (!this.running)
        this.running = this.drain()
          .catch((error) => {
            if (!this.memory.signal.aborted)
              this.onFailure?.({
                stage: 'poll',
                code: safePublicError(error, 'MEMORY_POLL_FAILED').code
              });
          })
          .finally(() => {
            this.running = undefined;
          });
    }, 30000);
    this.timer.unref();
  }
  async close() {
    clearInterval(this.timer);
    this.memory.stop();
    this.scopes.clear();
    await this.running;
  }
  async prepare(userId: number, s: { nodeId: string; conversationId: string }) {
    const signal = this.memory.userSignal(userId);
    if (!(await this.memory.configuration()).enabled || signal.aborted) return undefined;
    const { summary, personalEnabled } = await this.memory.store.read(userId);
    if (!personalEnabled || signal.aborted) return undefined;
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
    ).slice(0, 10);
    const cues = await this.memory.store.bodies(userId, hits);
    requireActive();
    const pages = await Promise.all(
      cues.map(async (cue) => {
        // The cue is user-owned. The independently authorized source may no longer be readable.
        if (!cue.attached || cue.ranges === null) return;
        const source = { conversationId: cue.conversationId, nodeId: cue.nodeId };
        const raw = await this.history
          .read(
            { userId, ...source },
            {
              kind: 'recall',
              conversationId: cue.conversationId,
              refs: cue.messages,
              ranges: cue.ranges
            }
          )
          .catch(() => undefined);
        if (raw === undefined) return;
        const { data: page } = memoryPageSchema.safeParse(raw);
        // A surviving assistant reply alone cannot substantiate a rolled-back user input.
        if (!page) return;
        const messages = page.messages.filter((m) => cue.messages.includes(m.id));
        // Older Nodes can return an unlocated 1,600-character prefix. Neither that
        // prefix nor a short read of a located window substantiates the cue.
        for (const id of cue.messages) {
          const message = messages.find((m) => m.id === id);
          const range = cue.ranges?.find((r) => r.id === id);
          if (
            !message?.text ||
            message.text.length > 1200 ||
            (range && message.text.length !== range.end - range.start)
          )
            return;
        }
        return messages;
      })
    );
    requireActive();
    // Apply one budget in BM25 order, independent of source response latency.
    let remaining = 12000;
    const seen = new Set<string>();
    const results = [];
    for (const [i, { nodeId, conversationId, content, occurredAt, ranges }] of cues.entries()) {
      if (!remaining) break;
      const excerpts = [];
      for (const message of pages[i] ?? []) {
        if (!remaining) break;
        const key = JSON.stringify([nodeId, conversationId, message.id]);
        // Cutting a located window again can discard the very fact it substantiates.
        if (seen.has(key) || (ranges && message.text.length > remaining)) continue;
        let end = Math.min(remaining, message.text.length);
        if (/[\uD800-\uDBFF]/u.test(message.text[end - 1]!)) end--;
        if (!end) continue;
        seen.add(key);
        excerpts.push({ role: message.role, text: message.text.slice(0, end) });
        remaining -= end;
      }
      if (excerpts.length) results.push({ nodeId, conversationId, occurredAt, excerpts });
      else if (content.length <= remaining) {
        // A partial recollection could reverse the meaning of a preference.
        results.push({ cue: content, occurredAt });
        remaining -= content.length;
      }
    }
    return { results };
  }
  private async drain() {
    for (const [key, s] of this.scopes)
      if (s.expires <= Date.now() || s.signal.aborted) this.scopes.delete(key);
    const signal = this.memory.signal;
    const rows = await this.memory.store.pendingSources(Date.now() - memoryQuietMs);
    if (!rows.length) return;
    const cfg = await this.memory.configuration();
    if (!cfg.enabled || !cfg.modelId) return;
    for (const s of rows) {
      signal.throwIfAborted();
      try {
        await this.learn(s, cfg.modelId, signal, cfg.reasoningEffort);
      } catch (error) {
        if (signal.aborted) return;
        this.onFailure?.({
          stage: 'learn',
          code: safePublicError(error, 'MEMORY_LEARN_FAILED').code,
          nodeId: s.nodeId
        });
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
    signal = AbortSignal.any([signal, this.memory.userSignal(s.userId)]);
    const before = await this.memory.store.read(s.userId);
    if (!before.personalEnabled) return;
    signal.throwIfAborted();
    const page = memoryPageSchema.parse(
      await this.history.read(s, {
        kind: 'learn',
        conversationId: s.conversationId,
        position: s.position,
        upper: s.upper
      })
    );
    signal.throwIfAborted();
    if (!page.position || page.position === s.position) throw new Error('MEMORY_POSITION_INVALID');
    // Only the first record can continue a split message from the preceding page.
    const part = /^#part:(\d+):(.+)$/u.exec(s.position);
    const messages = page.messages.map((msg, i) =>
      i === 0 && part && part[2] === msg.id ? { ...msg, offset: Number(part[1]) } : msg
    );
    const users = messages.filter((m) => m.role === 'user');
    const items = users.length ? await this.memory.store.index(s.userId) : [];
    signal.throwIfAborted();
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
          { candidates, messages, remaining: Math.max(0, cueLimit - items.length) },
          effort
        )
      : { summary: null, create: [], update: [], retire: [] };
    await this.memory.store.commit(s.userId, before, result.summary, signal, (db) =>
      this.memory.store.saveBatch(db, s, page.position, candidates, result)
    );
  }
}
