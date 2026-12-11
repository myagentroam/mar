import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { withMysqlTransaction } from './mysql-reference-store.js';

export interface AutomationWebhookScope {
  taskId: string;
  nodeId: string;
  workspaceId: string;
  ownerUserId: number;
  generation: number;
}

export const AUTOMATION_WEBHOOK_SECRETS_SQL = `CREATE TABLE \`automation_webhook_secrets\` (
  \`id\` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`task_id\` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`node_id\` varchar(128) NOT NULL,
  \`workspace_id\` varchar(128) NOT NULL,
  \`owner_user_id\` bigint unsigned NOT NULL,
  \`generation\` bigint NOT NULL,
  \`name\` varchar(160) DEFAULT NULL,
  \`encrypted_secret\` varbinary(160) NOT NULL,
  \`created_at\` bigint NOT NULL,
  PRIMARY KEY (\`id\`),
  KEY \`automation_webhook_secrets_scope\` (\`task_id\`,\`generation\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`;

interface SecretRow extends RowDataPacket {
  id: string;
  task_id: string;
  node_id: string;
  workspace_id: string;
  owner_user_id: number;
  generation: number;
  name: string | null;
  encrypted_secret: Buffer;
  created_at: number;
}
const metadata = (row: Pick<SecretRow, 'id' | 'name' | 'created_at'>) => ({
  id: row.id,
  name: row.name,
  createdAt: Number(row.created_at)
});
const whereScope =
  'task_id=? AND node_id=? AND workspace_id=? AND owner_user_id=? AND generation=?';
const scopeValues = (scope: AutomationWebhookScope) => [
  scope.taskId,
  scope.nodeId,
  scope.workspaceId,
  scope.ownerUserId,
  scope.generation
];

/** Server owns recoverable credentials, not automation settings or delivery state. */
export class AutomationWebhookStore {
  private readonly key: Buffer;
  constructor(
    private readonly pool: Pool,
    applicationKey: Buffer,
    private readonly now = Date.now
  ) {
    this.key = createHmac('sha256', applicationKey)
      .update('mar:automation-webhook:encryption:v1')
      .digest();
  }

  async list(scope: AutomationWebhookScope) {
    const [rows] = await this.pool.execute<SecretRow[]>(
      `SELECT id,name,created_at FROM automation_webhook_secrets WHERE ${whereScope} ORDER BY created_at DESC,id DESC`,
      scopeValues(scope)
    );
    return rows.map(metadata);
  }

  async create(scope: AutomationWebhookScope, name: string | null) {
    const id = randomUUID();
    const secret = `whsec_${randomBytes(32).toString('base64')}`;
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce);
    cipher.setAAD(Buffer.from(id));
    const encoded = Buffer.concat([
      nonce,
      cipher.update(secret),
      cipher.final(),
      cipher.getAuthTag()
    ]);
    const now = this.now();
    await withMysqlTransaction(this.pool, async (connection) => {
      // Serialize creation with task deletion and owner changes, not just route authorization.
      const [tasks] = await connection.execute<RowDataPacket[]>(
        `SELECT id FROM workspace_automations WHERE id=? AND node_id=? AND workspace_id=?
          AND owner_user_id=? AND webhook_generation=? FOR UPDATE`,
        scopeValues(scope)
      );
      if (tasks.length === 0) throw new Error('SCHEDULE_NOT_FOUND');
      await connection.execute(
        `INSERT INTO automation_webhook_secrets
        (id,task_id,node_id,workspace_id,owner_user_id,generation,name,encrypted_secret,created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
        [id, ...scopeValues(scope), name, encoded, now]
      );
    });
    return metadata({ id, name, created_at: now });
  }

  async reveal(scope: AutomationWebhookScope, id: string) {
    const [rows] = await this.pool.execute<SecretRow[]>(
      `SELECT id,encrypted_secret FROM automation_webhook_secrets WHERE ${whereScope} AND id=?`,
      [...scopeValues(scope), id]
    );
    return rows[0] === undefined ? undefined : this.decrypt(rows[0]);
  }

  async revoke(scope: AutomationWebhookScope, id: string): Promise<boolean> {
    const [result] = await this.pool.execute<ResultSetHeader>(
      `DELETE FROM automation_webhook_secrets WHERE ${whereScope} AND id=?`,
      [...scopeValues(scope), id]
    );
    return result.affectedRows === 1;
  }

  async remove(scope: AutomationWebhookScope): Promise<void> {
    await this.pool.execute(
      `DELETE FROM automation_webhook_secrets WHERE ${whereScope}`,
      scopeValues(scope)
    );
  }

  async matchingScope(
    taskId: string,
    matches: (secret: string) => boolean
  ): Promise<AutomationWebhookScope | undefined> {
    const [rows] = await this.pool.execute<SecretRow[]>(
      `SELECT id,node_id,workspace_id,owner_user_id,generation,encrypted_secret
      FROM automation_webhook_secrets WHERE task_id=? ORDER BY generation DESC`,
      [taskId]
    );
    for (const row of rows) {
      if (!matches(this.decrypt(row))) continue;
      return {
        taskId,
        nodeId: row.node_id,
        workspaceId: row.workspace_id,
        ownerUserId: Number(row.owner_user_id),
        generation: Number(row.generation)
      };
    }
    return undefined;
  }

  private decrypt(row: Pick<SecretRow, 'id' | 'encrypted_secret'>): string {
    const data = row.encrypted_secret;
    const decipher = createDecipheriv('aes-256-gcm', this.key, data.subarray(0, 12));
    decipher.setAAD(Buffer.from(row.id));
    decipher.setAuthTag(data.subarray(-16));
    return Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString(
      'utf8'
    );
  }
}
