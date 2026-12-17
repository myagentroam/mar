import {
  type Conversation,
  type ConversationActivityProjection,
  conversationActivityMessageSchema,
  conversationActivityProjectionSchema
} from '@myagentroam/protocol';
import type { ConversationTemplateService } from './conversation-template-service.js';

interface ActivityEntry {
  version: number;
  current?: ConversationActivityProjection;
}

// Retain the Node version (including IDLE) for this connection only. A late
// authorization or directory read must not revive a completed Run.
export class ConversationActivityService {
  private readonly nodes = new Map<string, Map<string, ActivityEntry>>();

  disconnect(nodeId: string): void {
    this.nodes.delete(nodeId);
  }

  forget(userId: number, nodeId: string, id: string): void {
    this.nodes.get(nodeId)?.delete(activityKey(userId, id));
  }

  project(userId: number, item: Conversation): Conversation {
    const current = this.nodes.get(item.nodeId)?.get(activityKey(userId, item.id))?.current;
    return current?.templateId === item.templateId ? { ...item, activity: current.activity } : item;
  }

  constructor(
    private readonly templates: Pick<ConversationTemplateService, 'assertCanUse'>,
    private readonly push: (userId: number, message: object) => void,
    private readonly idle?: (userId: number, nodeId: string, conversationId: string) => void
  ) {}

  async consume(nodeId: string, value: unknown): Promise<boolean> {
    const parsed = conversationActivityProjectionSchema.safeParse(value);
    if (!parsed.success) return false;
    const projection = parsed.data;
    const key = activityKey(projection.userId, projection.conversationId);
    let entries = this.nodes.get(nodeId);
    if (!entries) {
      entries = new Map();
      this.nodes.set(nodeId, entries);
    }
    // Reserve the version before awaiting access: a delayed start cannot win
    // after a later settlement, even when access was revoked in the meantime.
    const previous = entries.get(key);
    if (previous && previous.version >= projection.activity.version) return true;
    const entry: ActivityEntry = { ...previous, version: projection.activity.version };
    entries.set(key, entry);
    const template = await this.templates
      .assertCanUse(projection.userId, projection.templateId)
      .catch(() => undefined);
    if (this.nodes.get(nodeId) !== entries || entries.get(key) !== entry) return false;
    if (template?.nodeId !== nodeId) {
      entries.delete(key);
      return false;
    }
    entry.current = projection;
    if (projection.activity.status === 'IDLE')
      this.idle?.(projection.userId, nodeId, projection.conversationId);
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

function activityKey(userId: number, id: string): string {
  return userId + ':' + id;
}
