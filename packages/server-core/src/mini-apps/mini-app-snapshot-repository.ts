import type { MiniAppAccess } from './mini-app-access.js';
import {
  readMiniAppManifest,
  storedManifest,
  miniAppPointers,
  MiniAppSnapshotConflict
} from './mini-app-access.js';
import { randomUUID, createHash } from 'node:crypto';
import { miniAppApiRevision, type MiniAppManifest } from '@myagentroam/protocol';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { withMysqlTransaction, lockMysqlUsers } from '../mysql-reference-store.js';
import { prepareMiniAppPackage } from './mini-app-package.js';

type Bundle = ReturnType<typeof prepareMiniAppPackage>;
type Input = Parameters<typeof prepareMiniAppPackage>[0];
async function saveFiles(
  db: PoolConnection,
  id: string,
  snapshot: string,
  pack: Bundle,
  now: number
) {
  await db.execute(
    'INSERT INTO mini_app_snapshots(id,app_id,manifest,size_bytes,created_at) VALUES (?,?,?,?,?)',
    [snapshot, id, JSON.stringify(pack.manifest), pack.size, now]
  );
  for (const [path, content] of pack.files)
    await db.execute('INSERT INTO mini_app_files(snapshot_id,path,content) VALUES(?,?,?)', [
      snapshot,
      Buffer.from(path),
      content
    ]);
}
function display(manifest: MiniAppManifest) {
  return {
    version: manifest.version,
    name: manifest.name,
    description: manifest.description,
    app: !!manifest.app,
    widget: !!manifest.widget,
    extension: !!manifest.extension
  };
}
function needsAdaptation(m: MiniAppManifest) {
  return m.apiRevision !== miniAppApiRevision;
}
function compatible(m: MiniAppManifest) {
  if (needsAdaptation(m)) throw Error('ADAPTATION_REQUIRED');
}

// The current publication is already pinned separately by the application pointer.
type SnapshotSize = RowDataPacket & {
  id: string;
  size_bytes: number;
  extension_generation: number | null;
};
const retainedReleaseCount = 5;
const snapshotBudget = 256 * 1024 * 1024;
export function protectedExtensionSnapshots(
  rows: readonly Pick<SnapshotSize, 'id' | 'extension_generation'>[]
) {
  return new Set(
    rows
      .filter((r) => r.extension_generation !== null)
      .sort((a, b) => b.extension_generation! - a.extension_generation!)
      .slice(0, retainedReleaseCount - 1)
      .map((r) => r.id)
  );
}

/** Serializes pointer changes on the application row. Runtime references protect
 * immutable snapshots, but never own the draft or publication decision. */
