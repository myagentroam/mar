import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { miniAppManifestSchema, type MiniAppManifest } from '@myagentroam/protocol';
import type { MiniAppOrganizations } from './mini-app-organization-policy.js';
import type { applyMiniAppSettings } from './mini-app-setting-values.js';
type Db = Pool | PoolConnection;
export interface MiniAppRow extends RowDataPacket {
  id: string;
  draft_id: string;
  published_id: string | null;
  enabled: number | null;
  organization_id: number | null;
  canManage: boolean;
  canShare: boolean;
  release_generation: number;
  personal_enabled: number | null;
  default_enabled: number;
  external_sharing: number;
  defaults_json: ReturnType<typeof applyMiniAppSettings> | null;
  policy_revision: number;
  pin_order: number | null;
}
export function miniAppPointers(row: MiniAppRow) {
  return { appId: row.id, draftSnapshotId: row.draft_id, publishedSnapshotId: row.published_id };
}
export class MiniAppSnapshotConflict extends Error {
  constructor(readonly current: ReturnType<typeof miniAppPointers>) {
    super('APP_CONFLICT');
  }
}
/** Project permissions before exposing pointers. Member settings and Store always
 * belong to the actor, never the creator or the organization administrator. */
export class MiniAppAccess {
  constructor(
    readonly organizations: MiniAppOrganizations = async () => ({ member: null, managed: [] }),
    readonly lockOrganizationTree?: (db: PoolConnection) => Promise<void>,
    readonly removeGrants?: (db: PoolConnection, id: string) => Promise<void>
  ) {}
  async visible(db: Db, user: number, id?: string, lock = false) {
    const { managed, granted = [] } = await this.organizations(
      user,
      'release' in db ? db : undefined
    );
    const scope = ['a.owner_user_id=?'];
    if (managed.length) scope.push(`a.organization_id IN (${managed.map(() => '?').join(',')})`);
    if (granted.length)
      scope.push(
        `(a.organization_id IS NOT NULL AND a.published_id IS NOT NULL AND a.id IN (${granted.map(() => '?').join(',')}))`
      );
    const [rows] = await db.execute<MiniAppRow[]>(
      `SELECT a.id,a.organization_id,a.draft_id,a.published_id,u.enabled AS personal_enabled,a.release_generation,
    COALESCE(u.enabled,p.default_enabled,1) AS enabled,u.pin_order,p.default_enabled,
    p.external_sharing,p.defaults_json,p.revision AS policy_revision
    FROM mini_apps a JOIN users actor ON actor.id=? AND actor.enabled=1 LEFT JOIN mini_app_users u ON u.app_id=a.id AND u.user_id=actor.id
    LEFT JOIN mini_app_policies p ON p.app_id=a.id
    WHERE a.deleted_at IS NULL AND (${scope.join(' OR ')})` +
        (id ? ' AND a.id=?' : ' ORDER BY a.updated_at DESC,a.id') +
        // Account deletion and membership changes take the exclusive actor lock.
        // Never upgrade a shared account lock while competing for the same app.
        (lock ? ' FOR SHARE OF actor FOR UPDATE OF a,u,p' : ''),
      [user, user, ...managed, ...granted, ...(id ? [id] : [])]
    );
    return rows.filter((row) => {
      const personal = row.organization_id === null;
      row.canManage = personal || managed.includes(row.organization_id!);
      row.canShare = personal || !!row.external_sharing;
      if (row.canManage) return true;
      if (!row.published_id) return false;
      row.draft_id = row.published_id;
      return true;
    });
  }
  async require(
    db: Db,
    user: number,
    id: string,
    action: 'manage' | 'use' | 'share',
    lock = false
  ) {
    const [row] = await this.visible(db, user, id, lock);
    if (!row || (action === 'manage' && !row.canManage) || (action === 'share' && !row.canShare))
      throw Error('APP_NOT_FOUND');
    return row;
  }
}
export async function readMiniAppManifest(
  db: Db,
  id: string,
  snapshot: string
): Promise<MiniAppManifest> {
  const [rows] = await db.execute<RowDataPacket[]>(
    'SELECT manifest FROM mini_app_snapshots WHERE app_id=? AND id=?',
    [id, snapshot]
  );
  if (!rows[0]) throw Error('APP_SNAPSHOT_NOT_FOUND');
  const value = rows[0].manifest;
  return storedManifest(value);
}
export function storedManifest(value: unknown) {
  return miniAppManifestSchema.parse(typeof value === 'string' ? JSON.parse(value) : value);
}
export class MiniAppRevisionConflict extends Error {
  constructor(readonly currentRevision: number) {
    super('REVISION_CONFLICT');
  }
}
