import { collectionSchema } from './mini-apps/mini-app-collection-schema.js';
import { createHash } from 'node:crypto';
import { miniAppPolicySchema } from './mini-apps/mini-app-organization-policy.js';
import { miniAppShareSchema } from './mini-apps/mini-app-shares.js';
import { miniAppDeliverySchema } from './mini-apps/mini-app-delivery-schema.js';
import { miniAppMysqlSchema } from './mini-apps/mini-app-mysql-schema.js';
import { mailTemplatesEnUS } from './i18n/mail-templates.en-US.js';
import { mailTemplatesZhCN } from './i18n/mail-templates.zh-CN.js';
import type { MysqlMigrationConnection } from './mysql-migration-contracts.js';
import { createMysqlBaselineMigration, type MysqlSchema } from './mysql-schema-support.js';
import {
  normalizeMysqlTableDefinition,
  validateMysqlSchema,
  validateMysqlReferences,
  assertMysqlNoForeignKeys
} from './mysql-schema-support.js';
import baseline from './mysql-core-schema-v64.json' with { type: 'json' };
import releasedHistory from './released-history-v64.json' with { type: 'json' };

// Physical keys are not installed. These logical links are still checked on every startup.
const coreReferences = [
  ['conversation_memory_cues', 'project_id', 'conversation_projects', 'id'],
  ['mini_app_policies', 'app_id', 'mini_apps', 'id'],
  ['mini_apps', 'owner_user_id', 'users', 'id'],
  ['mini_app_snapshots', 'app_id', 'mini_apps', 'id'],
  ['mini_app_files', 'snapshot_id', 'mini_app_snapshots', 'id'],
  ['mini_app_users', 'user_id', 'users', 'id'],
  ['mini_app_users', 'app_id', 'mini_apps', 'id'],
  ['mini_app_records', 'user_id', 'users', 'id'],
  ['mini_app_records', 'app_id', 'mini_apps', 'id'],
  ['mini_app_indexes', 'user_id', 'users', 'id'],
  ['mini_app_indexes', 'app_id', 'mini_apps', 'id'],
  ['mini_app_collections', 'user_id', 'users', 'id'],
  ['mini_app_collections', 'app_id', 'mini_apps', 'id'],
  ['temporary_secrets', 'user_id', 'users', 'id'],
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
const extensionColumn =
  'ALTER TABLE mini_app_snapshots ADD COLUMN extension_generation int unsigned DEFAULT NULL';
const releaseColumn =
  'ALTER TABLE mini_apps ADD COLUMN release_generation int unsigned NOT NULL DEFAULT 0';
export const CORE_MYSQL_BASELINE_VERSION = 64;
export const CORE_MYSQL_SCHEMA_V64: MysqlSchema = baseline;
const temporarySchema = {
  temporary_secrets:
    "CREATE TABLE `temporary_secrets` (\n  `id` char(36) NOT NULL,\n  `user_id` bigint unsigned NOT NULL,\n  `kind` enum('workspace','chat','draft') NOT NULL,\n  `node_id` varbinary(512) NOT NULL,\n  `target_id` varbinary(1024) NOT NULL,\n  `name` varchar(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,\n  `secret_value` mediumtext NOT NULL,\n  `expires_at` bigint NOT NULL,\n  PRIMARY KEY (`id`),\n  UNIQUE KEY `temporary_scope_name` (`user_id`,`kind`,`node_id`,`target_id`,`name`),\n  KEY `temporary_expiry` (`expires_at`)\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci"
};
// Keep the JSON record authoritative: revisions and historical rows project the same
// decimal values into the window index without an application backfill or dual writes.
const usageCacheColumns = [
  "`cache_read_tokens` decimal(38,0) GENERATED ALWAYS AS (json_unquote(json_extract(`record`,_utf8mb4'$.cacheReadTokens'))) VIRTUAL",
  "`cache_write_tokens` decimal(38,0) GENERATED ALWAYS AS (json_unquote(json_extract(`record`,_utf8mb4'$.cacheWriteTokens'))) VIRTUAL"
];
const usageWindowIndex =
  'KEY `model_usage_windows` (`user_id`,`purpose`,`ended_at`,`input_tokens`,`output_tokens`,`cache_read_tokens`,`cache_write_tokens`)';
const usageWithColumns = baseline.model_usage_records.replace(
  '  PRIMARY KEY',
  `  ${usageCacheColumns.join(',\n  ')},\n  PRIMARY KEY`
);
const usageWithWindows = usageWithColumns.replace(
  '  PRIMARY KEY',
  `  ${usageWindowIndex},\n  PRIMARY KEY`
);
// Separate in-place DDL avoids copying the ledger when indexing new virtual columns.
const addUsageColumns = `ALTER TABLE model_usage_records ADD COLUMN ${usageCacheColumns.join(', ADD COLUMN ')}, ALGORITHM=INPLACE`;
const addUsageIndex = `ALTER TABLE model_usage_records ADD ${usageWindowIndex}, ALGORITHM=INPLACE`;

// Keep external ledger identities stable while clustering on a narrow, append-only key.
const usageId = '`id` bigint unsigned NOT NULL AUTO_INCREMENT';
const usageKeys = [
  'PRIMARY KEY (`id`)',
  'UNIQUE KEY `model_usage_source` (`source_key`)',
  'KEY `model_usage_user_model_time` (`user_id`,`purpose`,`model_key`(512),`ended_at`,`id`)',
  'KEY `model_usage_user_time` (`user_id`,`purpose`,`ended_at`,`id`,`started_at`,`received_at`)',
  'KEY `model_usage_global_time` (`purpose`,`ended_at`,`id`,`user_id`,`input_tokens`,`output_tokens`,`cache_read_tokens`,`cache_write_tokens`)',
  'KEY `model_usage_expiry` ((coalesce(`ended_at`,`started_at`)))'
];
const usageWithGlobal = usageWithWindows.replace(
  / {2}KEY `model_usage_user_model_time`[^]*?\n\) ENGINE/,
  '  ' +
    [...usageCacheColumns, usageId, usageWindowIndex, ...usageKeys].join(',\n  ') +
    '\n) ENGINE'
);
const upgradeUsageIndexes =
  'ALTER TABLE model_usage_records DROP PRIMARY KEY, DROP INDEX model_usage_user_time, DROP INDEX model_usage_user_model_time, DROP INDEX model_usage_retention, ADD COLUMN ' +
  usageId +
  ', ADD ' +
  usageKeys.join(', ADD ') +
  ', ALGORITHM=COPY';
