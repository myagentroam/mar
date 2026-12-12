import { lockMysqlUsers } from './mysql-reference-store.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import {
  connectorManifestSchema,
  connectorPackageSchema,
  type ConnectorUploadInfo,
  type ResourceOwnership
} from '@myagentroam/protocol';
import {
  connectorTemplateFromManifest,
  type ConnectorAccessPolicy
} from './connector-configuration-service.js';
import { prepareUpload } from './connector-upload.js';

const columns = (
  lockForUpdate = false
) => `SELECT ${lockForUpdate ? 'JSON_KEYS(m.config) AS configured_fields,m.default_enabled,' : ''} m.id,m.package_id,m.owner_type,m.owner_user_id,m.owner_organization_id,m.enabled,m.revision,
 u.source_id,u.manifest,u.trusted FROM connector_uploads u JOIN mar_agent_image_models m ON m.id=u.instance_id`;
function ownership(row: RowDataPacket): ResourceOwnership {
  return row['owner_type'] === 'PERSONAL'
    ? { ownerType: 'PERSONAL', ownerUserId: Number(row['owner_user_id']) }
    : { ownerType: 'ORGANIZATION', ownerOrganizationId: Number(row['owner_organization_id']) };
}
function info(
  row: RowDataPacket,
  manifest = connectorManifestSchema.parse(row['manifest'])
): ConnectorUploadInfo {
  return {
    instanceId: String(row['id']),
    packageId: manifest.id,
    sourceId: String(row['source_id']),
    name: manifest.name,
    version: manifest.version,
    enabled: Boolean(row['enabled']),
    pendingConfiguration: Number(row['revision']) === 1,
    ownership: ownership(row)
  };
}

// A Node installs one copy for all eligible targets. A workspace-only grant cannot
// bypass that workspace's OFF, while a workspace ON can override a Node OFF.
function entitled(targets: string) {
  return `FROM connector_uploads u JOIN mar_agent_image_models m ON m.id=u.instance_id
    LEFT JOIN connector_node_overrides n ON n.instance_id=m.id AND n.node_id=?
    WHERE m.enabled=1 AND u.trusted=1 AND EXISTS (
      SELECT 1 FROM (${targets}) t
      LEFT JOIN connector_workspace_overrides w ON w.instance_id=t.instance_id
        AND w.node_id=? AND w.workspace_id=t.workspace_id
      WHERE t.instance_id=m.id AND COALESCE(w.mode='ON',n.mode='ON',m.default_enabled)=1
    )`;
}

/** Uploaded artifacts have an instance-scoped identity. Publishing never writes the configuration document. */
export class ConnectorUploadService {
  constructor(
    private readonly pool: Pool,
    private readonly access: ConnectorAccessPolicy,
    private readonly now = Date.now
  ) {}

