import type { FastifyInstance } from 'fastify';
import {
  conversationPreviewSchema,
  conversationPreviewIdentitySchema
} from '@myagentroam/protocol';
import type { ConversationNodeControl } from './conversation-contracts.js';
import { requestConversationNode, parseBodyWithPath } from './conversation-http-support.js';
import type { SessionLookup, CurrentUserSession } from './session.js';
import { registerHtmlPreviewSite } from './html-preview-site.js';
type Target = { nodeId: string; conversationId: string };
export function registerConversationPreview(
  input: {
    app: FastifyInstance;
    database: SessionLookup;
    nodeControl: ConversationNodeControl;
    publicOrigin: string | undefined;
    htmlPreviewOrigin: { read(): Promise<string> };
  },
  authorize: (actor: CurrentUserSession, target: Target) => Promise<string>
) {
  registerHtmlPreviewSite(input, {
    collection: 'conversations',
    id: 'conversationId',
    parse: (body, conversationId) =>
      parseBodyWithPath(conversationPreviewSchema, body, { conversationId }),
    identity: (data) => conversationPreviewIdentitySchema.parse(data),
    authorize: async (actor, nodeId, conversationId) => ({
      __sourceTemplateId: await authorize(actor, { nodeId, conversationId })
    }),
    send: (actor, nodeId, operation, data) =>
      requestConversationNode(
        input.nodeControl,
        actor,
        nodeId,
        `conversation.runtime.html.${operation}`,
        data
      )
  });
}