const accessBoundary = "`access_invalid_before` bigint unsigned NOT NULL DEFAULT '0'";
const counterColumns = ['active_keys', 'active_bytes', 'dead_keys'].map(
  (name) => '`' + name + "` bigint unsigned NOT NULL DEFAULT '0'"
);
// NULL is an unfinished scope, not a zero balance. The temporary index makes restart
// independent of how many owners have already committed their counts.
const pendingColumns = ['`active_keys` bigint unsigned DEFAULT NULL', ...counterColumns.slice(1)];
const progressIndex = 'KEY `mini_app_pending_usage` (`active_keys`)';
const addCounters =
  'ALTER TABLE mini_app_users ADD COLUMN ' +
  pendingColumns.join(', ADD COLUMN ') +
  ', ADD ' +
  progressIndex;
const finishCounters =
  'ALTER TABLE mini_app_users MODIFY COLUMN ' +
  counterColumns[0] +
  ', DROP INDEX mini_app_pending_usage';
const pendingOwners =
  'SELECT user_id,app_id FROM mini_app_users WHERE active_keys IS NULL ORDER BY user_id,app_id LIMIT 64 FOR UPDATE';
const backfillCounters = `UPDATE mini_app_users u JOIN (
 SELECT COUNT(value_json) live,COALESCE(SUM(OCTET_LENGTH(value_json)),0) bytes_used,COUNT(*)-COUNT(value_json) dead
 FROM mini_app_data WHERE user_id=? AND app_id=?
) d SET u.active_keys=d.live,u.active_bytes=d.bytes_used,u.dead_keys=d.dead
 WHERE u.user_id=? AND u.app_id=? AND u.active_keys IS NULL`;
