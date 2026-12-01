import type { AgentImageMetadata } from '../runtime/contracts.js';
import type { SessionRecord } from './record-contract.js';

export interface AgentSessionHistoryImageMetadata extends AgentImageMetadata {
  readable: boolean;
}

export type AgentUserHistoryEntry = {
  kind: 'user';
  recordId?: string;
  sequence: number;
  timestamp: string;
  sessionId: string;
  executionId: string;
  turnId: string;
  text: string;
  clientMessageId?: string;
  inputSource?: 'user' | 'parent_agent';
  images?: readonly AgentSessionHistoryImageMetadata[];
};

export function isHistoryUserInput(record: SessionRecord): record is SessionRecord & {
  executionId: string;
  turnId: string;
  payload: {
    prompt: string;
    deferred?: unknown;
    clientMessageId?: unknown;
    [key: string]: unknown;
  };
} {
  const payload = record.payload;
  return (
    record.type === 'turn.user' &&
    record.executionId !== undefined &&
    record.turnId !== undefined &&
    payload !== null &&
    typeof payload === 'object' &&
    !Array.isArray(payload) &&
    typeof (payload as { prompt?: unknown }).prompt === 'string'
  );
}
