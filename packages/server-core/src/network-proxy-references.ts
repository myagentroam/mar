import type { NetworkProxyImpact, ResourceOwnership } from '@myagentroam/protocol';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { CODEX_CREDENTIAL_SETTING_KEY } from './credential-document.js';
import { modelSettingsKey } from './model-settings.js';

type Reader = Pick<PoolConnection, 'execute'>;
type ProxyDependent = {
  type: NetworkProxyImpact['items'][number]['type'];
  id: string;
  name: string;
  ownership: ResourceOwnership;
};

/** Only persisted direct bindings count. Project IDs in SQL so no API key, token or URL
 * crosses the store boundary. DISTINCT folds multiple fields within one instance. */
const references = `
SELECT 'MODEL' AS kind,m.id COLLATE utf8mb4_0900_ai_ci AS id,m.name COLLATE utf8mb4_0900_ai_ci AS name,m.owner_type COLLATE utf8mb4_0900_ai_ci AS owner_type,m.owner_user_id,m.owner_organization_id,
       s.setting_value->>'$.networkProxyId' COLLATE utf8mb4_0900_ai_ci AS proxy_id
FROM mar_agent_models m JOIN system_settings s ON s.setting_key=CONCAT(?,m.id)
WHERE s.setting_value->>'$.networkProxyId' IS NOT NULL
UNION ALL
SELECT 'CREDENTIAL',c.id,c.name,c.owner_type,c.owner_user_id,c.owner_organization_id,c.proxy_id
FROM system_settings s JOIN JSON_TABLE(s.setting_value,'$.credentials[*]' COLUMNS(
 id VARCHAR(128) PATH '$.id', name VARCHAR(128) PATH '$.name',
 owner_type VARCHAR(16) PATH '$.ownership.ownerType',owner_user_id BIGINT PATH '$.ownership.ownerUserId',
 owner_organization_id BIGINT PATH '$.ownership.ownerOrganizationId', proxy_id VARCHAR(128) PATH '$.networkProxyId'
)) c WHERE s.setting_key=? AND c.proxy_id IS NOT NULL
UNION ALL
SELECT DISTINCT 'CONNECTOR',i.id,i.name,i.owner_type,i.owner_user_id,i.owner_organization_id,b.proxy_id
FROM mar_agent_image_models i JOIN JSON_TABLE(i.config,'$.*' COLUMNS(proxy_id VARCHAR(128) PATH '$.networkProxyId')) b
WHERE b.proxy_id IS NOT NULL`;
const bindings = [modelSettingsKey(''), CODEX_CREDENTIAL_SETTING_KEY];

export function rowOwnership(row: RowDataPacket): ResourceOwnership {
  return row['owner_type'] === 'PERSONAL'
    ? { ownerType: 'PERSONAL', ownerUserId: Number(row['owner_user_id']) }
    : { ownerType: 'ORGANIZATION', ownerOrganizationId: Number(row['owner_organization_id']) };
}

export async function countReferences(reader: Reader, id: string) {
  const [rows] = await reader.execute<RowDataPacket[]>(
    `SELECT COUNT(*) AS total FROM (${references}) proxy_references WHERE proxy_id=?`,
    [...bindings, id]
  );
  return Number(rows[0]!['total']);
}

export async function referenceImpact(
  reader: Reader,
  id: string,
  canInspect: (ownership: ResourceOwnership) => boolean
): Promise<NetworkProxyImpact> {
  const [rows] = await reader.execute<RowDataPacket[]>(
    `SELECT * FROM (${references}) proxy_references WHERE proxy_id=? ORDER BY kind,name,id`,
    [...bindings, id]
  );
  const items: NetworkProxyImpact['items'] = [];
  for (const row of rows) {
    const dependent: ProxyDependent = {
      type: row['kind'],
      id: row['id'],
      name: row['name'],
      ownership: rowOwnership(row)
    };
    items.push(canInspect(dependent.ownership) ? dependent : { type: dependent.type });
  }
  return { referenceCount: items.length, items };
}

/** Only return identifiers: organization moves must not project URLs or credentials. */
export async function organizationProxyIds(reader: Reader, organizationId: number) {
  const [rows] = await reader.execute<RowDataPacket[]>(
    `SELECT DISTINCT proxy_id FROM (${references}) refs WHERE owner_organization_id=?`,
    [...bindings, organizationId]
  );
  return rows.map((row) => String(row['proxy_id']));
}
