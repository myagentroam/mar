import { createHash } from 'node:crypto';
import {
  CORE_MYSQL_SCHEMA,
  validateCoreMysqlBaseline,
  validateCoreMysqlReferences,
  validateMysqlConnectorReferences,
  validateMysqlSessionShareReferences
} from '@myagentroam/server-core/mysql-schema';
import {
  createMysqlBaselineMigration,
  validateMysqlSchema,
  validateMysqlReferences,
  mysqlSchemaWithoutForeignKeys,
  assertMysqlNoForeignKeys,
  type MysqlSchema
} from '@myagentroam/server-core/mysql-schema-support';
import type { MysqlMigrationConnection } from '@myagentroam/server-core/mysql-migration-contracts';
import { initializeRootIdentity } from './community-root.js';
import schema from './enterprise-schema-v9.json' with { type: 'json' };
import organizationReferences from './core-organization-references.json' with { type: 'json' };
import releasedHistory from './released-history-v9.json' with { type: 'json' };
// Keep logical references in the frozen definition; the installed schema has no physical keys.
export const ENTERPRISE_MYSQL_SCHEMA_V9 = mysqlSchemaWithoutForeignKeys(schema);
const resourceGrantV10 = schema.resource_grants
  .replace(
    "enum('NODE','WORKSPACE','MODEL','IMAGE_MODEL','TEMPLATE')",
    "enum('NODE','WORKSPACE','MODEL','CONNECTOR','TEMPLATE')"
  )
  .replaceAll('image_model_id', 'connector_id')
  .replaceAll('image_model_idx', 'connector_idx')
  .replaceAll('image_model_fk', 'connector_fk')
  .replaceAll("'IMAGE_MODEL'", "'CONNECTOR'");

export const ENTERPRISE_MYSQL_SCHEMA_V10: MysqlSchema = {
  ...schema,
  resource_grants: resourceGrantV10
};
export const ENTERPRISE_MYSQL_SCHEMA: MysqlSchema = mysqlSchemaWithoutForeignKeys({
  ...ENTERPRISE_MYSQL_SCHEMA_V10
});
export const ENTERPRISE_MYSQL_BASELINE_VERSION = 9;
const enterpriseInstallation = createMysqlBaselineMigration(
  'enterprise_schema_v9',
  ENTERPRISE_MYSQL_SCHEMA_V9,
  46,
  ENTERPRISE_MYSQL_BASELINE_VERSION
);
export const ENTERPRISE_MYSQL_MIGRATIONS = [
  {
    ...enterpriseInstallation,
    async up(connection: MysqlMigrationConnection) {
      await enterpriseInstallation.up(connection);
      // Core expansion can already have a fixed admin. Prepare its root scope
      // before the first reference validation, independently of application startup.
      await connection.query('START TRANSACTION');
      try {
        await initializeRootIdentity(connection, Date.now());
        await connection.query('COMMIT');
      } catch (error) {
        await connection.query('ROLLBACK');
        throw error;
      }
    },
    releasedHistory
  },
  {
    version: 10,
    name: 'connector_resource_grants',
    checksum: createHash('sha256').update(resourceGrantV10).digest('hex'),
    minimumCoreVersion: 52,
    up: migrateConnectorGrantSchema
  }
] as const;