async function migrateUsage(connection: MysqlMigrationConnection) {
  const [columns] = await connection.query(
    "SELECT IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='mini_app_users' AND COLUMN_NAME='active_keys'"
  );
  if (!Array.isArray(columns)) throw Error('SERVER_DATABASE_SCHEMA_MISMATCH');
  if (!columns.length) {
    await validateMysqlSchema(connection, { mini_app_users: miniAppMysqlSchema.mini_app_users });
    await connection.query(addCounters);
  }
  if (!columns.length || columns[0].IS_NULLABLE === 'YES') {
    const staging = miniAppMysqlSchema.mini_app_users
      .replace(
        '  PRIMARY KEY',
        pendingColumns.map((c) => '  ' + c + ',\n').join('') + '  PRIMARY KEY'
      )
      .replace('\n) ENGINE', ',\n  ' + progressIndex + '\n) ENGINE');
    await validateMysqlSchema(connection, { mini_app_users: staging });
    for (;;) {
      await connection.query('START TRANSACTION');
      try {
        const [owners] = await connection.query(pendingOwners);
        if (!Array.isArray(owners)) throw Error('SERVER_DATABASE_SCHEMA_MISMATCH');
        for (const row of owners)
          await connection.execute(backfillCounters, [
            row.user_id,
            row.app_id,
            row.user_id,
            row.app_id
          ]);
        await connection.query('COMMIT');
        if (owners.length < 64) break;
      } catch (error) {
        await connection.query('ROLLBACK');
        throw error;
      }
    }
    await connection.query(finishCounters);
  }
  await validateMysqlSchema(connection, { mini_app_users: coreSchemaAt(78).mini_app_users! });
}
const projectionColumn = '`projection` varbinary(2048) DEFAULT NULL';
const addProjection = 'ALTER TABLE mini_app_data ADD COLUMN ' + projectionColumn;
const expiryColumn = '`expires_at` bigint DEFAULT NULL';
const expiryIndex = 'KEY `mini_app_expiry` (`expires_at`)';
const addExpiry = 'ALTER TABLE mini_app_data ADD COLUMN ' + expiryColumn + ', ADD ' + expiryIndex;
function appDataSchema(version: number) {
  const fields = version >= 80 ? [projectionColumn, expiryColumn] : [projectionColumn];
  const base = miniAppMysqlSchema.mini_app_data.replace(
    '  PRIMARY KEY',
    fields.map((f) => '  ' + f + ',\n').join('') + '  PRIMARY KEY'
  );
  return version >= 80 ? base.replace('\n) ENGINE', ',\n  ' + expiryIndex + '\n) ENGINE') : base;
}
const groupingRevision = '`grouping_reviewed_revision` bigint unsigned DEFAULT NULL';
const projectMemoryColumns = [
  "`memory_revision` bigint unsigned NOT NULL DEFAULT '0'",
  '`memory_summary` blob'
];
const cueProjectColumn =
  '`project_id` varchar(160) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT NULL';
