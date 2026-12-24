import { createHash } from 'node:crypto';
import proxySchema from './network-proxies-v11.json' with { type: 'json' };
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
export const ENTERPRISE_MYSQL_SCHEMA: MysqlSchema = {
  ...ENTERPRISE_MYSQL_SCHEMA_V10,
  ...proxySchema
};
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
  },
  {
    name: 'network_proxies',
    version: 11,
    minimumCoreVersion: 64,
    checksum: createHash('sha256').update(JSON.stringify(proxySchema)).digest('hex'),
    async up(connection: MysqlMigrationConnection) {
      // Each MySQL DDL statement commits independently. ALTER is atomic and retryable.
      await connection.query(
        proxySchema.network_proxies.replace('CREATE TABLE ', 'CREATE TABLE IF NOT EXISTS ')
      );
      const [columns] = await connection.query(
        "SHOW COLUMNS FROM resource_grants LIKE 'network_proxy_id'"
      );
      if (Array.isArray(columns) && columns.length === 0) {
        const constraint = proxySchema.resource_grants.split('  CONSTRAINT ')[1]!.split('\n')[0];
        await connection.query(`ALTER TABLE resource_grants DROP CHECK resource_grants_exact_resource,
          MODIFY resource_type enum('NODE','WORKSPACE','MODEL','CONNECTOR','TEMPLATE','NETWORK_PROXY') NOT NULL,
          ADD network_proxy_id varchar(128) DEFAULT NULL AFTER connector_id,
          ADD KEY resource_grants_proxy_idx (network_proxy_id), ADD CONSTRAINT ${constraint}`);
      }
      await validateMysqlSchema(connection, proxySchema);
    }
  }
] as const;

export async function validateEnterpriseMysqlBaseline(
  connection: MysqlMigrationConnection,
  coreVersion: number,
  enterpriseVersion?: number
): Promise<void> {
  await validateCoreMysqlBaseline(connection, coreVersion);
  if (enterpriseVersion !== undefined)
    await validateMysqlSchema(
      connection,
      enterpriseVersion === 10 ? ENTERPRISE_MYSQL_SCHEMA_V10 : ENTERPRISE_MYSQL_SCHEMA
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
    ['network_proxies', 'owner_user_id', 'users', 'id'],
    ['network_proxies', 'owner_organization_id', 'organizations', 'id'],
    ['resource_grants', 'network_proxy_id', 'network_proxies', 'id'],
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
