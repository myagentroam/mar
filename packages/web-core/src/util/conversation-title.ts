import type { ConversationSummary } from '@myagentroam/protocol';
import { translate } from '../service/locale-preference-service.js';

export function conversationTitle(
  conversation: Pick<ConversationSummary, 'title' | 'titleSource'>
): string {
  return conversation.titleSource === 'DEFAULT'
    ? translate('conversations.temporaryTitle')
    : conversation.title;
}
