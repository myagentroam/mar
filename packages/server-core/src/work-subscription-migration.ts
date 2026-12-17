import { createHash } from 'node:crypto';
import type { MysqlMigration } from './mysql-migration-contracts.js';
import { validateMysqlSchema } from './mysql-schema-support.js';

export const workSubscriptionTable = `CREATE TABLE \`work_subscriptions\` (
  \`id\` char(36) NOT NULL,
  \`user_id\` bigint unsigned NOT NULL,
  \`producer\` varchar(160) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  \`receiver\` varchar(40) NOT NULL,
  \`identity_key\` char(64) NOT NULL,
  \`context\` json NOT NULL,
  \`bound\` tinyint NOT NULL DEFAULT '0',
  \`signaled\` tinyint NOT NULL DEFAULT '0',
  \`lease_until\` bigint unsigned NOT NULL DEFAULT '0',
  \`expires_at\` bigint unsigned NOT NULL,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`work_subscription_owner\` (\`user_id\`,\`identity_key\`),
  KEY \`work_subscription_due\` (\`signaled\`,\`bound\`,\`lease_until\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`;
export const workSubscriptionMigration: MysqlMigration = {
  version: 60,
  name: 'work_subscriptions',
  checksum: createHash('sha256').update(workSubscriptionTable).digest('hex'),
  async up(connection) {
    await connection.query(
      workSubscriptionTable.replace('CREATE TABLE ', 'CREATE TABLE IF NOT EXISTS ')
    );
    await validateMysqlSchema(connection, { work_subscriptions: workSubscriptionTable });
  }
};
