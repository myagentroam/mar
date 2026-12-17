import { createHash } from 'node:crypto';
import { validateMysqlSchema } from '../mysql-schema-support.js';
import type { MysqlMigration, MysqlMigrationConnection } from '../mysql-migration-contracts.js';

export const UTC_STATUS_SCHEMA = {
  system_status_days: `CREATE TABLE \`system_status_days\` (
    \`component\` varchar(64) NOT NULL,
    \`node_id\` varchar(128) NOT NULL DEFAULT '',
    \`utc_day\` char(10) NOT NULL,
    \`success\` bigint unsigned NOT NULL DEFAULT '0',
    \`failure\` bigint unsigned NOT NULL DEFAULT '0',
    \`skip\` bigint unsigned NOT NULL DEFAULT '0',
    \`unknown\` bigint unsigned NOT NULL DEFAULT '0',
    \`partial\` bigint unsigned NOT NULL DEFAULT '0',
    \`timed\` bigint unsigned NOT NULL DEFAULT '0',
    \`total_ms\` bigint unsigned NOT NULL DEFAULT '0',
    \`max_ms\` bigint unsigned NOT NULL DEFAULT '0',
    \`state\` varchar(16) NOT NULL DEFAULT 'unknown',
    \`gap\` tinyint(1) NOT NULL DEFAULT '0',
    \`reasons\` json NOT NULL,
    \`last_success\` bigint DEFAULT NULL,
    \`last_failure\` bigint DEFAULT NULL,
    \`online_ms\` bigint unsigned NOT NULL DEFAULT '0',
    \`observed_ms\` bigint unsigned NOT NULL DEFAULT '0',
    \`disconnects\` bigint unsigned NOT NULL DEFAULT '0',
    PRIMARY KEY (\`component\`,\`node_id\`,\`utc_day\`),
    KEY \`system_status_days_retention\` (\`utc_day\`),
    KEY \`system_status_days_component_day\` (\`component\`,\`utc_day\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
  system_status_incidents: `CREATE TABLE \`system_status_incidents\` (
    \`incident_id\` varchar(191) NOT NULL,
    \`component\` varchar(64) NOT NULL,
    \`reason\` varchar(128) NOT NULL,
    \`started_at\` bigint NOT NULL,
    \`last_seen_at\` bigint NOT NULL,
    \`peak\` varchar(16) NOT NULL,
    \`occurrences\` int unsigned NOT NULL,
    \`ended_at\` bigint DEFAULT NULL,
    \`interrupted\` tinyint(1) NOT NULL DEFAULT '0',
    PRIMARY KEY (\`incident_id\`),
    KEY \`system_status_incidents_recent\` (\`started_at\` DESC,\`incident_id\` DESC),
    KEY \`system_status_incidents_component_time\` (\`component\`,\`started_at\` DESC)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
  system_status_checkpoint: `CREATE TABLE \`system_status_checkpoint\` (
    \`checkpoint_id\` tinyint unsigned NOT NULL,
    \`snapshot_at\` bigint NOT NULL,
    PRIMARY KEY (\`checkpoint_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
  system_status_nodes: `CREATE TABLE \`system_status_nodes\` (
    \`node_id\` varchar(128) NOT NULL,
    \`display_name\` varchar(128) DEFAULT NULL,
    \`enabled\` tinyint(1) NOT NULL,
    \`online\` tinyint(1) NOT NULL,
    \`changed_at\` bigint NOT NULL,
    \`observed_at\` bigint NOT NULL,
    PRIMARY KEY (\`node_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`
} as const;

export const SYSTEM_STATUS_MIGRATION: MysqlMigration = {
  version: 62,
  name: 'system_status_history',
  checksum: createHash('sha256').update(JSON.stringify(UTC_STATUS_SCHEMA)).digest('hex'),
  up: async (connection: MysqlMigrationConnection) => {
    for (const [name, ddl] of Object.entries(UTC_STATUS_SCHEMA)) {
      await connection.execute(ddl.replace('CREATE TABLE', 'CREATE TABLE IF NOT EXISTS'));
      await validateMysqlSchema(connection, { [name]: ddl });
    }
  }
};

// v62 daily totals contain no event timestamps from which to reconstruct local days.
// Preserve them under UTC and keep their migration checksum immutable.
const zoneColumn = "`time_zone` varchar(64) NOT NULL DEFAULT 'UTC'";
export const SYSTEM_STATUS_SCHEMA = {
  ...UTC_STATUS_SCHEMA,
  system_status_days: UTC_STATUS_SCHEMA.system_status_days
    .replaceAll('`utc_day`', '`status_day`')
    .replace('`status_day` char(10)', zoneColumn + ',\n    `status_day` char(10)')
    .replace(
      'PRIMARY KEY (`component`,`node_id`,`status_day`)',
      'PRIMARY KEY (`component`,`node_id`,`time_zone`,`status_day`)'
    ),
  system_status_checkpoint: UTC_STATUS_SCHEMA.system_status_checkpoint.replace(
    'PRIMARY KEY',
    zoneColumn + ',\n    PRIMARY KEY'
  )
};
const alterations = {
  system_status_days: `RENAME COLUMN utc_day TO status_day, ADD COLUMN ${zoneColumn} AFTER node_id, DROP PRIMARY KEY, ADD PRIMARY KEY (component,node_id,time_zone,status_day)`,
  system_status_checkpoint: `ADD COLUMN ${zoneColumn}`
};
export const SYSTEM_STATUS_TIME_ZONE_MIGRATION: MysqlMigration = {
  version: 63,
  name: 'system_status_server_calendar',
  checksum: createHash('sha256').update(JSON.stringify(alterations)).digest('hex'),
  async up(connection) {
    // Each table change is atomic; a restart can resume between the two DDL statements.
    for (const table of ['system_status_days', 'system_status_checkpoint'] as const) {
      const [columns] = await connection.query(
        `SHOW COLUMNS FROM ${table} WHERE Field='time_zone'`
      );
      if (!(columns as unknown[]).length)
        await connection.execute(`ALTER TABLE ${table} ${alterations[table]}`);
      await validateMysqlSchema(connection, { [table]: SYSTEM_STATUS_SCHEMA[table] });
    }
  }
};
