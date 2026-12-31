import { readNodeDirectory } from './node-directory.js';
import { validateWorkspacePlacement } from './workspace-ownership-rules.js';
import { hasDirectUserNodeGrant } from './node-grant-facts.js';

import { authorizationOwnership, requireOwnershipManagement } from './resource-ownership-policy.js';
import { resourceKey, type GrantResourceType } from './resource-grant-contracts.js';
import {
  assertOwnershipSelection as assertResourceOwnershipSelection,
  lockOwnership as lockResourceOwnership
} from './resource-ownership-policy.js';
import {
  actorOrganizations,
  resourceGrantAccessPredicate,
  hasResourceGrant
} from './resource-grant-query.js';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { conversationAutomationScope, type ResourceOwnership } from '@myagentroam/protocol';
import type { MysqlServerDatabase } from '../mysql/server-database.js';
import type { AuthorizationProvider } from '../product/product-policy.js';
import { storedOwnership, ResourceOwnershipStore } from './resource-ownership-store.js';

const NODE_MANAGEMENT_OPERATIONS = new Set([
  'node.upgrade.request',
  'node.upgrade.cancel',
  'node.skills.inspect',
  'node.skills.install',
  'node.skills.remove',
  'node.mcps.inspect',
  'node.mcps.install',
  'node.mcps.remove',
  'conversation.template.publish.status'
]);

const WORKSPACE_MANAGEMENT_OPERATIONS = new Set([
  'workspace.git.settings.update',
  'workspace.skills.inspect',
  'workspace.skills.install',
  'workspace.skills.remove',
  'workspace.skills.git-exclude-repair',
  'workspace.mcps.inspect',
  'workspace.mcps.install',
  'workspace.mcps.remove'
]);

const WORKSPACE_REMOVAL_OPERATIONS = new Set(['workspace.remove']);

export class ResourceAccessService {
  private readonly ownership: ResourceOwnershipStore;

  constructor(
    private readonly database: MysqlServerDatabase,
    private readonly authorization: AuthorizationProvider,
    private readonly now: () => number = Date.now,
    private readonly credentialScopes?: {
      modelCredentialVisibility?(
        user: number,
        ancestors: ReadonlySet<number>,
        organizationRefs: ReadonlySet<string>
      ): Promise<(id: string, organizationModel: boolean) => boolean>;
      canUserUseModelCredential(
        userId: number,
        modelId: string,
        expectedCredentialId?: string
      ): Promise<boolean>;
    },
    private readonly personalHostingAdmission?: (userId: number) => Promise<boolean>
  ) {
    this.ownership = new ResourceOwnershipStore(database);
  }

  async lockOwnership(connection: PoolConnection, ownership: ResourceOwnership): Promise<void> {
    await lockResourceOwnership(connection, ownership);
  }

  async cleanupModelResources(connection: PoolConnection, modelId: string): Promise<void> {
    await connection.execute(
      "DELETE FROM resource_grants WHERE resource_type='MODEL' AND model_id=?",
      [modelId]
    );
  }

  async cleanupConnectorResources(connection: PoolConnection, connectorId: string): Promise<void> {
    await connection.execute(
      "DELETE FROM resource_grants WHERE resource_type='CONNECTOR' AND connector_id=?",
      [connectorId]
    );
    await connection.execute('DELETE FROM connector_workspace_overrides WHERE instance_id=?', [
      connectorId
    ]);
    await connection.execute('DELETE FROM connector_node_overrides WHERE instance_id=?', [
      connectorId
    ]);
  }

  async listVisibleNodes(userId: number) {
    const scope = await this.authorization.nodeDirectoryScope(userId);
    return scope ? readNodeDirectory(this.database, userId, scope) : [];
  }

  async canUseNode(actorUserId: number, nodeId: string): Promise<boolean> {
    return this.checkNodeAccess(actorUserId, nodeId, false);
  }

  async canAccessNodeContainer(actorUserId: number, nodeId: string): Promise<boolean> {
    return this.checkNodeAccess(actorUserId, nodeId, true);
  }

