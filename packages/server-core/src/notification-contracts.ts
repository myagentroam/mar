import type { NotificationAttentionRequest, SessionGroup } from '@myagentroam/protocol';
import type { Pool } from 'mysql2/promise';
export interface NotificationStore {
  readonly raw: Pool;
}

export interface NotificationDeliveryContext {
  readonly runId: string;
  readonly attention?: NotificationAttentionRequest;
  readonly sessionGroup?: SessionGroup;
  readonly templateId?: string;
  readonly attentionExpiresAt?: number;
  readonly previewDeadline?: number;
}