const cueProjectIndex = 'KEY `memory_scope` (`user_id`,`project_id`)';
const memoryAlterations = [
  [
    'conversation_projects',
    'memory_revision',
    'ALTER TABLE conversation_projects ADD COLUMN ' + projectMemoryColumns.join(', ADD COLUMN ')
  ],
  [
    'conversation_memory_cues',
    'project_id',
    'ALTER TABLE conversation_memory_cues ADD COLUMN ' +
      cueProjectColumn +
      ', ADD ' +
      cueProjectIndex
  ]
] as const;
const addGroupingRevision = 'ALTER TABLE conversation_memory ADD COLUMN ' + groupingRevision;
const addAccessBoundary = 'ALTER TABLE users ADD COLUMN ' + accessBoundary;
const dropTemplateNameIndex =
  'ALTER TABLE conversation_templates DROP INDEX conversation_templates_name';
const templatesWithoutNameIndex = baseline.conversation_templates.replace(
  '  UNIQUE KEY `conversation_templates_name` (`normalized_name`),\n',
  ''
);

// A released ledger prefix can coexist with completed migrations after the baseline.
// Validate the schema at that exact version before replacing the prefix.
function coreSchemaAt(version: number): MysqlSchema {
  const schema: MysqlSchema = {
    ...CORE_MYSQL_SCHEMA_V64,
    ...(version >= 86 && {
      audit_events: baseline.audit_events.replace(
        '`client_message_id` varchar(128)',
        '`client_message_id` varchar(512)'
      )
    }),
    ...(version >= 85 && {
      conversation_directory: baseline.conversation_directory.replace(
        '  PRIMARY KEY',
        '  ' + collaborationColumn + ',\n  PRIMARY KEY'
      )
    }),
    ...(version >= 84 && {
      conversation_projects: baseline.conversation_projects.replace(
        '  PRIMARY KEY',
        projectMemoryColumns.map((c) => '  ' + c + ',\n').join('') + '  PRIMARY KEY'
      ),
      conversation_memory_cues: baseline.conversation_memory_cues
        .replace('  PRIMARY KEY', '  ' + cueProjectColumn + ',\n  PRIMARY KEY')
        .replace('\n) ENGINE', ',\n  ' + cueProjectIndex + '\n) ENGINE')
    }),
    ...(version >= 82 && collectionSchema),
    ...(version >= 65 && temporarySchema),
    ...(version >= 66 && miniAppMysqlSchema),
    ...(version >= 67 && miniAppDeliverySchema),
    ...(version >= 68 && miniAppShareSchema),
    ...(version >= 69 && miniAppPolicySchema),
    ...(version >= 70 && {
      users: baseline.users.replace('  `workbench_notes` json DEFAULT NULL,\n', '')
    }),
    ...(version >= 71 && {
      mini_apps: miniAppMysqlSchema.mini_apps.replace(
        '  PRIMARY KEY',
        "  \x60release_generation\x60 int unsigned NOT NULL DEFAULT '0',\n  PRIMARY KEY"
      )
    }),
    ...(version >= 72 && {
      model_usage_records: version >= 76 ? usageWithGlobal : usageWithWindows
    }),
    ...(version >= 73 && {
      mini_app_snapshots: miniAppMysqlSchema.mini_app_snapshots.replace(
        '  PRIMARY KEY',
        '  \x60extension_generation\x60 int unsigned DEFAULT NULL,\n  PRIMARY KEY'
      )
    }),
    ...(version >= 74 && { conversation_templates: templatesWithoutNameIndex }),
    ...(version >= 75 && {
      users: baseline.users
        .replace('  `workbench_notes` json DEFAULT NULL,\n', '')
        .replace('  PRIMARY KEY', '  ' + accessBoundary + ',\n  PRIMARY KEY')
    }),
    ...(version >= 79 && { mini_app_data: appDataSchema(version) }),
    ...(version >= 78 && {
      mini_app_users: miniAppMysqlSchema.mini_app_users.replace(
        '  PRIMARY KEY',
        counterColumns.map((c) => '  ' + c + ',\n').join('') + '  PRIMARY KEY'
      )
    }),
    ...(version >= 77 && {
      conversation_memory: baseline.conversation_memory.replace(
        '  PRIMARY KEY',
        '  ' + groupingRevision + ',\n  PRIMARY KEY'
      )
    })
  };
  if (version < 81) return schema;
  const { mini_app_data, ...rest } = schema;
  return {
    ...rest,
    mini_app_records: mini_app_data!
      .replace('mini_app_data', 'mini_app_records')
      .replace(
        '  PRIMARY KEY',
        version >= 83
          ? '  `created_revision` bigint unsigned DEFAULT NULL,\n  PRIMARY KEY'
          : '  PRIMARY KEY'
      )
  };
}
const addCreation =
  'ALTER TABLE mini_app_records ADD COLUMN `created_revision` bigint unsigned DEFAULT NULL';
