/** Frozen Core v66 table definitions. App snapshots are immutable; the two
 * pointers are the only mutable release state. No physical foreign keys. */
export const miniAppMysqlSchema = {
  mini_apps: `CREATE TABLE \`mini_apps\` (
  \`id\` char(36) NOT NULL,
  \`owner_user_id\` bigint unsigned DEFAULT NULL,
  \`organization_id\` bigint unsigned DEFAULT NULL,
  \`creation_id\` char(36) NOT NULL,
  \`creator_id\` bigint unsigned NOT NULL,
  \`creation_digest\` char(64) NOT NULL,
  \`initial_id\` char(36) NOT NULL,
  \`draft_id\` char(36) NOT NULL,
  \`published_id\` char(36) DEFAULT NULL,
  \`created_at\` bigint NOT NULL,
  \`updated_at\` bigint NOT NULL,
  \`deleted_at\` bigint DEFAULT NULL,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`mini_app_creation\` (\`creator_id\`,\`creation_id\`),
  KEY \`mini_app_owner\` (\`owner_user_id\`,\`updated_at\`),
  KEY \`mini_app_org\` (\`organization_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
  mini_app_snapshots: `CREATE TABLE \`mini_app_snapshots\` (
  \`id\` char(36) NOT NULL,
  \`app_id\` char(36) NOT NULL,
  \`manifest\` json NOT NULL,
  \`size_bytes\` int unsigned NOT NULL,
  \`created_at\` bigint NOT NULL,
  PRIMARY KEY (\`id\`),
  KEY \`mini_app_history\` (\`app_id\`,\`created_at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
  mini_app_files: `CREATE TABLE \`mini_app_files\` (
  \`snapshot_id\` char(36) NOT NULL,
  \`path\` varbinary(512) NOT NULL,
  \`content\` mediumblob NOT NULL,
  PRIMARY KEY (\`snapshot_id\`,\`path\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
  mini_app_users: `CREATE TABLE \`mini_app_users\` (
  \`user_id\` bigint unsigned NOT NULL,
  \`app_id\` char(36) NOT NULL,
  \`enabled\` tinyint(1) DEFAULT NULL,
  \`pin_order\` int DEFAULT NULL,
  \`settings\` json DEFAULT NULL,
  \`settings_revision\` bigint unsigned NOT NULL DEFAULT '0',
  \`revision\` bigint unsigned NOT NULL DEFAULT '0',
  \`absent_revision\` bigint unsigned NOT NULL DEFAULT '0',
  PRIMARY KEY (\`user_id\`,\`app_id\`),
  KEY \`mini_app_members\` (\`app_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
  mini_app_data: `CREATE TABLE \`mini_app_data\` (
  \`user_id\` bigint unsigned NOT NULL,
  \`app_id\` char(36) NOT NULL,
  \`data_key\` varbinary(512) NOT NULL,
  \`value_json\` mediumblob,
  \`revision\` bigint unsigned NOT NULL,
  \`updated_at\` bigint NOT NULL,
  PRIMARY KEY (\`user_id\`,\`app_id\`,\`data_key\`),
  KEY \`mini_app_revisions\` (\`user_id\`,\`app_id\`,\`revision\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`
} as const;
