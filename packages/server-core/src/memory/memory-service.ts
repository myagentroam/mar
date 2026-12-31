import { MemoryError, memorySkipReason } from './memory-error.js';
import {
  conversationProjectSchema,
  memoryConfigurationSchema as config,
  resolveMarAgentDefaultReasoningEffort
} from '@myagentroam/protocol';
export { removeMemorySource } from './memory-store.js';
export { MemoryRuntime } from './memory-runtime.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import {
  protectedAdmin,
  protectedManagementAdmin,
  validCsrf,
  type SessionLookup
} from '../session.js';
import { isAllowedOrigin } from '../auth.js';
import { sendError } from '../http-errors.js';
import { withMysqlTransaction } from '../mysql-reference-store.js';
import { MemoryStore } from './memory-store.js';
import { rankCues } from './memory-cues.js';
import { MemoryDreaming, memoryTaskTimeoutMs } from './memory-dreaming.js';
import { MemoryModel, type MemoryModelAccess } from './memory-model.js';
import type { SystemStatusSink } from '../system-status/system-status-sink.js';

const setting = 'conversation_memory';
const change = z
  .object({
    request: z.string().trim().min(1).max(4000),
    revision: z.number().refine(Number.isInteger).nonnegative()
  })
  .strict();
type MemoryRouteOptions = {
  app: FastifyInstance;
  database: SessionLookup & { raw: Pool };
  publicOrigin?: string | undefined;
  key: Buffer;
  models: MemoryModelAccess;
  canManage: (userId: number, id: string) => Promise<void>;
  status?: SystemStatusSink;
};

