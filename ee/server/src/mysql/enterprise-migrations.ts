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
  assertMysqlNoForeignKeys,
  type MysqlSchema
} from '@myagentroam/server-core/mysql-schema-support';
import type { MysqlMigrationConnection } from '@myagentroam/server-core/mysql-migration-contracts';
import { initializeRootIdentity } from './community-root.js';
import schema from './enterprise-schema-v10.json' with { type: 'json' };
import organizationReferences from './core-organization-references.json' with { type: 'json' };
import releasedHistory from './released-history-v10.json' with { type: 'json' };
export const ENTERPRISE_MYSQL_SCHEMA_V10: MysqlSchema = schema;
export const ENTERPRISE_MYSQL_SCHEMA = ENTERPRISE_MYSQL_SCHEMA_V10;
export const ENTERPRISE_MYSQL_BASELINE_VERSION = 10;
const enterpriseInstallation = createMysqlBaselineMigration(
  'enterprise_schema_v10',
  ENTERPRISE_MYSQL_SCHEMA_V10,
  64,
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
  }
] as const;

export async function validateEnterpriseMysqlBaseline(
  connection: MysqlMigrationConnection,
  _coreVersion: number,
  enterpriseVersion?: number
): Promise<void> {
  await validateCoreMysqlBaseline(connection);
  if (enterpriseVersion !== undefined)
    await validateMysqlSchema(connection, ENTERPRISE_MYSQL_SCHEMA_V10);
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
