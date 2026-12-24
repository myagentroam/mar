import type { FastifyInstance } from 'fastify';
import type { ConversationNodeControl } from './conversation-contracts.js';
import { requestConversationNode } from './conversation-http-support.js';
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
  authorize: (actor: CurrentUserSession, target: Target, templateId?: string) => Promise<string>
) {
  registerHtmlPreviewSite(input, {
    collection: 'conversations',
    id: 'conversationId',
    target: (conversationId) => ({ conversationId }),
    authorize: (actor, nodeId, conversationId, templateId) =>
      authorize(actor, { nodeId, conversationId }, templateId),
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
