import {
  conversationActivityMessageSchema,
  conversationActivityProjectionSchema
} from '@myagentroam/protocol';
import type { ConversationTemplateService } from './conversation-template-service.js';

export class ConversationActivityService {
  constructor(
    private readonly templates: Pick<ConversationTemplateService, 'assertCanUse'>,
    private readonly push: (userId: number, message: object) => void
  ) {}

  async consume(nodeId: string, value: unknown): Promise<boolean> {
    const parsed = conversationActivityProjectionSchema.safeParse(value);
    if (!parsed.success) return false;
    const projection = parsed.data;
    try {
      const template = await this.templates.assertCanUse(projection.userId, projection.templateId);
      if (template.nodeId !== nodeId) return false;
    } catch {
      return false;
    }
    this.push(
      projection.userId,
      conversationActivityMessageSchema.parse({
        type: 'conversation.activity',
        nodeId,
        conversationId: projection.conversationId,
        activity: projection.activity
      })
    );
    return true;
  }
}
