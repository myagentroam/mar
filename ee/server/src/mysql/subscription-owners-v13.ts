import { createHash } from 'node:crypto';
import {
  CODEX_CREDENTIAL_SETTING_KEY,
  normalizeCredentialName,
  parseCredentialDocument
} from '@myagentroam/server-core/credential-document';
import type { MysqlMigrationConnection } from '@myagentroam/server-core/mysql-migration-contracts';

const readDocument = 'SELECT setting_value FROM system_settings WHERE setting_key=? FOR UPDATE';
const readOwner = 'SELECT id FROM users WHERE is_fixed_admin=TRUE FOR SHARE';
const writeDocument =
  'UPDATE system_settings SET setting_value=CAST(? AS JSON),updated_at=? WHERE setting_key=?';

/** Move existing subscriptions once, without changing credential references or grants. */
export const subscriptionOwnersV13 = {
  name: 'personal_subscription_owners',
  version: 13,
  minimumCoreVersion: 69,
  checksum: createHash('sha256')
    .update(
      JSON.stringify([readDocument, readOwner, writeDocument, 'personal-v3-reserve-names-v1'])
    )
    .digest('hex'),
  async up(connection: MysqlMigrationConnection) {
    await connection.query('START TRANSACTION');
    try {
      const [rows] = await connection.execute(readDocument, [CODEX_CREDENTIAL_SETTING_KEY]);
      if (!Array.isArray(rows)) throw new Error('CODEX_CREDENTIAL_STORE_INVALID');
      if (rows.length) await transfer(connection, rows[0].setting_value);
      await connection.query('COMMIT');
    } catch (error) {
      await connection.query('ROLLBACK');
      throw error;
    }
  }
} as const;

async function transfer(connection: MysqlMigrationConnection, raw: unknown) {
  const document = parseCredentialDocument(raw);
  const moving = document.credentials.filter((c) => c.ownership.ownerType === 'ORGANIZATION');
  if (!moving.length) return;
  const [admins] = await connection.query(readOwner);
  if (!Array.isArray(admins) || admins.length !== 1)
    throw new Error('SERVER_DATABASE_FIXED_ADMIN_INVALID');
  const ownerUserId = Number(admins[0].id);
  if (!Number.isSafeInteger(ownerUserId) || ownerUserId <= 0)
    throw new Error('SERVER_DATABASE_FIXED_ADMIN_INVALID');
  const used = new Set(
    document.credentials
      .filter(
        (c) => c.ownership.ownerType === 'PERSONAL' && c.ownership.ownerUserId === ownerUserId
      )
      .map((c) => normalizeCredentialName(c.name))
  );
  // Reserve original names before assigning suffixes so a collision cannot displace a later entry.
  const reserved = new Set([...used, ...moving.map((c) => normalizeCredentialName(c.name))]);
  const now = Date.now();
  for (const credential of moving) {
    const original = credential.name;
    if (used.has(normalizeCredentialName(original))) {
      let index = 2;
      do {
        const suffix = ' (' + index++ + ')';
        const prefix = original
          .slice(0, 128 - suffix.length)
          .replace(/[\uD800-\uDBFF]$/, '')
          .trimEnd();
        credential.name = prefix + suffix;
      } while (reserved.has(normalizeCredentialName(credential.name)));
      reserved.add(normalizeCredentialName(credential.name));
    }
    used.add(normalizeCredentialName(credential.name));
    credential.ownership = { ownerType: 'PERSONAL', ownerUserId };
    credential.revision++;
    credential.updatedAt = now;
  }
  const serialized = JSON.stringify(document);
  parseCredentialDocument(serialized);
  await connection.execute(writeDocument, [serialized, now, CODEX_CREDENTIAL_SETTING_KEY]);
}
