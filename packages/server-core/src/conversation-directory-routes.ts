import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  conversationPinMoveSchema,
  conversationMetadataUpdateInputSchema,
  personalAgentChangeSchema,
  conversationProjectSchema,
  conversationListInputSchema
} from '@myagentroam/protocol';
import { databaseError } from './domain-errors.js';
import { parseBodyWithPath, parsePublic, writableActor } from './conversation-http-support.js';
import { protectedAdmin, type SessionLookup, type CurrentUserSession } from './session.js';
import {
  conversationDirectoryScopes,
  type ConversationDirectoryService
} from './conversation-directory-service.js';

export type ConversationDirectory = Pick<
  ConversationDirectoryService,
  | 'list'
  | 'personalAgent'
  | 'setPersonalAgent'
  | 'listProjects'
  | 'createProject'
  | 'movePin'
  | 'updateProject'
  | 'deleteProject'
  | 'getLocation'
  | 'updateConversation'
  | 'readItem'
  | 'applyNodeChange'
  | 'prepareCreate'
  | 'cancelCreate'
  | 'removeConversation'
>;
const { id, name } = conversationProjectSchema.shape;
const projectInput = z.object({ name }).strict();
const editProject = projectInput
  .partial()
  .extend({ pinned: z.boolean().optional() })
  .refine((input) => input.name !== undefined || input.pinned !== undefined);
const paging = conversationListInputSchema.extend({
  limit: z
    .string()
    .regex(/^[1-9]\d{0,2}$/)
    .transform(Number)
    .pipe(z.number().max(100))
    .prefault('20')
});
const query = paging
  .extend({
    query: z.string().trim().min(1).max(256).optional(),
    scope: z.enum(conversationDirectoryScopes).optional(),
    projectId: id.optional()
  })
  .refine((q) =>
    q.scope === 'quick-open'
      ? q.query !== undefined
      : q.query === undefined || q.scope === undefined
  )
  .refine((q) => (q.scope === 'project') === (q.projectId !== undefined));
const identity = z.object({ nodeId: id, conversationId: id }).strict();

/** Personal directory endpoints intentionally have no Node transport dependency. */
export function registerConversationDirectoryRoutes({
  app,
  database,
  publicOrigin,
  directory
}: {
  app: FastifyInstance;
  database: SessionLookup;
  publicOrigin: string | undefined;
  directory: ConversationDirectory;
}) {
  function handle(action: (actor: CurrentUserSession, req: FastifyRequest) => Promise<unknown>) {
    return async (req: FastifyRequest, reply: FastifyReply) => {
      const actor =
        req.method === 'GET' || req.method === 'HEAD'
          ? protectedAdmin(database, req, reply)
          : writableActor(database, req, reply, publicOrigin);
      if (!actor) return;
      reply.header('cache-control', 'private, no-store');
      try {
        const result = await action(actor, req);
        return reply
          .code(req.method === 'DELETE' ? 204 : req.method === 'POST' ? 201 : 200)
          .send(result);
      } catch (error) {
        return databaseError(reply, error);
      }
    };
  }
  app.get(
    '/api/personal-agent',
    handle((actor) => directory.personalAgent(actor))
  );
  app.put(
    '/api/personal-agent',
    handle((actor, req) =>
      directory.setPersonalAgent(actor, parsePublic(personalAgentChangeSchema, req.body))
    )
  );
  const projects = '/api/conversation-projects';
  const project = projects + '/:projectId';
  const projectId = (req: FastifyRequest) =>
    parsePublic(z.object({ projectId: id }), req.params).projectId;
  app.get(
    projects,
    handle((actor, req) => directory.listProjects(actor, parsePublic(paging, req.query)))
  );
  app.post(
    projects,
    handle((actor, req) => directory.createProject(actor, parsePublic(projectInput, req.body)))
  );
  app.patch(
    project,
    handle((actor, req) =>
      directory.updateProject(actor, projectId(req), parsePublic(editProject, req.body))
    )
  );
  app.delete(
    project,
    handle((actor, req) => {
      parsePublic(z.object({}).strict(), req.body ?? {});
      return directory.deleteProject(actor, projectId(req));
    })
  );
  app.patch(
    '/api/conversation-pins',
    handle((actor, req) =>
      directory.movePin(actor, parsePublic(conversationPinMoveSchema, req.body))
    )
  );
  app.get(
    '/api/conversations',
    handle((actor, req) => directory.list(actor, parsePublic(query, req.query)))
  );
  app.get(
    '/api/conversations/:nodeId/:conversationId',
    handle(async (actor, req) => {
      const { nodeId, conversationId } = parsePublic(identity, req.params);
      return directory.getLocation(actor, nodeId, conversationId);
    })
  );
  app.patch(
    '/api/nodes/:nodeId/conversations/:conversationId',
    handle((actor, req) => {
      const { nodeId, conversationId } = parsePublic(identity, req.params);
      const { conversationId: _, ...input } = parseBodyWithPath(
        conversationMetadataUpdateInputSchema,
        req.body,
        { conversationId }
      );
      return directory.updateConversation(actor, nodeId, conversationId, input);
    })
  );
}