/** One cancellation boundary for all work admitted under the current configuration. */
export class MemoryService {
  readonly store: MemoryStore;
  readonly dream: MemoryDreaming;
  private readonly personal = new Map<number, AbortController>();
  private controller = new AbortController();
  private retries = 0;
  constructor(
    private readonly pool: Pool,
    key: Buffer,
    models: MemoryModelAccess,
    private readonly status?: SystemStatusSink
  ) {
    this.store = new MemoryStore(pool, key);
    this.dream = new MemoryDreaming(
      new MemoryModel(models),
      () => {
        this.retries++;
        this.status?.gauge('memory', { retries: this.retries });
      },
      (stage, outcome, ms) =>
        this.status?.record(
          stage === 'extract' ? 'memoryExtract' : 'memorySummary',
          outcome,
          outcome === 'skip'
            ? 'MEMORY_CANCELLED'
            : outcome === 'failure'
              ? stage === 'extract'
                ? 'MEMORY_EXTRACTION_FAILED'
                : 'MEMORY_SUMMARY_FAILED'
              : undefined,
          ms
        ),
      async (user, terms, signal, excluded, projectId) => {
        const index = await this.store.index(user, projectId);
        signal.throwIfAborted();
        // Pending changes are not visible in the store until commit. Exclude stale
        // rows before ranking, then decrypt only the most relevant candidates.
        const ranked = rankCues(
          index.filter((cue) => !excluded.has(cue.id)),
          terms
        );
        return this.store.bodies(user, ranked.slice(0, 10));
      }
    );
  }
  get signal() {
    return this.controller.signal;
  }
  stop() {
    this.controller.abort();
    this.personal.clear();
  }
  userSignal(user: number) {
    let controller = this.personal.get(user);
    if (!controller) {
      controller = new AbortController();
      this.personal.set(user, controller);
    }
    return AbortSignal.any([this.signal, controller.signal]);
  }
  async setPersonal(user: number, enabled: boolean) {
    await this.store.setPersonal(user, enabled);
    if (!enabled) {
      this.personal.get(user)?.abort();
      this.personal.delete(user);
    }
  }
  async snapshot(user: number, projectId?: string) {
    const signal = this.userSignal(user);
    const [data, cfg] = await Promise.all([this.store.read(user), this.configuration()]);
    const scope = projectId ? await this.store.readProject(user, projectId) : data;
    signal.throwIfAborted();
    return {
      personalEnabled: data.personalEnabled,
      revision: scope.revision,
      systemEnabled: cfg.enabled,
      summary: cfg.enabled && data.personalEnabled ? scope.summary : ''
    };
  }
  async configuration() {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT setting_value FROM system_settings WHERE setting_key=?',
      [setting]
    );
    const raw = rows[0]?.setting_value;
    return raw === undefined
      ? { enabled: false, modelId: null, reasoningEffort: null }
      : config.parse(typeof raw === 'string' ? JSON.parse(raw) : raw);
  }
  async configure(value: z.infer<typeof config>) {
    await withMysqlTransaction(this.pool, async (db) => {
      await db.execute(
        'INSERT INTO system_settings (setting_key,setting_value,updated_at) VALUES (?,?,?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value),updated_at=VALUES(updated_at)',
        [setting, JSON.stringify(value), Date.now()]
      );
      if (!value.enabled) await db.query('DELETE FROM conversation_memory_sources');
    });
    this.stop();
    this.controller = new AbortController();
    this.status?.gauge('memory', {
      enabled: Number(value.enabled),
      configured: Number(!!value.modelId),
      tickAt: Date.now(),
      retries: this.retries
    });
  }
  async revise(user: number, revision: number, request: string, projectId?: string) {
    const started = performance.now();
    const owner = this.userSignal(user);
    const signal = AbortSignal.any([owner, AbortSignal.timeout(memoryTaskTimeoutMs)]);
    try {
      const cfg = await this.configuration();
      if (!cfg.enabled || !cfg.modelId) throw new MemoryError('MEMORY_DISABLED');
      const before = await this.store.read(user);
      if (!before.personalEnabled) throw new MemoryError('MEMORY_DISABLED');
      const project = projectId ? await this.store.readProject(user, projectId) : undefined;
      if ((project ?? before).revision !== revision) throw new MemoryError('MEMORY_CONFLICT');
      const next = await this.dream.revise(
        user,
        cfg.modelId,
        signal,
        (project ?? before).summary,
        request,
        cfg.reasoningEffort,
        project
      );
      const result = project
        ? await this.store.commitProject(user, project, next, signal)
        : await this.store.commit(user, before, next, signal);
      this.status?.record('memoryManual', 'success', undefined, performance.now() - started);
      return {
        personalEnabled: result.personalEnabled,
        revision: result.revision,
        summary: result.summary
      };
    } catch (error) {
      const skip = memorySkipReason(error, owner);
      this.status?.record(
        'memoryManual',
        skip ? 'skip' : 'failure',
        skip ?? 'MEMORY_MANUAL_FAILED',
        performance.now() - started
      );
      throw error;
    }
  }
}

