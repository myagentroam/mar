import { NotificationPreferenceStore } from '@myagentroam/server-core/notification-preferences';
import { NotificationDeliveryService } from '@myagentroam/server-core/notification-delivery-service';
import { MailNotificationService } from '@myagentroam/server-core/mail-notification-service';
import type { MailSmtpService } from '@myagentroam/server-core/mail-smtp-service';
import type { MailTemplateService } from '@myagentroam/server-core/mail-template-service';
import type { FastifyInstance } from 'fastify';
import type { NodeRequestAuthorization } from '@myagentroam/server-core/node-access-contracts';
import type { RecentRunService } from '@myagentroam/server-core/recent-run-service';
import { WebPushConfiguration } from '@myagentroam/server-core/web-push-configuration';
import { WebPushClients } from '@myagentroam/server-core/web-push-clients';
import {
  WebPushDispatcher,
  type WebPushTransport
} from '@myagentroam/server-core/web-push-dispatcher';
import { registerWebPushRoutes } from '@myagentroam/server-core/web-push-routes';
import { createWebPushTransport } from '@myagentroam/server-core/web-push-transport';
import type { MysqlServerDatabase } from '../mysql/server-database.js';
import type { NodeControl } from '../node-control.js';
import { WorkbenchNotificationService } from '../service/workbench-notification-service.js';
import { registerNotificationRoutes } from '../route/notification-routes.js';
import type { SystemStatusSink } from '@myagentroam/server-core/system-status';

/** Compose notification persistence, delivery, and their Node event subscriptions together. */
export function composeServerNotifications(input: {
  app: FastifyInstance;
  database: MysqlServerDatabase;
  nodeControl: NodeControl;
  recentRuns: RecentRunService;
  smtp: MailSmtpService;
  mailTemplates: MailTemplateService;
  authorize: NodeRequestAuthorization;
  conversationTitle: (
    userId: number,
    nodeId: string,
    conversationId: string,
    templateId: string
  ) => Promise<string | undefined>;
  authorizeConversation: (userId: number, nodeId: string, templateId: string) => Promise<boolean>;
  readonly runtimeCredentialHmacKey: Buffer;
  publicOrigin: string | undefined;
  webPushSubject?: string | undefined;
  now: () => number;
  transport: WebPushTransport | undefined;
  onWorkEvent: import('@myagentroam/server-core/personal-agent-wake').PersonalAgentWake['notify'];
  status?: SystemStatusSink;
}) {
  const {
    app,
    database,
    nodeControl,
    recentRuns,
    authorize,
    authorizeConversation,
    now,
    publicOrigin
  } = input;
  const configuration = new WebPushConfiguration(
    database,
    input.runtimeCredentialHmacKey,
    input.webPushSubject ?? publicOrigin,
    () => true
  );
  const clients = new WebPushClients(database, now);
  const preferences = new NotificationPreferenceStore(database);
  let delivery: NotificationDeliveryService;
  const notifications = new WorkbenchNotificationService(
    database,
    authorize,
    (userId, message) => nodeControl.pushUserWorkbench(userId, message),
    now,
    authorizeConversation,
    (...args) => delivery.created(...args),
    input.conversationTitle,
    input.onWorkEvent
  );
  const dispatcher = new WebPushDispatcher({
    configuration,
    clients,
    online: (userId) => nodeControl.hasUserWorkbenchConnection(userId),
    resolve: (userId, id) => notifications.resolveExternalDelivery(userId, id),
    transport: input.transport ?? createWebPushTransport(),
    now,
    report: (code) => app.log.warn({ code }, 'Web Push operation failed')
  });
  delivery = new NotificationDeliveryService({
    online: (userId) => nodeControl.hasUserWorkbenchConnection(userId),
    preferences,
    notifications,
    pending: (nodeId, request) => nodeControl.notificationAttentionPending(nodeId, request),
    preview: (userId, message) => nodeControl.pushUserWorkbench(userId, message),
    push: dispatcher,
    mail: new MailNotificationService(database, input.smtp, input.mailTemplates, publicOrigin),
    audit: database,
    ...(input.status ? { status: input.status } : {}),
    report: (channel, code) =>
      app.log.warn({ channel, code }, 'Notification operation did not complete')
  });
  registerWebPushRoutes({ app, database, clients, configuration, publicOrigin, now });
  registerNotificationRoutes({
    app,
    database,
    notifications,
    recentRuns,
    preferences,
    publicOrigin
  });
  return { notifications, configuration, dispatcher, delivery };
}