export class MiniAppSnapshotRepository {
  constructor(
    private readonly pool: Pool,
    private readonly now: () => number,
    private readonly pinned: (id: string) => boolean,
    private readonly access: MiniAppAccess
  ) {}
  async create(
    user: number,
    creationId: string,
    input: Input,
    organizationId: number | null = null
  ) {
    const pack = prepareMiniAppPackage(input);
    const hash = createHash('sha256');
    for (const path of Array.from(pack.files.keys()).sort()) {
      const data = pack.files.get(path)!;
      hash.update(JSON.stringify([path, data.length])).update(data);
    }
    const digest = hash.digest('hex');
    return withMysqlTransaction(this.pool, async (db) => {
      // EE tree mutations take the exclusive root lock before user locks. Keep
      // the checked parent alive through the first application reference.
      if (organizationId !== null) await this.access.lockOrganizationTree?.(db);
      await lockMysqlUsers(db, [user], true);
      if (
        organizationId !== null &&
        !(await this.access.organizations(user, db)).managed.includes(organizationId)
      )
        throw Error('APP_NOT_FOUND');
      const [existing] = await db.execute<RowDataPacket[]>(
        'SELECT id,initial_id,creation_digest,deleted_at,owner_user_id,organization_id FROM mini_apps WHERE creator_id=? AND creation_id=?',
        [user, creationId]
      );
      const found = existing[0];
      if (found) {
        if (
          found.deleted_at !== null ||
          found.organization_id !== organizationId ||
          (organizationId === null && found.owner_user_id !== user)
        )
          throw Error('APP_NOT_FOUND');
        if (found.creation_digest !== digest) throw Error('APP_CREATION_CONFLICT');
        return {
          appId: found.id,
          draftSnapshotId: found.initial_id,
          publishedSnapshotId: null,
          ...display(pack.manifest),
          needsAdaptation: needsAdaptation(pack.manifest)
        };
      }
      const id = randomUUID(),
        snapshot = randomUUID(),
        now = this.now();
      await db.execute(
        'INSERT INTO mini_apps(id,owner_user_id,organization_id,creator_id,creation_id,creation_digest,initial_id,draft_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
        [
          id,
          organizationId === null ? user : null,
          organizationId,
          user,
          creationId,
          digest,
          snapshot,
          snapshot,
          now,
          now
        ]
      );
      if (organizationId !== null)
        await db.execute('INSERT INTO mini_app_policies(app_id) VALUES(?)', [id]);
      await saveFiles(db, id, snapshot, pack, now);
      return {
        appId: id,
        draftSnapshotId: snapshot,
        publishedSnapshotId: null,
        ...display(pack.manifest),
        needsAdaptation: needsAdaptation(pack.manifest)
      };
    });
  }
  async list(user: number, id?: string) {
    const rows = await this.access.visible(this.pool, user, id);
    if (id && !rows.length) throw Error('APP_NOT_FOUND');
    if (!rows.length) return [];
    const [indicators] = await this.pool.execute<RowDataPacket[]>(
      `SELECT app_id,value_json FROM mini_app_records WHERE user_id=? AND data_key=? AND value_json IS NOT NULL AND (expires_at IS NULL OR expires_at>?) AND app_id IN (${rows.map(() => '?').join(',')})`,
      [user, Buffer.from('$indicator'), this.now(), ...rows.map((row) => row.id)]
    );
    const [shares] = await this.pool.execute<RowDataPacket[]>(
      `SELECT app_id,COUNT(*) AS active FROM mini_app_shares WHERE expires_at>? AND (user_id=? OR app_id IN (${
        rows
          .filter((row) => row.canManage)
          .map(() => '?')
          .join(',') || 'NULL'
      })) GROUP BY app_id`,
      [this.now(), user, ...rows.filter((row) => row.canManage).map((row) => row.id)]
    );
    const counts = new Map(shares.map((entry) => [entry.app_id, Number(entry.active)]));
    const badges = new Map(
      indicators.map((entry) => [entry.app_id, JSON.parse(entry.value_json.toString())])
    );
    return Promise.all(
      rows.map(async (row) => ({
        activeShares: counts.get(row.id) ?? 0,
        indicator: badges.get(row.id) ?? null,
        ...miniAppPointers(row),
        organizationId: row.organization_id,
        canManage: row.canManage,
        canShare: row.canShare,
        releaseGeneration: row.release_generation,
        personalEnabled: row.personal_enabled === null ? null : !!row.personal_enabled,
        enabled: row.enabled !== 0,
        pinOrder: row.pin_order,
        draft: await readMiniAppManifest(this.pool, row.id, row.draft_id),
        published: row.published_id
          ? await readMiniAppManifest(this.pool, row.id, row.published_id)
          : null
      }))
    );
  }
  // The live pointer is the current release. Only superseded, uninterrupted extension
  // publications carry a generation; drafts and withdrawn releases never qualify.
  async hasExtension(appId: string, snapshot: string, entry?: string) {
    const extension = (await readMiniAppManifest(this.pool, appId, snapshot)).extension;
    return !!extension && (entry === undefined || extension.entry === entry);
  }
  async retainedExtension(appId: string, snapshot: string) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      "SELECT extension_generation,manifest->>'$.extension.entry' AS entry,manifest->>'$.version' AS version FROM mini_app_snapshots WHERE app_id=? AND id=? AND extension_generation IS NOT NULL",
      [appId, snapshot]
    );
    const row = rows[0];
    return row
      ? {
          snapshotId: snapshot,
          releaseGeneration: Number(row.extension_generation),
          entry: String(row.entry),
          version: row.version ?? undefined
        }
      : null;
  }
  async save(user: number, id: string, expected: string, input: Input, adaptToCurrent = false) {
    return withMysqlTransaction(this.pool, async (db) => {
      const row = await this.access.require(db, user, id, 'manage', true);
      if (row.draft_id !== expected) throw new MiniAppSnapshotConflict(miniAppPointers(row));
      const base = await readMiniAppManifest(db, id, expected);
      const pack = prepareMiniAppPackage(input, base.apiRevision, adaptToCurrent);
      if (needsAdaptation(base) && !adaptToCurrent && !needsAdaptation(pack.manifest))
        throw Error('ADAPTATION_REQUIRED');
      const [old] = await db.execute<SnapshotSize[]>(
        'SELECT id,size_bytes,extension_generation FROM mini_app_snapshots WHERE app_id=? ORDER BY created_at,id',
        [id]
      );
      let total = old.reduce((sum, r) => sum + r.size_bytes, pack.size);
      const protectedIds =
        total > snapshotBudget ? protectedExtensionSnapshots(old) : new Set<string>();
      for (const item of old) {
        if (total <= snapshotBudget) break;
        if (item.id === row.published_id || protectedIds.has(item.id) || this.pinned(item.id))
          continue;
        await db.execute('DELETE FROM mini_app_files WHERE snapshot_id=?', [item.id]);
        await db.execute('DELETE FROM mini_app_snapshots WHERE id=?', [item.id]);
        total -= item.size_bytes;
      }
      if (total > snapshotBudget) throw Error('APP_PACKAGE_LIMIT');
      const snapshot = randomUUID(),
        now = this.now();
      await saveFiles(db, id, snapshot, pack, now);
      await db.execute('UPDATE mini_apps SET draft_id=?,updated_at=? WHERE id=?', [
        snapshot,
        now,
        id
      ]);
      row.draft_id = snapshot;
      return {
        ...miniAppPointers(row),
        ...display(pack.manifest),
        needsAdaptation: needsAdaptation(pack.manifest)
      };
    });
  }
  async changeRelease(
    user: number,
    id: string,
    action: 'publish' | 'unpublish' | 'discard',
    draft: string,
    published: string | null,
    source: 'management' | 'agent' = 'management'
  ) {
    return withMysqlTransaction(this.pool, async (db) => {
      const row = await this.access.require(db, user, id, 'manage', true);
      const previous = row.published_id;
      if (source === 'agent' && row.organization_id !== null) throw Error('APP_REQUEST_INVALID');
      const repeated = action === 'publish' && row.published_id === draft;
      if (row.draft_id !== draft || (!repeated && row.published_id !== published))
        throw new MiniAppSnapshotConflict(miniAppPointers(row));
      const manifest = await readMiniAppManifest(
        db,
        id,
        action === 'discard' ? (published ?? draft) : draft
      );
      if (action === 'publish') {
        compatible(manifest);
        row.published_id = draft;
      } else {
        if (!published) throw Error('APP_NOT_PUBLISHED');
        if (action === 'unpublish') {
          // Old links must not regain access after a later publication.
          await db.execute('DELETE FROM mini_app_shares WHERE app_id=?', [id]);
          row.published_id = null;
        } else row.draft_id = published;
      }
      if (previous && previous !== row.published_id) {
        if (row.published_id && manifest.extension) {
          await db.execute(
            "UPDATE mini_app_snapshots SET extension_generation=? WHERE app_id=? AND id=? AND JSON_CONTAINS_PATH(manifest,'one','$.extension.entry')",
            [row.release_generation, id, previous]
          );
        } else {
          // Removing the extension or withdrawing the app ends the entire consent lineage.
          await db.execute(
            'UPDATE mini_app_snapshots SET extension_generation=NULL WHERE app_id=? AND extension_generation IS NOT NULL',
            [id]
          );
        }
      }
      // Browsers may miss intermediate releases, including A → B → A.
      await db.execute(
        'UPDATE mini_apps SET draft_id=?,published_id=?,release_generation=release_generation+?,updated_at=? WHERE id=?',
        [row.draft_id, row.published_id, Number(previous !== row.published_id), this.now(), id]
      );
      const [counts] = await db.execute<RowDataPacket[]>(
        'SELECT COUNT(*) AS total FROM mini_app_shares WHERE app_id=? AND expires_at>?',
        [id, this.now()]
      );
      return {
        ...miniAppPointers(row),
        ...display(manifest),
        activeShares: Number(counts[0]?.total)
      };
    });
  }
  private async metadata(db: PoolConnection, user: number, id: string, selected?: string) {
    const row = await this.access.require(db, user, id, 'manage');
    const snapshotId = selected ?? row.draft_id;
    const manifest = await readMiniAppManifest(db, id, snapshotId);
    return {
      ...miniAppPointers(row),
      ...display(manifest),
      snapshotId,
      needsAdaptation: needsAdaptation(manifest)
    };
  }
  async info(user: number, id: string, selected?: string) {
    return withMysqlTransaction(this.pool, (db) => this.metadata(db, user, id, selected));
  }
  async read(user: number, id: string, selected?: string) {
    return withMysqlTransaction(this.pool, async (db) => {
      const metadata = await this.metadata(db, user, id, selected);
      return { ...metadata, files: await this.readFiles(db, metadata.snapshotId) };
    });
  }
  async readPublished(user: number, id: string, snapshotId: string) {
    return withMysqlTransaction(this.pool, async (db) => {
      const row = await this.access.require(db, user, id, 'use');
      // Bind the download to the displayed release, never a draft or a retained extension.
      if (row.published_id !== snapshotId) throw Error('APP_SNAPSHOT_NOT_FOUND');
      return { files: await this.readFiles(db, snapshotId) };
    });
  }
  private async readFiles(db: PoolConnection, snapshotId: string) {
    const [rows] = await db.execute<RowDataPacket[]>(
      'SELECT path,content FROM mini_app_files WHERE snapshot_id=? ORDER BY path',
      [snapshotId]
    );
    return new Map<string, Buffer>(rows.map((r) => [r.path.toString(), r.content]));
  }
  async remove(user: number, id: string) {
    return withMysqlTransaction(this.pool, async (db) => {
      await this.access.require(db, user, id, 'manage', true);
      await this.access.removeGrants?.(db, id);
      await db.execute('UPDATE mini_apps SET deleted_at=? WHERE id=?', [this.now(), id]);
      await db.execute('DELETE FROM mini_app_retention WHERE app_id=?', [id]);
      await db.execute('DELETE FROM mini_app_policies WHERE app_id=?', [id]);
      await db.execute('DELETE FROM mini_app_shares WHERE app_id=?', [id]);
      await db.execute('DELETE FROM mini_app_bindings WHERE app_id=?', [id]);
      await db.execute('DELETE FROM mini_app_users WHERE app_id=?', [id]);
      await db.execute('DELETE FROM mini_app_indexes WHERE app_id=?', [id]);
      await db.execute('DELETE FROM mini_app_collections WHERE app_id=?', [id]);
      await db.execute('DELETE FROM mini_app_records WHERE app_id=?', [id]);
      await db.execute(
        'DELETE f FROM mini_app_files f JOIN mini_app_snapshots s ON s.id=f.snapshot_id WHERE s.app_id=?',
        [id]
      );
      await db.execute('DELETE FROM mini_app_snapshots WHERE app_id=?', [id]);
    });
  }
  async requireEnabled(user: number, id: string) {
    const row = await this.access.require(this.pool, user, id, 'use');
    if (row.enabled === 0) throw Error('APP_DISABLED');
  }
  /** Only the current release supplies public installation metadata. Never
   * resolve a caller-supplied snapshot or arbitrary asset path here. */
  async installation(id: string) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT s.manifest,f.content FROM mini_apps a
       JOIN mini_app_snapshots s ON s.app_id=a.id AND s.id=a.published_id
       LEFT JOIN mini_app_files f ON f.snapshot_id=s.id AND f.path=CAST(s.manifest->>'$.icon' AS BINARY) AND OCTET_LENGTH(f.content)<=524288
       WHERE a.id=? AND a.deleted_at IS NULL`,
      [id]
    );
    const row = rows[0];
    if (!row) return;
    const m = storedManifest(row.manifest);
    if (!m.app) throw Error('APP_ENTRY_UNAVAILABLE');
    const { name, shortName, themeColor, backgroundColor, icon } = m;
    return {
      name,
      locales: m.locales,
      shortName,
      themeColor,
      backgroundColor,
      icon,
      bytes: row.content as Buffer | null
    };
  }
  async available(user: number, id: string, source: string) {
    const [row] = await this.access.visible(this.pool, user, id);
    return (
      !!row &&
      (source === 'preview' ? row.canManage : row.enabled !== 0 && !!row.published_id) &&
      (source !== 'share' || row.canShare)
    );
  }
  async file(snapshot: string, path: string): Promise<Buffer | undefined> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT content FROM mini_app_files WHERE snapshot_id=? AND path=?',
      [snapshot, Buffer.from(path)]
    );
    return rows[0]?.content;
  }
  async admit<T>(
    user: number,
    id: string,
    preview: string | undefined,
    admit: (snapshot: string, m: MiniAppManifest) => T
  ) {
    return withMysqlTransaction(this.pool, async (db) => {
      const row = await this.access.require(db, user, id, preview ? 'manage' : 'use', true);
      if (!preview && row.enabled === 0) throw Error('APP_DISABLED');
      const snapshot = preview ?? row.published_id;
      if (!snapshot) throw Error('APP_NOT_PUBLISHED');
      const m = await readMiniAppManifest(db, id, snapshot);
      compatible(m);
      return admit(snapshot, m);
    });
  }
}