export function registerMemoryRoutes(input: MemoryRouteOptions) {
  const { app, database } = input;
  const memory = new MemoryService(database.raw, input.key, input.models, input.status);
  app.addHook('onClose', async () => memory.stop());
  function actor(request: FastifyRequest, reply: FastifyReply, admin = false) {
    reply.header('Cache-Control', 'private, no-store');
    const user = (admin ? protectedManagementAdmin : protectedAdmin)(database, request, reply);
    if (!user) return;
    if (request.method !== 'GET') {
      if (!isAllowedOrigin(request, input.publicOrigin)) {
        sendError(reply, 403, 'ORIGIN_NOT_ALLOWED');
        return;
      }
      if (!validCsrf(request, user)) {
        sendError(reply, 403, 'CSRF_INVALID');
        return;
      }
    }
    return user;
  }
  function failure(reply: FastifyReply, error: unknown) {
    const code = error instanceof MemoryError ? error.code : '';
    if (code === 'CONVERSATION_PROJECT_NOT_FOUND')
      return sendError(reply, 404, code, { message: 'Project not found.' });
    if (code === 'MEMORY_CONFLICT')
      return sendError(reply, 409, code, {
        message: 'The memory summary changed. Reload before submitting.'
      });
    if (code === 'MEMORY_DISABLED')
      return sendError(reply, 409, code, { message: 'The memory service is disabled.' });
    if (code === 'MEMORY_MODEL_FORBIDDEN')
      return sendError(reply, 403, code, { message: 'You cannot use the memory model.' });
    return sendError(reply, 503, 'MEMORY_UNAVAILABLE', {
      message: 'Memory is unavailable. Check the configured model and try again.'
    });
  }
  const path = '/api/admin/mar-agent/memory';
  app.get(path, async (req, res) => {
    if (!actor(req, res, true)) return;
    try {
      return { configuration: await memory.configuration() };
    } catch (e) {
      return failure(res, e);
    }
  });
  app.put(path, async (req, res) => {
    const user = actor(req, res, true);
    if (!user) return;
    const parsed = config.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'MEMORY_INVALID');
    try {
      if (parsed.data.enabled && parsed.data.modelId) {
        await input.canManage(user.userId, parsed.data.modelId);
        const model = await input.models.readModel(parsed.data.modelId);
        if (
          !model.enabled ||
          !parsed.data.reasoningEffort ||
          !(
            model.reasoningEfforts.length
              ? model.reasoningEfforts
              : [
                  resolveMarAgentDefaultReasoningEffort(
                    model.defaultReasoningEffort,
                    model.reasoningEfforts
                  )
                ]
          ).includes(parsed.data.reasoningEffort)
        )
          throw new Error('MEMORY_UNAVAILABLE');
      }
      await memory.configure(parsed.data);
      return { configuration: parsed.data };
    } catch (e) {
      return failure(res, e);
    }
  });
  app.get('/api/memory', async (req, res) => {
    const user = actor(req, res);
    if (!user) return;
    try {
      return await memory.snapshot(user.userId);
    } catch (e) {
      return failure(res, e);
    }
  });
  app.put('/api/memory', async (req, res) => {
    const user = actor(req, res);
    if (!user) return;
    const parsed = z.object({ enabled: z.boolean() }).strict().safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'MEMORY_INVALID');
    try {
      await memory.setPersonal(user.userId, parsed.data.enabled);
      return await memory.snapshot(user.userId);
    } catch (e) {
      return failure(res, e);
    }
  });
  app.post('/api/memory', { bodyLimit: 32768 }, async (req, res) => {
    const user = actor(req, res);
    if (!user) return;
    const parsed = change.safeParse(req.body);
    if (!parsed.success) return sendError(res, 400, 'MEMORY_INVALID');
    try {
      return {
        ...(await memory.revise(user.userId, parsed.data.revision, parsed.data.request)),
        systemEnabled: true
      };
    } catch (e) {
      return failure(res, e);
    }
  });
  app.route({
    method: ['GET', 'POST'],
    url: '/api/conversation-projects/:projectId/memory',
    bodyLimit: 32768,
    async handler(req, res) {
      const user = actor(req, res);
      if (!user) return;
      const params = z
        .object({ projectId: conversationProjectSchema.shape.id })
        .safeParse(req.params);
      if (!params.success) return sendError(res, 400, 'MEMORY_INVALID');
      const { projectId } = params.data;
      try {
        if (req.method === 'GET' || req.method === 'HEAD')
          return await memory.snapshot(user.userId, projectId);
        const parsed = change.safeParse(req.body);
        if (!parsed.success) return sendError(res, 400, 'MEMORY_INVALID');
        return {
          ...(await memory.revise(
            user.userId,
            parsed.data.revision,
            parsed.data.request,
            projectId
          )),
          systemEnabled: true
        };
      } catch (e) {
        return failure(res, e);
      }
    }
  });
  return memory;
}
