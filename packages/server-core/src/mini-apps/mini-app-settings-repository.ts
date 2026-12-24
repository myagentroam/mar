import { UserFieldCipher } from '../user-field-cipher.js';
import {
  applyMiniAppSettings,
  describeMiniAppSettings,
  readMiniAppSetting
} from './mini-app-setting-values.js';
import { MiniAppRevisionConflict } from './mini-app-access.js';
import {
  type MiniAppAccess,
  readMiniAppManifest,
  miniAppPointers,
  MiniAppSnapshotConflict
} from './mini-app-access.js';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { withMysqlTransaction, lockMysqlUsers } from '../mysql-reference-store.js';
/** Owns personal overrides and preferences, never source files or publication pointers. */
export class MiniAppSettingsRepository {
  private readonly cipher: UserFieldCipher;
  constructor(
    private readonly pool: Pool,
    key: Buffer,
    private readonly access: MiniAppAccess
  ) {
    this.cipher = new UserFieldCipher(key, 'mar:mini-app-settings:v1:encryption', 'APP_SETTINGS');
  }
  private decode(
    user: number,
    id: string,
    record: { sealed: string } | null | undefined
  ): ReturnType<typeof applyMiniAppSettings> {
    if (!record) return {};
    return JSON.parse(this.cipher.open(user, id, Buffer.from(record.sealed, 'base64')));
  }
  async clearSecrets(db: PoolConnection, user: number, id: string) {
    const [rows] = await db.execute<RowDataPacket[]>(
      'SELECT settings FROM mini_app_users WHERE user_id=? AND app_id=? FOR UPDATE',
      [user, id]
    );
    if (!rows.length) return;
    const personal = this.decode(user, id, rows[0]?.settings);
    for (const [key, item] of Object.entries(personal))
      if (item.type === 'secret') delete personal[key];
    await db.execute(
      'UPDATE mini_app_users SET settings=?,settings_revision=settings_revision+1 WHERE user_id=? AND app_id=?',
      [this.encode(user, id, personal), user, id]
    );
  }
  private encode(user: number, id: string, values: ReturnType<typeof applyMiniAppSettings>) {
    return JSON.stringify({
      sealed: this.cipher.seal(user, id, JSON.stringify(values)).toString('base64')
    });
  }
  async settings(
    user: number,
    id: string,
    draft: boolean,
    patch?: {
      chat?: { nodeId: string; conversationId: string } | null | undefined;
      revision: number;
      snapshotId: string;
      changes: Record<string, unknown>;
    }
  ) {
    return withMysqlTransaction(this.pool, async (db) => {
      if (patch) await lockMysqlUsers(db, [user]);
      const row = await this.access.require(db, user, id, draft ? 'manage' : 'use', !!patch);
      const selected = draft || !row.published_id ? row.draft_id : row.published_id;
      const m = await readMiniAppManifest(db, id, selected);
      const [records] = await db.execute<RowDataPacket[]>(
        'SELECT settings,settings_revision FROM mini_app_users WHERE user_id=? AND app_id=?',
        [user, id]
      );
      let personal = this.decode(user, id, records[0]?.settings),
        revision = Number(records[0]?.settings_revision ?? 0);
      const links = m.chat
        ? (
            await db.execute<RowDataPacket[]>(
              'SELECT node_id,conversation_id FROM mini_app_bindings WHERE user_id=? AND app_id=?',
              [user, id]
            )
          )[0]
        : [];
      let chat = links[0]
        ? { nodeId: links[0].node_id, conversationId: links[0].conversation_id }
        : null;
      if (patch) {
        if (patch.revision !== revision) throw new MiniAppRevisionConflict(revision);
        if (
          selected !== patch.snapshotId &&
          (patch.chat !== undefined || Object.values(patch.changes).some((v) => v !== null))
        )
          throw new MiniAppSnapshotConflict(miniAppPointers(row));
        if (patch.chat !== undefined && !m.chat) throw Error('CONFIG_UNDECLARED');
        const published =
          row.published_id && row.published_id !== selected
            ? (await readMiniAppManifest(db, id, row.published_id)).settings
            : undefined;
        personal = applyMiniAppSettings(personal, m.settings ?? {}, patch.changes, published);
        const encoded = this.encode(user, id, personal);
        await db.execute(
          'INSERT INTO mini_app_users(user_id,app_id,settings,settings_revision) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE settings=?,settings_revision=?',
          [user, id, encoded, revision + 1, encoded, revision + 1]
        );
        if (patch.chat !== undefined) {
          chat = patch.chat;
          await db.execute('DELETE FROM mini_app_bindings WHERE user_id=? AND app_id=?', [
            user,
            id
          ]);
          if (chat)
            await db.execute(
              'INSERT INTO mini_app_bindings (user_id,app_id,node_id,conversation_id) VALUES (?,?,?,?)',
              [user, id, chat.nodeId, chat.conversationId]
            );
        }
        revision++;
      }
      return {
        ...(m.chat ? { chat } : {}),
        snapshotId: selected,
        revision,
        ...describeMiniAppSettings(m.settings ?? {}, personal, row.defaults_json ?? {})
      };
    });
  }
  /** Defaults never contain account credentials, bindings or user overrides. */
  async defaults(
    user: number,
    id: string,
    patch?: {
      revision: number;
      snapshotId: string;
      changes: Record<string, unknown>;
      defaultEnabled: boolean;
      externalSharing: boolean;
    }
  ) {
    return withMysqlTransaction(this.pool, async (db) => {
      const row = await this.access.require(db, user, id, 'manage', !!patch);
      if (row.organization_id === null) throw Error('APP_NOT_FOUND');
      const snapshotId = row.published_id ?? row.draft_id;
      const { settings: fields = {} } = await readMiniAppManifest(db, id, snapshotId);
      let revision = Number(row.policy_revision),
        values = row.defaults_json ?? {};
      if (patch) {
        if (revision !== patch.revision) throw new MiniAppRevisionConflict(revision);
        if (snapshotId !== patch.snapshotId)
          throw new MiniAppSnapshotConflict(miniAppPointers(row));
        if (
          Object.entries(patch.changes).some(([k, v]) => v !== null && fields[k]?.type === 'secret')
        )
          throw Error('CONFIG_INVALID');
        values = applyMiniAppSettings(values, fields, patch.changes);
        await db.execute(
          'UPDATE mini_app_policies SET default_enabled=?,external_sharing=?,defaults_json=?,revision=? WHERE app_id=?',
          [patch.defaultEnabled, patch.externalSharing, JSON.stringify(values), ++revision, id]
        );
        if (row.external_sharing && !patch.externalSharing)
          await db.execute('DELETE FROM mini_app_shares WHERE app_id=?', [id]);
      }
      const form = describeMiniAppSettings(fields, values);
      return {
        ...form,
        items: form.items.filter((item) => item.field.type !== 'secret'),
        revision,
        snapshotId,
        defaultEnabled: patch?.defaultEnabled ?? !!row.default_enabled,
        externalSharing: patch?.externalSharing ?? !!row.external_sharing
      };
    });
  }
  async config(target: { appId: string; userId: number; snapshotId: string }, key: string) {
    const m = await readMiniAppManifest(this.pool, target.appId, target.snapshotId);
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT u.settings,p.defaults_json FROM mini_apps a LEFT JOIN mini_app_users u ON u.app_id=a.id AND u.user_id=? LEFT JOIN mini_app_policies p ON p.app_id=a.id WHERE a.id=?',
      [target.userId, target.appId]
    );
    return {
      value: readMiniAppSetting(
        m.settings ?? {},
        key,
        this.decode(target.userId, target.appId, rows[0]?.settings),
        rows[0]?.defaults_json ?? {}
      )
    };
  }
  async preferences(
    user: number,
    id: string,
    patch: { enabled?: boolean | null | undefined; pinOrder?: number | null | undefined }
  ) {
    return withMysqlTransaction(this.pool, async (db) => {
      await lockMysqlUsers(db, [user], patch.pinOrder !== undefined);
      const row = await this.access.require(db, user, id, 'use', true);
      const enabled = patch.enabled === undefined ? row.personal_enabled : patch.enabled;
      const effective = enabled === null ? row.default_enabled !== 0 : !!enabled;
      if (patch.pinOrder != null) {
        if (!row.published_id) throw Error('APP_NOT_PUBLISHED');
        const m = await readMiniAppManifest(db, id, row.published_id);
        if (!m.app && !m.widget) throw Error('APP_ENTRY_UNAVAILABLE');
      }
      // A move owns the user's order, not just the moving row. Compact gaps
      // from deleted apps and retain the relative order of disabled entries.
      let pin = row.pin_order;
      const position = patch.pinOrder;
      if (position !== undefined) {
        const [items] = await db.execute<RowDataPacket[]>(
          'SELECT app_id,pin_order FROM mini_app_users WHERE user_id=? AND pin_order IS NOT NULL ORDER BY pin_order,app_id FOR UPDATE',
          [user]
        );
        const remaining = items.filter((item) => item.app_id !== id);
        pin =
          position === null
            ? null
            : remaining.filter(
                (item) =>
                  item.pin_order < position ||
                  (item.pin_order === position &&
                    row.pin_order !== null &&
                    row.pin_order < position)
              ).length;
        for (const [index, item] of remaining.entries()) {
          const next = pin !== null && index >= pin ? index + 1 : index;
          if (next !== item.pin_order)
            await db.execute('UPDATE mini_app_users SET pin_order=? WHERE user_id=? AND app_id=?', [
              next,
              user,
              item.app_id
            ]);
        }
      }
      await db.execute(
        'INSERT INTO mini_app_users(user_id,app_id,enabled,pin_order) VALUES(?,?,?,?) ON DUPLICATE KEY UPDATE enabled=?,pin_order=?',
        [user, id, enabled, pin, enabled, pin]
      );
      return { enabled: effective, pinOrder: pin };
    });
  }
}
