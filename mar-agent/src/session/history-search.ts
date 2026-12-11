import type { SessionRecord } from './record-contract.js';
import { isAgentEvent } from './record-projection.js';
import { isHistoryUserInput } from './user-history.js';

export interface SessionHistoryScanInput {
  readonly query: string;
  readonly signal: AbortSignal;
}

export interface SessionHistoryScanResult {
  /** A selected source could not be fully read; emitted matches still stand. */
  readonly partial: boolean;
}

export interface AgentSessionKeywordMatch {
  readonly kind: 'user' | 'assistant';
  readonly recordId: string;
  readonly sequence: number;
  readonly turnId: string;
  readonly text: string;
  readonly timestamp: string;
}

/** Share the public message eligibility rules with the Store and validate beyond raw JSON syntax. */
export function historySearchMessage(record: SessionRecord): AgentSessionKeywordMatch | undefined {
  if (isHistoryUserInput(record))
    return {
      kind: 'user',
      recordId: record.recordId,
      sequence: record.sequence,
      turnId: record.turnId,
      text: record.payload.prompt,
      timestamp: record.timestamp
    };
  const event = record.payload;
  if (
    record.type === 'message.completed' &&
    isAgentEvent(event) &&
    event.type === 'message.completed' &&
    typeof event.turnId === 'string' &&
    typeof event.text === 'string' &&
    typeof event.itemId === 'string'
  )
    return {
      kind: 'assistant',
      recordId: record.recordId,
      sequence: record.sequence,
      turnId: event.turnId,
      text: event.text,
      timestamp: event.timestamp
    };
  return undefined;
}
