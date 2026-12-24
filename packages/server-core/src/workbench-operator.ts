import { createHmac, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  operatorReplySchema,
  operatorRequestSchema,
  operatorTargetSchema,
  operatorLimit,
  type OperatorBinding,
  type OperatorTarget
} from '@myagentroam/protocol';
import { writableActor } from './conversation-http-support.js';
import type { SessionLookup } from './session.js';
import type { WorkbenchRelayService } from './workbench-relay-service.js';
import { sendError } from './http-errors.js';

type Grant = OperatorBinding & {
  routeId: string;
  connectionId: string;
  sessionHash: string;
  pending?: { requestId: string; timer: ReturnType<typeof setTimeout> };
};
/** A verified target owns one live page. Saved user decisions stay in the browser. */
export function registerWorkbenchOperator(
  app: FastifyInstance,
  d: {
    database: SessionLookup;
    publicOrigin: string | undefined;
    pages: Pick<
      WorkbenchRelayService,
      'sendDirectConnection' | 'onPageClosed' | 'ownsActiveConnection'
    >;
    authorize: (
      actor: NonNullable<ReturnType<typeof writableActor>>,
      target: OperatorTarget
    ) => Promise<boolean>;
    routeKey: Uint8Array;
    send: (node: string, type: string, data: unknown) => boolean;
  }
) {
  // Node addresses a stable route. Only this table resolves it to a live browser binding.
  const routes = new Map<string, Grant>();
  function byBinding(id: string) {
    return [...routes.values()].find((g) => g.bindingId === id);
  }
  // Disconnect and removal also invalidate authorizations still awaiting a Node response.
  const checking = new Set<Grant>();
  const path = '/api/workbench/operator';
  function cancel(g: Grant) {
    if (!g.pending) return;
    const { requestId, timer } = g.pending;
    clearTimeout(timer);
    delete g.pending;
    void d.pages.sendDirectConnection(g.connectionId, {
      type: 'operator.cancel',
      bindingId: g.bindingId,
      requestId
    });
  }
  function revoke(
    g: Grant,
    reason: 'disconnected' | 'revoked' | 'replaced' | 'removed' | 'handoff'
  ) {
    routes.delete(g.routeId);
    cancel(g);
    // The old tab must stand down, but a Run on this same route can resume.
    const frame = { bindingId: g.bindingId, reason: reason === 'handoff' ? 'replaced' : reason };
    d.send(g.target.nodeId, 'operator.stop', {
      bindingId: g.routeId,
      reason: reason === 'handoff' ? 'disconnected' : reason
    });
    void d.pages.sendDirectConnection(g.connectionId, { type: 'operator.stop', ...frame });
  }
  function close(
    test: (g: Grant) => boolean,
    reason: Parameters<typeof revoke>[1] = 'disconnected'
  ) {
    for (const g of checking) if (test(g)) checking.delete(g);
    for (const g of routes.values()) if (test(g)) revoke(g, reason);
  }
  const off = d.pages.onPageClosed((id) => close((g) => g.connectionId === id));
  app.addHook('onClose', async () => {
    off();
    close(() => true);
  });
  function valid(g: Grant) {
    return d.pages.ownsActiveConnection(g, g.connectionId);
  }
  app.post(path, async (req, reply) => {
    const actor = writableActor(d.database, req, reply, d.publicOrigin);
    if (!actor) return;
    const body = z
      .strictObject({
        target: operatorTargetSchema,
        terminalId: z.string().uuid().optional(),
        decisionId: z.string().uuid().optional(),
        connectionId: z.string().min(1).max(256)
      })
      .safeParse(req.body);
    if (!body.success) return sendError(reply, 400, 'INVALID_REQUEST');
    const { target, connectionId } = body.data;
    const { terminalId, decisionId } = body.data;
    // UUIDv8 keeps the existing wire format. This is a routing key, not a browser credential.
    const digest = createHmac('sha256', d.routeKey)
      .update(
        JSON.stringify([
          'workbench-operator',
          actor.sessionHash,
          actor.userId,
          terminalId ?? randomUUID(),
          target,
          decisionId
        ])
      )
      .digest('hex');
    const routeId = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
    const candidate = {
      routeId,
      bindingId: randomUUID(),
      target,
      userId: actor.userId,
      connectionId,
      sessionHash: actor.sessionHash
    };
    if (!valid(candidate)) return sendError(reply, 403, 'RESOURCE_ACCESS_DENIED');
    for (const prior of checking)
      if (
        (prior.routeId === routeId || prior.connectionId === connectionId) &&
        JSON.stringify(prior.target) === JSON.stringify(target)
      )
        checking.delete(prior);
    checking.add(candidate);
    try {
      if (!(await d.authorize(actor, target)) || !checking.has(candidate) || !valid(candidate))
        return sendError(reply, 403, 'RESOURCE_ACCESS_DENIED');
    } finally {
      checking.delete(candidate);
    }
    for (const g of routes.values())
      if (JSON.stringify(g.target) === JSON.stringify(target)) {
        if (g.routeId === routeId) revoke(g, 'handoff');
        else if (g.connectionId === connectionId) revoke(g, 'replaced');
        else return sendError(reply, 409, 'CONFLICT');
      }
    if (
      !d.send(target.nodeId, 'operator.bind', { bindingId: routeId, userId: actor.userId, target })
    )
      return sendError(reply, 409, 'NODE_OFFLINE');
    routes.set(routeId, candidate);
    return { bindingId: candidate.bindingId };
  });
  app.delete(path + '/:id', async (req, reply) => {
    const actor = writableActor(d.database, req, reply, d.publicOrigin);
    if (!actor) return;
    const g = byBinding((req.params as { id: string }).id);
    if (g?.sessionHash === actor.sessionHash) revoke(g, 'revoked');
    return reply.code(204).send();
  });
  app.post(path + '/reply', { bodyLimit: operatorLimit + 4096 }, async (req, reply) => {
    const actor = writableActor(d.database, req, reply, d.publicOrigin);
    if (!actor) return;
    const result = operatorReplySchema.safeParse(req.body);
    if (!result.success) return sendError(reply, 400, 'INVALID_REQUEST');
    const frame = result.data,
      g = byBinding(frame.bindingId);
    if (
      !g ||
      g.sessionHash !== actor.sessionHash ||
      g.pending?.requestId !== frame.requestId ||
      !valid(g)
    )
      return sendError(reply, 403, 'RESOURCE_ACCESS_DENIED');
    clearTimeout(g.pending.timer);
    delete g.pending;
    d.send(g.target.nodeId, 'operator.result', { ...frame, bindingId: g.routeId });
    return reply.code(204).send();
  });
  function receive(nodeId: string, type: string, value: unknown) {
    if (type === 'operator.cancel') {
      const data = operatorReplySchema.safeParse(value);
      if (data.success) {
        const g = routes.get(data.data.bindingId);
        if (g?.target.nodeId === nodeId && g.pending?.requestId === data.data.requestId) cancel(g);
      }
      return;
    }
    const parsed = operatorRequestSchema.safeParse(value);
    if (!parsed.success) return;
    const { bindingId, requestId, target, userId } = parsed.data,
      g = routes.get(bindingId);
    const fail = (code: string, message: string) =>
      d.send(nodeId, 'operator.result', {
        bindingId,
        requestId,
        error: { code, message }
      });
    if (
      !g ||
      g.target.nodeId !== nodeId ||
      userId !== g.userId ||
      JSON.stringify(g.target) !== JSON.stringify(target)
    ) {
      fail(
        'OPERATOR_UNAVAILABLE',
        'No matching binding. Check saved access and bind this session in Developer mode, then send a new message.'
      );
      return;
    }
    if (!valid(g)) {
      fail(
        'OPERATOR_UNAVAILABLE',
        'The workbench disconnected. Wait for reconnection and check the page with describe.'
      );
      revoke(g, 'disconnected');
      return;
    }
    // The page, not the session, owns the one command currently in flight.
    if (
      [...routes.values()].some((other) => other.connectionId === g.connectionId && other.pending)
    ) {
      fail(
        'OPERATOR_BUSY',
        'Another command is pending. Wait for its result and inspect the page before continuing.'
      );
      return;
    }
    g.pending = {
      requestId,
      timer: setTimeout(() => {
        cancel(g);
        fail(
          'OPERATOR_OUTCOME_UNKNOWN',
          'No response from the tab. Inspect the page before acting; do not replay the command.'
        );
      }, 40000)
    };
    void d.pages
      .sendDirectConnection(g.connectionId, {
        type: 'operator.call',
        ...parsed.data,
        bindingId: g.bindingId
      })
      .then((status) => {
        if (status !== 'delivered' && g.pending?.requestId === requestId) {
          cancel(g);
          fail(
            'OPERATOR_UNAVAILABLE',
            'The workbench connection closed. Wait for reconnection and check the page with describe.'
          );
        }
      });
  }
  return {
    receive,
    disconnect: (nodeId: string) => close((g) => g.target.nodeId === nodeId),
    logout: (hash: string) => close((g) => g.sessionHash === hash, 'revoked'),
    removed: (target: OperatorTarget) =>
      close((g) => JSON.stringify(g.target) === JSON.stringify(target), 'removed'),
    owns: (id: string, connection: string) => byBinding(id)?.connectionId === connection
  };
}
