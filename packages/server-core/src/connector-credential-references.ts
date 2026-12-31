import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { ResourceOwnership } from '@myagentroam/protocol';

type Reader = Pick<PoolConnection, 'execute'>;
// Only the connector store understands package fields. A disabled instance still owns its binding.
const codexId = `CASE WHEN package_id='imagegen'
  AND JSON_UNQUOTE(JSON_EXTRACT(config,'$.provider'))='OPENAI'
  AND JSON_UNQUOTE(JSON_EXTRACT(config,'$.authType'))='CODEX_OAUTH'
  THEN JSON_UNQUOTE(JSON_EXTRACT(config,'$.credentialId')) END`;

/** Read within the caller's credential-document lock; never load static secrets into grant policy. */
export async function connectorCodexCredential(connection: Reader, instanceId: string) {
  const [rows] = await connection.execute<RowDataPacket[]>(
    `SELECT ${codexId} AS credential_id,owner_type FROM mar_agent_image_models WHERE id=? FOR UPDATE`,
    [instanceId]
  );
  if (!rows[0]) throw new Error('RESOURCE_NOT_FOUND');
  const id: unknown = rows[0]['credential_id'];
  if (id === null) return undefined;
  if (typeof id !== 'string' || !id) throw new Error('CONNECTOR_CONFIG_INVALID');
  return { id, ownerType: rows[0]['owner_type'] as ResourceOwnership['ownerType'] };
}

export async function codexConnectorReferences(
  connection: Reader,
  credentialId: string
): Promise<{ id: string; ownership: ResourceOwnership }[]> {
  const [rows] = await connection.execute<RowDataPacket[]>(
    `SELECT id,owner_type,owner_user_id,owner_organization_id FROM mar_agent_image_models WHERE ${codexId}=?`,
    [credentialId]
  );
  return rows.map((row) => ({
    id: String(row['id']),
    ownership:
      row['owner_type'] === 'PERSONAL'
        ? { ownerType: 'PERSONAL', ownerUserId: Number(row['owner_user_id']) }
        : { ownerType: 'ORGANIZATION', ownerOrganizationId: Number(row['owner_organization_id']) }
  }));
}
