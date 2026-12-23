import { type MiniAppToolRequest } from '@myagentroam/protocol';
import { miniAppDataKey, miniAppListQuery, type MiniAppDataStore } from './mini-app-data-store.js';
import type { MiniAppSnapshotRepository } from './mini-app-snapshot-repository.js';

/** Chat maps files and results, not authorization or alternate write semantics. */
export function createMiniAppCommands(
  snapshots: MiniAppSnapshotRepository,
  store: MiniAppDataStore,
  preview: (
    user: number,
    appId: string,
    snapshotId: string,
    surface: 'widget' | 'standalone'
  ) => Promise<unknown>
) {
  return async ({ userId, command: c, creationId }: MiniAppToolRequest) => {
    switch (c.action) {
      case 'callback':
        throw Error('APP_CALLBACK_INVALID');
      case 'list':
        return { apps: await snapshots.list(userId) };
      case 'read': {
        const { files, ...info } = await snapshots.read(userId, c.appId, c.snapshotId);
        return {
          ...info,
          files: Array.from(files, ([path, data]) => {
            const content = data.toString('utf8');
            return Buffer.from(content).equals(data)
              ? { path, content }
              : { path, encoding: 'base64', content: data.toString('base64') };
          })
        };
      }
      case 'save': {
        const files = c.files.map(({ path, content, encoding }) => {
          const bytes = Buffer.from(content, encoding ?? 'utf8');
          if (bytes.toString(encoding ?? 'utf8') !== content) throw Error('APP_PACKAGE_INVALID');
          return { path, bytes };
        });
        if (!('appId' in c) && !creationId) throw Error('APP_REQUEST_INVALID');
        const result =
          'appId' in c
            ? await snapshots.save(
                userId,
                c.appId,
                c.expectedDraftSnapshotId,
                files,
                c.adaptToCurrent
              )
            : await snapshots.create(userId, creationId!, files, c.organizationId);
        return { ...result, snapshotId: result.draftSnapshotId };
      }
      case 'publish':
        return {
          ...(await snapshots.changeRelease(
            userId,
            c.appId,
            'publish',
            c.snapshotId,
            c.expectedPublishedSnapshotId,
            c.audience,
            c.expectedAudience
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
