import { MemoryError, memorySkipReason } from './memory-error.js';
import { randomUUID } from 'node:crypto';
import {
  safePublicError,
  memoryPageSchema,
  parseMemoryPart,
  memoryRecallSchema,
  memorySettlementSchema,
  type MemoryConfiguration,
  type MemoryReady,
  type MemoryRead,
  type StatusKey
} from '@myagentroam/protocol';
import { cueLimit, rankCues, reviewCandidates } from './memory-cues.js';
import { NodeRequestError } from '../node-request-error.js';
import { memoryTaskTimeoutMs, type MemoryDreaming } from './memory-dreaming.js';
import {
  memoryQuietMs,
  type MemoryStore,
  type MemoryOwner,
  type MemorySource
} from './memory-store.js';
import type { SystemStatusOutcome, SystemStatusSink } from '../system-status/system-status-sink.js';

/** Background recall and learning consume user-scoped data, never administrative mutations. */
interface MemoryRuntimePort {
  readonly signal: AbortSignal;
  userSignal(user: number): AbortSignal;
  stop(): void;
  configuration(): Promise<MemoryConfiguration>;
  readonly store: Pick<
    MemoryStore,
    | 'projectFor'
    | 'currentSource'
    | 'readProject'
    | 'writeProject'
    | 'read'
    | 'prepareSource'
    | 'reportSource'
    | 'index'
    | 'bodies'
    | 'pendingSources'
    | 'deferSource'
    | 'claimSource'
    | 'commit'
    | 'saveBatch'
  >;
  readonly dream: Pick<MemoryDreaming, 'learn'>;
}

