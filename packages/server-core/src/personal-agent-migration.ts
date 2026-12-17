import { createHash } from 'node:crypto';
import type { MysqlMigration } from './mysql-migration-contracts.js';
import { validateMysqlSchema } from './mysql-schema-support.js';

export const personalAgentTableV59 = `CREATE TABLE \`personal_agents\` (
  \`user_id\` bigint unsigned NOT NULL,
  \`revision\` bigint unsigned NOT NULL,
  \`node_id\` varchar(160) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL,
  \`conversation_id\` varchar(160) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL,
  PRIMARY KEY (\`user_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`;
export const personalAgentTable = `CREATE TABLE \`personal_agents\` (
  \`user_id\` bigint unsigned NOT NULL,
  \`revision\` bigint unsigned NOT NULL,
  \`node_id\` varchar(160) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL,
  \`conversation_id\` varchar(160) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL,
  \`auto_handle\` tinyint(1) NOT NULL DEFAULT '0',
  \`auto_revision\` bigint unsigned NOT NULL DEFAULT '0',
  PRIMARY KEY (\`user_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`;

export const personalAgentMigration: MysqlMigration = {
  version: 59,
  name: 'personal_agent_binding',
  checksum: createHash('sha256').update(personalAgentTableV59).digest('hex'),
  async up(connection) {
    await connection.query(
      personalAgentTableV59.replace('CREATE TABLE ', 'CREATE TABLE IF NOT EXISTS ')
    );
    await validateMysqlSchema(connection, { personal_agents: personalAgentTableV59 });
  }
};

const PERSONAL_AGENT_PREFERENCE_COLUMNS = [
  {
    name: 'auto_handle',
    type: 'tinyint(1)',
    definition: "ADD COLUMN auto_handle tinyint(1) NOT NULL DEFAULT '0'"
  },
  {
    name: 'auto_revision',
    type: 'bigint unsigned',
    definition: "ADD COLUMN auto_revision bigint unsigned NOT NULL DEFAULT '0'"
  }
] as const;

export const personalAgentPreferenceMigration: MysqlMigration = {
  version: 61,
  name: 'personal_agent_auto_handle_preference',
  checksum: createHash('sha256')
    .update(JSON.stringify(PERSONAL_AGENT_PREFERENCE_COLUMNS))
    .digest('hex'),
  async up(connection) {
    const [rows] = (await connection.execute(
      `SELECT COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='personal_agents'
         AND COLUMN_NAME IN ('auto_handle','auto_revision')`
    )) as [readonly Record<string, unknown>[], unknown];
    const present = new Map(rows.map((row) => [String(row['COLUMN_NAME']), row]));
    const missing: string[] = [];
    for (const column of PERSONAL_AGENT_PREFERENCE_COLUMNS) {
      const row = present.get(column.name);
      if (row === undefined) {
        missing.push(column.definition);
        continue;
      }
      if (
        row['COLUMN_TYPE'] !== column.type ||
        row['IS_NULLABLE'] !== 'NO' ||
        String(row['COLUMN_DEFAULT']) !== '0'
      )
        throw new Error('SERVER_DATABASE_SCHEMA_INVALID');
    }
    if (missing.length > 0)
      await connection.execute(`ALTER TABLE personal_agents ${missing.join(', ')}`);
    await validateMysqlSchema(connection, { personal_agents: personalAgentTable });
  }
};
