import type { RecentRun, ServerNotification } from '@myagentroam/protocol';

// The order is shared by all unread summaries and Workspace Tab navigation.
const unreadKinds = ['urgent', 'approval', 'userInput', 'reviewRequested', 'unread'] as const;
export type NotificationUnreadKind = (typeof unreadKinds)[number];

export function notificationUnreadKind(
  notification:
    | Pick<ServerNotification, 'kind' | 'label'>
    | { readonly kind: 'upload' | 'download' | 'web-update' }
): NotificationUnreadKind {
  if (notification.kind === 'approval') return 'approval';
  if (notification.kind === 'user-input') return 'userInput';
  if (notification.kind === 'agent') {
    if (notification.label === 'urgent') return 'urgent';
    if (notification.label === 'review_requested') return 'reviewRequested';
  }
  return 'unread';
}

export function unreadPriority(kind: NotificationUnreadKind): number {
  return unreadKinds.indexOf(kind);
}

export function repeatsRunAttention(
  kind: NotificationUnreadKind,
  attention?: RecentRun['pendingAttention']
): boolean {
  return (
    (kind === 'approval' && (attention === 'APPROVAL' || attention === 'BOTH')) ||
    (kind === 'userInput' && (attention === 'USER_INPUT' || attention === 'BOTH'))
  );
}

export function unreadLabelKey(kind: NotificationUnreadKind): string {
  return kind === 'unread'
    ? 'generated.workbenchNotificationCenter.unread'
    : `workbenchNotificationCenter.notificationLabel.${kind}`;
}