async function migrateConnectorGrantSchema(connection: MysqlMigrationConnection): Promise<void> {
  const [columns] = (await connection.execute(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='resource_grants'`
  )) as [readonly Record<string, unknown>[], unknown];
  const present = new Set(columns.map((row) => String(row['COLUMN_NAME'])));
  if (!present.has('id')) throw new Error('SERVER_DATABASE_SCHEMA_INVALID');
  const [checks] = (await connection.execute(
    `SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS
     WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='resource_grants' AND CONSTRAINT_TYPE='CHECK'`
  )) as [readonly Record<string, unknown>[], unknown];
  if (checks.some((row) => String(row['CONSTRAINT_NAME']) === 'resource_grants_exact_resource'))
    await connection.execute(
      'ALTER TABLE resource_grants DROP CHECK resource_grants_exact_resource'
    );

  const [typeRows] = (await connection.execute(
    `SELECT COLUMN_TYPE FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='resource_grants' AND COLUMN_NAME='resource_type'`
  )) as [readonly Record<string, unknown>[], unknown];
  const columnType = String(typeRows[0]?.['COLUMN_TYPE'] ?? '');
  if (columnType.includes("'IMAGE_MODEL'") && !columnType.includes("'CONNECTOR'"))
    await connection.execute(
      "ALTER TABLE resource_grants MODIFY resource_type enum('NODE','WORKSPACE','MODEL','IMAGE_MODEL','CONNECTOR','TEMPLATE') NOT NULL"
    );

  if (!present.has('connector_id'))
    await connection.execute(
      'ALTER TABLE resource_grants ADD COLUMN connector_id varchar(128) DEFAULT NULL AFTER model_id'
    );
  if (present.has('image_model_id'))
    await connection.execute(
      `UPDATE resource_grants SET connector_id=image_model_id,
         resource_type='CONNECTOR',resource_key=CONCAT('CONNECTOR:',image_model_id)
       WHERE resource_type='IMAGE_MODEL'`
    );
  const [indexes] = (await connection.execute(
    `SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='resource_grants'`
  )) as [readonly Record<string, unknown>[], unknown];
  const indexNames = new Set(indexes.map((row) => String(row['INDEX_NAME'])));
  if (indexNames.has('resource_grants_image_model_idx'))
    await connection.execute(
      'ALTER TABLE resource_grants DROP INDEX resource_grants_image_model_idx'
    );
  const [foreignKeys] = (await connection.execute(
    `SELECT CONSTRAINT_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS
     WHERE CONSTRAINT_SCHEMA=DATABASE() AND TABLE_NAME='resource_grants'`
  )) as [readonly Record<string, unknown>[], unknown];
  for (const row of foreignKeys)
    if (String(row['CONSTRAINT_NAME']) === 'resource_grants_image_model_fk')
      await connection.execute(
        'ALTER TABLE resource_grants DROP FOREIGN KEY resource_grants_image_model_fk'
      );
  if (present.has('image_model_id'))
    await connection.execute('ALTER TABLE resource_grants DROP COLUMN image_model_id');
  if (!indexNames.has('resource_grants_connector_idx'))
    await connection.execute(
      'ALTER TABLE resource_grants ADD KEY resource_grants_connector_idx (connector_id)'
    );
  await connection.execute(
    "ALTER TABLE resource_grants MODIFY resource_type enum('NODE','WORKSPACE','MODEL','CONNECTOR','TEMPLATE') NOT NULL"
  );
  const exactResource = resourceGrantV10.match(
    /CONSTRAINT `resource_grants_exact_resource` CHECK \([\s\S]*?\)(?=\n\))/u
  )?.[0];
  if (!exactResource) throw new Error('SERVER_DATABASE_SCHEMA_INVALID');
  const [finalChecks] = (await connection.execute(
    `SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS
     WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='resource_grants' AND CONSTRAINT_TYPE='CHECK'`
  )) as [readonly Record<string, unknown>[], unknown];
  if (
    !finalChecks.some((row) => String(row['CONSTRAINT_NAME']) === 'resource_grants_exact_resource')
  )
    await connection.execute(`ALTER TABLE resource_grants ADD ${exactResource}`);
  await validateMysqlSchema(
    connection,
    mysqlSchemaWithoutForeignKeys({ resource_grants: resourceGrantV10 })
  );
}

export async function validateEnterpriseMysqlBaseline(
  connection: MysqlMigrationConnection,
  coreVersion: number,
  enterpriseVersion?: number
): Promise<void> {
  await validateCoreMysqlBaseline(connection, coreVersion);
  if (enterpriseVersion !== undefined)
    await validateMysqlSchema(
      connection,
      enterpriseVersion === 9 ? ENTERPRISE_MYSQL_SCHEMA_V9 : ENTERPRISE_MYSQL_SCHEMA
    );
}

export async function validateEnterpriseMysqlDatabase(
  connection: Pick<MysqlMigrationConnection, 'query'>
): Promise<void> {
  await validateMysqlSchema(connection, CORE_MYSQL_SCHEMA);
  await validateMysqlSchema(connection, ENTERPRISE_MYSQL_SCHEMA);
  await validateMysqlReferences(connection, [
    ['audit_conversation_payloads', 'audit_event_id', 'audit_events', 'id'],
    ['organizations', 'parent_organization_id', 'organizations', 'id'],
    ['resource_grants', 'connector_id', 'mar_agent_image_models', 'id'],
    ['resource_grants', 'model_id', 'mar_agent_models', 'id'],
    ['resource_grants', 'node_id', 'nodes', 'id'],
    ['resource_grants', 'target_organization_id', 'organizations', 'id'],
    ['resource_grants', 'template_id', 'conversation_templates', 'id'],
    ['resource_grants', 'target_user_id', 'users', 'id'],
    ['oauth_providers', 'default_organization_id', 'organizations', 'id'],
    ['oauth_transactions', 'provider_id', 'oauth_providers', 'id'],
    ['external_identities', 'provider_id', 'oauth_providers', 'id'],
    ['external_identities', 'user_id', 'users', 'id']
  ]);
  await validateCoreMysqlReferences(connection);
  await validateMysqlSessionShareReferences(connection);
  await validateMysqlConnectorReferences(connection);
  await assertMysqlNoForeignKeys(connection);
  for (const { table, column } of organizationReferences) {
    const [rows] = await connection.query(
      `SELECT 1 AS orphan FROM \`${table}\` resource
       LEFT JOIN organizations organization ON organization.id=resource.\`${column}\`
       WHERE resource.\`${column}\` IS NOT NULL AND organization.id IS NULL LIMIT 1`
    );
    if (!Array.isArray(rows) || rows.length !== 0)
      throw new Error('SERVER_DATABASE_ORGANIZATION_REFERENCE_INVALID');
  }
  const [connectorOrphans] = await connection.query(
    `SELECT 1 AS orphan FROM resource_grants grant_record
     LEFT JOIN mar_agent_image_models instance ON instance.id=grant_record.connector_id
     WHERE grant_record.resource_type='CONNECTOR' AND instance.id IS NULL LIMIT 1`
  );
  if (!Array.isArray(connectorOrphans) || connectorOrphans.length !== 0)
    throw new Error('SERVER_DATABASE_CONNECTOR_REFERENCE_INVALID');
}
