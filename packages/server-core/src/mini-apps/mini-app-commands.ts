import { exportMiniAppPackage } from './mini-app-package.js';
import { type MarappRequest } from '@myagentroam/protocol';
import { miniAppDataKey, miniAppListQuery, type MiniAppDataStore } from './mini-app-data-store.js';
import type { MiniAppSnapshotRepository } from './mini-app-snapshot-repository.js';

/** Chat maps package operations and results, not authorization or alternate write semantics. */
export function createMiniAppCommands(
  snapshots: MiniAppSnapshotRepository,
  store: MiniAppDataStore,
  preview: (
    user: number,
    appId: string,
    snapshotId: string,
    surface: 'widget' | 'standalone'
  ) => Promise<{ url: string }>
) {
  return async ({ userId, command: c }: MarappRequest, zip?: Buffer) => {
    switch (c.action) {
      case 'callback':
        throw Error('APP_CALLBACK_INVALID');
      case 'list':
        return { apps: await snapshots.list(userId) };
      case 'info':
        return snapshots.info(userId, c.appId, c.snapshotId);
      case 'download': {
        const pack = await snapshots.read(userId, c.appId, c.snapshotId);
        const { appId, snapshotId, draftSnapshotId, publishedSnapshotId, needsAdaptation } = pack;
        return {
          metadata: { appId, snapshotId, draftSnapshotId, publishedSnapshotId, needsAdaptation },
          zip: exportMiniAppPackage(pack)
        };
      }
      case 'upload': {
        if (!zip) throw Error('APP_PACKAGE_INVALID');
        const result =
          'appId' in c
            ? await snapshots.save(
                userId,
                c.appId,
                c.expectedDraftSnapshotId,
                zip,
                c.adaptToCurrent
              )
            : await snapshots.create(userId, c.creationId, zip);
        return { ...result, snapshotId: result.draftSnapshotId };
      }
      case 'publish':
        // Chat has no audience. The release transaction requires one for organization apps.
        return {
          ...(await snapshots.changeRelease(
            userId,
            c.appId,
            'publish',
            c.snapshotId,
            c.expectedPublishedSnapshotId
          )),
          snapshotId: c.snapshotId
        };
      case 'preview':
        return preview(userId, c.appId, c.snapshotId, c.surface ?? 'standalone');
      default: {
        const scope = { userId, appId: c.appId };
        await snapshots.requireEnabled(userId, c.appId);
        if (c.action === 'data.list')
          return store.list(
            scope,
            miniAppListQuery.parse({
              prefix: c.prefix ?? '',
              order: c.order,
              limit: c.limit,
              cursor: c.cursor,
              includeValues: String(c.includeValues ?? false)
            })
          );
        const key = miniAppDataKey.parse(c.key);
        return c.action === 'data.get'
          ? store.get(scope, key)
          : store.write(
              scope,
              key,
              c.ifRevision,
              c.action === 'data.set' ? { value: c.value } : null
            );
      }
    }
  };
}
