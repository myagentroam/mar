import { createHash } from 'node:crypto';
import type { MysqlMigration } from './mysql-migration-contracts.js';
import { validateMysqlSchema } from './mysql-schema-support.js';

export const personalAgentTable = `CREATE TABLE \`personal_agents\` (
  \`user_id\` bigint unsigned NOT NULL,
  \`revision\` bigint unsigned NOT NULL,
  \`node_id\` varchar(160) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL,
  \`conversation_id\` varchar(160) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL,
  PRIMARY KEY (\`user_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`;
export const personalAgentMigration: MysqlMigration = {
  version: 59,
  name: 'personal_agent_binding',
  checksum: createHash('sha256').update(personalAgentTable).digest('hex'),
  async up(connection) {
    await connection.query(
      personalAgentTable.replace('CREATE TABLE ', 'CREATE TABLE IF NOT EXISTS ')
    );
    await validateMysqlSchema(connection, { personal_agents: personalAgentTable });
  }
};
