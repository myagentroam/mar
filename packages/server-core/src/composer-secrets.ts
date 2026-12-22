import type { EnvironmentSecretScope } from './environment-secret-contracts.js';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import {
  lockMysqlUsers,
  lockMysqlWorkspace,
  withMysqlTransaction
} from './mysql-reference-store.js';
import { assertNameAndValue } from './secret-environment.js';

const LIFETIME_MS = 24 * 60 * 60 * 1000;
export type SecretTarget =
  | { nodeId: string; workspaceId: string }
  | { nodeId: string; conversationId: string }
  | { draftId: string };
type Environment = Readonly<Record<string, string>>;
function scope(target: SecretTarget) {
  if ('draftId' in target) return ['draft', '', target.draftId];
  return 'workspaceId' in target
    ? ['workspace', target.nodeId, target.workspaceId]
    : ['chat', target.nodeId, target.conversationId];
}
const predicate = 'user_id=? AND kind=? AND node_id=? AND target_id=?';
/** Values never leave the server through Composer. XML references are display metadata, not grants. */
export class ComposerSecrets {
  constructor(
    private readonly pool: Pool,
    private readonly now: () => number = Date.now
  ) {}
  async cleanup() {
    await this.pool.execute('DELETE FROM temporary_secrets WHERE expires_at<=?', [this.now()]);
  }
  private async rows(userId: number, target: SecretTarget, values: boolean) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id,name,expires_at${values ? ',secret_value' : ''} FROM temporary_secrets WHERE ${predicate} AND expires_at>? ORDER BY expires_at DESC,id`,
      [userId, ...scope(target), this.now()]
    );
    return rows;
  }
  async list(
    userId: number,
    target: SecretTarget,
    base: Readonly<Record<string, EnvironmentSecretScope>>
  ) {
    const rows = await this.rows(userId, target, false);
    const byName = new Map(rows.map((row) => [String(row.name), String(row.id)]));
    return [
      ...rows
        .filter((row) => !Object.hasOwn(base, row.name))
        .map((row) => ({
          name: String(row.name),
          temporaryId: String(row.id),
          expiresAt: Number(row.expires_at)
        })),
      ...Object.keys(base)
        .sort()
        .map((name) => ({
          name,
          scope: base[name],
          ...(byName.has(name) ? { shadowedTemporaryId: byName.get(name) } : {})
        }))
    ];
  }
  async create(
    userId: number,
    target: SecretTarget,
    base: Environment,
    input: { name?: string | undefined; value: string }
  ) {
    const name = input.name || `TMPKEY_${randomBytes(8).toString('hex')}`;
    assertNameAndValue(name, input.value);
    if (/^(?:MAR_|LD_|DYLD_|PATH$|NODE_OPTIONS$|BASH_ENV$|ENV$|__PROTO__$)/iu.test(name))
      throw new Error('SECRET_NAME_INVALID');
    return withMysqlTransaction(this.pool, async (connection) => {
      await lockMysqlUsers(connection, [userId], true);
      if ('workspaceId' in target)
        await lockMysqlWorkspace(connection, target.workspaceId, target.nodeId);
      await connection.execute('DELETE FROM temporary_secrets WHERE user_id=? AND expires_at<=?', [
        userId,
        this.now()
      ]);
      const [existing] = await connection.execute<RowDataPacket[]>(
        `SELECT id FROM temporary_secrets WHERE ${predicate} AND name=?`,
        [userId, ...scope(target), name]
      );
      if (Object.hasOwn(base, name) || existing.length) throw new Error('SECRET_ALREADY_EXISTS');
      const temporaryId = randomUUID(),
        expiresAt = this.now() + LIFETIME_MS;
      await connection.execute(
        'INSERT INTO temporary_secrets (id,user_id,kind,node_id,target_id,name,secret_value,expires_at) VALUES (?,?,?,?,?,?,?,?)',
        [temporaryId, userId, ...scope(target), name, input.value, expiresAt]
      );
      return { name, temporaryId, expiresAt };
    });
  }
  async remove(userId: number, target: SecretTarget, id: string) {
    await this.pool.execute(`DELETE FROM temporary_secrets WHERE ${predicate} AND id=?`, [
      userId,
      ...scope(target),
      id
    ]);
  }
  async bindDraft(
    userId: number,
    draftId: string,
    target: { nodeId: string; conversationId: string }
  ) {
    await this.pool.execute(
      `UPDATE temporary_secrets SET kind=?,node_id=?,target_id=? WHERE ${predicate} AND expires_at>?`,
      [...scope(target), userId, ...scope({ draftId }), this.now()]
    );
  }
  async resolve(
    userId: number,
    target: Exclude<SecretTarget, { draftId: string }>,
    base: Environment
  ) {
    const rows = await this.rows(userId, target, true);
    return Object.fromEntries(
      rows
        .filter((row) => !Object.hasOwn(base, row.name))
        .map((row) => [String(row.name), String(row.secret_value)])
    );
  }
}