  private async checkNodeAccess(actorUserId: number, nodeId: string, allowWorkspace: boolean) {
    const resource = await this.ownership.node(nodeId);
    if (resource === undefined) return false;
    if (resource.ownerType === 'PERSONAL')
      return (
        resource.ownerUserId === actorUserId &&
        (await this.authorization.actorContext(actorUserId)) !== undefined
      );
    const granted = await this.hasGrant(actorUserId, 'NODE', resourceKey('NODE', nodeId, null));
    const node = await this.authorization.authorize(actorUserId, 'RESOURCE_USE', {
      ...authorizationOwnership(resource),
      granted
    });
    return node.allowed || (allowWorkspace && this.hasVisibleWorkspace(actorUserId, nodeId));
  }

  async nodeOwnership(nodeId: string): Promise<ResourceOwnership | undefined> {
    const node = await this.ownership.node(nodeId);
    if (node === undefined) return undefined;
    return node.ownerType === 'PERSONAL'
      ? { ownerType: 'PERSONAL', ownerUserId: node.ownerUserId }
      : { ownerType: 'ORGANIZATION', ownerOrganizationId: node.ownerOrganizationId };
  }

  /** Model management is subtree based; use always requires ownership or a grant. */
  async visibleModelIds(
    user: number,
    mode: 'manage' | 'conversation' | 'runtime',
    id?: string
  ): Promise<string[]> {
    const actor = await this.authorization.actorContext(user);
    const personal = await this.authorization.isPersonalAdmin(user);
    if (!actor && !personal) return [];
    const managed = mode === 'manage';
    const parameters: (string | number)[] = [user, user];
    let organization = '';
    if (!personal) {
      if (managed) {
        const ids = await this.authorization.managedOrganizationIds(user);
        if (ids.length) {
          organization = ` OR (m.owner_type='ORGANIZATION' AND m.owner_organization_id IN (${ids.map(() => '?').join(',')}))`;
          parameters.push(...ids);
        }
      } else {
        organization = ` OR (m.owner_type='ORGANIZATION' AND ${resourceGrantAccessPredicate('MODEL', 'grant_record.model_id=m.id')})`;
        parameters.push(user);
      }
    }
    if (id !== undefined) parameters.push(id);
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      `${actorOrganizations}
      SELECT m.id,m.owner_type,m.credential->>'$.type' AS kind,m.credential->>'$.credentialId' AS credential_id
      FROM mar_agent_models m WHERE ((m.owner_type='PERSONAL' AND m.owner_user_id=?)${organization})
      ${managed ? '' : 'AND m.enabled=1'} ${mode === 'conversation' ? 'AND m.conversation_model=1' : ''} ${id === undefined ? '' : 'AND m.id=?'}`,
      parameters
    );
    if (managed || !this.credentialScopes || !rows.some((row) => row['kind'] === 'CREDENTIAL_REF'))
      return rows.map((r) => String(r.id));
    const [lineage] = await this.database.raw.execute<RowDataPacket[]>(
      `${actorOrganizations} SELECT id FROM actor_organizations`,
      [user]
    );
    const allowed = await this.credentialScopes.modelCredentialVisibility?.(
      user,
      new Set(lineage.map((row) => Number(row.id))),
      new Set(
        rows
          .filter((row) => row.owner_type === 'ORGANIZATION' && row['kind'] === 'CREDENTIAL_REF')
          .map((row) => String(row['credential_id']))
      )
    );
    return rows
      .filter(
        (row) =>
          row['kind'] !== 'CREDENTIAL_REF' ||
          allowed?.(String(row['credential_id']), row.owner_type === 'ORGANIZATION')
      )
      .map((row) => String(row.id));
  }

  async canUseModel(
    actorUserId: number,
    modelId: string,
    expectedCredentialId?: string
  ): Promise<boolean> {
    if (
      (await this.authorization.actorContext(actorUserId)) === undefined &&
      !(await this.authorization.isPersonalAdmin(actorUserId))
    )
      return false;
    const resource = await this.ownership.model(modelId);
    if (resource === undefined) return false;
    const authorized =
      resource.ownerType === 'PERSONAL'
        ? resource.ownerUserId === actorUserId
        : await this.hasGrant(actorUserId, 'MODEL', resourceKey('MODEL', modelId, null));
    if (!authorized) return false;
    if (this.credentialScopes === undefined) return expectedCredentialId === undefined;
    return this.credentialScopes.canUserUseModelCredential(
      actorUserId,
      modelId,
      expectedCredentialId
    );
  }

  async canManageModel(actorUserId: number, modelId: string): Promise<boolean> {
    const resource = await this.ownership.model(modelId);
    if (resource === undefined) return false;
    if (resource.ownerType === 'PERSONAL' && resource.ownerUserId !== actorUserId) return false;
    return (
      await this.authorization.authorize(
        actorUserId,
        'RESOURCE_MANAGE',
        authorizationOwnership(resource)
      )
    ).allowed;
  }

  async canUseConnector(
    actorUserId: number,
    connectorId: string,
    expectedOwnership: ResourceOwnership
  ): Promise<boolean> {
    if (
      (await this.authorization.actorContext(actorUserId)) === undefined &&
      !(await this.authorization.isPersonalAdmin(actorUserId))
    )
      return false;
    if (expectedOwnership.ownerType === 'ORGANIZATION')
      return this.hasGrant(
        actorUserId,
        'CONNECTOR',
        resourceKey('CONNECTOR', connectorId, null),
        expectedOwnership.ownerOrganizationId
      );
    if (expectedOwnership.ownerUserId !== actorUserId) return false;
    const resource = await this.ownership.connector(connectorId);
    return resource?.ownerType === 'PERSONAL' && resource.ownerUserId === actorUserId;
  }

  async canManageConnector(
    actorUserId: number,
    connectorId: string,
    expectedOwnership?: ResourceOwnership
  ): Promise<boolean> {
    const resource = await this.ownership.connector(connectorId);
    if (resource === undefined) return false;
    if (
      expectedOwnership !== undefined &&
      (resource.ownerType === 'PERSONAL'
        ? expectedOwnership.ownerType !== 'PERSONAL' ||
          resource.ownerUserId !== expectedOwnership.ownerUserId
        : expectedOwnership.ownerType !== 'ORGANIZATION' ||
          resource.ownerOrganizationId !== expectedOwnership.ownerOrganizationId)
    )
      return false;
    if (resource.ownerType === 'PERSONAL' && resource.ownerUserId !== actorUserId) return false;
    return (
      await this.authorization.authorize(
        actorUserId,
        'RESOURCE_MANAGE',
        authorizationOwnership(resource)
      )
    ).allowed;
  }

  async canUseTemplate(actorUserId: number, templateId: string): Promise<boolean> {
    const hostingNode = await this.ownership.templateHostingNode(templateId);
    if (hostingNode?.ownerType === 'PERSONAL') {
      return (
        hostingNode.ownerUserId === actorUserId &&
        (await this.personalHostingAdmission?.(actorUserId)) === true
      );
    }
    if (hostingNode?.ownerType !== 'ORGANIZATION') return false;
    if (await this.authorization.isPersonalAdmin(actorUserId)) return false;
    return this.hasTemplateOrganizationGrant(
      actorUserId,
      templateId,
      hostingNode.ownerOrganizationId
    );
  }

  async assertCanManageConversationTemplate(
    actorUserId: number,
    nodeId: string,
    workspaceId: string,
    connection: PoolConnection
  ): Promise<void> {
    const actor = await this.authorization.actorContext(actorUserId, connection);
    if (actor?.role !== 'ADMIN') throw new Error('ADMIN_REQUIRED');
    await this.assertCanHostConversationTemplate(nodeId, connection);
    const workspace = await this.ownership.workspace(nodeId, workspaceId, connection, true);
    if (workspace === undefined) throw new Error('WORKSPACE_NOT_FOUND');
    await requireOwnershipManagement(
      this.authorization,
      actorUserId,
      workspace,
      'RESOURCE_USE',
      connection
    );
  }

  async assertCanHostConversationTemplate(
    nodeId: string,
    connection?: PoolConnection
  ): Promise<void> {
    const node = await this.ownership.node(nodeId, true, connection, connection !== undefined);
    if (
      node?.ownerType === 'PERSONAL' &&
      (await this.personalHostingAdmission?.(node.ownerUserId)) === true
    )
      return;
    if (node?.ownerType !== 'ORGANIZATION')
      throw new Error('CONVERSATION_TEMPLATE_HOST_NODE_INVALID');
  }

  async canUseWorkspace(
    actorUserId: number,
    nodeId: string,
    workspaceId: string
  ): Promise<boolean> {
    const workspace = await this.ownership.workspace(nodeId, workspaceId);
    if (workspace === undefined) return false;
    if (workspace.ownerType === 'PERSONAL')
      return (
        workspace.ownerUserId === actorUserId &&
        (await this.authorization.actorContext(actorUserId)) !== undefined
      );
    const directGrant = await this.hasGrant(
      actorUserId,
      'WORKSPACE',
      resourceKey('WORKSPACE', nodeId, workspaceId)
    );
    const direct = await this.authorization.authorize(actorUserId, 'RESOURCE_USE', {
      ...authorizationOwnership(workspace),
      granted: directGrant
    });
    return direct.allowed || this.canUseNode(actorUserId, nodeId);
  }

  async canUseScheduledWorkspace(
    actorUserId: number,
    nodeId: string,
    workspaceId: string
  ): Promise<boolean> {
    return (
      (await this.ownership.node(nodeId)) !== undefined &&
      this.canUseWorkspace(actorUserId, nodeId, workspaceId)
    );
  }

  async canRelay(
    actorUserId: number,
    nodeId: string,
    operation: string,
    _data: unknown,
    workspaceId?: string
  ): Promise<boolean> {
    if (
      operation === 'automation.changed' &&
      workspaceId === conversationAutomationScope(actorUserId)
    )
      return true;
    if (operation.startsWith('automation.'))
      return (
        workspaceId !== undefined && this.canUseScheduledWorkspace(actorUserId, nodeId, workspaceId)
      );
    // Desktop access is Node-wide and cannot be delegated by a Workspace grant.
    if (
      operation === 'desktop.describe' ||
      operation === 'computer.use.open' ||
      operation === 'computer.use.attach'
    )
      return this.canUseNode(actorUserId, nodeId);
    if (operation === 'workspace.git.settings.get' && workspaceId !== undefined)
      return (
        (await this.canUseWorkspace(actorUserId, nodeId, workspaceId)) ||
        this.canManageWorkspace(actorUserId, nodeId, workspaceId)
      );
    if (operation === 'workbench.node.upgrade.receive')
      return (
        (await this.canAccessNodeContainer(actorUserId, nodeId)) ||
        this.canManageNode(actorUserId, nodeId)
      );
    if (NODE_MANAGEMENT_OPERATIONS.has(operation)) return this.canManageNode(actorUserId, nodeId);
    if (WORKSPACE_REMOVAL_OPERATIONS.has(operation) && workspaceId !== undefined) {
      try {
        await this.assertCanUnregisterWorkspace(actorUserId, nodeId, workspaceId);
        return true;
      } catch {
        return false;
      }
    }
    if (WORKSPACE_MANAGEMENT_OPERATIONS.has(operation) && workspaceId !== undefined)
      return this.canManageWorkspace(actorUserId, nodeId, workspaceId);
    if (workspaceId !== undefined) return this.canUseWorkspace(actorUserId, nodeId, workspaceId);
    if (operation === 'workspace.list' || operation === 'workbench.node.receive')
      return this.canAccessNodeContainer(actorUserId, nodeId);
    return this.canUseNode(actorUserId, nodeId);
  }

  async assertCanUseWorkspace(
    actorUserId: number,
    nodeId: string,
    workspaceId: string
  ): Promise<void> {
    if (!(await this.canUseWorkspace(actorUserId, nodeId, workspaceId)))
      throw new Error('WORKSPACE_FORBIDDEN');
  }

  async assertCanManageNode(actorUserId: number, nodeId: string): Promise<void> {
    const resource = await this.ownership.node(nodeId, true);
    if (resource === undefined) throw new Error('NODE_NOT_FOUND');
    // Registration governance is not configuration, relay or secret access.
    await requireOwnershipManagement(this.authorization, actorUserId, resource);
  }

  async canManageNode(
    actorUserId: number,
    nodeId: string,
    connection?: PoolConnection
  ): Promise<boolean> {
    try {
      if (connection === undefined) await this.assertCanManageNode(actorUserId, nodeId);
      else {
        const node = await this.ownership.node(nodeId, true, connection, true);
        if (node === undefined) return false;
        await requireOwnershipManagement(
          this.authorization,
          actorUserId,
          node,
          'RESOURCE_MANAGE',
          connection
        );
      }
      return true;
    } catch {
      return false;
    }
  }

  async canManageNodeSecrets(actorUserId: number, nodeId: string): Promise<boolean> {
    if (await this.canManageNode(actorUserId, nodeId)) return true;
    const resource = await this.ownership.node(nodeId, true);
    return (
      resource?.ownerType === 'ORGANIZATION' &&
      (await hasDirectUserNodeGrant(this.database, actorUserId, nodeId))
    );
  }

  async canRegisterWorkspace(
    actorUserId: number,
    nodeId: string,
    connection?: PoolConnection
  ): Promise<boolean> {
    const resource = await this.ownership.node(nodeId, false, connection, connection !== undefined);
    if (resource === undefined) return false;
    try {
      await requireOwnershipManagement(
        this.authorization,
        actorUserId,
        resource,
        'RESOURCE_MANAGE',
        connection
      );
      return true;
    } catch {
      return (
        resource.ownerType === 'ORGANIZATION' &&
        (await hasDirectUserNodeGrant(
          this.database,
          actorUserId,
          nodeId,
          connection,
          connection !== undefined
        ))
      );
    }
  }

  async canManageWorkspace(
    actorUserId: number,
    nodeId: string,
    workspaceId: string
  ): Promise<boolean> {
    try {
      await this.assertCanManageWorkspace(actorUserId, nodeId, workspaceId);
      return true;
    } catch {
      return false;
    }
  }

  async projectNodeWorkspaces<T extends { readonly id: string }>(
    actorUserId: number,
    nodeId: string,
    workspaces: readonly T[]
  ): Promise<readonly T[]> {
    if (!workspaces.length) return [];
    const actor = await this.authorization.actorContext(actorUserId);
    const personal = await this.authorization.isPersonalAdmin(actorUserId);
    if (!actor && !personal) return [];
    const managed = new Set(await this.authorization.managedOrganizationIds(actorUserId));
    const nodeAccess = !personal && (await this.canUseNode(actorUserId, nodeId));
    const grant = resourceGrantAccessPredicate(
      'WORKSPACE',
      'grant_record.node_id=w.node_id AND grant_record.workspace_id=w.workspace_id'
    );
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      `${actorOrganizations}
      SELECT w.workspace_id,w.owner_type,w.owner_user_id,w.owner_organization_id,w.display_name,w.group_name,${grant} AS granted
      FROM workspaces w WHERE w.node_id=? AND w.workspace_id IN (${workspaces.map(() => '?').join(',')})`,
      [actorUserId, actorUserId, nodeId, ...workspaces.map((w) => w.id)]
    );
    const byId = new Map(rows.map((r) => [String(r['workspace_id']), r]));
    const visible: Array<T & { ownership: ResourceOwnership }> = [];
    for (const workspace of workspaces) {
      const row = byId.get(workspace.id);
      const resource = storedOwnership(row);
      if (!row || !resource) continue;
      const manageable =
        resource.ownerType === 'PERSONAL'
          ? resource.ownerUserId === actorUserId
          : managed.has(resource.ownerOrganizationId);
      if (
        !manageable &&
        (resource.ownerType === 'PERSONAL' || personal || (!nodeAccess && !row['granted']))
      )
        continue;
      const ownership: ResourceOwnership =
        resource.ownerType === 'PERSONAL'
          ? { ownerType: 'PERSONAL', ownerUserId: resource.ownerUserId }
          : { ownerType: 'ORGANIZATION', ownerOrganizationId: resource.ownerOrganizationId };
      visible.push({
        ...workspace,
        displayName: row['display_name'] ?? workspace.id,
        groupName: row['group_name'] ?? null,
        manageable,
        ownership
      });
    }
    return visible;
  }

  async resolveWorkspaceOwnership(
    actorUserId: number,
    nodeId: string,
    requestedOwnership?: ResourceOwnership,
    connection?: PoolConnection
  ): Promise<ResourceOwnership> {
    const node = await this.ownership.node(nodeId, false, connection, connection !== undefined);
    if (node === undefined) throw new Error('NODE_NOT_FOUND');
    if (
      node.ownerType === 'ORGANIZATION' &&
      !(await this.canManageNode(actorUserId, nodeId, connection)) &&
      (await hasDirectUserNodeGrant(
        this.database,
        actorUserId,
        nodeId,
        connection,
        connection !== undefined
      ))
    )
      return {
        ownerType: 'ORGANIZATION',
        ownerOrganizationId: node.ownerOrganizationId
      };
    const ownership = requestedOwnership ?? {
      ownerType: 'PERSONAL' as const,
      ownerUserId: actorUserId
    };
    await this.assertOwnershipSelection(actorUserId, ownership, connection);
    await validateWorkspacePlacement(connection ?? this.database.raw, node, ownership);
    return ownership;
  }

  async assertCanManageWorkspace(
    actorUserId: number,
    nodeId: string,
    workspaceId: string
  ): Promise<void> {
    const workspace = await this.ownership.workspace(nodeId, workspaceId);
    if (workspace === undefined) throw new Error('WORKSPACE_NOT_FOUND');
    await requireOwnershipManagement(this.authorization, actorUserId, workspace);
  }

  async assertCanUnregisterWorkspace(
    actorUserId: number,
    nodeId: string,
    workspaceId: string,
    connection?: PoolConnection
  ): Promise<void> {
    if (connection !== undefined) await this.ownership.node(nodeId, true, connection, true);
    const workspace = await this.ownership.workspace(
      nodeId,
      workspaceId,
      connection,
      connection !== undefined
    );
    if (workspace === undefined) throw new Error('WORKSPACE_NOT_FOUND');
    // Only deregistration extends to other personal registrations, never Workspace use.
    const foreign = workspace.ownerType === 'PERSONAL' && workspace.ownerUserId !== actorUserId;
    const decision = await this.authorization.authorize(
      actorUserId,
      foreign ? 'NODE_MANAGE' : 'RESOURCE_MANAGE',
      foreign ? { ownerType: 'SYSTEM' } : authorizationOwnership(workspace),
      connection
    );
    if (!decision.allowed) throw new Error('WORKSPACE_FORBIDDEN');
  }

  async assertOwnershipSelection(
    actorUserId: number,
    ownership: ResourceOwnership,
    connection?: Pick<PoolConnection, 'execute'>
  ): Promise<void> {
    await assertResourceOwnershipSelection(this.authorization, actorUserId, ownership, connection);
  }

  private async organizationExists(organizationId: number): Promise<boolean> {
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      'SELECT id FROM organizations WHERE id=?',
      [organizationId]
    );
    return rows.length === 1;
  }

  private async hasGrant(
    actorUserId: number,
    resourceType: GrantResourceType,
    key: string,
    expectedConnectorOwnerOrganizationId?: number
  ): Promise<boolean> {
    return hasResourceGrant(
      this.database,
      this.authorization,
      actorUserId,
      resourceType,
      key,
      expectedConnectorOwnerOrganizationId
    );
  }

  private async hasTemplateOrganizationGrant(
    actorUserId: number,
    templateId: string,
    hostingOrganizationId: number
  ): Promise<boolean> {
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      `WITH RECURSIVE actor_organizations AS (
        SELECT organization.id,organization.parent_organization_id
        FROM users actor
        JOIN organizations organization ON organization.id=actor.organization_id
        WHERE actor.id=? AND actor.enabled=TRUE
        UNION ALL
        SELECT parent.id,parent.parent_organization_id
        FROM organizations parent
        JOIN actor_organizations child ON child.parent_organization_id=parent.id
      ), hosting_subtree AS (
        SELECT id FROM organizations WHERE id=?
        UNION ALL
        SELECT child.id FROM organizations child
        JOIN hosting_subtree parent ON child.parent_organization_id=parent.id
      )
      SELECT 1 FROM resource_grants grant_record
      WHERE grant_record.resource_type='TEMPLATE'
        AND grant_record.resource_key=?
        AND grant_record.target_type='ORGANIZATION'
        AND grant_record.target_organization_id IN (SELECT id FROM actor_organizations)
        AND grant_record.target_organization_id IN (SELECT id FROM hosting_subtree)
      LIMIT 1`,
      [actorUserId, hostingOrganizationId, resourceKey('TEMPLATE', templateId, null)]
    );
    return rows.length === 1;
  }

  private async hasVisibleWorkspace(actorUserId: number, nodeId: string): Promise<boolean> {
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      'SELECT workspace_id FROM workspaces WHERE node_id=?',
      [nodeId]
    );
    for (const row of rows)
      if (await this.canUseWorkspace(actorUserId, nodeId, String(row['workspace_id']))) return true;
    return false;
  }
}
