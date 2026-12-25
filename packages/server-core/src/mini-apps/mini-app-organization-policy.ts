import type { PoolConnection } from 'mysql2/promise';
/** EE owns roles, license and membership. Core only uses the resulting organization scope. */
export type MiniAppOrganizations = (
  user: number,
  connection?: PoolConnection
) => Promise<{
  member: number | null;
  managed: readonly number[];
  granted?: readonly string[];
}>;
export const miniAppPolicySchema = {
  mini_app_retention: `CREATE TABLE \`mini_app_retention\` (
  \`user_id\` bigint unsigned NOT NULL,
  \`app_id\` char(36) NOT NULL,
  \`expires_at\` bigint NOT NULL,
  PRIMARY KEY (\`user_id\`,\`app_id\`),
  KEY \`mini_app_retention_expiry\` (\`expires_at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
  mini_app_policies: `CREATE TABLE \`mini_app_policies\` (
  \`app_id\` char(36) NOT NULL,
  \`members\` tinyint(1) NOT NULL DEFAULT '0',
  \`external_sharing\` tinyint(1) NOT NULL DEFAULT '0',
  \`default_enabled\` tinyint(1) NOT NULL DEFAULT '1',
  \`defaults_json\` json DEFAULT NULL,
  \`revision\` bigint unsigned NOT NULL DEFAULT '0',
  PRIMARY KEY (\`app_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`
};
