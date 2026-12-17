import { workSubscriptionTable, workSubscriptionMigration } from './work-subscription-migration.js';
import {
  personalAgentTable,
  personalAgentMigration,
  personalAgentPreferenceMigration
} from './personal-agent-migration.js';
import {
  memoryPreferenceMigration,
  personalMemoryTable,
  memoryMigration,
  memoryTables,
  usageWithServer
} from './memory/memory-migration.js';
import apiSchema from './mysql-user-api-keys-schema-v10.json' with { type: 'json' };
import { AUTOMATION_WEBHOOK_SECRETS_SQL } from './automation-webhook-store.js';
import { AUTOMATION_SCHEMA, AUTOMATION_SCHEMA_MIGRATION } from './automation-schema.js';
import type { MysqlMigrationConnection } from './mysql-migration-contracts.js';
import {
  MODEL_USAGE_MIGRATION,
  MODEL_USAGE_CONFIGURATION_MIGRATION,
  MODEL_USAGE_QUERY_INDEX_MIGRATION
} from './model-usage-schema.js';
import schema from './mysql-core-schema-v1.json' with { type: 'json' };
import hostedSchema from './mysql-hosted-schema-v2.json' with { type: 'json' };
import gitSchema from './mysql-git-schema-v3.json' with { type: 'json' };
import workspaceGroupsSchema from './mysql-workspace-groups-schema-v4.json' with { type: 'json' };
import highDensityCompactionSchema from './mysql-high-density-compaction-schema-v5.json' with { type: 'json' };
import modelOrderSchema from './mysql-model-order-schema-v6.json' with { type: 'json' };
import fastModeSchema from './mysql-fast-mode-schema-v7.json' with { type: 'json' };
import modelResourcesSchema from './mysql-model-resources-schema-v8.json' with { type: 'json' };
import connectorSchema from './mysql-connector-overrides-schema-v9.json' with { type: 'json' };
import { MYSQL_PROMPT_COMPLETION_SCHEMA } from './mysql-prompt-completion-schema.js';
import { MYSQL_WEB_PUSH_SCHEMA } from './mysql-web-push-schema.js';
import {
  MYSQL_SESSION_SHARES_SCHEMA,
  MYSQL_SESSION_SHARES_CURRENT_SCHEMA
} from './mysql-session-shares-schema.js';
import {
  NOTIFICATION_CHANNELS_MIGRATION,
  AGENT_NOTIFICATION_KIND
} from './mysql-notification-channels-migration.js';
import { createMysqlBaselineMigration, type MysqlSchema } from './mysql-schema-support.js';
import { createHash } from 'node:crypto';
import { projectCredentialDocument } from './credential-document.js';
import {
  validateMysqlSchema,
  normalizeMysqlTableDefinition,
  mysqlSchemaWithoutForeignKeys,
  removeMysqlForeignKeys,
  validateMysqlReferences,
  assertMysqlNoForeignKeys
} from './mysql-schema-support.js';
import { mailTemplatesZhCN } from './i18n/mail-templates.zh-CN.js';
import { mailTemplatesEnUS } from './i18n/mail-templates.en-US.js';
import {
  MODEL_CONTEXT_GC_AUTOMATIC_MIGRATION,
  MODEL_CONTEXT_GC_MODE_MIGRATION,
  MODEL_SETTINGS_MIGRATION
} from './model-settings-migration.js';
import {
  CONVERSATION_DIRECTORY_MIGRATION,
  CONVERSATION_DIRECTORY_SCHEMA
} from './conversation-directory-migration.js';
import {
  SYSTEM_STATUS_MIGRATION,
  SYSTEM_STATUS_TIME_ZONE_MIGRATION,
  SYSTEM_STATUS_SCHEMA
} from './system-status/system-status-migration.js';

// Core v9 freezes the complete common installation schema. New changes must use Core v10+.
export const CORE_MYSQL_BASELINE_VERSION = 9;
export const CORE_MYSQL_SCHEMA_V9: MysqlSchema = {
  ...schema,
  ...hostedSchema,
  ...gitSchema,
  ...workspaceGroupsSchema,
  ...highDensityCompactionSchema,
  ...modelOrderSchema,
  ...fastModeSchema,
  ...modelResourcesSchema
};
const scheduleNotificationSql = `ALTER TABLE workbench_notifications MODIFY kind enum('run','approval','plan','user-input','schedule') NOT NULL`;
const MARCTL_MANAGEMENT_KEY_SQL =
  "UPDATE system_settings SET setting_key='marctl_management_key' WHERE setting_key='marmgr_management_key'";
const SERVICE_TIER_COLUMN =
  "enum('auto','default','flex','priority','fast','ultrafast') DEFAULT NULL";
const SERVICE_TIER_ADD_SQL = `ALTER TABLE mar_agent_models ADD COLUMN service_tier ${SERVICE_TIER_COLUMN}`;
const RESPONSES_ENCODING_DROP_SQL = 'ALTER TABLE mar_agent_models DROP COLUMN responses_encoding';
const HIGH_DENSITY_COMPACTION_DROP_SQL =
  'ALTER TABLE mar_agent_models DROP COLUMN high_density_compaction';
const SERVICE_TIER_BACKFILL_SQL = `UPDATE mar_agent_models SET service_tier = CASE
  WHEN fast_mode = 1 THEN 'priority'
  ELSE 'default'
  END WHERE service_tier IS NULL AND protocol = 'OPENAI_RESPONSES'`;
const MAIL_TEMPLATES_SQL = `CREATE TABLE \`mail_templates\` (
  \`id\` varchar(64) NOT NULL,
  \`kind\` enum('TEST','NOTIFICATION') NOT NULL,
  \`locale\` enum('zh-CN','en-US') NOT NULL,
  \`name\` varchar(128) NOT NULL,
  \`subject\` varchar(256) NOT NULL,
  \`body\` text NOT NULL,
  \`revision\` bigint NOT NULL DEFAULT '1',
  \`is_default\` tinyint(1) NOT NULL DEFAULT '0',
  \`created_at\` bigint NOT NULL,
  \`updated_at\` bigint NOT NULL,
  PRIMARY KEY (\`id\`),
  KEY \`mail_templates_kind\` (\`kind\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`;
const MAIL_DELIVERIES_SQL = `CREATE TABLE \`mail_deliveries\` (
  \`source_key\` char(64) NOT NULL,
  \`payload_hash\` char(64) NOT NULL,
  \`user_id\` bigint unsigned NOT NULL,
  \`node_id\` varchar(128) NOT NULL,
  \`execution_id\` varchar(128) NOT NULL,
  \`call_id\` varchar(128) NOT NULL,
  \`status\` enum('UNKNOWN','SENT') NOT NULL DEFAULT 'UNKNOWN',
  \`created_at\` bigint NOT NULL,
  PRIMARY KEY (\`source_key\`),
  KEY \`mail_deliveries_user_execution\` (\`user_id\`,\`execution_id\`),
  CONSTRAINT \`mail_deliveries_user_fk\` FOREIGN KEY (\`user_id\`) REFERENCES \`users\` (\`id\`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`;
const LEGACY_DEFAULT_MAIL_TEMPLATES = [
  { id: 'test-zh-CN', kind: 'TEST', locale: 'zh-CN', ...mailTemplatesZhCN.test },
  { id: 'test-en-US', kind: 'TEST', locale: 'en-US', ...mailTemplatesEnUS.test },
  {
    id: 'notification-zh-CN',
    kind: 'NOTIFICATION',
    locale: 'zh-CN',
    ...mailTemplatesZhCN.legacyNotification
  },
  {
    id: 'notification-en-US',
    kind: 'NOTIFICATION',
    locale: 'en-US',
    ...mailTemplatesEnUS.legacyNotification
  }
] as const;
const DEFAULT_MAIL_TEMPLATES = [
  { id: 'test-zh-CN', kind: 'TEST', locale: 'zh-CN', ...mailTemplatesZhCN.test },
  { id: 'test-en-US', kind: 'TEST', locale: 'en-US', ...mailTemplatesEnUS.test },
  {
    id: 'notification-zh-CN',
    kind: 'NOTIFICATION',
    locale: 'zh-CN',
    ...mailTemplatesZhCN.notification
  },
  {
    id: 'notification-en-US',
    kind: 'NOTIFICATION',
    locale: 'en-US',
    ...mailTemplatesEnUS.notification
  }
] as const;
const MAIL_TEMPLATE_CONTENT_UPDATE_SQL =
  'UPDATE mail_templates SET subject=?,body=?,revision=revision+1,updated_at=? WHERE id=? AND is_default=1';
