import { createMysqlBaselineMigration } from './mysql-schema-support.js';

// These tables start empty. The old Node store and Server card index are not import sources.
export const AUTOMATION_SCHEMA = {
  workspace_automations: `CREATE TABLE \`workspace_automations\` (
  \`id\` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`node_id\` varchar(128) NOT NULL,
  \`workspace_id\` varchar(128) NOT NULL,
  \`owner_user_id\` bigint unsigned NOT NULL,
  \`session_id\` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL,
  \`configuration\` json NOT NULL,
  \`enabled\` tinyint(1) NOT NULL,
  \`webhook_enabled\` tinyint(1) NOT NULL,
  \`webhook_generation\` bigint unsigned NOT NULL,
  \`revision\` bigint unsigned NOT NULL,
  \`next_run_at\` bigint DEFAULT NULL,
  \`created_at\` bigint NOT NULL,
  \`updated_at\` bigint NOT NULL,
  PRIMARY KEY (\`id\`),
  KEY \`workspace_automations_scope\` (\`node_id\`,\`workspace_id\`,\`id\`),
  KEY \`workspace_automations_session\` (\`workspace_id\`,\`session_id\`,\`next_run_at\`),
  KEY \`workspace_automations_owner\` (\`owner_user_id\`,\`id\`),
  KEY \`workspace_automations_due\` (\`next_run_at\`,\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
  workspace_automation_runs: `CREATE TABLE \`workspace_automation_runs\` (
  \`id\` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`task_id\` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`revision\` bigint unsigned NOT NULL,
  \`due_at\` bigint NOT NULL,
  \`trigger_key\` varchar(48) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`expires_at\` bigint DEFAULT NULL,
  \`admission_pending\` tinyint(1) NOT NULL DEFAULT '0',
  \`webhook_channel\` enum('github','gitlab') DEFAULT NULL,
  \`delivery_id\` varchar(128) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
  \`snapshot\` json NOT NULL,
  \`status\` enum('CLAIMED','WAITING','SUBMITTING','SUBMITTED','SUCCEEDED','SKIPPED','FAILED','CANCELLED') NOT NULL,
  \`code\` varchar(128) DEFAULT NULL,
  \`session_id\` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL,
  \`run_id\` varchar(128) DEFAULT NULL,
  \`queue_item_id\` varchar(128) DEFAULT NULL,
  \`started_at\` bigint DEFAULT NULL,
  \`ended_at\` bigint DEFAULT NULL,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`workspace_automation_runs_trigger\` (\`task_id\`,\`trigger_key\`),
  KEY \`workspace_automation_runs_task\` (\`task_id\`,\`due_at\`,\`id\`),
  KEY \`workspace_automation_runs_admission\` (\`task_id\`,\`admission_pending\`),
  KEY \`workspace_automation_runs_delivery\` (\`task_id\`,\`webhook_channel\`,\`delivery_id\`),
  KEY \`workspace_automation_runs_pending\` (\`status\`,\`expires_at\`,\`id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
  workspace_automation_proposals: `CREATE TABLE \`workspace_automation_proposals\` (
  \`id\` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`task_id\` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`proposed_by_user_id\` bigint unsigned NOT NULL,
  \`base_revision\` bigint unsigned NOT NULL,
  \`patch\` json NOT NULL,
  \`created_at\` bigint NOT NULL,
  PRIMARY KEY (\`id\`),
  KEY \`workspace_automation_proposals_task\` (\`task_id\`,\`created_at\`,\`id\`),
  KEY \`workspace_automation_proposals_author\` (\`proposed_by_user_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
  workspace_automation_deliveries: `CREATE TABLE \`workspace_automation_deliveries\` (
  \`task_id\` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`channel\` enum('github','gitlab') NOT NULL,
  \`delivery_id\` varchar(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`accepted\` tinyint(1) NOT NULL DEFAULT '0',
  PRIMARY KEY (\`task_id\`,\`channel\`,\`delivery_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
  workspace_automation_removed_sessions: `CREATE TABLE \`workspace_automation_removed_sessions\` (
  \`node_id\` varchar(128) NOT NULL,
  \`workspace_id\` varchar(128) NOT NULL,
  \`session_id\` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (\`node_id\`,\`workspace_id\`,\`session_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
  workspace_automation_session_pins: `CREATE TABLE \`workspace_automation_session_pins\` (
  \`node_id\` varchar(128) NOT NULL,
  \`workspace_id\` varchar(128) NOT NULL,
  \`session_id\` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  \`receipt_id\` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`retry_at\` bigint NOT NULL,
  PRIMARY KEY (\`node_id\`,\`workspace_id\`,\`session_id\`),
  KEY \`workspace_automation_pins_retry\` (\`retry_at\`,\`receipt_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`
};

export const AUTOMATION_SCHEMA_MIGRATION = createMysqlBaselineMigration(
  'workspace_automations',
  AUTOMATION_SCHEMA,
  undefined,
  51
);
