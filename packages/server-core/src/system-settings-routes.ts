import type { FastifyInstance } from 'fastify';
import { emitAudit, type AuditObserver } from './audit.js';
import { MarAgentResourceInputService } from './mar-agent-resource-input-service.js';
import { isAllowedOrigin } from './auth.js';
import { protectedManagementAdmin, validCsrf, type SessionLookup } from './session.js';
import { sendError } from './http-errors.js';
import { databaseError } from './domain-errors.js';
import type { HtmlPreviewOrigin } from './html-preview-origin.js';
import type { MailSmtpService } from './mail-smtp-service.js';
import type { WebPushConfiguration } from './web-push-configuration.js';

import { SearchCatalogUnavailable, type SearxngPreferences } from './searxng-preferences.js';

export interface SystemSettingExtension {
  readonly key: string;
  readonly field: string;
  read(userId: number): Promise<number | boolean | string>;
  write(userId: number, body: unknown): Promise<void>;
}

export function registerSystemSettingsRoutes(input: {
  readonly app: FastifyInstance;
  readonly database: SessionLookup & Partial<AuditObserver>;
  readonly htmlPreviewOrigin: Pick<HtmlPreviewOrigin, 'read' | 'write'>;
  readonly smtp?: Pick<MailSmtpService, 'read' | 'write'>;
  readonly webPush?: Pick<WebPushConfiguration, 'read' | 'setEnabled'>;
  readonly publicOrigin: string | undefined;
  readonly extensions?: readonly SystemSettingExtension[];
  readonly search?: SearxngPreferences;
  readonly resourceInput?: Pick<MarAgentResourceInputService, 'read' | 'write'>;
  readonly nodeUpgradeRegistry?: SystemSettingExtension;
  readonly nodeIdleUpgrade?: {
    read(): Promise<{ readonly enabled: boolean }>;
    write(enabled: boolean): Promise<void>;
  };
}): void {
  const { app, database, publicOrigin } = input;
  const search = input.search;
  if (search)
    app.get('/api/system-settings/searxng/options', async (request, reply) => {
      if (!protectedManagementAdmin(database, request, reply)) return;
      reply.header('Cache-Control', 'no-store');
      try {
        return reply.send(await search.options());
      } catch {
        return sendError(reply, 502, 'WEB_SEARCH_UPSTREAM_FAILED');
      }
    });
  const settings: readonly SystemSettingExtension[] = [
    ...(input.extensions ?? []),
    ...(search
      ? [
          {
            key: 'searxng',
            field: 'searxngConfiguration',
            read: async () => JSON.stringify(await search.read()),
            write: async (_userId: number, body: unknown) => search.write(body)
          }
        ]
      : []),
    ...(input.nodeIdleUpgrade === undefined
      ? []
      : [
          {
            key: 'node-idle-upgrade',
            field: 'nodeIdleUpgradeEnabled',
            read: async () => (await input.nodeIdleUpgrade!.read()).enabled,
            write: async (_userId: number, raw: unknown) => {
              if (
                raw === null ||
                typeof raw !== 'object' ||
                Array.isArray(raw) ||
                Object.keys(raw).length !== 1 ||
                !('enabled' in raw) ||
                typeof raw.enabled !== 'boolean'
              )
                throw new Error('SYSTEM_SETTING_INPUT_INVALID');
              await input.nodeIdleUpgrade!.write(raw.enabled);
            }
          }
        ]),
    ...(input.nodeUpgradeRegistry ? [input.nodeUpgradeRegistry] : []),
    ...(input.resourceInput === undefined
      ? []
      : [
          {
            key: 'mar-agent-resource-input',
            field: 'useResourceUrl',
            read: async () => (await input.resourceInput!.read()).useResourceUrl,
            write: async (_userId: number, raw: unknown) => {
              if (
                raw === null ||
                typeof raw !== 'object' ||
                !('useResourceUrl' in raw) ||
                typeof raw.useResourceUrl !== 'boolean'
              )
                throw new Error('SYSTEM_SETTING_INPUT_INVALID');
              await input.resourceInput!.write({ useResourceUrl: raw.useResourceUrl });
            }
          }
        ]),
    ...(input.webPush === undefined
      ? []
      : [
          {
            key: 'web-push',
            field: 'webPushEnabled',
            read: async () => (await input.webPush!.read()).enabled,
            write: async (_userId: number, raw: unknown) => {
              if (
                raw === null ||
                typeof raw !== 'object' ||
                Array.isArray(raw) ||
                Object.keys(raw).length !== 1 ||
                !('enabled' in raw) ||
                typeof raw.enabled !== 'boolean'
              )
                throw new Error('WEB_PUSH_INPUT_INVALID');
              await input.webPush!.setEnabled(raw.enabled);
            }
          }
        ]),
    ...(input.smtp === undefined
      ? []
      : [
          {
            key: 'mail-smtp',
            field: 'smtpConfiguration',
            read: () => input.smtp!.read(),
            write: async (_userId: number, raw: unknown) => {
              if (raw === null || typeof raw !== 'object' || !('config' in raw))
                throw new Error('MAIL_CONFIGURATION_INVALID');
              await input.smtp!.write(raw.config);
            }
          }
        ]),
    {
      key: 'html-preview-origin',
      field: 'htmlPreviewOrigin',
      read: () => input.htmlPreviewOrigin.read(),
      write: async (_userId, raw) => {
        if (
          raw === null ||
          typeof raw !== 'object' ||
          !('origin' in raw) ||
          typeof raw.origin !== 'string'
        )
          throw new Error('SYSTEM_SETTING_INPUT_INVALID');
        await input.htmlPreviewOrigin.write(raw.origin);
      }
    }
  ];
  const byKey = new Map(settings.map((setting) => [setting.key, setting]));
  if (
    byKey.size !== settings.length ||
    new Set(settings.map((setting) => setting.field)).size !== settings.length
  )
    throw new Error('SYSTEM_SETTING_DUPLICATE');
  const snapshot = async (userId: number) =>
    Object.fromEntries(
      await Promise.all(
        settings.map(async (setting) => [setting.field, await setting.read(userId)])
      )
    );
  app.get('/api/system-settings', async (request, reply) => {
    const actor = protectedManagementAdmin(database, request, reply);
    if (actor === undefined) return;
    try {
      return reply.send(await snapshot(actor.userId));
    } catch (error) {
      return databaseError(reply, error);
    }
  });
  app.patch<{ Params: { settingKey: string }; Body: unknown }>(
    '/api/system-settings/:settingKey',
    async (request, reply) => {
      if (!isAllowedOrigin(request, publicOrigin))
        return sendError(reply, 403, 'ORIGIN_NOT_ALLOWED');
      const actor = protectedManagementAdmin(database, request, reply);
      if (actor === undefined) return;
      if (!validCsrf(request, actor)) return sendError(reply, 403, 'CSRF_INVALID');
      const setting = byKey.get(request.params.settingKey);
      if (setting === undefined) return sendError(reply, 404, 'SYSTEM_SETTING_NOT_FOUND');
      try {
        await setting.write(actor.userId, request.body);
        emitAudit(database, {
          eventType: 'system_setting.updated',
          actorUserId: actor.userId,
          requestId: request.id,
          targetType: 'SYSTEM_SETTING',
          targetId: setting.key,
          targetName: setting.key,
          metadata: JSON.stringify({ action: 'UPDATE', name: setting.key })
        });
        return reply.send(await snapshot(actor.userId));
      } catch (error) {
        if (error instanceof SearchCatalogUnavailable)
          return sendError(reply, 502, 'WEB_SEARCH_UPSTREAM_FAILED');
        return databaseError(reply, error);
      }
    }
  );
}