const WORKSPACE_SECRET_OWNER_CHECK =
  "((((`scope` = _utf8mb4'PERSONAL') and (`owner_user_id` is not null) and (`organization_id` is null) and (`node_id` is null) and (`workspace_id` is null)) or ((`scope` = _utf8mb4'ORGANIZATION') and (`owner_user_id` is null) and (`organization_id` is not null) and (`node_id` is null) and (`workspace_id` is null)) or ((`scope` = _utf8mb4'NODE') and (`owner_user_id` is null) and (`organization_id` is null) and (`node_id` is not null) and (`workspace_id` is null)) or ((`scope` = _utf8mb4'WORKSPACE') and (`owner_user_id` is null) and (`organization_id` is null) and (`node_id` is not null) and (`workspace_id` is not null))))";
const WORKSPACE_SECRET_SCHEMA = CORE_MYSQL_SCHEMA_V9['environment_secrets']!.replace(
  "enum('PERSONAL','ORGANIZATION','NODE')",
  "enum('PERSONAL','ORGANIZATION','NODE','WORKSPACE')"
)
  .replace(
    '  `node_id` varchar(128) DEFAULT NULL,',
    '  `node_id` varchar(128) DEFAULT NULL,\n  `workspace_id` varchar(128) DEFAULT NULL,'
  )
  .replace(
    '  KEY `environment_secrets_node_fk` (`node_id`),',
    '  KEY `environment_secrets_node_fk` (`node_id`),\n  KEY `environment_secrets_workspace_fk` (`workspace_id`),'
  )
  .replace(
    '  CONSTRAINT `environment_secrets_node_fk`',
    '  CONSTRAINT `environment_secrets_workspace_fk` FOREIGN KEY (`workspace_id`) REFERENCES `workspaces` (`workspace_id`) ON DELETE CASCADE,\n  CONSTRAINT `environment_secrets_node_fk`'
  )
  .replace(
    /CONSTRAINT `environment_secrets_exact_owner` CHECK \([^\n]+/u,
    `CONSTRAINT \`environment_secrets_exact_owner\` CHECK ${WORKSPACE_SECRET_OWNER_CHECK},`
  );
const WORKSPACE_SECRET_MIGRATION_SQL = `ALTER TABLE environment_secrets
  DROP CHECK environment_secrets_exact_owner,
  MODIFY scope enum('PERSONAL','ORGANIZATION','NODE','WORKSPACE') NOT NULL,
  ADD COLUMN workspace_id varchar(128) DEFAULT NULL AFTER node_id,
  ADD KEY environment_secrets_workspace_fk (workspace_id),
  ADD CONSTRAINT environment_secrets_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (workspace_id) ON DELETE CASCADE,
  ADD CONSTRAINT environment_secrets_exact_owner CHECK ${WORKSPACE_SECRET_OWNER_CHECK}`;
export const CORE_MYSQL_SCHEMA_V17: MysqlSchema = {
  ...CORE_MYSQL_SCHEMA_V9,
  mar_agent_models: CORE_MYSQL_SCHEMA_V9['mar_agent_models']!.replace(
    "  `fast_mode` tinyint(1) NOT NULL DEFAULT '0',",
    "  `fast_mode` tinyint(1) NOT NULL DEFAULT '0',\n  `service_tier` " + SERVICE_TIER_COLUMN + ','
  ).replace("  `responses_encoding` enum('STANDARD','LITE') DEFAULT NULL,\n", ''),
  workbench_notifications: CORE_MYSQL_SCHEMA_V9['workbench_notifications']!.replace(
    "enum('run','approval','plan','user-input')",
    "enum('run','approval','plan','user-input','schedule')"
  ),
  environment_secrets: WORKSPACE_SECRET_SCHEMA,
  mail_templates: MAIL_TEMPLATES_SQL,
  mail_deliveries: MAIL_DELIVERIES_SQL
};

const CORE_MYSQL_SCHEMA_V19: MysqlSchema = {
  ...CORE_MYSQL_SCHEMA_V17,
  mar_agent_models: CORE_MYSQL_SCHEMA_V17['mar_agent_models']!.replace(
    "  `high_density_compaction` tinyint(1) NOT NULL DEFAULT '0',\n",
    ''
  )
};

const BROWSER_USE_COLUMN = 'browser_use_enabled';
const BROWSER_USE_COLUMN_SQL =
  'ALTER TABLE users ADD COLUMN browser_use_enabled tinyint(1) NOT NULL DEFAULT 1';
const BROWSER_SETTINGS_COLUMN_SQL =
  'ALTER TABLE users ADD COLUMN browser_settings json DEFAULT NULL';
const SCHEDULED_TASK_INDEX_SQL = `CREATE TABLE \`scheduled_task_index\` (
  \`node_id\` varchar(128) NOT NULL,
  \`workspace_id\` varchar(128) NOT NULL,
  \`task_id\` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  \`owner_user_id\` bigint unsigned NOT NULL,
  \`name\` varchar(160) NOT NULL,
  \`runner\` varchar(32) NOT NULL,
  \`session_id\` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL,
  \`target_kind\` enum('existing','newSession','unbound') NOT NULL,
  \`enabled\` tinyint(1) NOT NULL,
  \`next_run_at\` bigint DEFAULT NULL,
  \`synced_at\` bigint NOT NULL,
  PRIMARY KEY (\`node_id\`,\`workspace_id\`,\`task_id\`),
  KEY \`scheduled_task_index_owner\` (\`owner_user_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`;

const AUTOMATION_INDEX_WEBHOOK_COLUMN =
  'ALTER TABLE scheduled_task_index ADD COLUMN webhook_enabled tinyint(1) NOT NULL DEFAULT 0 AFTER next_run_at';
const AUTOMATION_INDEX_CURRENT_SQL = SCHEDULED_TASK_INDEX_SQL.replace(
  '  `synced_at`',
  "  `webhook_enabled` tinyint(1) NOT NULL DEFAULT '0',\n  `synced_at`"
);

export const MYSQL_NOTIFICATION_GROUPS_SCHEMA = mysqlSchemaWithoutForeignKeys({
  workbench_notifications: CORE_MYSQL_SCHEMA_V19['workbench_notifications']!.replace(
    "enum('run','approval','plan','user-input','schedule')",
    AGENT_NOTIFICATION_KIND
  )
    .replace('`message` varchar(512)', '`message` varchar(4000)')
    .replace('  PRIMARY KEY', "  `session_group` enum('MAIN','CHILD') DEFAULT NULL,\n  PRIMARY KEY")
});

const NOTIFICATION_TARGET_TYPE = "enum('WORKSPACE_SESSION','HOSTED_CONVERSATION','SCHEDULED_TASK')";
const NOTIFICATION_TARGET_CHECK =
  "((`target_type` = _utf8mb4'WORKSPACE_SESSION') and (`workspace_id` is not null) and (`session_id` is not null) and (`conversation_id` is null) and (`task_id` is null) and (`task_reference` is null)) or ((`target_type` = _utf8mb4'HOSTED_CONVERSATION') and (`workspace_id` is null) and (`session_id` is null) and (`conversation_id` is not null) and (`task_id` is null) and (`task_reference` is null)) or ((`target_type` = _utf8mb4'SCHEDULED_TASK') and (`workspace_id` is not null) and (`session_id` is null) and (`conversation_id` is null) and (`task_id` is not null) and (`task_reference` is not null))";
const NOTIFICATION_TARGET_CONSTRAINT = `CONSTRAINT \`workbench_notifications_exact_target\` CHECK ((${NOTIFICATION_TARGET_CHECK}))`;
const NOTIFICATION_TARGET_DDL = `ALTER TABLE workbench_notifications
  DROP CHECK workbench_notifications_exact_target,
  MODIFY target_type ${NOTIFICATION_TARGET_TYPE} NOT NULL DEFAULT 'WORKSPACE_SESSION',
  ADD COLUMN task_id varchar(128) DEFAULT NULL,
  ADD COLUMN task_reference json,
  ADD ${NOTIFICATION_TARGET_CONSTRAINT}`;
const SCHEDULED_NOTIFICATION_SCHEMA = {
  workbench_notifications: MYSQL_NOTIFICATION_GROUPS_SCHEMA.workbench_notifications!.replace(
    "enum('WORKSPACE_SESSION','HOSTED_CONVERSATION')",
    NOTIFICATION_TARGET_TYPE
  )
    .replace(
      '  PRIMARY KEY',
      '  `task_id` varchar(128) DEFAULT NULL,\n  `task_reference` json DEFAULT NULL,\n  PRIMARY KEY'
    )
    .replace(
      /CONSTRAINT `workbench_notifications_exact_target` CHECK [^\n]+/u,
      NOTIFICATION_TARGET_CONSTRAINT
    )
};
const AGENT_NOTIFICATION_LABEL_TYPE = "enum('review_requested','urgent')";
const AGENT_NOTIFICATION_LABEL_SQL = `ALTER TABLE workbench_notifications ADD COLUMN notification_label ${AGENT_NOTIFICATION_LABEL_TYPE} DEFAULT NULL`;
const MYSQL_AGENT_NOTIFICATION_LABEL_SCHEMA = {
  workbench_notifications: SCHEDULED_NOTIFICATION_SCHEMA.workbench_notifications!.replace(
    '  PRIMARY KEY',
    `  \`notification_label\` ${AGENT_NOTIFICATION_LABEL_TYPE} DEFAULT NULL,\n  PRIMARY KEY`
  )
};

const IMAGE_MODEL_PROVIDER_V43 = "enum('CODEX','BYTED_ARK','OPENAI')";
const IMAGE_MODEL_PROVIDER_V43_SQL = `ALTER TABLE mar_agent_image_models MODIFY provider ${IMAGE_MODEL_PROVIDER_V43} NOT NULL`;
const IMAGE_MODEL_AUTH_V43_SQL =
  "UPDATE mar_agent_image_models SET provider='OPENAI', config=JSON_SET(config,'$.authType','CODEX_OAUTH') WHERE provider='CODEX'";
const IMAGE_MODEL_PROVIDER_V43_SCHEMA = {
  mar_agent_image_models: CORE_MYSQL_SCHEMA_V19['mar_agent_image_models']!.replace(
    "enum('CODEX','BYTED_ARK')",
    IMAGE_MODEL_PROVIDER_V43
  )
};

const NOTIFICATION_PREFERENCES_COLUMN =
  'ALTER TABLE users ADD COLUMN notification_preferences json DEFAULT NULL';
const WORKBENCH_NOTES_COLUMN = 'ALTER TABLE users ADD COLUMN workbench_notes json DEFAULT NULL';
const INTELLIGENT_UI_COLUMN =
  'ALTER TABLE users ADD COLUMN intelligent_ui_enabled tinyint(1) NOT NULL DEFAULT 1';
const CONNECTOR_IMAGE_MODEL_MIGRATION_TAG = 'connector_instances_overrides_v1';
const NODE_IDLE_UPGRADE_COLUMN_SQL =
  "ALTER TABLE nodes ADD COLUMN idle_upgrade_enabled tinyint(1) NOT NULL DEFAULT '1'";
const NODE_UPGRADE_ATTEMPTS_SQL = `CREATE TABLE \`node_upgrade_attempts\` (
  \`attempt_id\` varchar(64) NOT NULL,
  \`node_id\` varchar(128) NOT NULL,
  \`origin\` enum('MANUAL','AUTO') NOT NULL,
  \`source_version\` varchar(128) NOT NULL,
  \`target_version\` varchar(128) NOT NULL,
  \`state\` enum('WAITING_FOR_RUNS','UPGRADING','SUCCEEDED','FAILED','CANCELLED') NOT NULL,
  \`created_at\` bigint NOT NULL,
  \`updated_at\` bigint NOT NULL,
  \`completed_at\` bigint DEFAULT NULL,
  \`failure\` json DEFAULT NULL,
  PRIMARY KEY (\`attempt_id\`),
  KEY \`node_upgrade_attempts_node_time\` (\`node_id\`,\`created_at\`,\`attempt_id\`),
  KEY \`node_upgrade_attempts_node_target\` (\`node_id\`,\`target_version\`,\`created_at\`,\`attempt_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`;
const USERS_SCHEMA_V44 = CORE_MYSQL_SCHEMA_V19['users']!.replace(
  '  PRIMARY KEY',
  "  `browser_use_enabled` tinyint(1) NOT NULL DEFAULT '1',\n  `browser_settings` json DEFAULT NULL,\n  `notification_preferences` json DEFAULT NULL,\n  PRIMARY KEY"
);
const USERS_SCHEMA_V46 = USERS_SCHEMA_V44.replace(
  '  PRIMARY KEY',
  '  `workbench_notes` json DEFAULT NULL,\n  PRIMARY KEY'
);
const USERS_SCHEMA_V50 = USERS_SCHEMA_V46.replace(
  '  PRIMARY KEY',
  "  `intelligent_ui_enabled` tinyint(1) NOT NULL DEFAULT '1',\n  PRIMARY KEY"
);

const WORK_INSTRUCTION_SCOPE = "enum('COMMON','CODEX','CLAUDE_CODE','OPENCODE','MAR_AGENT')";
const PERSONAL_INSTRUCTION_SCOPE =
  "enum('COMMON','CODEX','CLAUDE_CODE','OPENCODE','MAR_AGENT','CONVERSATION')";
const ADD_CONVERSATION_SCOPE = `ALTER TABLE user_personal_instructions MODIFY COLUMN scope ${PERSONAL_INSTRUCTION_SCOPE} NOT NULL`;

export const CORE_MYSQL_SCHEMA: MysqlSchema = mysqlSchemaWithoutForeignKeys({
  ...CORE_MYSQL_SCHEMA_V19,
  user_personal_instructions: CORE_MYSQL_SCHEMA_V19['user_personal_instructions']!.replace(
    WORK_INSTRUCTION_SCOPE,
    PERSONAL_INSTRUCTION_SCOPE
  ),
  nodes: CORE_MYSQL_SCHEMA_V19['nodes']!.replace(
    '  `metadata` json NOT NULL,',
    "  `metadata` json NOT NULL,\n  `upgrade_snapshot` json DEFAULT NULL,\n  `idle_upgrade_enabled` tinyint(1) NOT NULL DEFAULT '1',"
  ),
  node_upgrade_attempts: NODE_UPGRADE_ATTEMPTS_SQL,
  system_settings: CORE_MYSQL_SCHEMA_V19['system_settings']!.replace(
    '`setting_key` varchar(128)',
    '`setting_key` varchar(191)'
  ),
  ...MYSQL_AGENT_NOTIFICATION_LABEL_SCHEMA,
  ...IMAGE_MODEL_PROVIDER_V43_SCHEMA,
  mail_deliveries: MAIL_DELIVERIES_SQL.replace(
    '  PRIMARY KEY',
    '  `notification_result` json DEFAULT NULL,\n  PRIMARY KEY'
  ),
  mar_agent_models: CORE_MYSQL_SCHEMA_V19['mar_agent_models']!.replace(
    "  `title_generation` tinyint(1) NOT NULL DEFAULT '0',",
    "  `conversation_model` tinyint(1) NOT NULL DEFAULT '1',\n  `subagent_model` tinyint(1) NOT NULL DEFAULT '0',\n  `title_generation` tinyint(1) NOT NULL DEFAULT '0',"
  )
    .split('\n')
    .filter(
      (line) =>
        !/^ {2}`(fast_mode|service_tier|hosted_web_search|responses_transport|responses_previous_response_id)` /u.test(
          line
        )
    )
    .join('\n'),
  users: USERS_SCHEMA_V50,
  model_usage_records: usageWithServer,
  ...memoryTables,
  work_subscriptions: workSubscriptionTable,
  personal_agents: personalAgentTable,
  conversation_memory: personalMemoryTable,
  ...MYSQL_PROMPT_COMPLETION_SCHEMA,
  ...MYSQL_WEB_PUSH_SCHEMA,
  ...SYSTEM_STATUS_SCHEMA,
  ...MYSQL_SESSION_SHARES_CURRENT_SCHEMA,
  scheduled_task_index: AUTOMATION_INDEX_CURRENT_SQL,
  automation_webhook_secrets: AUTOMATION_WEBHOOK_SECRETS_SQL,
  ...AUTOMATION_SCHEMA,
  ...connectorSchema,
  ...apiSchema,
  conversation_template_publish_jobs: CORE_MYSQL_SCHEMA_V19[
    'conversation_template_publish_jobs'
  ]!.replace('  PRIMARY KEY', '  `connector_ids` json DEFAULT NULL,\n  PRIMARY KEY'),
  ...CONVERSATION_DIRECTORY_SCHEMA
});

export async function validateCoreMysqlBaseline(
  connection: MysqlMigrationConnection
): Promise<void> {
  await validateMysqlSchema(connection, CORE_MYSQL_SCHEMA_V9);
}

export async function validateCoreMysqlDatabase(
  connection: MysqlMigrationConnection
): Promise<void> {
  await validateMysqlSchema(connection, CORE_MYSQL_SCHEMA);
  await validateMysqlReferences(connection, CORE_MYSQL_SCHEMA_V19);
  await validateMysqlSessionShareReferences(connection);
  await validateMysqlConnectorReferences(connection);
  // The retired task index is retained as historical schema, not as a live reference source.
  await assertMysqlNoForeignKeys(connection);
}

/** Core owns these links in both startup paths; resource grants remain an EE concern. */
export async function validateMysqlConnectorReferences(
  connection: Pick<MysqlMigrationConnection, 'query'>
): Promise<void> {
  const [rows] = await connection.query(`SELECT 1 AS orphan FROM user_api_keys k
     LEFT JOIN users account ON account.id=k.user_id WHERE account.id IS NULL
     UNION ALL
     SELECT 1 FROM connector_uploads u LEFT JOIN mar_agent_image_models instance ON instance.id=u.instance_id
     WHERE instance.id IS NULL
     UNION ALL
     SELECT 1 FROM connector_node_overrides override_record
     LEFT JOIN mar_agent_image_models instance ON instance.id=override_record.instance_id
     LEFT JOIN nodes node ON node.id=override_record.node_id
     WHERE instance.id IS NULL OR node.id IS NULL
     UNION ALL
     SELECT 1 FROM connector_workspace_overrides override_record
     LEFT JOIN mar_agent_image_models instance ON instance.id=override_record.instance_id
     LEFT JOIN nodes node ON node.id=override_record.node_id
     LEFT JOIN workspaces workspace ON workspace.node_id=override_record.node_id
       AND workspace.workspace_id=override_record.workspace_id
     WHERE instance.id IS NULL OR node.id IS NULL OR workspace.workspace_id IS NULL LIMIT 1`);
  if (!Array.isArray(rows) || rows.length !== 0)
    throw new Error('SERVER_DATABASE_CONNECTOR_REFERENCE_INVALID');
}

export async function validateMysqlSessionShareReferences(
  connection: Pick<MysqlMigrationConnection, 'query'>
): Promise<void> {
  const [shareOrphans] = await connection.query(`SELECT 1 AS orphan FROM session_shares share_record
    LEFT JOIN users owner ON owner.id=share_record.user_id
    LEFT JOIN nodes node ON node.id=share_record.node_id
    LEFT JOIN workspaces workspace ON workspace.workspace_id=share_record.workspace_id AND workspace.node_id=share_record.node_id
    WHERE owner.id IS NULL OR node.id IS NULL OR workspace.workspace_id IS NULL LIMIT 1`);
  if (!Array.isArray(shareOrphans) || shareOrphans.length !== 0)
    throw new Error('SERVER_DATABASE_REFERENCE_INVALID');
}

const XAI_SUBSCRIPTION_ENDPOINT_SQL =
  "UPDATE mar_agent_models SET base_url='https://api.x.ai/v1',last_tested_at=NULL,last_test_status='UNVERIFIED',last_test_code=NULL WHERE protocol='OPENAI_RESPONSES' AND base_url='https://cli-chat-proxy.grok.com/v1' AND JSON_UNQUOTE(JSON_EXTRACT(credential,'$.type'))='CREDENTIAL_REF'";
const RESPONSES_HTTP_CONTINUATION_SQL =
  "UPDATE mar_agent_models SET responses_previous_response_id=0 WHERE responses_previous_response_id<>0 AND (responses_transport IS NULL OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(responses_transport,'$.transport')),'')<>'WEBSOCKET')";
const XAI_SUBSCRIPTION_PROXY_ENDPOINT_SQL =
  "UPDATE mar_agent_models SET base_url='https://cli-chat-proxy.grok.com/v1',last_tested_at=NULL,last_test_status='UNVERIFIED',last_test_code=NULL WHERE protocol='OPENAI_RESPONSES' AND base_url='https://api.x.ai/v1' AND JSON_UNQUOTE(JSON_EXTRACT(credential,'$.type'))='CREDENTIAL_REF'";
const CONVERSATION_MODEL_SQL =
  'ALTER TABLE mar_agent_models ADD COLUMN conversation_model tinyint(1) NOT NULL DEFAULT 1 AFTER default_reasoning_effort';
const SUBAGENT_MODEL_SQL =
  'ALTER TABLE mar_agent_models ADD COLUMN subagent_model tinyint(1) NOT NULL DEFAULT 0 AFTER conversation_model';

// Keep this catalog at its baseline only; append future migrations without rewriting v9.
export const CORE_MYSQL_MIGRATIONS = [
  createMysqlBaselineMigration(
    'core_schema_v9',
    CORE_MYSQL_SCHEMA_V9,
    undefined,
    CORE_MYSQL_BASELINE_VERSION
  ),
  {
    version: 10,
    name: 'scheduled_session_notifications',
    checksum: createHash('sha256').update(scheduleNotificationSql).digest('hex'),
    up: async (connection: { execute(sql: string): Promise<unknown> }) => {
      await connection.execute(scheduleNotificationSql);
    }
  },
  {
    version: 11,
    name: 'mail_templates_and_deliveries',
    checksum: createHash('sha256')
      .update(
        JSON.stringify([MAIL_TEMPLATES_SQL, MAIL_DELIVERIES_SQL, LEGACY_DEFAULT_MAIL_TEMPLATES])
      )
      .digest('hex'),
    up: async (connection: {
      query(sql: string): Promise<unknown>;
      execute(sql: string, params?: readonly unknown[]): Promise<unknown>;
    }) => {
      for (const [name, sql] of [
        ['mail_templates', MAIL_TEMPLATES_SQL],
        ['mail_deliveries', MAIL_DELIVERIES_SQL]
      ] as const) {
        await connection.query(sql.replace(/^CREATE TABLE /u, 'CREATE TABLE IF NOT EXISTS '));
        await validateMysqlSchema(connection as never, { [name]: sql });
      }
      for (const template of LEGACY_DEFAULT_MAIL_TEMPLATES)
        await connection.execute(
          `INSERT IGNORE INTO mail_templates
           (id,kind,locale,name,subject,body,revision,is_default,created_at,updated_at)
           VALUES (?,?,?,?,?,?,1,1,?,?)`,
          [
            template.id,
            template.kind,
            template.locale,
            template.name,
            template.subject,
            template.body,
            Date.now(),
            Date.now()
          ]
        );
    }
  },
  {
    version: 12,
    name: 'mail_template_notification_titles',
    checksum: createHash('sha256')
      .update(
        JSON.stringify(
          DEFAULT_MAIL_TEMPLATES.filter(({ kind }) => kind === 'NOTIFICATION').map(
            ({ id, subject, body }) => ({ id, subject, body })
          )
        )
      )
      .digest('hex'),
    up: async (connection: {
      execute(sql: string, params?: readonly unknown[]): Promise<unknown>;
    }) => {
      for (const template of DEFAULT_MAIL_TEMPLATES)
        if (template.kind === 'NOTIFICATION')
          await connection.execute(MAIL_TEMPLATE_CONTENT_UPDATE_SQL, [
            template.subject,
            template.body,
            Date.now(),
            template.id
          ]);
    }
  },
  {
    version: 13,
    name: 'responses_service_tier',
    checksum: createHash('sha256')
      .update(JSON.stringify([SERVICE_TIER_ADD_SQL, SERVICE_TIER_BACKFILL_SQL]))
      .digest('hex'),
    up: async (connection: {
      execute(sql: string, params?: readonly unknown[]): Promise<unknown>;
      query(sql: string): Promise<unknown>;
    }) => {
      const [columns] = (await connection.execute(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='mar_agent_models' AND COLUMN_NAME='service_tier'`
      )) as [readonly unknown[], unknown];
      if (columns.length === 0) await connection.execute(SERVICE_TIER_ADD_SQL);
      await connection.query('START TRANSACTION');
      try {
        await connection.execute(SERVICE_TIER_BACKFILL_SQL);
        await connection.query('COMMIT');
      } catch (error) {
        await connection.query('ROLLBACK');
        throw error;
      }
    }
  },
  {
    version: 14,
    name: 'credential_ownership_v3',
    checksum: createHash('sha256').update('credential_ownership_v3:personal-owner-1').digest('hex'),
    up: async (connection: MysqlMigrationConnection, edition?: 'personal' | 'enterprise') => {
      if (edition !== 'personal') return;
      const [rows] = (await connection.execute(
        "SELECT setting_value FROM system_settings WHERE setting_key='mar_agent_credentials' FOR UPDATE"
      )) as [readonly Record<string, unknown>[], unknown];
      const raw = rows[0]?.['setting_value'];
      if (raw === undefined || raw === null) return;
      const projection = projectCredentialDocument(
        raw,
        { ownerType: 'PERSONAL', ownerUserId: 1 },
        Date.now()
      );
      if (!projection.changed) return;
      await connection.execute(
        "UPDATE system_settings SET setting_value=CAST(? AS JSON),updated_at=? WHERE setting_key='mar_agent_credentials'",
        [JSON.stringify(projection.document), Date.now()]
      );
    }
  },
  {
    version: 15,
    name: 'marctl_management_key',
    checksum: createHash('sha256').update(MARCTL_MANAGEMENT_KEY_SQL).digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      await connection.query('START TRANSACTION');
      try {
        const [rows] = (await connection.execute(
          "SELECT setting_key FROM system_settings WHERE setting_key IN ('marmgr_management_key','marctl_management_key') FOR UPDATE"
        )) as [readonly Record<string, unknown>[], unknown];
        if (rows.length > 1) throw new Error('MARCTL_MANAGEMENT_KEY_MIGRATION_CONFLICT');
        await connection.execute(MARCTL_MANAGEMENT_KEY_SQL);
        await connection.query('COMMIT');
      } catch (error) {
        await connection.query('ROLLBACK');
        throw error;
      }
    }
  },
  {
    version: 16,
    name: 'remove_responses_encoding',
    checksum: createHash('sha256').update(RESPONSES_ENCODING_DROP_SQL).digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      const [rows] = (await connection.execute(
        "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='mar_agent_models' AND COLUMN_NAME='responses_encoding'"
      )) as [readonly Record<string, unknown>[], unknown];
      if (rows.length > 0) await connection.execute(RESPONSES_ENCODING_DROP_SQL);
    }
  },
  {
    version: 17,
    name: 'workspace_environment_secrets',
    checksum: createHash('sha256').update(WORKSPACE_SECRET_MIGRATION_SQL).digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      const [rows] = (await connection.execute(
        "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='environment_secrets' AND COLUMN_NAME='workspace_id'"
      )) as [readonly Record<string, unknown>[], unknown];
      if (rows.length === 0) await connection.execute(WORKSPACE_SECRET_MIGRATION_SQL);
      await validateMysqlSchema(connection, { environment_secrets: WORKSPACE_SECRET_SCHEMA });
    }
  },
  {
    version: 18,
    name: 'explicit_mysql_references',
    checksum: createHash('sha256')
      .update(JSON.stringify(['explicit_mysql_references:v1', CORE_MYSQL_SCHEMA_V17]))
      .digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      await removeMysqlForeignKeys(connection, CORE_MYSQL_SCHEMA_V17);
    }
  },
  {
    version: 19,
    name: 'remove_high_density_compaction',
    checksum: createHash('sha256').update(HIGH_DENSITY_COMPACTION_DROP_SQL).digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      const [rows] = (await connection.execute(
        "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='mar_agent_models' AND COLUMN_NAME='high_density_compaction'"
      )) as [readonly Record<string, unknown>[], unknown];
      if (rows.length > 0) await connection.execute(HIGH_DENSITY_COMPACTION_DROP_SQL);
    }
  },
  MODEL_USAGE_MIGRATION,
  {
    version: 21,
    name: 'xai_subscription_inference_endpoint',
    checksum: createHash('sha256').update(XAI_SUBSCRIPTION_ENDPOINT_SQL).digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      await connection.query('START TRANSACTION');
      try {
        await connection.execute(XAI_SUBSCRIPTION_ENDPOINT_SQL);
        await connection.query('COMMIT');
      } catch (error) {
        await connection.query('ROLLBACK');
        throw error;
      }
    }
  },
  {
    version: 22,
    name: 'responses_websocket_only_continuation',
    checksum: createHash('sha256').update(RESPONSES_HTTP_CONTINUATION_SQL).digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      await connection.query('START TRANSACTION');
      try {
        await connection.execute(RESPONSES_HTTP_CONTINUATION_SQL);
        await connection.query('COMMIT');
      } catch (error) {
        await connection.query('ROLLBACK');
        throw error;
      }
    }
  },
  {
    version: 23,
    name: 'xai_subscription_proxy_endpoint',
    checksum: createHash('sha256').update(XAI_SUBSCRIPTION_PROXY_ENDPOINT_SQL).digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      await connection.query('START TRANSACTION');
      try {
        await connection.execute(XAI_SUBSCRIPTION_PROXY_ENDPOINT_SQL);
        await connection.query('COMMIT');
      } catch (error) {
        await connection.query('ROLLBACK');
        throw error;
      }
    }
  },
  {
    version: 24,
    name: 'user_prompt_completion_preferences',
    checksum: createHash('sha256')
      .update(JSON.stringify(MYSQL_PROMPT_COMPLETION_SCHEMA))
      .digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      for (const [name, sql] of Object.entries(MYSQL_PROMPT_COMPLETION_SCHEMA)) {
        await connection.query(sql.replace(/^CREATE TABLE /u, 'CREATE TABLE IF NOT EXISTS '));
        await validateMysqlSchema(connection, { [name]: sql });
      }
    }
  },
  {
    version: 25,
    name: 'conversation_model_usage',
    checksum: createHash('sha256').update(CONVERSATION_MODEL_SQL).digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      const [rows] = (await connection.execute(
        "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='mar_agent_models' AND COLUMN_NAME='conversation_model'"
      )) as [readonly Record<string, unknown>[], unknown];
      if (rows.length === 0) await connection.execute(CONVERSATION_MODEL_SQL);
    }
  },
  {
    version: 26,
    name: 'remove_marctl_management_key',
    checksum: createHash('sha256')
      .update(
        "DELETE FROM system_settings WHERE setting_key IN ('marctl_management_key','marmgr_management_key')"
      )
      .digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      await connection.query('START TRANSACTION');
      try {
        await connection.execute(
          "DELETE FROM system_settings WHERE setting_key IN ('marctl_management_key','marmgr_management_key')"
        );
        await connection.query('COMMIT');
      } catch (error) {
        await connection.query('ROLLBACK');
        throw error;
      }
    }
  },
  {
    version: 27,
    name: 'web_push_clients',
    checksum: createHash('sha256').update(JSON.stringify(MYSQL_WEB_PUSH_SCHEMA)).digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      for (const [name, sql] of Object.entries(MYSQL_WEB_PUSH_SCHEMA)) {
        await connection.query(sql.replace(/^CREATE TABLE /u, 'CREATE TABLE IF NOT EXISTS '));
        await validateMysqlSchema(connection, { [name]: sql });
      }
    }
  },
  NOTIFICATION_CHANNELS_MIGRATION,
  {
    version: 29,
    name: 'session_shares',
    checksum: createHash('sha256')
      .update(JSON.stringify(MYSQL_SESSION_SHARES_SCHEMA))
      .digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      for (const [name, sql] of Object.entries(MYSQL_SESSION_SHARES_SCHEMA)) {
        await connection.query(sql.replace(/^CREATE TABLE /u, 'CREATE TABLE IF NOT EXISTS '));
        await validateMysqlSchema(connection, { [name]: sql });
      }
    }
  },
  {
    version: 30,
    name: 'recoverable_session_share_passwords',
    checksum: createHash('sha256')
      .update(
        'ALTER TABLE session_shares ADD COLUMN encrypted_password varchar(64) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL AFTER password_hash'
      )
      .digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      const [rows] = (await connection.execute(
        "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='session_shares' AND COLUMN_NAME='encrypted_password'"
      )) as [readonly Record<string, unknown>[], unknown];
      if (rows.length === 0)
        await connection.execute(
          'ALTER TABLE session_shares ADD COLUMN encrypted_password varchar(64) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL AFTER password_hash'
        );
      await validateMysqlSchema(connection, MYSQL_SESSION_SHARES_CURRENT_SCHEMA);
    }
  },
  MODEL_USAGE_QUERY_INDEX_MIGRATION,
  {
    version: 32,
    name: 'mobile_only_web_push_clients',
    checksum: createHash('sha256').update('DELETE FROM web_push_clients').digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      await connection.query('START TRANSACTION');
      try {
        await connection.execute('DELETE FROM web_push_clients');
        await connection.query('COMMIT');
      } catch (error) {
        await connection.query('ROLLBACK');
        throw error;
      }
    }
  },
  {
    version: 33,
    name: 'notification_session_groups',
    checksum: createHash('sha256')
      .update(
        "ALTER TABLE workbench_notifications ADD COLUMN session_group enum('MAIN','CHILD') DEFAULT NULL"
      )
      .digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      const [rows] = (await connection.execute(
        "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='workbench_notifications' AND COLUMN_NAME='session_group'"
      )) as [readonly unknown[], unknown];
      if (rows.length === 0)
        await connection.execute(
          "ALTER TABLE workbench_notifications ADD COLUMN session_group enum('MAIN','CHILD') DEFAULT NULL"
        );
      await validateMysqlSchema(connection, MYSQL_NOTIFICATION_GROUPS_SCHEMA);
    }
  },
  MODEL_SETTINGS_MIGRATION,
  {
    version: 35,
    name: 'subagent_model_usage',
    checksum: createHash('sha256').update(SUBAGENT_MODEL_SQL).digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      const [rows] = (await connection.execute(
        "SELECT COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='mar_agent_models' AND COLUMN_NAME='subagent_model'"
      )) as [readonly Record<string, unknown>[], unknown];
      if (rows.length === 0) await connection.execute(SUBAGENT_MODEL_SQL);
      else if (
        rows.length !== 1 ||
        rows[0]?.COLUMN_TYPE !== 'tinyint(1)' ||
        rows[0]?.IS_NULLABLE !== 'NO' ||
        String(rows[0]?.COLUMN_DEFAULT) !== '0'
      )
        throw new Error('SERVER_DATABASE_SCHEMA_INVALID');
    }
  },
  {
    version: 36,
    name: 'node_upgrade_snapshot',
    checksum: createHash('sha256')
      .update('ALTER TABLE nodes ADD COLUMN upgrade_snapshot json DEFAULT NULL AFTER metadata')
      .digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      const [rows] = (await connection.execute(
        "SELECT COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='nodes' AND COLUMN_NAME='upgrade_snapshot'"
      )) as [readonly Record<string, unknown>[], unknown];
      if (rows.length === 0)
        await connection.execute(
          'ALTER TABLE nodes ADD COLUMN upgrade_snapshot json DEFAULT NULL AFTER metadata'
        );
      else if (
        rows.length !== 1 ||
        rows[0]?.COLUMN_TYPE !== 'json' ||
        rows[0]?.IS_NULLABLE !== 'YES'
      )
        throw new Error('SERVER_DATABASE_SCHEMA_INVALID');
    }
  },
  MODEL_USAGE_CONFIGURATION_MIGRATION,
  {
    version: 38,
    name: 'user_browser_use_preference',
    checksum: createHash('sha256').update(BROWSER_USE_COLUMN_SQL).digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      const [rows] = (await connection.execute(
        "SELECT COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME=?",
        [BROWSER_USE_COLUMN]
      )) as [readonly Record<string, unknown>[], unknown];
      if (rows.length === 0) await connection.execute(BROWSER_USE_COLUMN_SQL);
      else if (
        rows.length !== 1 ||
        rows[0]?.COLUMN_TYPE !== 'tinyint(1)' ||
        rows[0]?.IS_NULLABLE !== 'NO' ||
        String(rows[0]?.COLUMN_DEFAULT) !== '1'
      )
        throw new Error('SERVER_DATABASE_SCHEMA_INVALID');
    }
  },
  {
    version: 39,
    name: 'user_browser_settings',
    checksum: createHash('sha256').update(BROWSER_SETTINGS_COLUMN_SQL).digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      const [rows] = (await connection.execute(
        "SELECT COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME='browser_settings'"
      )) as [readonly Record<string, unknown>[], unknown];
      if (rows.length === 0) await connection.execute(BROWSER_SETTINGS_COLUMN_SQL);
      else if (
        rows.length !== 1 ||
        rows[0]?.COLUMN_TYPE !== 'json' ||
        rows[0]?.IS_NULLABLE !== 'YES' ||
        rows[0]?.COLUMN_DEFAULT !== null
      )
        throw new Error('SERVER_DATABASE_SCHEMA_INVALID');
    }
  },
  MODEL_CONTEXT_GC_MODE_MIGRATION,
  {
    version: 41,
    name: 'scheduled_task_index',
    checksum: createHash('sha256').update(SCHEDULED_TASK_INDEX_SQL).digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      await connection.execute(
        SCHEDULED_TASK_INDEX_SQL.replace('CREATE TABLE', 'CREATE TABLE IF NOT EXISTS')
      );
      await validateMysqlSchema(connection, { scheduled_task_index: SCHEDULED_TASK_INDEX_SQL });
    }
  },
  {
    version: 42,
    name: 'scheduled_notification_target',
    checksum: createHash('sha256').update(NOTIFICATION_TARGET_DDL).digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      const [rows] = await connection.query('SHOW CREATE TABLE `workbench_notifications`');
      const definition = (rows as { 'Create Table': unknown }[])[0]?.['Create Table'];
      if (typeof definition !== 'string') throw new Error('SERVER_DATABASE_SCHEMA_MISMATCH');
      const current = normalizeMysqlTableDefinition(definition);
      if (
        current ===
        normalizeMysqlTableDefinition(SCHEDULED_NOTIFICATION_SCHEMA.workbench_notifications)
      )
        return;
      if (
        current !==
        normalizeMysqlTableDefinition(MYSQL_NOTIFICATION_GROUPS_SCHEMA.workbench_notifications!)
      )
        throw new Error('SERVER_DATABASE_SCHEMA_MISMATCH');
      // A single atomic MySQL DDL preserves existing rows and makes retry unambiguous.
      await connection.execute(NOTIFICATION_TARGET_DDL);
      await validateMysqlSchema(connection, SCHEDULED_NOTIFICATION_SCHEMA);
    }
  },
  {
    version: 43,
    name: 'openai_image_model_provider',
    checksum: createHash('sha256')
      .update(JSON.stringify([IMAGE_MODEL_PROVIDER_V43_SQL, IMAGE_MODEL_AUTH_V43_SQL]))
      .digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      const [rows] = (await connection.execute(
        "SELECT COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='mar_agent_image_models' AND COLUMN_NAME='provider'"
      )) as [readonly Record<string, unknown>[], unknown];
      const column = rows[0];
      if (rows.length !== 1 || column?.IS_NULLABLE !== 'NO' || column.COLUMN_DEFAULT !== null)
        throw new Error('SERVER_DATABASE_SCHEMA_INVALID');
      const legacy = column.COLUMN_TYPE === "enum('CODEX','BYTED_ARK')";
      if (!legacy && column.COLUMN_TYPE !== IMAGE_MODEL_PROVIDER_V43)
        throw new Error('SERVER_DATABASE_SCHEMA_INVALID');
      // Refuse schema drift before altering the table or rewriting any configurations.
      await validateMysqlSchema(
        connection,
        mysqlSchemaWithoutForeignKeys(
          legacy
            ? { mar_agent_image_models: CORE_MYSQL_SCHEMA_V19.mar_agent_image_models! }
            : IMAGE_MODEL_PROVIDER_V43_SCHEMA
        )
      );
      if (legacy) await connection.execute(IMAGE_MODEL_PROVIDER_V43_SQL);
      // The appended enum is safe after interrupted DDL; update only rows not yet migrated.
      await connection.query('START TRANSACTION');
      try {
        await connection.execute(IMAGE_MODEL_AUTH_V43_SQL);
        await connection.query('COMMIT');
      } catch (error) {
        await connection.query('ROLLBACK');
        throw error;
      }
    }
  },
  {
    version: 44,
    name: 'user_notification_preferences',
    checksum: createHash('sha256').update(NOTIFICATION_PREFERENCES_COLUMN).digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      const [rows] = (await connection.execute(
        "SELECT COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME='notification_preferences'"
      )) as [readonly Record<string, unknown>[], unknown];
      if (rows.length === 0) await connection.execute(NOTIFICATION_PREFERENCES_COLUMN);
      // A previous migration must not require columns added by a later one.
      await validateMysqlSchema(connection, { users: USERS_SCHEMA_V44 });
    }
  },
  {
    version: 45,
    name: 'agent_notification_label',
    checksum: createHash('sha256').update(AGENT_NOTIFICATION_LABEL_SQL).digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      const [rows] = (await connection.execute(
        "SELECT COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='workbench_notifications' AND COLUMN_NAME='notification_label'"
      )) as [readonly Record<string, unknown>[], unknown];
      if (rows.length === 0) await connection.execute(AGENT_NOTIFICATION_LABEL_SQL);
      else if (
        rows.length !== 1 ||
        rows[0]?.COLUMN_TYPE !== AGENT_NOTIFICATION_LABEL_TYPE ||
        rows[0]?.IS_NULLABLE !== 'YES' ||
        rows[0]?.COLUMN_DEFAULT !== null
      )
        throw new Error('SERVER_DATABASE_SCHEMA_INVALID');
      await validateMysqlSchema(connection, MYSQL_AGENT_NOTIFICATION_LABEL_SCHEMA);
    }
  },
  {
    version: 46,
    name: 'user_workbench_notes',
    checksum: createHash('sha256').update(WORKBENCH_NOTES_COLUMN).digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      const [rows] = (await connection.execute(
        "SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME='workbench_notes'"
      )) as [readonly Record<string, unknown>[], unknown];
      if (rows.length === 0) await connection.execute(WORKBENCH_NOTES_COLUMN);
      await validateMysqlSchema(connection, { users: USERS_SCHEMA_V46 });
    }
  },
  {
    version: 47,
    name: 'node_idle_upgrade',
    checksum: createHash('sha256')
      .update(JSON.stringify([NODE_IDLE_UPGRADE_COLUMN_SQL, NODE_UPGRADE_ATTEMPTS_SQL]))
      .digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      const [rows] = (await connection.execute(
        "SELECT COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='nodes' AND COLUMN_NAME='idle_upgrade_enabled'"
      )) as [readonly Record<string, unknown>[], unknown];
      if (rows.length === 0) await connection.execute(NODE_IDLE_UPGRADE_COLUMN_SQL);
      else if (
        rows.length !== 1 ||
        rows[0]?.COLUMN_TYPE !== 'tinyint(1)' ||
        rows[0]?.IS_NULLABLE !== 'NO' ||
        String(rows[0]?.COLUMN_DEFAULT) !== '1'
      )
        throw new Error('SERVER_DATABASE_SCHEMA_INVALID');
      await connection.execute(
        NODE_UPGRADE_ATTEMPTS_SQL.replace('CREATE TABLE', 'CREATE TABLE IF NOT EXISTS')
      );
      await validateMysqlSchema(connection, {
        node_upgrade_attempts: NODE_UPGRADE_ATTEMPTS_SQL
      });
    }
  },
  MODEL_CONTEXT_GC_AUTOMATIC_MIGRATION,
  {
    version: 49,
    name: 'automation_webhook_secrets',
    checksum: createHash('sha256')
      .update(AUTOMATION_WEBHOOK_SECRETS_SQL)
      .update(AUTOMATION_INDEX_WEBHOOK_COLUMN)
      .digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      await connection.execute(
        AUTOMATION_WEBHOOK_SECRETS_SQL.replace('CREATE TABLE', 'CREATE TABLE IF NOT EXISTS')
      );
      const [rows] = await connection.execute(
        "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='scheduled_task_index' AND COLUMN_NAME='webhook_enabled'"
      );
      if (Array.isArray(rows) && rows.length === 0)
        await connection.execute(AUTOMATION_INDEX_WEBHOOK_COLUMN);
      await validateMysqlSchema(connection, {
        automation_webhook_secrets: AUTOMATION_WEBHOOK_SECRETS_SQL,
        scheduled_task_index: AUTOMATION_INDEX_CURRENT_SQL
      });
    }
  },
  {
    version: 50,
    name: 'intelligent_ui_preference',
    checksum: createHash('sha256').update(INTELLIGENT_UI_COLUMN).digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      const [rows] = (await connection.execute(
        "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME='intelligent_ui_enabled'"
      )) as [readonly Record<string, unknown>[], unknown];
      if (rows.length === 0) await connection.execute(INTELLIGENT_UI_COLUMN);
      await validateMysqlSchema(connection, { users: USERS_SCHEMA_V50 });
    }
  },
  AUTOMATION_SCHEMA_MIGRATION,
  {
    version: 52,
    name: CONNECTOR_IMAGE_MODEL_MIGRATION_TAG,
    checksum: createHash('sha256').update(CONNECTOR_IMAGE_MODEL_MIGRATION_TAG).digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      const [columns] = (await connection.execute(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='mar_agent_image_models'`
      )) as [readonly Record<string, unknown>[], unknown];
      const present = new Set(columns.map((row) => String(row['COLUMN_NAME'])));
      if (!present.has('id')) throw new Error('SERVER_DATABASE_SCHEMA_INVALID');
      if (!present.has('package_id') && !present.has('provider'))
        throw new Error('SERVER_DATABASE_SCHEMA_INVALID');
      if (!present.has('package_id') && present.has('provider'))
        await validateMysqlSchema(
          connection,
          mysqlSchemaWithoutForeignKeys(IMAGE_MODEL_PROVIDER_V43_SCHEMA)
        );
      const legacyRows = present.has('package_id') ? 'WHERE package_id IS NULL' : '';
      const [conflicts] = (await connection.execute(
        `SELECT owner_type,owner_user_id,owner_organization_id,COUNT(*) AS instance_count
         FROM mar_agent_image_models ${legacyRows}
         GROUP BY owner_type,owner_user_id,owner_organization_id
         HAVING COUNT(*) > 1 LIMIT 1`
      )) as [readonly Record<string, unknown>[], unknown];
      if (conflicts.length > 0) throw new Error('CONNECTOR_MIGRATION_SELECTION_REQUIRED');
      const addColumns: readonly [string, string][] = [
        [
          'package_id',
          'ALTER TABLE mar_agent_image_models ADD COLUMN package_id varchar(128) DEFAULT NULL'
        ],
        [
          'config_version',
          'ALTER TABLE mar_agent_image_models ADD COLUMN config_version int unsigned DEFAULT NULL'
        ],
        [
          'default_enabled',
          "ALTER TABLE mar_agent_image_models ADD COLUMN default_enabled tinyint(1) NOT NULL DEFAULT '1'"
        ],
        [
          'revision',
          "ALTER TABLE mar_agent_image_models ADD COLUMN revision bigint unsigned NOT NULL DEFAULT '1'"
        ],
        [
          'binding_revision',
          "ALTER TABLE mar_agent_image_models ADD COLUMN binding_revision bigint unsigned NOT NULL DEFAULT '1'"
        ]
      ];
      for (const [column, sql] of addColumns)
        if (!present.has(column)) await connection.execute(sql);
      if (present.has('provider')) {
        await connection.execute(
          `UPDATE mar_agent_image_models SET package_id='imagegen',config_version=1,
           config=JSON_SET(config,'$.provider',provider),default_enabled=TRUE WHERE package_id IS NULL`
        );
      } else {
        const [unmigrated] = (await connection.execute(
          'SELECT id FROM mar_agent_image_models WHERE package_id IS NULL LIMIT 1'
        )) as [readonly unknown[], unknown];
        if (unmigrated.length > 0) throw new Error('SERVER_DATABASE_SCHEMA_INVALID');
      }
      await connection.execute(
        'ALTER TABLE mar_agent_image_models MODIFY package_id varchar(128) NOT NULL, MODIFY config_version int unsigned NOT NULL'
      );
      const [indexes] = (await connection.execute(
        `SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS
         WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='mar_agent_image_models'`
      )) as [readonly Record<string, unknown>[], unknown];
      const indexNames = new Set(indexes.map((row) => String(row['INDEX_NAME'])));
      if (indexNames.has('mar_agent_image_models_directory'))
        await connection.execute(
          'ALTER TABLE mar_agent_image_models DROP INDEX mar_agent_image_models_directory'
        );
      if (indexNames.has('mar_agent_image_models_ownership'))
        await connection.execute(
          'ALTER TABLE mar_agent_image_models DROP INDEX mar_agent_image_models_ownership'
        );
      for (const [legacyColumn, legacyIndex] of [
        ['provider', 'mar_agent_image_models_provider'],
        ['normalized_name', 'mar_agent_image_models_normalized_name'],
        ['sort_order', 'mar_agent_image_models_sort_order']
      ] as const) {
        if (!present.has(legacyColumn)) continue;
        if (indexNames.has(legacyIndex))
          await connection.execute(`ALTER TABLE mar_agent_image_models DROP INDEX ${legacyIndex}`);
        await connection.execute(`ALTER TABLE mar_agent_image_models DROP COLUMN ${legacyColumn}`);
      }
      const [finalIndexes] = (await connection.execute(
        `SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS
         WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='mar_agent_image_models'`
      )) as [readonly Record<string, unknown>[], unknown];
      const finalNames = new Set(finalIndexes.map((row) => String(row['INDEX_NAME'])));
      for (const [name, sql] of [
        [
          'mar_agent_image_models_personal_package',
          'ALTER TABLE mar_agent_image_models ADD UNIQUE KEY mar_agent_image_models_personal_package (package_id,owner_user_id)'
        ],
        [
          'mar_agent_image_models_organization_package',
          'ALTER TABLE mar_agent_image_models ADD UNIQUE KEY mar_agent_image_models_organization_package (package_id,owner_organization_id)'
        ],
        [
          'mar_agent_image_models_package_enabled',
          'ALTER TABLE mar_agent_image_models ADD KEY mar_agent_image_models_package_enabled (package_id,enabled)'
        ],
        [
          'mar_agent_image_models_owner_organization_idx',
          'ALTER TABLE mar_agent_image_models ADD KEY mar_agent_image_models_owner_organization_idx (owner_organization_id)'
        ]
      ] as const)
        if (!finalNames.has(name)) await connection.execute(sql);
      for (const ddl of Object.values(connectorSchema))
        await connection.execute(ddl.replace('CREATE TABLE', 'CREATE TABLE IF NOT EXISTS'));
      await validateMysqlSchema(connection, {
        mar_agent_image_models: connectorSchema['mar_agent_image_models']!
      });
      await validateMysqlSchema(connection, {
        connector_node_overrides: connectorSchema['connector_node_overrides']!,
        connector_workspace_overrides: connectorSchema['connector_workspace_overrides']!
      });
    }
  },
  {
    version: 53,
    name: 'user_api_keys_and_connector_uploads',
    checksum: createHash('sha256').update(JSON.stringify(apiSchema)).digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      for (const ddl of Object.values(apiSchema))
        await connection.execute(ddl.replace('CREATE TABLE', 'CREATE TABLE IF NOT EXISTS'));
      await validateMysqlSchema(connection, apiSchema);
    }
  },
  {
    version: 54,
    name: 'template_connector_associations',
    checksum: createHash('sha256')
      .update('template_connector_associations:connector_ids:json:nullable:v1')
      .digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      const [columns] = (await connection.execute(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='conversation_template_publish_jobs' AND COLUMN_NAME='connector_ids'`
      )) as [readonly unknown[], unknown];
      if (!columns.length)
        await connection.execute(
          'ALTER TABLE conversation_template_publish_jobs ADD COLUMN connector_ids JSON DEFAULT NULL'
        );
      await validateMysqlSchema(connection, {
        conversation_template_publish_jobs: CORE_MYSQL_SCHEMA['conversation_template_publish_jobs']!
      });
    }
  },
  {
    version: 55,
    name: 'conversation_personal_instructions',
    checksum: createHash('sha256').update(ADD_CONVERSATION_SCOPE).digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      const [rows] = (await connection.execute(
        "SELECT COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='user_personal_instructions' AND COLUMN_NAME='scope'"
      )) as [readonly Record<string, unknown>[], unknown];
      const type = rows[0]?.['COLUMN_TYPE'];
      if (type === WORK_INSTRUCTION_SCOPE) {
        await validateMysqlSchema(
          connection,
          mysqlSchemaWithoutForeignKeys({
            user_personal_instructions: CORE_MYSQL_SCHEMA_V19['user_personal_instructions']!
          })
        );
        await connection.execute(ADD_CONVERSATION_SCOPE);
      } else if (type !== PERSONAL_INSTRUCTION_SCOPE)
        throw new Error('SERVER_DATABASE_SCHEMA_INVALID');
      await validateMysqlSchema(connection, {
        user_personal_instructions: CORE_MYSQL_SCHEMA['user_personal_instructions']!
      });
    }
  },
  CONVERSATION_DIRECTORY_MIGRATION,
  memoryMigration,
  memoryPreferenceMigration,
  personalAgentMigration,
  workSubscriptionMigration,
  personalAgentPreferenceMigration,
  SYSTEM_STATUS_MIGRATION,
  SYSTEM_STATUS_TIME_ZONE_MIGRATION
] as const;
