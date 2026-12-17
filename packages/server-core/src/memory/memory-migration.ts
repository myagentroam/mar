import { createHash } from 'node:crypto';
import baseline from '../mysql-core-schema-v46.json' with { type: 'json' };
import type { MysqlMigration } from '../mysql-migration-contracts.js';
import { normalizeMysqlTableDefinition, validateMysqlSchema } from '../mysql-schema-support.js';

const source = `  \`user_id\` bigint unsigned NOT NULL,
  \`node_id\` varchar(160) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  \`conversation_id\` varchar(160) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,`;
const end = ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci';
export const memoryTables = {
  conversation_memory: `CREATE TABLE \`conversation_memory\` (
  \`user_id\` bigint unsigned NOT NULL,
  \`revision\` bigint unsigned NOT NULL,
  \`summary\` mediumblob NOT NULL,
  PRIMARY KEY (\`user_id\`)
${end}`,
  conversation_memory_sources: `CREATE TABLE \`conversation_memory_sources\` (
${source}
  \`progress_id\` char(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  \`position\` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL,
  \`upper_bound\` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL,
  \`source_version\` bigint unsigned NOT NULL DEFAULT '0',
  \`pending\` tinyint(1) NOT NULL DEFAULT '0',
  \`updated_at\` bigint NOT NULL,
  PRIMARY KEY (\`user_id\`,\`node_id\`,\`conversation_id\`),
  KEY \`memory_pending\` (\`pending\`,\`updated_at\`)
${end}`,
  conversation_memory_cues: `CREATE TABLE \`conversation_memory_cues\` (
${source}
  \`id\` char(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  \`body\` blob NOT NULL,
  \`occurred_at\` bigint NOT NULL,
  \`reviewed_at\` bigint NOT NULL,
  \`term_count\` smallint unsigned NOT NULL,
  PRIMARY KEY (\`user_id\`,\`id\`),
  KEY \`memory_source\` (\`user_id\`,\`node_id\`,\`conversation_id\`)
${end}`,
  conversation_memory_terms: `CREATE TABLE \`conversation_memory_terms\` (
  \`user_id\` bigint unsigned NOT NULL,
  \`term\` varchar(96) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  \`cue_id\` char(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  PRIMARY KEY (\`user_id\`,\`term\`,\`cue_id\`),
  KEY \`memory_term_owner\` (\`user_id\`,\`cue_id\`)
${end}`
};
export const usageWithServer = baseline.model_usage_records.replace(
  '`source_node_id` varchar(256) NOT NULL',
  '`source_node_id` varchar(256) DEFAULT NULL'
);
const alter = 'ALTER TABLE model_usage_records MODIFY source_node_id varchar(256) DEFAULT NULL';
/** Each DDL can be resumed independently; never edit a released migration. */
export const memoryMigration: MysqlMigration = {
  version: 57,
  name: 'conversation_memory',
  checksum: createHash('sha256')
    .update(JSON.stringify(memoryTables) + alter)
    .digest('hex'),
  async up(connection) {
    for (const [table, sql] of Object.entries(memoryTables)) {
      await connection.query(sql.replace('CREATE TABLE ', 'CREATE TABLE IF NOT EXISTS '));
      await validateMysqlSchema(connection, { [table]: sql });
    }
    const [rows] = await connection.query('SHOW CREATE TABLE model_usage_records');
    const ddl = (rows as { 'Create Table': string }[])[0]?.['Create Table'];
    if (
      ddl &&
      normalizeMysqlTableDefinition(ddl) ===
        normalizeMysqlTableDefinition(baseline.model_usage_records)
    )
      await connection.query(alter);
    await validateMysqlSchema(connection, { model_usage_records: usageWithServer });
  }
};

const preferenceSql =
  "ALTER TABLE conversation_memory ADD COLUMN enabled tinyint(1) NOT NULL DEFAULT '1'";
export const personalMemoryTable = memoryTables.conversation_memory.replace(
  '  PRIMARY KEY',
  "  `enabled` tinyint(1) NOT NULL DEFAULT '1',\n  PRIMARY KEY"
);
export const memoryPreferenceMigration: MysqlMigration = {
  version: 58,
  name: 'personal_memory_enabled',
  checksum: createHash('sha256').update(preferenceSql).digest('hex'),
  async up(connection) {
    const [rows] = await connection.query('SHOW CREATE TABLE conversation_memory');
    const ddl = (rows as { 'Create Table': string }[])[0]!['Create Table'];
    if (
      normalizeMysqlTableDefinition(ddl) ===
      normalizeMysqlTableDefinition(memoryTables.conversation_memory)
    )
      await connection.query(preferenceSql);
    await validateMysqlSchema(connection, { conversation_memory: personalMemoryTable });
  }
};
