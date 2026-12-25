import { MarAgentModelService as CoreMarAgentModelService } from '@myagentroam/server-core/mar-agent-model-service';
import type { RowDataPacket } from 'mysql2/promise';
import type { ConversationTemplateModelReference } from '@myagentroam/protocol';
import type { MysqlServerDatabase } from '../mysql/server-database.js';
import type { ResourceAccessService } from '../rbac/resource-access-service.js';
import type { CodexCredentialScopeChecker } from './codex-credential-scope-service.js';

type NetworkProxyResolver = NonNullable<ConstructorParameters<typeof CoreMarAgentModelService>[5]>;

/** Extends core model management with enterprise grants and configuration-bound template candidates. */
export class MarAgentModelService extends CoreMarAgentModelService {
  constructor(
    database: MysqlServerDatabase,
    now: () => number = Date.now,
    id?: () => string,
    private readonly enterpriseAccess?: Pick<
      ResourceAccessService,
      'canUseModel' | 'canManageModel' | 'assertOwnershipSelection'
    > &
      Partial<
        Pick<ResourceAccessService, 'nodeOwnership' | 'lockOwnership' | 'cleanupModelResources'>
      >,
    credentialScopes?: Pick<CodexCredentialScopeChecker, 'assertModelCredentialBinding'>,
    private readonly personalHostingAdmission?: (userId: number) => Promise<boolean>,
    networkProxies?: NetworkProxyResolver
  ) {
    super(database, now, id, enterpriseAccess, credentialScopes, networkProxies);
  }

  // Start only at owners of visible, colliding models. Never enumerate the organization tree.
  protected override async organizationPaths(ids: number[]) {
    const paths = new Map<number, string[]>();
    if (!ids.length) return paths;
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      `WITH RECURSIVE ancestors AS (
      SELECT id AS owner_id,name,parent_organization_id,0 AS depth FROM organizations WHERE id IN (${ids.map(() => '?').join(',')})
      UNION ALL
      SELECT a.owner_id,o.name,o.parent_organization_id,a.depth+1 FROM organizations o JOIN ancestors a ON o.id=a.parent_organization_id
    ) SELECT owner_id,name FROM ancestors ORDER BY owner_id,depth DESC`,
      ids
    );
    for (const row of rows) {
      const id = Number(row.owner_id);
      const path = paths.get(id) ?? [];
      path.push(String(row.name));
      paths.set(id, path);
    }
    return paths;
  }

  protected override async summaryRows(
    modelIds?: readonly string[],
    conversationOnly = false
  ): Promise<RowDataPacket[]> {
    if (modelIds?.length === 0) return [];
    const conditions = [
      modelIds === undefined ? '' : `model.id IN (${modelIds.map(() => '?').join(',')})`,
      conversationOnly ? 'model.enabled=1 AND model.conversation_model=1' : ''
    ].filter(Boolean);
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      `SELECT model.id,model.name,model.protocol,model.base_url,model.model_id,
              model.context_window_tokens,model.max_output_tokens,model.input_capabilities,
              model.output_capabilities,model.reasoning_efforts,
              model.default_reasoning_effort,model.conversation_model,model.subagent_model,model.title_generation,model.code_mode,
              model.credential,
              model.enabled,model.sort_order,
              model.last_tested_at,model.last_test_status,model.last_test_code,
              model.owner_type,model.owner_user_id,model.owner_organization_id,
              EXISTS (
                SELECT 1 FROM resource_grants grant_record
                WHERE grant_record.resource_type='MODEL' AND grant_record.model_id=model.id
                  AND grant_record.target_type='ORGANIZATION' AND grant_record.target_organization_id=1
              ) AS public_access,model_settings.setting_value AS model_settings
       FROM mar_agent_models model
       LEFT JOIN system_settings model_settings ON model_settings.setting_key=CONCAT('mar_agent_model_config:',model.id)
       ${conditions.length === 0 ? '' : `WHERE ${conditions.join(' AND ')}`}
       ORDER BY model.sort_order,model.normalized_name,model.id`,
      modelIds === undefined ? [] : [...modelIds]
    );
    return rows;
  }

  override async listTemplateOptionsForNode(
    nodeId: string
  ): Promise<readonly ConversationTemplateModelReference[]> {
    const ownership = await this.enterpriseAccess?.nodeOwnership?.(nodeId);
    if (ownership === undefined) throw new Error('NODE_NOT_FOUND');
    if (
      ownership.ownerType === 'PERSONAL' &&
      (await this.personalHostingAdmission?.(ownership.ownerUserId)) === true
    ) {
      return (await this.listAuthorizedConversationModels(ownership.ownerUserId, 'template')).map(
        (model) => ({
          modelId: model.id,
          name: model.name
        })
      );
    }
    const ownerOrganizationId =
      ownership.ownerType === 'ORGANIZATION' ? ownership.ownerOrganizationId : null;
    const ownerUserId = ownership.ownerType === 'PERSONAL' ? ownership.ownerUserId : null;
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      `WITH RECURSIVE node_model_organizations AS (
         SELECT organization.id,organization.parent_organization_id
         FROM organizations organization
         WHERE organization.id=COALESCE(
           ?,
           (SELECT user.organization_id FROM users user WHERE user.id=? AND user.enabled=TRUE)
         )
         UNION ALL
         SELECT parent.id,parent.parent_organization_id
         FROM organizations parent
         JOIN node_model_organizations child ON child.parent_organization_id=parent.id
       )
       SELECT model.id,model.name
       FROM mar_agent_models model
       WHERE model.enabled=1 AND model.conversation_model=1
         AND EXISTS (
           SELECT 1 FROM resource_grants grant_record
           WHERE grant_record.resource_type='MODEL' AND grant_record.model_id=model.id
             AND (
               grant_record.target_type='ORGANIZATION' AND grant_record.target_organization_id=1
               OR (
                 grant_record.target_type='USER'
                 AND grant_record.target_user_id=?
               )
               OR (
                 grant_record.target_type='ORGANIZATION'
                 AND grant_record.target_organization_id IN (
                   SELECT id FROM node_model_organizations
                 )
               )
             )
         )
       ORDER BY model.sort_order,model.normalized_name,model.id`,
      [ownerOrganizationId, ownerUserId, ownerUserId]
    );
    return rows.map((row) => ({ modelId: String(row['id']), name: String(row['name']) }));
  }
}
