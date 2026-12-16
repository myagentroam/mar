import {
  conversationSchema,
  conversationDirectoryPageSchema,
  conversationProjectPageSchema,
  conversationProjectSchema,
  type Conversation,
  type ConversationDirectoryPage,
  type ConversationProject,
  type ConversationProjectPage,
  type ConversationSummary
} from '../../../packages/protocol/src/index.js';

type DirectorySeed = Pick<
  ConversationSummary,
  | 'id'
  | 'nodeId'
  | 'templateId'
  | 'templateName'
  | 'title'
  | 'titleSource'
  | 'pinnedAt'
  | 'createdAt'
  | 'lastActivityAt'
  | 'updatedAt'
> &
  Partial<Pick<ConversationSummary, 'activity' | 'projectId' | 'directoryVersion'>>;

export function makeConversation(
  source: DirectorySeed,
  overrides: Partial<Conversation> = {}
): Conversation {
  return conversationSchema.parse({
    id: source.id,
    nodeId: source.nodeId,
    templateId: source.templateId,
    templateName: source.templateName,
    title: source.title,
    titleSource: source.titleSource,
    pinnedAt: source.pinnedAt,
    createdAt: source.createdAt,
    lastActivityAt: source.lastActivityAt,
    updatedAt: source.updatedAt,
    activity: source.activity ?? { status: 'IDLE', version: 0, updatedAt: 0 },
    projectId: source.projectId ?? null,
    directoryVersion: source.directoryVersion ?? 1,
    ...overrides
  });
}

export function makeConversationDirectoryPage(
  sources: readonly DirectorySeed[],
  nextCursor: string | null = null
): ConversationDirectoryPage {
  return conversationDirectoryPageSchema.parse({
    items: sources.map((source) => makeConversation(source)),
    nextCursor
  });
}

export function makeConversationProject(project: ConversationProject): ConversationProject {
  return conversationProjectSchema.parse(project);
}

export function makeConversationProjectPage(
  projects: readonly ConversationProject[],
  nextCursor: string | null = null
): ConversationProjectPage {
  return conversationProjectPageSchema.parse({ items: projects, nextCursor });
}