const fenceStore = 'RENAME TABLE mini_app_data TO mini_app_records';
const collaborationColumn = '`collaboration_revision` bigint unsigned DEFAULT NULL';
const addCollaboration = 'ALTER TABLE conversation_directory ADD COLUMN ' + collaborationColumn;
const widenAuditInput =
  'ALTER TABLE audit_events MODIFY COLUMN client_message_id varchar(512) DEFAULT NULL';
export const CORE_MYSQL_SCHEMA = coreSchemaAt(86);
export async function validateCoreMysqlReferences(
  connection: Pick<MysqlMigrationConnection, 'query'>
): Promise<void> {
  await validateMysqlReferences(connection, coreReferences);
  // Only a retired template can refer to a removed registration.
  const [rows] = await connection.query(`SELECT 1 AS orphan FROM conversation_templates t
    LEFT JOIN nodes n ON n.id=t.source_node_id
    LEFT JOIN workspaces w ON w.workspace_id=t.source_workspace_id AND w.node_id=t.source_node_id
    LEFT JOIN workspace_tombstones tomb ON tomb.workspace_id=t.source_workspace_id
    WHERE (n.id IS NULL OR w.workspace_id IS NULL)
      AND NOT (t.status='DELETED' AND w.workspace_id IS NULL AND tomb.workspace_id IS NOT NULL) LIMIT 1`);
  if (!Array.isArray(rows) || rows.length !== 0)
    throw Object.assign(new Error('SERVER_DATABASE_REFERENCE_INVALID'), {
      publicDetails: 'A conversation template has an invalid source Node or Workspace.'
    });
}

export async function validateCoreMysqlBaseline(
  connection: MysqlMigrationConnection,
  version = CORE_MYSQL_BASELINE_VERSION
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
  'core_schema_v64',
  baseline,
  undefined,
  CORE_MYSQL_BASELINE_VERSION
);

// The v64 installation includes the final built-in mail rows, not just their table.
// A single atomic insert also handles a retry after DDL or a lost completion write.
const installationTemplates = [
  ['test-en-US', 'TEST', 'en-US', mailTemplatesEnUS.test, 1],
  ['test-zh-CN', 'TEST', 'zh-CN', mailTemplatesZhCN.test, 1],
  ['notification-en-US', 'NOTIFICATION', 'en-US', mailTemplatesEnUS.notification, 2],
  ['notification-zh-CN', 'NOTIFICATION', 'zh-CN', mailTemplatesZhCN.notification, 2]
] as const;

