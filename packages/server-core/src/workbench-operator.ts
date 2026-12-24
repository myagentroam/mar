import { randomUUID } from 'node:crypto';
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
  connectionId: string;
  sessionHash: string;
  pending?: { requestId: string; timer: ReturnType<typeof setTimeout> };
};
/** Bind only at the user's explicit page action. No grant survives a transport break. */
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
    send: (node: string, type: string, data: unknown) => boolean;
    release: (bindingId: string) => void;
  }
) {
  const grants = new Map<string, Grant>();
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
  function revoke(g: Grant) {
    grants.delete(g.bindingId);
    cancel(g);
    d.release(g.bindingId);
    const frame = { bindingId: g.bindingId };
    d.send(g.target.nodeId, 'operator.stop', frame);
    void d.pages.sendDirectConnection(g.connectionId, { type: 'operator.stop', ...frame });
  }
  function close(test: (g: Grant) => boolean) {
    for (const g of grants.values()) if (test(g)) revoke(g);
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
      .strictObject({ target: operatorTargetSchema, connectionId: z.string().min(1).max(256) })
      .safeParse(req.body);
    if (!body.success) return sendError(reply, 400, 'INVALID_REQUEST');
    const { target, connectionId } = body.data;
    if (
      !d.pages.ownsActiveConnection(actor, connectionId) ||
      !(await d.authorize(actor, target)) ||
      !d.pages.ownsActiveConnection(actor, connectionId)
    )
      return sendError(reply, 403, 'RESOURCE_ACCESS_DENIED');
    for (const g of grants.values())
      if (g.connectionId === connectionId || JSON.stringify(g.target) === JSON.stringify(target))
        return sendError(reply, 409, 'CONFLICT');
    const binding = { bindingId: randomUUID(), target, userId: actor.userId };
    if (!d.send(target.nodeId, 'operator.bind', binding))
      return sendError(reply, 409, 'NODE_OFFLINE');
    grants.set(binding.bindingId, { ...binding, connectionId, sessionHash: actor.sessionHash });
    return { bindingId: binding.bindingId };
  });
  app.delete(path + '/:id', async (req, reply) => {
    const actor = writableActor(d.database, req, reply, d.publicOrigin);
    if (!actor) return;
    const g = grants.get((req.params as { id: string }).id);
    if (g?.sessionHash === actor.sessionHash) revoke(g);
    return reply.code(204).send();
  });
  app.post(path + '/reply', { bodyLimit: operatorLimit + 4096 }, async (req, reply) => {
    const actor = writableActor(d.database, req, reply, d.publicOrigin);
    if (!actor) return;
    const result = operatorReplySchema.safeParse(req.body);
    if (!result.success) return sendError(reply, 400, 'INVALID_REQUEST');
    const frame = result.data,
      g = grants.get(frame.bindingId);
    if (
      !g ||
      g.sessionHash !== actor.sessionHash ||
      g.pending?.requestId !== frame.requestId ||
      !valid(g)
    )
      return sendError(reply, 403, 'RESOURCE_ACCESS_DENIED');
    clearTimeout(g.pending.timer);
    delete g.pending;
    d.send(g.target.nodeId, 'operator.result', frame);
    return reply.code(204).send();
  });
  function receive(nodeId: string, type: string, value: unknown) {
    if (type === 'operator.cancel') {
      const data = operatorReplySchema.safeParse(value);
      if (data.success) {
        const g = grants.get(data.data.bindingId);
        if (g?.target.nodeId === nodeId && g.pending?.requestId === data.data.requestId) cancel(g);
      }
      return;
    }
    const parsed = operatorRequestSchema.safeParse(value);
    if (!parsed.success) return;
    const { bindingId, requestId, target, userId } = parsed.data,
      g = grants.get(bindingId);
    const fail = (code: string) =>
      d.send(nodeId, 'operator.result', {
        bindingId,
        requestId,
        error: { code, message: 'Workbench request refused or outcome unknown.' }
      });
    if (
      !g ||
      g.target.nodeId !== nodeId ||
      userId !== g.userId ||
      JSON.stringify(g.target) !== JSON.stringify(target) ||
      !valid(g) ||
      g.pending
    ) {
      fail('OPERATOR_UNAVAILABLE');
      return;
    }
    g.pending = {
      requestId,
      timer: setTimeout(() => {
        cancel(g);
        fail('OPERATOR_OUTCOME_UNKNOWN');
      }, 40000)
    };
    void d.pages
      .sendDirectConnection(g.connectionId, { type: 'operator.call', ...parsed.data })
      .then((status) => {
        if (status !== 'delivered' && g.pending?.requestId === requestId) {
          cancel(g);
          fail('OPERATOR_UNAVAILABLE');
        }
      });
  }
  return {
    receive,
    disconnect: (nodeId: string) => close((g) => g.target.nodeId === nodeId),
    logout: (hash: string) => close((g) => g.sessionHash === hash),
    owns: (id: string, connection: string) => grants.get(id)?.connectionId === connection
  };
}
