import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import {
  userApiKeyMetadataSchema,
  type UserApiKey,
  type UserApiKeyCreate,
  type UserApiKeyMetadata
} from '@myagentroam/protocol';

const digest = (value: string) => createHash('sha256').update(value).digest();
const issue = () => 'mar_user_' + randomBytes(32).toString('base64url');
function metadata(row: RowDataPacket) {
  const data: unknown = row['metadata'];
  return userApiKeyMetadataSchema.parse(typeof data === 'string' ? JSON.parse(data) : data);
}

/** Personal keys authenticate a user, never a resource. Business routes still own authorization. */
export class UserApiKeyService {
  constructor(
    private readonly pool: Pool,
    private readonly now = Date.now
  ) {}

  async list(userId: number): Promise<UserApiKey[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      'SELECT id,name,metadata,created_at,expires_at,revoked_at FROM user_api_keys WHERE user_id=? ORDER BY created_at DESC,id',
      [userId]
    );
    return rows.map((row) => ({
      id: String(row['id']),
      name: String(row['name']),
      metadata: metadata(row),
      createdAt: Number(row['created_at']),
      expiresAt: row['expires_at'] === null ? null : Number(row['expires_at']),
      revokedAt: row['revoked_at'] === null ? null : Number(row['revoked_at'])
    }));
  }

  async create(userId: number, input: UserApiKeyCreate) {
    const createdAt = this.now();
    if (input.expiresAt !== null && input.expiresAt <= createdAt)
      throw new Error('USER_API_KEY_INVALID');
    const secret = issue();
    const key = { ...input, id: randomUUID(), createdAt, revokedAt: null };
    const [result] = await this.pool.execute<ResultSetHeader>(
      `INSERT INTO user_api_keys(id,user_id,name,digest,metadata,created_at,expires_at)
       SELECT ?,id,?,?,?,?,? FROM users WHERE id=? AND enabled=1 AND must_change_password=0 AND access_invalid_before<? FOR SHARE`,
      [
        key.id,
        key.name,
        digest(secret),
        JSON.stringify(key.metadata),
        createdAt,
        key.expiresAt,
        userId,
        createdAt
      ]
    );
    if (!result.affectedRows) throw new Error('USER_API_KEY_INVALID');
    return { key, secret };
  }

  async rotate(userId: number, id: string) {
    const secret = issue();
    const [result] = await this.pool.execute<ResultSetHeader>(
      `UPDATE user_api_keys SET digest=? WHERE id=? AND user_id=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)`,
      [digest(secret), id, userId, this.now()]
    );
    if (!result.affectedRows) throw new Error('USER_API_KEY_NOT_FOUND');
    return { secret };
  }

  async revoke(userId: number, id: string) {
    const [result] = await this.pool.execute<ResultSetHeader>(
      'UPDATE user_api_keys SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL',
      [this.now(), id, userId]
    );
    if (!result.affectedRows) throw new Error('USER_API_KEY_NOT_FOUND');
  }

  async authenticate(
    header: string
  ): Promise<{ userId: number; isFixedAdmin: boolean; metadata: UserApiKeyMetadata } | undefined> {
    if (!/^Bearer mar_user_[A-Za-z0-9_-]{43}$/u.test(header)) return;
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT k.user_id,k.metadata,u.is_fixed_admin FROM user_api_keys k JOIN users u ON u.id=k.user_id
       WHERE k.digest=? AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at>?)
       AND u.enabled=1 AND u.must_change_password=0`,
      [digest(header.slice(7)), this.now()]
    );
    const row = rows[0];
    if (row)
      return {
        userId: Number(row['user_id']),
        isFixedAdmin: Boolean(row['is_fixed_admin']),
        metadata: metadata(row)
      };
  }
}