  async managed(actor: number) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `${columns()} WHERE (m.owner_user_id=? OR m.owner_type='ORGANIZATION')`,
      [actor]
    );
    const result = [];
    for (const row of rows) {
      if (!(await this.access.canManageInstance(actor, String(row['id']), ownership(row))))
        continue;
      const manifest = connectorManifestSchema.parse(row['manifest']);
      const item = info(row, manifest);
      result.push({
        item,
        template: {
          ...connectorTemplateFromManifest(manifest),
          custom: { sourceId: item.sourceId, instanceId: item.instanceId }
        }
      });
    }
    return result;
  }

  async publish(actor: number, zip: Buffer, target: ResourceOwnership | string) {
    const create = typeof target !== 'string';
    if (create) await this.access.assertOwnershipSelection(actor, target);
    const instanceId = create ? randomUUID() : target;
    const connection = await this.pool.getConnection();
    try {
      await connection.beginTransaction();
      let id: string, previous: RowDataPacket | undefined;
      if (create) {
        await this.access.lockOwnership(connection, target);
        await lockMysqlUsers(connection, [
          actor,
          target.ownerType === 'PERSONAL' ? target.ownerUserId : null
        ]);
        id = `custom-${randomUUID()}`;
      } else {
        const [rows] = await connection.execute<RowDataPacket[]>(
          `${columns(true)} WHERE m.id=? FOR UPDATE`,
          [instanceId]
        );
        previous = rows[0];
        if (
          !previous ||
          !(await this.access.canManageInstance(actor, instanceId, ownership(previous)))
        )
          throw new Error('CONNECTOR_INSTANCE_NOT_FOUND');
        id = String(previous['package_id']);
      }
      const { sourceId, manifest, descriptor, archive } = prepareUpload(zip, id);
      const artifact = [JSON.stringify(manifest), JSON.stringify(descriptor), archive];
      if (create) {
        const user = target.ownerType === 'PERSONAL' ? target.ownerUserId : null;
        const org = target.ownerType === 'ORGANIZATION' ? target.ownerOrganizationId : null;
        const now = this.now();
        await connection.execute(
          `INSERT INTO mar_agent_image_models
          (id,owner_type,owner_user_id,owner_organization_id,name,package_id,config_version,config,enabled,default_enabled,revision,binding_revision,created_by,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,JSON_OBJECT(),0,0,1,1,?,?,?)`,
          [
            instanceId,
            target.ownerType,
            user,
            org,
            manifest.name,
            id,
            manifest.configVersion,
            actor,
            now,
            now
          ]
        );
        await connection.execute(
          `INSERT INTO connector_uploads(instance_id,source_id,owner_key,manifest,descriptor,archive,trusted)
          VALUES (?,?,?,?,?,?,1)`,
          [instanceId, sourceId, `${target.ownerType}:${user ?? org}`, ...artifact]
        );
      } else {
        const old = connectorManifestSchema.parse(previous!['manifest']);
        // Reject incompatible contracts rather than migrating, dropping or exposing stored secrets.
        if (
          sourceId !== previous!['source_id'] ||
          manifest.version.localeCompare(old.version, 'en', { numeric: true }) <= 0 ||
          old.configVersion !== manifest.configVersion ||
          !isDeepStrictEqual(old.configSchema, manifest.configSchema) ||
          !isDeepStrictEqual(old.credentials, manifest.credentials)
        )
          throw new Error('CONNECTOR_UPLOAD_INCOMPATIBLE');
        // Inspect names only under the instance lock. Public options do not grant code access to a secret.
        const configured = new Set(previous!['configured_fields'] as string[]);
        const hasSecrets = Object.values(old.credentials ?? {}).some(({ field }) =>
          configured.has(field)
        );
        // A default can activate replacement code without any override or saved secret.
        // Publishing again must not clear a pending review, even if credentials were removed later.
        await connection.execute(
          `UPDATE connector_uploads SET manifest=?,descriptor=?,archive=?,trusted=trusted AND NOT (
          ? OR
          EXISTS(SELECT 1 FROM connector_node_overrides WHERE instance_id=? AND mode='ON') OR
          EXISTS(SELECT 1 FROM connector_workspace_overrides WHERE instance_id=? AND mode='ON')) WHERE instance_id=?`,
          [
            ...artifact,
            hasSecrets || Boolean(previous!['default_enabled']),
            instanceId,
            instanceId,
            instanceId
          ]
        );
      }
      const [rows] = await connection.execute<RowDataPacket[]>(`${columns()} WHERE m.id=?`, [
        instanceId
      ]);
      const result = info(rows[0]!);
      await connection.commit();
      return result;
    } catch (error) {
      await connection.rollback();
      if ((error as { code?: string }).code === 'ER_DUP_ENTRY')
        throw new Error('CONNECTOR_ALREADY_CONFIGURED');
      throw error;
    } finally {
      connection.release();
    }
  }

  async packages(node: string) {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT u.descriptor ${entitled(await this.access.distributionTargets())} ORDER BY m.created_at,m.id`,
      [node, node, node]
    );
    return rows.map((r) => connectorPackageSchema.parse(r['descriptor']));
  }
  async archive(node: string, id: string, version: string): Promise<Buffer | undefined> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT u.archive ${entitled(await this.access.distributionTargets())} AND m.package_id=? AND JSON_UNQUOTE(JSON_EXTRACT(u.descriptor,'$.version'))=?`,
      [node, node, node, id, version]
    );
    return rows[0]?.['archive'] as Buffer | undefined;
  }
}
