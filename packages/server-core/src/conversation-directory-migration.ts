import { createHash } from 'node:crypto';
import type { MysqlMigration } from './mysql-migration-contracts.js';
import { validateMysqlSchema } from './mysql-schema-support.js';

/** Owns the Server-only project, directory, create-intent, and deletion-version tables. */
export const CONVERSATION_DIRECTORY_SCHEMA = {
  conversation_projects: `CREATE TABLE \`conversation_projects\` (
  \`id\` varchar(160) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  \`owner_user_id\` bigint unsigned NOT NULL,
  \`name\` varchar(128) NOT NULL,
  \`pinned_at\` bigint DEFAULT NULL,
  \`created_at\` bigint NOT NULL,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`conversation_projects_owner_name\` (\`owner_user_id\`,\`name\`),
  KEY \`conversation_projects_owner_sort\` (\`owner_user_id\`,\`pinned_at\`,\`created_at\`,\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
  conversation_directory: `CREATE TABLE \`conversation_directory\` (
  \`user_id\` bigint unsigned NOT NULL,
  \`node_id\` varchar(160) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  \`conversation_id\` varchar(160) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  \`template_id\` varchar(160) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  \`template_name\` varchar(128) NOT NULL,
  \`title\` varchar(160) NOT NULL,
  \`title_source\` enum('DEFAULT','AUTO','CUSTOM') NOT NULL,
  \`title_final\` tinyint(1) NOT NULL DEFAULT '0',
  \`pinned_at\` bigint DEFAULT NULL,
  \`created_at\` bigint NOT NULL,
  \`last_activity_at\` bigint NOT NULL,
  \`updated_at\` bigint NOT NULL,
  \`project_id\` varchar(160) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL,
  \`source_version\` bigint unsigned NOT NULL,
  \`directory_version\` bigint unsigned NOT NULL,
  PRIMARY KEY (\`user_id\`,\`node_id\`,\`conversation_id\`),
  KEY \`conversation_directory_owner_sort\` (\`user_id\`,\`pinned_at\`,\`created_at\`,\`node_id\`,\`conversation_id\`),
  KEY \`conversation_directory_latest\` (\`user_id\`,\`created_at\`,\`node_id\`,\`conversation_id\`),
  KEY \`conversation_directory_project_sort\` (\`user_id\`,\`project_id\`,\`pinned_at\`,\`created_at\`,\`node_id\`,\`conversation_id\`),
  KEY \`conversation_directory_template\` (\`user_id\`,\`node_id\`,\`template_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
  conversation_directory_tombstones: `CREATE TABLE \`conversation_directory_tombstones\` (
  \`user_id\` bigint unsigned NOT NULL,
  \`node_id\` varchar(160) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  \`conversation_id\` varchar(160) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  \`source_version\` bigint unsigned NOT NULL,
  \`directory_version\` bigint unsigned NOT NULL,
  PRIMARY KEY (\`user_id\`,\`node_id\`,\`conversation_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
  conversation_create_intents: `CREATE TABLE \`conversation_create_intents\` (
  \`user_id\` bigint unsigned NOT NULL,
  \`node_id\` varchar(160) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  \`client_request_id\` varchar(160) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  \`template_id\` varchar(160) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
  \`project_id\` varchar(160) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL,
  \`conversation_id\` varchar(160) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL,
  \`pending_attempts\` int unsigned NOT NULL DEFAULT '1',
  \`created_at\` bigint NOT NULL,
  PRIMARY KEY (\`user_id\`,\`node_id\`,\`client_request_id\`),
  UNIQUE KEY \`conversation_create_intents_conversation\` (\`user_id\`,\`node_id\`,\`conversation_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`
} as const;

const checksum = createHash('sha256')
  .update(JSON.stringify(CONVERSATION_DIRECTORY_SCHEMA))
  .digest('hex');

export const CONVERSATION_DIRECTORY_MIGRATION: MysqlMigration = {
  version: 56,
  name: 'conversation_directory',
  checksum,
  up: async (connection) => {
    for (const [table, statement] of Object.entries(CONVERSATION_DIRECTORY_SCHEMA)) {
      await connection.query(statement.replace(/^CREATE TABLE /u, 'CREATE TABLE IF NOT EXISTS '));
      await validateMysqlSchema(connection, { [table]: statement });
    }
  }
};
