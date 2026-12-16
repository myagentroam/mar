import type { ConversationSnapshot } from '@myagentroam/protocol';
import type { ConversationTurn } from './workbench.js';

/** Browser projection; transport snapshots are decoded before reaching this view. */
export type ConversationView = Omit<ConversationSnapshot, 'turns'> & {
  readonly turns: readonly ConversationTurn[];
};
