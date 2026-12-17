import { mailTemplatesEnUS } from './i18n/mail-templates.en-US.js';
import { mailTemplatesZhCN } from './i18n/mail-templates.zh-CN.js';
import { workSubscriptionTable, workSubscriptionMigration } from './work-subscription-migration.js';
import {
  personalAgentTable,
  personalAgentTableV59,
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
import connectorSchema from './mysql-connector-overrides-schema-v9.json' with { type: 'json' };
import { createMysqlBaselineMigration, type MysqlSchema } from './mysql-schema-support.js';
import { createHash } from 'node:crypto';
import {
  validateMysqlSchema,
  validateMysqlReferences,
  assertMysqlNoForeignKeys
} from './mysql-schema-support.js';
import { MODEL_CONTEXT_GC_AUTOMATIC_MIGRATION } from './model-settings-migration.js';
import {
  CONVERSATION_DIRECTORY_MIGRATION,
  CONVERSATION_DIRECTORY_SCHEMA
} from './conversation-directory-migration.js';
import {
  SYSTEM_STATUS_MIGRATION,
  UTC_STATUS_SCHEMA,
  SYSTEM_STATUS_TIME_ZONE_MIGRATION,
  SYSTEM_STATUS_SCHEMA
} from './system-status/system-status-migration.js';

import baseline from './mysql-core-schema-v46.json' with { type: 'json' };
import releasedHistory from './released-history-v46.json' with { type: 'json' };

// Physical keys are not installed. These logical links are still checked on every startup.
const coreReferences = [
  ['mar_agent_models', 'owner_user_id', 'users', 'id'],
  ['mar_agent_models', 'created_by', 'users', 'id'],
  ['node_registration_tokens', 'created_by_user_id', 'users', 'id'],
  ['node_registration_tokens', 'owner_user_id', 'users', 'id'],
  ['nodes', 'owner_user_id', 'users', 'id'],
  ['nodes', 'registered_by_user_id', 'users', 'id'],
  ['skill_sources', 'created_by_user_id', 'users', 'id'],
  ['skill_sources', 'owner_user_id', 'users', 'id'],
  ['user_personal_instructions', 'user_id', 'users', 'id'],
  ['user_quick_prompts', 'user_id', 'users', 'id'],
  ['user_sessions', 'user_id', 'users', 'id'],
  ['workspaces', 'node_id', 'nodes', 'id'],
  ['workspaces', 'owner_user_id', 'users', 'id'],
  ['environment_secrets', 'workspace_id', 'workspaces', 'workspace_id'],
  ['environment_secrets', 'node_id', 'nodes', 'id'],
  ['environment_secrets', 'owner_user_id', 'users', 'id'],
  ['node_credentials', 'node_id', 'nodes', 'id'],
  ['skill_favorites', 'created_by_user_id', 'users', 'id'],
  ['skill_favorites', 'owner_user_id', 'users', 'id'],
  ['skill_favorites', 'source_id', 'skill_sources', 'id'],
  ['skill_versions', 'favorite_id', 'skill_favorites', 'id'],
  ['conversation_templates', 'created_by_user_id', 'users', 'id'],
  ['conversation_templates', 'source_node_id', 'nodes', 'id'],
  ['conversation_templates', 'source_workspace_id', 'workspaces', 'workspace_id'],
  ['conversation_templates', 'updated_by_user_id', 'users', 'id'],
  ['workbench_notifications', 'user_id', 'users', 'id'],
  ['conversation_template_versions', 'published_by_user_id', 'users', 'id'],
  ['conversation_template_versions', 'template_id', 'conversation_templates', 'id'],
  ['conversation_template_publish_jobs', 'requested_by_user_id', 'users', 'id'],
  ['conversation_template_publish_jobs', 'template_id', 'conversation_templates', 'id'],
  ['conversation_template_publish_jobs', 'version_id', 'conversation_template_versions', 'id'],
  ['user_git_configurations', 'user_id', 'users', 'id'],
  ['user_mar_agent_model_orders', 'user_id', 'users', 'id'],
  ['user_mar_agent_model_orders', 'model_id', 'mar_agent_models', 'id'],
  ['mar_agent_image_models', 'owner_user_id', 'users', 'id'],
  ['mar_agent_image_models', 'created_by', 'users', 'id'],
  ['user_mar_agent_image_model_orders', 'user_id', 'users', 'id'],
  ['user_mar_agent_image_model_orders', 'image_model_id', 'mar_agent_image_models', 'id'],
  ['mail_deliveries', 'user_id', 'users', 'id']
] as const;
export const CORE_MYSQL_BASELINE_VERSION = 46;
export const CORE_MYSQL_SCHEMA_V46: MysqlSchema = baseline;
const SCHEDULED_TASK_INDEX_SQL = baseline.scheduled_task_index;
const AUTOMATION_INDEX_WEBHOOK_COLUMN =
  'ALTER TABLE scheduled_task_index ADD COLUMN webhook_enabled tinyint(1) NOT NULL DEFAULT 0 AFTER next_run_at';
const AUTOMATION_INDEX_CURRENT_SQL = SCHEDULED_TASK_INDEX_SQL.replace(
  '  `synced_at`',
  "  `webhook_enabled` tinyint(1) NOT NULL DEFAULT '0',\n  `synced_at`"
);
const INTELLIGENT_UI_COLUMN =
  'ALTER TABLE users ADD COLUMN intelligent_ui_enabled tinyint(1) NOT NULL DEFAULT 1';
const CONNECTOR_IMAGE_MODEL_MIGRATION_TAG = 'connector_instances_overrides_v1';
// Keep instance IDs and all grant, template and target references intact. Owner uniqueness
// makes a conflict abort the atomic update instead of combining unrelated credentials.
const RENAME_MEDIA_TOOLS = `UPDATE mar_agent_image_models
  SET package_id='media-tools', name='connectors.mediaTools.name' WHERE package_id='speech-tools'`;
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
const USERS_SCHEMA_V50 = baseline.users.replace(
  '  PRIMARY KEY',
  "  `intelligent_ui_enabled` tinyint(1) NOT NULL DEFAULT '1',\n  PRIMARY KEY"
);

const WORK_INSTRUCTION_SCOPE = "enum('COMMON','CODEX','CLAUDE_CODE','OPENCODE','MAR_AGENT')";
const PERSONAL_INSTRUCTION_SCOPE =
  "enum('COMMON','CODEX','CLAUDE_CODE','OPENCODE','MAR_AGENT','CONVERSATION')";
const ADD_CONVERSATION_SCOPE = `ALTER TABLE user_personal_instructions MODIFY COLUMN scope ${PERSONAL_INSTRUCTION_SCOPE} NOT NULL`;

// Compose the installation and upgrade validation schemas from the same DDL.
// Never compare an already upgraded database with the original v46 table layouts.
function coreSchemaAt(version: number): MysqlSchema {
  return {
    ...baseline,
    ...(version >= 47 && {
      nodes: baseline.nodes.replace(
        '  `upgrade_snapshot` json DEFAULT NULL,',
        "  `upgrade_snapshot` json DEFAULT NULL,\n  `idle_upgrade_enabled` tinyint(1) NOT NULL DEFAULT '1',"
      ),
      node_upgrade_attempts: NODE_UPGRADE_ATTEMPTS_SQL
    }),
    ...(version >= 49 && {
      scheduled_task_index: AUTOMATION_INDEX_CURRENT_SQL,
      automation_webhook_secrets: AUTOMATION_WEBHOOK_SECRETS_SQL
    }),
    ...(version >= 50 && { users: USERS_SCHEMA_V50 }),
    ...(version >= 51 && AUTOMATION_SCHEMA),
    ...(version >= 52 && connectorSchema),
    ...(version >= 53 && apiSchema),
    ...(version >= 54 && {
      conversation_template_publish_jobs: baseline.conversation_template_publish_jobs.replace(
        '  PRIMARY KEY',
        '  `connector_ids` json DEFAULT NULL,\n  PRIMARY KEY'
      )
    }),
    ...(version >= 55 && {
      user_personal_instructions: baseline.user_personal_instructions.replace(
        WORK_INSTRUCTION_SCOPE,
        PERSONAL_INSTRUCTION_SCOPE
      )
    }),
    ...(version >= 56 && CONVERSATION_DIRECTORY_SCHEMA),
    ...(version >= 57 && { ...memoryTables, model_usage_records: usageWithServer }),
    ...(version >= 58 && { conversation_memory: personalMemoryTable }),
    ...(version >= 59 && {
      personal_agents: version >= 61 ? personalAgentTable : personalAgentTableV59
    }),
    ...(version >= 60 && { work_subscriptions: workSubscriptionTable }),
    ...(version >= 62 && (version >= 63 ? SYSTEM_STATUS_SCHEMA : UTC_STATUS_SCHEMA))
  };
}
export const CORE_MYSQL_SCHEMA = coreSchemaAt(64);
export async function validateCoreMysqlReferences(
  connection: Pick<MysqlMigrationConnection, 'query'>
): Promise<void> {
  await validateMysqlReferences(connection, coreReferences);
}

export async function validateCoreMysqlBaseline(
  connection: MysqlMigrationConnection,
  version: number
): Promise<void> {
  await validateMysqlSchema(connection, coreSchemaAt(version));
}

export async function validateCoreMysqlDatabase(
  connection: MysqlMigrationConnection
): Promise<void> {
  await validateMysqlSchema(connection, CORE_MYSQL_SCHEMA);
  await validateCoreMysqlReferences(connection);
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

const coreInstallation = createMysqlBaselineMigration(
  'core_schema_v46',
  baseline,
  undefined,
  CORE_MYSQL_BASELINE_VERSION
);

// The v46 installation includes the final built-in mail rows, not just their table.
// A single atomic insert also handles a retry after DDL or a lost completion write.
const installationTemplates = [
  ['test-en-US', 'TEST', 'en-US', mailTemplatesEnUS.test, 1],
  ['test-zh-CN', 'TEST', 'zh-CN', mailTemplatesZhCN.test, 1],
  ['notification-en-US', 'NOTIFICATION', 'en-US', mailTemplatesEnUS.notification, 2],
  ['notification-zh-CN', 'NOTIFICATION', 'zh-CN', mailTemplatesZhCN.notification, 2]
] as const;

export const CORE_MYSQL_MIGRATIONS = [
  {
    ...coreInstallation,
    async up(connection: MysqlMigrationConnection) {
      await coreInstallation.up(connection);
      const now = Date.now();
      await connection.execute(
        `INSERT INTO mail_templates
         (id,kind,locale,name,subject,body,revision,is_default,created_at,updated_at)
         VALUES ${installationTemplates.map(() => '(?,?,?,?,?,?,?,1,?,?)').join(',')}
         ON DUPLICATE KEY UPDATE id=id`,
        installationTemplates.flatMap(([id, kind, locale, template, revision]) => [
          id,
          kind,
          locale,
          template.name,
          template.subject,
          template.body,
          revision,
          now,
          now
        ])
      );
    },
    releasedHistory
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
        await validateMysqlSchema(connection, {
          mar_agent_image_models: baseline.mar_agent_image_models
        });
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
        await validateMysqlSchema(connection, {
          user_personal_instructions: CORE_MYSQL_SCHEMA_V46['user_personal_instructions']!
        });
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
  SYSTEM_STATUS_TIME_ZONE_MIGRATION,
  {
    version: 64,
    name: 'rename_speech_tools_to_media_tools',
    checksum: createHash('sha256').update(RENAME_MEDIA_TOOLS).digest('hex'),
    up: async (connection: MysqlMigrationConnection) => {
      await connection.execute(RENAME_MEDIA_TOOLS);
    }
  }
] as const;
