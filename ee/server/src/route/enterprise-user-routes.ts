import type { FastifyInstance } from 'fastify';
import { isAllowedOrigin } from '@myagentroam/server-core/auth';
import { ManagementQueryError } from '@myagentroam/server-core/management-pagination';
import type { SessionLookup } from '@myagentroam/server-core/session';
import type { EnterpriseUserService } from '../rbac/enterprise-user-service.js';
import {
  databaseError,
  normalizedOptionalText,
  positiveId,
  protectedAdmin,
  sendError,
  validCsrf
} from '../util/http-request.js';

type EnterpriseRole = 'ADMIN' | 'ORG_ADMIN' | 'MEMBER';

export function registerEnterpriseUserRoutes(input: {
  readonly onModelAccessChanged?: () => void;
  readonly app: FastifyInstance;
  readonly database: SessionLookup;
  readonly users: EnterpriseUserService;
  readonly publicOrigin: string | undefined;
  readonly suspended: (
    userId: number,
    sessions: readonly string[],
    nodes: readonly string[]
  ) => void;
  readonly nodeControl: { revalidateUserAuthorizations(userId: number): Promise<void> };
}): void {
  const { app, database, users, publicOrigin, nodeControl } = input;
  const projectStatus = createStatusRefresh(app, nodeControl);
  app.get<{ Querystring: Record<string, unknown> }>(
    '/api/enterprise/users',
    async (request, reply) => {
      const actor = protectedAdmin(database, request, reply);
      if (actor === undefined) return;
      try {
        return reply.send(await users.list(actor.userId, request.query));
      } catch (error) {
        if (error instanceof ManagementQueryError) return sendError(reply, 400, error.code);
        return databaseError(reply, error);
      }
    }
  );
  app.post<{
    Body: {
      username?: unknown;
      email?: unknown;
      nickname?: unknown;
      role?: unknown;
      organizationId?: unknown;
    };
  }>('/api/enterprise/users', async (request, reply) => {
    const actor = writableActor(database, request, reply, publicOrigin);
    if (actor === undefined) return;
    const values = userInput(request.body);
    if (values === undefined) return sendError(reply, 400, 'USER_INPUT_INVALID');
    try {
      return reply.code(201).send(await users.create(actor.userId, values));
    } catch (error) {
      return databaseError(reply, error);
    }
  });
  app.patch<{ Params: { userId: string }; Body: { enabled?: unknown } }>(
    '/api/enterprise/users/:userId/status',
    async (request, reply) => {
      const actor = writableActor(database, request, reply, publicOrigin);
      if (!actor) return;
      const userId = positiveId(request.params.userId);
      const enabled = request.body?.enabled;
      if (userId === undefined || typeof enabled !== 'boolean')
        return sendError(reply, 400, 'USER_INPUT_INVALID');
      let change;
      try {
        change = await users.setEnabled(actor.userId, userId, enabled);
      } catch (error) {
        return databaseError(reply, error);
      }
      if (change)
        projectStatus(
          userId,
          enabled ? undefined : () => input.suspended(userId, change.sessions, change.nodes)
        );
      return reply.code(204).send();
    }
  );
  app.patch<{
    Params: { userId: string };
    Body: { role?: unknown; organizationId?: unknown };
  }>('/api/enterprise/users/:userId/membership', async (request, reply) => {
    const actor = writableActor(database, request, reply, publicOrigin);
    if (actor === undefined) return;
    const userId = positiveId(request.params.userId);
    const role = enterpriseRole(request.body?.role);
    const organizationId = request.body?.organizationId;
    if (userId === undefined || role === undefined || !positiveNumber(organizationId))
      return sendError(reply, 400, 'USER_MEMBERSHIP_INVALID');
    try {
      const { user, membershipChanged } = await users.assign(
        actor.userId,
        userId,
        role,
        organizationId
      );
      if (membershipChanged) {
        input.onModelAccessChanged?.();
        await nodeControl.revalidateUserAuthorizations(userId);
      }
      return reply.send({ user });
    } catch (error) {
      return databaseError(reply, error);
    }
  });
  app.patch<{
    Params: { userId: string };
    Body: { email?: unknown; nickname?: unknown; role?: unknown; organizationId?: unknown };
  }>('/api/enterprise/users/:userId', async (request, reply) => {
    const actor = writableActor(database, request, reply, publicOrigin);
    if (actor === undefined) return;
    const userId = positiveId(request.params.userId);
    const values = editableUserInput(request.body);
    if (userId === undefined || values === undefined)
      return sendError(reply, 400, 'USER_INPUT_INVALID');
    try {
      const { user, membershipChanged } = await users.update(actor.userId, userId, values);
      if (membershipChanged) {
        input.onModelAccessChanged?.();
        await nodeControl.revalidateUserAuthorizations(userId);
      }
      return reply.send({ user });
    } catch (error) {
      return databaseError(reply, error);
    }
  });
}

