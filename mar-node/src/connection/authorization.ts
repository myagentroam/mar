import { NODE_IDLE_UPGRADE_REQUESTER, type NodeEnvelope } from '@myagentroam/protocol';

const USER_AUTHORIZATION_CLOCK_SKEW_MS = 60 * 60 * 1_000;

export function validUserAuthorization(
  value: unknown,
  envelope: NodeEnvelope,
  operation: string,
  nodeId: string | undefined,
  now = Date.now()
): boolean {
  if (typeof value !== 'object' || value === null || nodeId === undefined) return false;
  const authorization = value as Record<string, unknown>;
  const modelResourceCapability =
    operation === 'model.resource.read' &&
    authorization.userId === 0 &&
    authorization.sessionHash === 'model-resource';
  const internalNotification = operation === 'notification.attention.pending';
  const internalScheduleIndex = operation === 'schedule.index.list';
  const scheduleIndexAuthorization =
    authorization.userId === 0 &&
    authorization.sessionHash === 'scheduled-task-index' &&
    authorization.marctlCaller === undefined;
  const data = (envelope.payload as { readonly data?: unknown }).data;
  // This system identity must never admit a manual drain or a delegated execution.
  const idleUpgradeAuthorization =
    operation === 'node.upgrade.request' &&
    authorization.userId === NODE_IDLE_UPGRADE_REQUESTER.userId &&
    authorization.sessionHash === NODE_IDLE_UPGRADE_REQUESTER.sessionHash &&
    authorization.marctlCaller === undefined &&
    authorization.preparedExecution === undefined &&
    typeof data === 'object' &&
    data !== null &&
    'idleOnly' in data &&
    data.idleOnly === true;
  return (
    (internalNotification
      ? authorization.userId === 0 && authorization.sessionHash === 'notification-attention'
      : operation === 'automation.webhook.deliver'
        ? authorization.userId === 0 && authorization.sessionHash === 'automation-webhook'
        : internalScheduleIndex
          ? scheduleIndexAuthorization
          : modelResourceCapability ||
            idleUpgradeAuthorization ||
            (typeof authorization.userId === 'number' &&
              Number.isSafeInteger(authorization.userId) &&
              authorization.userId > 0 &&
              typeof authorization.sessionHash === 'string' &&
              /^[A-Za-z0-9_-]{43}$/.test(authorization.sessionHash))) &&
    authorization.nodeId === nodeId &&
    authorization.operation === operation &&
    authorization.requestId === envelope.id &&
    typeof authorization.issuedAt === 'number' &&
    typeof authorization.expiresAt === 'number' &&
    Number.isSafeInteger(authorization.issuedAt) &&
    Number.isSafeInteger(authorization.expiresAt) &&
    authorization.expiresAt >= authorization.issuedAt &&
    authorization.issuedAt <= now + USER_AUTHORIZATION_CLOCK_SKEW_MS &&
    authorization.expiresAt >= now - USER_AUTHORIZATION_CLOCK_SKEW_MS &&
    authorization.expiresAt - authorization.issuedAt <= 15_000
  );
}