interface MemoryHistory {
  read: (s: MemoryOwner, input: MemoryRead) => Promise<unknown>;
}
interface MemoryRecallScope extends MemoryOwner {
  progressId: string;
  projectId?: string;
  expires: number;
  signal: AbortSignal;
}
/** Only the authenticated execution receives a recall handle. No browser or model specifies the user. */
export class MemoryRuntime {
  private readonly scopes = new Map<string, MemoryRecallScope>();
  private timer?: NodeJS.Timeout;
  private closed = false;
  private running: Promise<void> | undefined;
  #scanFailures = 0;
  #scanOwner?: AbortSignal;
  #deferred = 0;
  constructor(
    private readonly memory: MemoryRuntimePort,
    private readonly history: MemoryHistory,
    private readonly onFailure?: (failure: {
      stage: 'poll' | 'learn';
      code: string;
      nodeId?: string;
    }) => void,
    private readonly status?: SystemStatusSink
  ) {}
  start(): void {
    if (this.closed || this.timer) return;
    // The diagnostic read must not delay the scheduler, readiness or shutdown.
    if (this.status) void this.observeConfiguration(this.memory.signal);
    this.timer = setInterval(() => {
      this.#gauge({ tickAt: Date.now() });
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
  private async observeConfiguration(owner: AbortSignal) {
    try {
      const cfg = await this.memory.configuration();
      if (!this.closed && !owner.aborted)
        this.#gauge({ enabled: Number(cfg.enabled), configured: Number(!!cfg.modelId) });
    } catch {
      // The first successful batch can supply the configuration instead.
    }
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    this.memory.stop();
    this.scopes.clear();
    await this.running;
  }
  async prepareContext(
    userId: number,
    s: { nodeId: string; conversationId: string }
  ): Promise<{
    memory?: import('@myagentroam/protocol').PreparedMemory & {
      consumedMemoryVersion?: number | undefined;
    };
    projectContext?: import('@myagentroam/protocol').ProjectContext;
  }> {
    const prepared = await this.prepare(userId, s).catch(() => undefined);
    if (!prepared) {
      const project = await this.memory.store.projectFor({ userId, ...s });
      return project ? { projectContext: { name: project.name } } : {};
    }
    const { projectContext, ...memory } = prepared;
    return { memory, ...(projectContext ? { projectContext } : {}) };
  }
  async prepare(userId: number, s: { nodeId: string; conversationId: string }) {
    const started = performance.now();
    const signal = this.memory.userSignal(userId);
    try {
      if (!(await this.memory.configuration()).enabled || signal.aborted) {
        this.#record('memoryPrepare', 'skip', 'MEMORY_DISABLED', performance.now() - started);
        return undefined;
      }
      const { summary, personalEnabled } = await this.memory.store.read(userId);
      if (!personalEnabled || signal.aborted) {
        this.#record('memoryPrepare', 'skip', 'MEMORY_DISABLED', performance.now() - started);
        return undefined;
      }
      const source = await this.memory.store.prepareSource(userId, s);
      if (!source || signal.aborted) {
        this.#record('memoryPrepare', 'skip', 'MEMORY_DISABLED', performance.now() - started);
        return undefined;
      }
      const { project, progressId, consumedMemoryVersion } = source;
      const recallId = randomUUID();
      this.scopes.set(recallId, {
        ...s,
        userId,
        progressId,
        ...(project ? { projectId: project.id } : {}),
        signal,
        expires: Date.now() + 86400000
      });
      this.#record('memoryPrepare', 'success', undefined, performance.now() - started);
      return {
        summary,
        recallId,
        progressId,
        consumedMemoryVersion,
        ...(project ? { projectContext: { name: project.name, summary: project.summary } } : {})
      };
    } catch (error) {
      const cancelled = signal.aborted;
      this.#record(
        'memoryPrepare',
        cancelled ? 'skip' : 'failure',
        cancelled ? 'MEMORY_CANCELLED' : 'MEMORY_PREPARE_FAILED',
        performance.now() - started
      );
      throw error;
    }
  }
  /** Called before the durable change acknowledgement, independently of directory projection. */
  async report(node: string, change: MemoryReady) {
    const { recallId } = change.memory;
    if (this.scopes.get(recallId)?.nodeId === node) this.scopes.delete(recallId);
    const started = performance.now();
    try {
      const updated = await this.memory.store.reportSource(node, change);
      if (updated) this.#record('memorySource', 'success', undefined, performance.now() - started);
    } catch (error) {
      this.#record(
        'memorySource',
        'failure',
        'MEMORY_SOURCE_REGISTRATION_FAILED',
        performance.now() - started
      );
      throw error;
    }
  }
  async recall(nodeId: string, payload: unknown) {
    const started = performance.now();
    try {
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
      // Moving into a project invalidates an ungrouped source just like moving out.
      const requireSource = async () => {
        if (!(await this.memory.store.currentSource(scope, scope.progressId)))
          throw new MemoryError('MEMORY_DISABLED');
        requireActive();
      };
      await requireSource();
      const items = await this.memory.store.index(userId);
      requireActive();
      if (scope.projectId) items.push(...(await this.memory.store.index(userId, scope.projectId)));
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
      let sourceReadFailed = false;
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
            .catch((error: unknown) => {
              if (error instanceof NodeRequestError && error.source === 'transport')
                sourceReadFailed = true;
              return undefined;
            });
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
      await requireSource();
      this.#record(
        'memoryRecall',
        sourceReadFailed ? 'partial' : 'success',
        sourceReadFailed
          ? 'MEMORY_RECALL_PARTIAL'
          : results.length
            ? undefined
            : 'MEMORY_RECALL_EMPTY',
        performance.now() - started
      );
      return { results };
    } catch (error) {
      const disabled = error instanceof MemoryError && error.code === 'MEMORY_DISABLED';
      this.#record(
        'memoryRecall',
        disabled ? 'skip' : 'failure',
        disabled ? 'MEMORY_DISABLED' : 'MEMORY_RECALL_FAILED',
        performance.now() - started
      );
      throw error;
    }
  }
  private async drain() {
    for (const [key, s] of this.scopes)
      if (s.expires <= Date.now() || s.signal.aborted) this.scopes.delete(key);
    const signal = this.memory.signal;
    if (this.#scanOwner !== signal) {
      this.#scanOwner = signal;
      this.#scanFailures = 0;
    }
    let rows: MemorySource[];
    this.#gauge({ stageAt: Date.now() });
    try {
      rows = await this.memory.store.pendingSources(Date.now() - memoryQuietMs);
      this.#scanFailures = 0;
    } catch (error) {
      if (signal.aborted) return;
      this.#scanFailures++;
      this.#gauge({ scanFailures: this.#scanFailures });
      // A failed poll is diagnostic evidence, not the outcome of a learned page.
      throw error;
    } finally {
      if (!signal.aborted) this.#gauge({ stageAt: 0 });
    }
    if (signal.aborted) return;
    const scanAt = Date.now();
    const sourceTimes = rows.flatMap((row) =>
      Number.isFinite(row.updatedAt) ? [row.updatedAt!] : []
    );
    const oldestMs = sourceTimes.length
      ? Math.max(0, scanAt - Math.min(...sourceTimes) - memoryQuietMs)
      : 0;
    this.#gauge({
      scanAt,
      scanFailures: 0,
      batchAt: rows.length ? scanAt : 0,
      backlog: rows.length,
      batch: rows.length,
      remaining: rows.length,
      running: 0,
      oldestMs
    });
    if (!rows.length) return;
    this.#gauge({ stageAt: scanAt });
    let cfg;
    try {
      cfg = await this.memory.configuration();
    } finally {
      if (!signal.aborted) this.#gauge({ stageAt: 0 });
    }
    if (signal.aborted) return;
    this.#gauge({ enabled: cfg.enabled ? 1 : 0, configured: cfg.modelId ? 1 : 0 });
    if (!cfg.enabled || !cfg.modelId) {
      this.#gauge({ batch: 0, remaining: 0, running: 0, backlog: 0, oldestMs: 0, stageAt: 0 });
      return;
    }
    for (const [index, s] of rows.entries()) {
      signal.throwIfAborted();
      this.#gauge({
        running: 1,
        remaining: rows.length - index,
        progressAt: Date.now(),
        stageAt: Date.now(),
        inferring: 0
      });
      try {
        await this.learn(s, cfg.modelId, signal, cfg.reasoningEffort);
      } catch (error) {
        if (signal.aborted) {
          return;
        }
        this.onFailure?.({
          stage: 'learn',
          code: safePublicError(error, 'MEMORY_LEARN_FAILED').code,
          nodeId: s.nodeId
        });
        if ((await this.memory.store.deferSource(s)) && !signal.aborted)
          this.#gauge({ deferred: ++this.#deferred });
      } finally {
        if (!signal.aborted)
          this.#gauge({ running: 0, inferring: 0, stageAt: 0, progressAt: Date.now() });
      }
    }
    if (!signal.aborted) this.#gauge({ remaining: 0, batch: 0, batchAt: 0 });
  }
  #gauge(values: Record<string, number>) {
    this.status?.gauge('memory', values);
  }
  #record(key: StatusKey, outcome: SystemStatusOutcome, reason?: string, ms?: number) {
    this.status?.record(key, outcome, reason, ms);
  }
  async learn(
    s: MemorySource,
    model: string,
    signal: AbortSignal,
    effort: MemoryConfiguration['reasoningEffort']
  ): Promise<boolean> {
    const started = performance.now();
    const owner = signal;
    const cancellation = AbortSignal.any([owner, this.memory.userSignal(s.userId)]);
    signal = AbortSignal.any([cancellation, AbortSignal.timeout(memoryTaskTimeoutMs)]);
    let reason = 'MEMORY_SOURCE_READ_FAILED';
    try {
      const before = await this.memory.store.read(s.userId);
      if (!before.personalEnabled) {
        this.#record('memory', 'skip', 'MEMORY_DISABLED', performance.now() - started);
        return false;
      }
      signal.throwIfAborted();
      const sourceStarted = performance.now();
      let page;
      try {
        page = memoryPageSchema.parse(
          await this.history.read(s, {
            kind: 'learn',
            conversationId: s.conversationId,
            position: s.position,
            upper: s.upper
          })
        );
        if (!page.position || page.position === s.position)
          throw new Error('MEMORY_POSITION_INVALID');
        this.#record('memoryRead', 'success', undefined, performance.now() - sourceStarted);
      } catch (error) {
        const unavailable = error instanceof NodeRequestError && error.source === 'node';
        this.#record(
          'memoryRead',
          unavailable ? 'skip' : 'failure',
          unavailable ? 'MEMORY_SOURCE_UNAVAILABLE' : 'MEMORY_SOURCE_READ_FAILED',
          performance.now() - sourceStarted
        );
        throw error;
      }
      signal.throwIfAborted();
      // Only the first record can continue a split message from the preceding page.
      const part = parseMemoryPart(s.position);
      const messages = page.messages.map((msg, i) =>
        i === 0 && part && part.recordId === msg.id ? { ...msg, offset: part.offset } : msg
      );
      const users = messages.filter((m) => m.role === 'user');
      const project = s.projectId
        ? await this.memory.store.readProject(s.userId, s.projectId)
        : undefined;
      const projectItems =
        users.length && project ? await this.memory.store.index(s.userId, project.id) : [];
      const text = users.map((m) => m.text).join(' ');
      const projectCandidates = project
        ? await this.memory.store.bodies(s.userId, reviewCandidates(projectItems, text))
        : [];
      const items = users.length ? await this.memory.store.index(s.userId) : [];
      signal.throwIfAborted();
      const selected = reviewCandidates(items, text);
      // Reuse the authorized index. Historical cues are context, never editable
      // candidates by virtue of initialization or new message references.
      const initial = project?.revision === 0 && users.length > 0;
      const recent = initial
        ? items
            .filter((item) => item.sourceProject === project.id)
            .sort((a, b) => b.occurredAt - a.occurredAt)
            .slice(0, 24)
        : [];
      const bodies = await this.memory.store.bodies(s.userId, [
        ...new Set([...selected, ...recent])
      ]);
      const candidates = bodies.filter((item) => selected.some((c) => c.id === item.id));
      const historyIds: string[] = [];
      const history = initial
        ? recent.flatMap((item) => {
            const cue = bodies.find((c) => c.id === item.id);
            if (!cue) return [];
            historyIds.push(cue.id);
            const index = candidates.indexOf(cue);
            return [
              index < 0
                ? { content: cue.content, occurredAt: cue.occurredAt }
                : { personalCandidate: index + 1 }
            ];
          })
        : undefined;
      signal.throwIfAborted();
      if (!(await this.memory.store.claimSource(s))) {
        this.#record('memory', 'skip', 'MEMORY_CLAIM_MISSED', performance.now() - started);
        return false;
      }
      let result;
      if (users.length) {
        reason = 'MEMORY_EXTRACTION_FAILED';
        const stageStarted = Date.now();
        this.#gauge({ stageAt: stageStarted, inferring: 1 });
        try {
          result = await this.memory.dream.learn(
            s.userId,
            model,
            signal,
            before.summary,
            { candidates, messages, remaining: Math.max(0, cueLimit - items.length) },
            effort,
            project
              ? {
                  ...project,
                  ...(history ? { history } : {}),
                  candidates: projectCandidates,
                  remaining: Math.max(0, cueLimit - projectItems.length)
                }
              : undefined
          );
        } finally {
          if (!owner.aborted) this.#gauge({ inferring: 0, progressAt: Date.now() });
        }
      } else result = { summary: null, create: [], update: [], retire: [] };
      const commitStarted = performance.now();
      reason = 'MEMORY_COMMIT_FAILED';
      if (!owner.aborted) this.#gauge({ stageAt: Date.now() });
      try {
        await this.memory.store.commit(s.userId, before, result.summary, signal, async (db) => {
          if (project)
            await this.memory.store.writeProject(
              db,
              s.userId,
              project,
              result.project?.summary ?? (project.revision === 0 && result.project ? '' : null)
            );
          await this.memory.store.saveBatch(
            db,
            s,
            page.position,
            candidates,
            result,
            project && result.project
              ? {
                  id: project.id,
                  candidates: projectCandidates,
                  change: result.project,
                  historyIds
                }
              : undefined
          );
        });
        if (!owner.aborted) this.#gauge({ commitAt: Date.now() });
        this.#record('memoryCommit', 'success', undefined, performance.now() - commitStarted);
      } catch (error) {
        const skip = memorySkipReason(error, cancellation);
        this.#record(
          'memoryCommit',
          skip ? 'skip' : 'failure',
          skip ?? 'MEMORY_COMMIT_FAILED',
          performance.now() - commitStarted
        );
        throw error;
      } finally {
        if (!owner.aborted) this.#gauge({ stageAt: 0, progressAt: Date.now() });
      }
      this.#record('memory', 'success', undefined, performance.now() - started);
      return true;
    } catch (error) {
      const skip = memorySkipReason(error, cancellation);
      const unavailable = error instanceof NodeRequestError && error.source === 'node';
      this.#record(
        'memory',
        skip || unavailable ? 'skip' : 'failure',
        skip ?? (unavailable ? 'MEMORY_SOURCE_UNAVAILABLE' : reason),
        performance.now() - started
      );
      throw error;
    }
  }
}
