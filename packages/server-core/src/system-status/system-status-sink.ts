import type {
  ConversationHostingCapability,
  StatusKey,
  SystemStatusDelta
} from '@myagentroam/protocol';
export type SystemStatusOutcome = 'success' | 'failure' | 'skip' | 'unknown' | 'partial';
/** Producers own outcome classification; no user data crosses this boundary. */
export interface SystemStatusSink {
  record(key: StatusKey, outcome: SystemStatusOutcome, reason?: string, ms?: number): void;
  gauge(key: StatusKey, values: Record<string, number>): void;
}

/** Authenticated control connection observations, independent of the query and storage APIs. */
export interface SystemStatusNodeSink {
  readonly enabled: boolean;
  connected(nodeId: string, online: boolean): void;
  hosting(
    nodeId: string,
    capability: Pick<ConversationHostingCapability, 'state' | 'acceptsNewConversations'> | undefined
  ): void;
  support(nodeId: string, confirmed: boolean): void;
  delta(value: SystemStatusDelta): void;
}
