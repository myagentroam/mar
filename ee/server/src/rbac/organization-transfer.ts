import {
  hasUploadConflict,
  transferConnectorInstances
} from '@myagentroam/server-core/connector-upload-service';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import {
  normalizeCredentialName,
  type CredentialDocument
} from '@myagentroam/server-core/credential-document';
import { organizationProxyIds } from '@myagentroam/server-core/network-proxy-service';
import type { NetworkProxyAccess } from './network-proxy-access.js';

// Only persisted ownership changes. Child records, package IDs and revision history stay attached.
const assets = [
  ['nodes', 'id'],
  ['workspaces', 'workspace_id'],
  ['mar_agent_models', 'id'],
  ['mar_agent_image_models', 'id', 'package_id'],
  ['network_proxies', 'id', 'normalized_name'],
  ['environment_secrets', 'id', 'name'],
  ['skill_sources', 'id', 'name'],
  ['skill_favorites', 'id', 'repository_identity,skill_path'],
  ['mcp_sources', 'id', 'name'],
  ['mcp_catalog_entries', 'id', 'server_name']
] as const;
function ownerColumn(table: string) {
  return table === 'environment_secrets' ? 'organization_id' : 'owner_organization_id';
}
function ownerKey(table: string, parent: number) {
  if (table === 'environment_secrets') return `ORGANIZATION::${parent}:`;
  if (['skill_sources', 'skill_favorites', 'mcp_sources'].includes(table))
    return `ORGANIZATION:${parent}:`;
  return undefined;
}
function conflict(kind: string): never {
  throw Object.assign(new Error('ORGANIZATION_TRANSFER_CONFLICT'), {
    publicDetails: `Resolve conflicting ${kind} before moving organization resources.`
  });
}

/** Project the same leaf transfer for preview and commit. Only the caller may commit it. */
export async function planOrganizationTransfer(
  db: PoolConnection,
  source: number,
  parent: number,
  document: CredentialDocument,
  proxies: Pick<NetworkProxyAccess, 'canBindOrganizationProxy'>,
  lock: boolean
) {
  const counts: Record<string, number> = {};
  const sensitive: string[] = [];
  const movedProxies = new Set<string>();
  for (const [table, id, key] of assets) {
    const owner = ownerColumn(table);
    const [rows] = await db.execute<RowDataPacket[]>(
      `SELECT ${id} AS asset_id${table === 'environment_secrets' ? ',visibility' : ''} FROM ${table} WHERE ${owner}=? ORDER BY ${id}${lock ? ' FOR UPDATE' : ''}`,
      [source]
    );
    counts[table] = rows.length;
    if (!rows.length) continue;
    if (table === 'network_proxies')
      for (const row of rows) movedProxies.add(String(row['asset_id']));
    if (table === 'environment_secrets')
      counts['publicSecrets'] = rows.filter((r) => r['visibility'] === 'PUBLIC').length;
    if (
      [
        'mar_agent_models',
        'mar_agent_image_models',
        'network_proxies',
        'environment_secrets'
      ].includes(table)
    )
      for (const row of rows)
        sensitive.push(`${table}:${row['asset_id']}:${row['visibility'] ?? ''}`);
    if (key) {
      const match = key
        .split(',')
        .map((k) => `a.${k}=b.${k}`)
        .join(' AND ');
      const [duplicates] = await db.execute<RowDataPacket[]>(
        `SELECT 1 FROM ${table} a JOIN ${table} b ON ${match} WHERE a.${owner}=? AND b.${owner}=? LIMIT 1`,
        [source, parent]
      );
      if (duplicates.length) conflict(table);
    }
    if (table === 'skill_sources' || table === 'skill_favorites') {
      const [totals] = await db.execute<RowDataPacket[]>(
        `SELECT COUNT(*) AS total FROM ${table} WHERE ${owner}=?`,
        [parent]
      );
      if (Number(totals[0]?.['total']) + rows.length > (table === 'skill_sources' ? 20 : 500))
        throw new Error('SKILL_SOURCE_LIMIT_EXCEEDED');
    }
  }
  if (await hasUploadConflict(db, source, parent)) conflict('connector uploads');
  const owned = (id: number) =>
    document.credentials.filter(
      (c) => c.ownership.ownerType === 'ORGANIZATION' && c.ownership.ownerOrganizationId === id
    );
  const credentials = owned(source);
  const names = new Set(owned(parent).map((c) => normalizeCredentialName(c.name)));
  for (const c of credentials) {
    if (names.has(normalizeCredentialName(c.name))) conflict('credentials');
    sensitive.push(`credential:${c.id}`);
  }
  counts['credentials'] = credentials.length;
  for (const id of await organizationProxyIds(db, source)) {
    if (!movedProxies.has(id) && !(await proxies.canBindOrganizationProxy(parent, id, db)))
      conflict('network proxy bindings');
  }
  const [grants] = await db.execute<RowDataPacket[]>(
    `SELECT id,template_id FROM resource_grants WHERE target_organization_id=? OR grant_scope_organization_id=? ORDER BY id`,
    [source, source]
  );
  const [templates] = await db.execute<RowDataPacket[]>(
    `SELECT DISTINCT t.id,t.name FROM conversation_templates t JOIN resource_grants g ON g.template_id=t.id WHERE (g.target_organization_id=? OR g.grant_scope_organization_id=?) AND NOT EXISTS (SELECT 1 FROM resource_grants kept WHERE kept.template_id=t.id AND kept.target_organization_id<>? AND kept.grant_scope_organization_id<>?) ORDER BY t.id`,
    [source, source, source, source]
  );
  counts['grants'] = grants.length;
  counts['templates'] = templates.length;
  return {
    counts,
    sensitive,
    templates: templates.map((t) => ({ id: String(t['id']), name: String(t['name']) })),
    credentials
  };
}

export async function moveOrganizationAssets(
  db: PoolConnection,
  source: number,
  parent: number,
  now: number
) {
  for (const [table] of assets) {
    if (table === 'mar_agent_image_models') {
      await transferConnectorInstances(db, source, parent, now);
      continue;
    }
    const owner = ownerColumn(table);
    const key = ownerKey(table, parent);
    const revision = table === 'network_proxies';
    const stamp = table !== 'workspaces';
    await db.execute(
      `UPDATE ${table} SET ${owner}=?${key ? ',owner_key=?' : ''}${stamp ? ',updated_at=?' : ''}${revision ? ',revision=revision+1' : ''} WHERE ${owner}=?`,
      [parent, ...(key ? [key] : []), ...(stamp ? [now] : []), source]
    );
  }
  await db.execute('DELETE FROM node_registration_tokens WHERE owner_organization_id=?', [source]);
  await db.execute(
    'DELETE FROM resource_grants WHERE grant_scope_organization_id=? OR target_organization_id=?',
    [source, source]
  );
}