const retireNotes = 'ALTER TABLE `users` DROP COLUMN `workbench_notes`';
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
  createMysqlBaselineMigration('core_temporary_secrets', temporarySchema, undefined, 65),
  createMysqlBaselineMigration('core_mini_apps', miniAppMysqlSchema, undefined, 66),
  createMysqlBaselineMigration('core_mini_app_deliveries', miniAppDeliverySchema, undefined, 67),
  createMysqlBaselineMigration('core_mini_app_shares', miniAppShareSchema, undefined, 68),
  createMysqlBaselineMigration('core_mini_app_policies', miniAppPolicySchema, undefined, 69),
  {
    version: 70,
    name: 'core_retire_workbench_notes',
    checksum: createHash('sha256').update(retireNotes).digest('hex'),
    async up(connection: MysqlMigrationConnection) {
      // ALTER may have committed before the migration ledger was updated.
      const [columns] = await connection.query(
        "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME='workbench_notes'"
      );
      if (!Array.isArray(columns)) throw Error('SERVER_DATABASE_SCHEMA_MISMATCH');
      if (columns.length) await connection.query(retireNotes);
      await validateMysqlSchema(connection, { users: coreSchemaAt(70).users! });
    }
  },
  {
    version: 71,
    name: 'core_mini_app_release_generation',
    checksum: createHash('sha256').update(releaseColumn).digest('hex'),
    async up(connection: MysqlMigrationConnection) {
      const [columns] = await connection.query(
        "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='mini_apps' AND COLUMN_NAME='release_generation'"
      );
      if (!Array.isArray(columns)) throw Error('SERVER_DATABASE_SCHEMA_MISMATCH');
      if (!columns.length) await connection.query(releaseColumn);
      await validateMysqlSchema(connection, { mini_apps: CORE_MYSQL_SCHEMA.mini_apps! });
    }
  },
  {
    version: 72,
    name: 'core_model_usage_windows',
    checksum: createHash('sha256').update([addUsageColumns, addUsageIndex].join(';')).digest('hex'),
    async up(connection: MysqlMigrationConnection) {
      // Either ALTER may have committed before the ledger recorded completion.
      const [rows] = await connection.query('SHOW CREATE TABLE `model_usage_records`');
      const ddl = (rows as { 'Create Table': unknown }[])[0]?.['Create Table'];
      if (typeof ddl !== 'string') throw Error('SERVER_DATABASE_SCHEMA_MISMATCH');
      const current = normalizeMysqlTableDefinition(ddl);
      if (current === normalizeMysqlTableDefinition(usageWithWindows)) return;
      if (current === normalizeMysqlTableDefinition(baseline.model_usage_records)) {
        await connection.query(addUsageColumns);
      } else if (current !== normalizeMysqlTableDefinition(usageWithColumns)) {
        throw Error('SERVER_DATABASE_SCHEMA_MISMATCH');
      }
      await connection.query(addUsageIndex);
      await validateMysqlSchema(connection, { model_usage_records: usageWithWindows });
    }
  },
  {
    version: 73,
    name: 'core_retained_extension_releases',
    checksum: createHash('sha256').update(extensionColumn).digest('hex'),
    async up(connection: MysqlMigrationConnection) {
      const [columns] = await connection.query(
        "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='mini_app_snapshots' AND COLUMN_NAME='extension_generation'"
      );
      if (!Array.isArray(columns)) throw Error('SERVER_DATABASE_SCHEMA_MISMATCH');
      if (!columns.length) await connection.query(extensionColumn);
      await validateMysqlSchema(connection, {
        mini_app_snapshots: CORE_MYSQL_SCHEMA.mini_app_snapshots!
      });
    }
  },
  {
    version: 74,
    name: 'core_allow_duplicate_template_names',
    checksum: createHash('sha256').update(dropTemplateNameIndex).digest('hex'),
    async up(connection: MysqlMigrationConnection) {
      // The index may already be gone if DDL committed before the ledger write.
      const [rows] = await connection.query(
        "SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='conversation_templates' AND INDEX_NAME='conversation_templates_name'"
      );
      if (!Array.isArray(rows)) throw Error('SERVER_DATABASE_SCHEMA_MISMATCH');
      if (rows.length) await connection.query(dropTemplateNameIndex);
      await validateMysqlSchema(connection, { conversation_templates: templatesWithoutNameIndex });
    }
  },
  {
    version: 75,
    name: 'core_user_access_boundary',
    checksum: createHash('sha256').update(addAccessBoundary).digest('hex'),
    async up(connection: MysqlMigrationConnection) {
      const [columns] = await connection.query(
        "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME='access_invalid_before'"
      );
      if (!Array.isArray(columns)) throw Error('SERVER_DATABASE_SCHEMA_MISMATCH');
      if (!columns.length) await connection.query(addAccessBoundary);
      await validateMysqlSchema(connection, { users: CORE_MYSQL_SCHEMA.users! });
    }
  },
  {
    version: 76,
    name: 'core_model_usage_global_time',
    checksum: createHash('sha256').update(upgradeUsageIndexes).digest('hex'),
    async up(connection: MysqlMigrationConnection) {
      const [rows] = await connection.query('SHOW CREATE TABLE model_usage_records');
      const ddl = (rows as { 'Create Table': string }[])[0]?.['Create Table'];
      if (!ddl) throw Error('SERVER_DATABASE_SCHEMA_MISMATCH');
      const current = normalizeMysqlTableDefinition(ddl);
      if (current === normalizeMysqlTableDefinition(usageWithGlobal)) return;
      if (current !== normalizeMysqlTableDefinition(usageWithWindows))
        throw Error('SERVER_DATABASE_SCHEMA_MISMATCH');
      await connection.query(upgradeUsageIndexes);
      await validateMysqlSchema(connection, { model_usage_records: usageWithGlobal });
    }
  },
  {
    version: 77,
    name: 'core_memory_grouping_review',
    checksum: createHash('sha256').update(addGroupingRevision).digest('hex'),
    async up(connection: MysqlMigrationConnection) {
      const [columns] = await connection.query(
        "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='conversation_memory' AND COLUMN_NAME='grouping_reviewed_revision'"
      );
      if (!Array.isArray(columns)) throw Error('SERVER_DATABASE_SCHEMA_MISMATCH');
      if (!columns.length) {
        // DDL commits independently of the ledger. Reject drift before adding the column.
        await validateMysqlSchema(connection, {
          conversation_memory: baseline.conversation_memory
        });
        await connection.query(addGroupingRevision);
      }
      await validateMysqlSchema(connection, {
        conversation_memory: coreSchemaAt(77).conversation_memory!
      });
    }
  },
  {
    version: 78,
    name: 'core_mini_app_usage',
    checksum: createHash('sha256')
      .update(addCounters + pendingOwners + backfillCounters + finishCounters)
      .digest('hex'),
    up: migrateUsage
  },
  {
    version: 79,
    name: 'core_mini_app_projections',
    checksum: createHash('sha256').update(addProjection).digest('hex'),
    async up(connection: MysqlMigrationConnection) {
      const [rows] = await connection.query(
        "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='mini_app_data' AND COLUMN_NAME='projection'"
      );
      if (!Array.isArray(rows)) throw Error('SERVER_DATABASE_SCHEMA_MISMATCH');
      if (!rows.length) {
        await validateMysqlSchema(connection, { mini_app_data: miniAppMysqlSchema.mini_app_data });
        await connection.query(addProjection);
      }
      await validateMysqlSchema(connection, { mini_app_data: coreSchemaAt(79).mini_app_data! });
    }
  },
  {
    version: 80,
    name: 'core_mini_app_expiry',
    checksum: createHash('sha256').update(addExpiry).digest('hex'),
    async up(connection: MysqlMigrationConnection) {
      const [rows] = await connection.query(
        "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='mini_app_data' AND COLUMN_NAME='expires_at'"
      );
      if (!Array.isArray(rows)) throw Error('SERVER_DATABASE_SCHEMA_MISMATCH');
      if (!rows.length) {
        await validateMysqlSchema(connection, { mini_app_data: appDataSchema(79) });
        await connection.query(addExpiry);
      }
      await validateMysqlSchema(connection, { mini_app_data: appDataSchema(80) });
    }
  },
  // A pre-counter process must fail at the storage boundary, not merely at startup.
  {
    version: 81,
    name: 'core_mini_app_writer_fence',
    checksum: createHash('sha256').update(fenceStore).digest('hex'),
    async up(connection: MysqlMigrationConnection) {
      const [rows] = await connection.query(
        "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='mini_app_data'"
      );
      if (!Array.isArray(rows)) throw Error('SERVER_DATABASE_SCHEMA_MISMATCH');
      if (rows.length) {
        await validateMysqlSchema(connection, { mini_app_data: appDataSchema(80) });
        await connection.query(fenceStore);
      }
      await validateMysqlSchema(connection, {
        mini_app_records: coreSchemaAt(81).mini_app_records!
      });
    }
  },
  createMysqlBaselineMigration('core_mini_app_collections', collectionSchema, undefined, 82),
  {
    version: 83,
    name: 'core_mini_app_creation_revision',
    checksum: createHash('sha256').update(addCreation).digest('hex'),
    async up(connection: MysqlMigrationConnection) {
      const [rows] = await connection.query(
        "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='mini_app_records' AND COLUMN_NAME='created_revision'"
      );
      if (!Array.isArray(rows)) throw Error('SERVER_DATABASE_SCHEMA_MISMATCH');
      if (!rows.length) {
        await validateMysqlSchema(connection, {
          mini_app_records: coreSchemaAt(82).mini_app_records!
        });
        await connection.query(addCreation);
      }
      await validateMysqlSchema(connection, {
        mini_app_records: coreSchemaAt(83).mini_app_records!
      });
    }
  },
  {
    version: 84,
    name: 'core_project_memory',
    checksum: createHash('sha256').update(JSON.stringify(memoryAlterations)).digest('hex'),
    async up(connection: MysqlMigrationConnection) {
      // MySQL commits each ALTER independently. Validate both tables before changing either.
      const pending: string[] = [];
      for (const [table, column, sql] of memoryAlterations) {
        const [rows] = await connection.query(
          `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='${table}' AND COLUMN_NAME='${column}'`
        );
        if (!Array.isArray(rows)) throw Error('SERVER_DATABASE_SCHEMA_MISMATCH');
        await validateMysqlSchema(connection, {
          [table]: rows.length ? CORE_MYSQL_SCHEMA[table]! : baseline[table]
        });
        if (!rows.length) pending.push(sql);
      }
      for (const sql of pending) await connection.query(sql);
      for (const [table] of memoryAlterations)
        await validateMysqlSchema(connection, { [table]: CORE_MYSQL_SCHEMA[table]! });
    }
  },
  {
    version: 85,
    name: 'core_conversation_collaboration',
    checksum: createHash('sha256').update(addCollaboration).digest('hex'),
    async up(connection: MysqlMigrationConnection) {
      const [rows] = await connection.query(
        "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='conversation_directory' AND COLUMN_NAME='collaboration_revision'"
      );
      if (!Array.isArray(rows)) throw Error('SERVER_DATABASE_SCHEMA_MISMATCH');
      if (!rows.length) {
        await validateMysqlSchema(connection, {
          conversation_directory: baseline.conversation_directory
        });
        await connection.query(addCollaboration);
      }
      await validateMysqlSchema(connection, {
        conversation_directory: CORE_MYSQL_SCHEMA.conversation_directory!
      });
    }
  },
  {
    version: 86,
    name: 'core_audit_input_identity',
    checksum: createHash('sha256').update(widenAuditInput).digest('hex'),
    async up(connection: MysqlMigrationConnection) {
      const [rows] = await connection.query(
        "SELECT CHARACTER_MAXIMUM_LENGTH AS width FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='audit_events' AND COLUMN_NAME='client_message_id'"
      );
      if (Array.isArray(rows) && rows.length === 1 && Number(rows[0].width) === 128) {
        await validateMysqlSchema(connection, { audit_events: baseline.audit_events });
        await connection.query(widenAuditInput);
      }
      await validateMysqlSchema(connection, { audit_events: CORE_MYSQL_SCHEMA.audit_events! });
    }
  }
] as const;