// A failed local projection must not replay a committed account write. New transitions
// supersede pending cleanup so an old suspension cannot close restored sessions.
function createStatusRefresh(
  app: FastifyInstance,
  nodeControl: { revalidateUserAuthorizations(userId: number): Promise<void> }
) {
  const pending = new Map<number, { timer?: NodeJS.Timeout }>();
  app.addHook('onClose', async () => {
    for (const work of pending.values()) clearTimeout(work.timer);
    pending.clear();
  });
  return (userId: number, suspend?: () => void) => {
    clearTimeout(pending.get(userId)?.timer);
    const work: { timer?: NodeJS.Timeout } = {};
    pending.set(userId, work);
    let refresh = true;
    let delay = 1000;
    async function run() {
      if (suspend) {
        try {
          await suspend();
          suspend = undefined;
        } catch {
          app.log.warn({ userId }, 'Retrying suspended user cleanup');
        }
      }
      if (refresh) {
        try {
          await nodeControl.revalidateUserAuthorizations(userId);
          refresh = false;
        } catch {
          app.log.warn({ userId }, 'Retrying user authorization refresh');
        }
      }
      if (pending.get(userId) !== work) return;
      if (!suspend && !refresh) {
        pending.delete(userId);
        return;
      }
      work.timer = setTimeout(run, delay).unref();
      delay = Math.min(delay * 2, 30000);
    }
    void run();
  };
}

function editableUserInput(body: {
  email?: unknown;
  nickname?: unknown;
  role?: unknown;
  organizationId?: unknown;
}) {
  const email = normalizedOptionalText(body?.email, 254);
  const nickname = normalizedOptionalText(body?.nickname, 80);
  const role = enterpriseRole(body?.role);
  if (
    (body.email !== undefined && email === undefined) ||
    (body.nickname !== undefined && nickname === undefined) ||
    (typeof email === 'string' && !email.includes('@')) ||
    role === undefined ||
    !positiveNumber(body?.organizationId)
  )
    return undefined;
  return {
    email: email ?? null,
    nickname: nickname ?? null,
    role,
    organizationId: body.organizationId
  };
}

function userInput(body: {
  username?: unknown;
  email?: unknown;
  nickname?: unknown;
  role?: unknown;
  organizationId?: unknown;
}) {
  const username = normalizedOptionalText(body?.username, 80);
  const email = normalizedOptionalText(body?.email, 254);
  const nickname = normalizedOptionalText(body?.nickname, 80);
  const role = enterpriseRole(body?.role);
  if (
    typeof username !== 'string' ||
    (body.email !== undefined && email === undefined) ||
    (body.nickname !== undefined && nickname === undefined) ||
    (typeof email === 'string' && !email.includes('@')) ||
    role === undefined ||
    !positiveNumber(body?.organizationId)
  ) {
    return undefined;
  }
  return {
    username,
    email: email ?? null,
    nickname: nickname ?? null,
    role,
    organizationId: body.organizationId
  };
}

function writableActor(
  database: SessionLookup,
  request: Parameters<typeof protectedAdmin>[1],
  reply: Parameters<typeof protectedAdmin>[2],
  publicOrigin: string | undefined
) {
  if (!isAllowedOrigin(request, publicOrigin)) {
    void sendError(reply, 403, 'ORIGIN_NOT_ALLOWED');
    return undefined;
  }
  const actor = protectedAdmin(database, request, reply);
  if (actor === undefined) return undefined;
  if (!validCsrf(request, actor)) {
    void sendError(reply, 403, 'CSRF_INVALID');
    return undefined;
  }
  return actor;
}

function enterpriseRole(value: unknown): EnterpriseRole | undefined {
  return value === 'ADMIN' || value === 'ORG_ADMIN' || value === 'MEMBER' ? value : undefined;
}

function positiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
