export const statusKeys = [
  'api',
  'login',
  'workbench',
  'relay',
  'sessionStart',
  'conversationCreate',
  'sessionMessage',
  'conversationMessage',
  'memory',
  'memoryPrepare',
  'memorySource',
  'memoryRead',
  'memoryExtract',
  'memorySummary',
  'memoryRecall',
  'memoryManual',
  'memoryCommit',
  'compact',
  'title',
  'prediction',
  'automation',
  'webhook',
  'push',
  'mail'
] as const;
export type StatusKey = (typeof statusKeys)[number];
export type Health =
  'unknown' | 'disabled' | 'limited' | 'normal' | 'degraded' | 'partial' | 'failed';
export interface StatusTotals {
  success: number;
  failure: number;
  skip: number;
  unknown: number;
  partial: number;
  timed: number;
  totalMs: number;
  maxMs: number;
}
export interface StatusDay extends StatusTotals {
  day: string;
  state: Health;
  gap: boolean;
  reasons: Record<string, number>;
  lastSuccess?: number;
  lastFailure?: number;
}
export interface StatusIncident {
  key: StatusKey;
  reason: string;
  start: number;
  last: number;
  peak: Health;
  count: number;
  end?: number;
  interrupted?: boolean;
}
export interface StatusRow extends StatusTotals {
  key: StatusKey;
  state: Health;
  states: Health[];
  gaps: boolean[];
  issue?: string;
}
export const statusChecks = ['server', 'storage', 'hosting', 'memory', 'automation'] as const;
export type StatusCheck = (typeof statusChecks)[number];
export type AvailabilityKey = StatusCheck | 'overall';
export interface AvailabilityDay {
  state: Health;
  healthyMs: number;
  observedMs: number;
  gap: boolean;
}
export interface AvailabilitySeries {
  healthySince?: number;
  healthyMs: number;
  observedMs: number;
  days: AvailabilityDay[];
}
export interface AvailabilityEvent {
  key: StatusCheck;
  start: number;
  last: number;
  peak: Health;
  end?: number;
  interrupted?: boolean;
}
export type AvailabilityReport = Record<AvailabilityKey, AvailabilitySeries>;
export interface StatusSummary {
  /** Direct evidence at asOf, independent of traffic and the selected history range. */
  checks?: Record<StatusCheck, Health>;
  availability?: AvailabilityReport;
  coreEvents?: AvailabilityEvent[];
  hosting?: { total: number; online: number; available: number; accepting: number };
  asOf: number;
  startDay: string;
  timeZone: string;
  days: number;
  enabled: boolean;
  historyAvailable: boolean;
  online: number;
  nodes: number;
  reporting: number;
  rows: StatusRow[];
  incidents: StatusIncident[];
}
export interface StatusDetail {
  asOf: number;
  key: StatusKey;
  days: StatusDay[];
  gauges: Record<string, number>;
  incidents: StatusIncident[];
}
export interface NodeStatusDay {
  day: string;
  onlineMs: number;
  observedMs: number;
  disconnects: number;
  gap: boolean;
}
export interface NodeStatusPage {
  asOf: number;
  page: number;
  total: number;
  items: { id: string; name: string; online: boolean; changedAt: number; days: NodeStatusDay[] }[];
}
