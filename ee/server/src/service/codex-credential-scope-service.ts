import { storedOwnership } from '../rbac/resource-ownership-store.js';
import { codexConnectorReferences } from '@myagentroam/server-core/connector-credential-references';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import {
  marAgentModelCredentialSchema,
  type CodexCredentialOwnership,
  type ResourceOwnership
} from '@myagentroam/protocol';
import type { MysqlServerDatabase } from '../mysql/server-database.js';
import type { AuthorizationProvider } from '../product/product-policy.js';
import type { GrantTarget } from '../rbac/resource-grant-contracts.js';

type CredentialOwnershipReader = (
  credentialId: string,
  connection?: Pick<PoolConnection, 'execute'>
) => Promise<CodexCredentialOwnership | undefined>;

export interface CodexCredentialScopeChecker {
  assertModelCredentialBinding(
    actorUserId: number,
    credentialId: string,
    modelId?: string,
    modelOwnership?: ResourceOwnership,
    connection?: Pick<PoolConnection, 'execute'>
  ): Promise<void>;
  assertModelGrantWithinScope(
    modelId: string,
    target: GrantTarget,
    connection?: Pick<PoolConnection, 'execute'>
  ): Promise<void>;
  canUserUseModelCredential(
    userId: number,
    modelId: string,
    expectedCredentialId?: string
  ): Promise<boolean>;
  assertConnectorCredentialBinding(
    actorUserId: number,
    credentialId: string,
    ownership: ResourceOwnership,
    connection: Pick<PoolConnection, 'execute'>,
    instanceId?: string
  ): Promise<void>;
  assertConnectorGrantWithinScope(
    credentialId: string,
    target: GrantTarget,
    connection: Pick<PoolConnection, 'execute'>,
    ownerType: ResourceOwnership['ownerType']
  ): Promise<void>;
}

export class CodexCredentialScopeService implements CodexCredentialScopeChecker {
  constructor(
    private readonly database: MysqlServerDatabase,
    private readonly authorization: AuthorizationProvider,
    private readonly readOwnership: CredentialOwnershipReader
  ) {}

  /** Lock the destination before the shared document, never during token rotation. */
  async lockOwner(connection: Pick<PoolConnection, 'execute'>, owner: CodexCredentialOwnership) {
    const [rows] =
      owner.ownerType === 'PERSONAL'
        ? await connection.execute<RowDataPacket[]>(
            'SELECT id FROM users WHERE id=? AND enabled=1 FOR SHARE',
            [owner.ownerUserId]
          )
        : await connection.execute<RowDataPacket[]>(
            'SELECT id FROM organizations WHERE id=? FOR SHARE',
            [owner.ownerOrganizationId]
          );
    if (!rows.length) throw new Error('CODEX_CREDENTIAL_SCOPE_FORBIDDEN');
  }

  async canCleanOrphans(actor: number) {
    return (
      !(await this.authorization.isPersonalAdmin(actor)) &&
      (await this.authorization.actorContext(actor))?.role === 'ADMIN'
    );
  }

  /** Absence means orphaned only after both authoritative lookups succeed. */
  async maintenanceOwners(
    owners: readonly CodexCredentialOwnership[],
    connection: Pick<PoolConnection, 'execute'> = this.database.raw
  ) {
    const states = new Map<string, 'active' | 'suspended'>();
    const users = new Set<number>(),
      organizations = new Set<number>();
    for (const owner of owners) {
      if (owner.ownerType === 'PERSONAL') users.add(owner.ownerUserId);
      else organizations.add(owner.ownerOrganizationId);
    }
    if (users.size) {
      const [rows] = await connection.execute<RowDataPacket[]>(
        `SELECT id,enabled FROM users WHERE id IN (${[...users].map(() => '?').join(',')})`,
        [...users]
      );
      for (const row of rows)
        states.set('PERSONAL:' + row.id, row.enabled ? 'active' : 'suspended');
    }
    if (organizations.size) {
      const [rows] = await connection.execute<RowDataPacket[]>(
        `SELECT id FROM organizations WHERE id IN (${[...organizations].map(() => '?').join(',')})`,
        [...organizations]
      );
      for (const row of rows) states.set('ORGANIZATION:' + row.id, 'active');
    }
    return states;
  }

  async canActorManageOwnership(
    actorUserId: number,
    ownership: CodexCredentialOwnership,
    connection?: Pick<PoolConnection, 'execute'>
  ): Promise<boolean> {
    if (ownership.ownerType === 'PERSONAL')
      return (
        ownership.ownerUserId === actorUserId &&
        ((await this.authorization.actorContext(actorUserId, connection)) !== undefined ||
          (await this.authorization.isPersonalAdmin(actorUserId)))
      );
    return (
      await this.authorization.authorize(
        actorUserId,
        'ORG_MANAGE',
        {
          ownerType: 'ORGANIZATION',
          organizationId: ownership.ownerOrganizationId
        },
        connection
      )
    ).allowed;
  }

  async assertActorCanManageOwnership(
    actorUserId: number,
    ownership: CodexCredentialOwnership
  ): Promise<void> {
    if (!(await this.canActorManageOwnership(actorUserId, ownership)))
      throw new Error('CODEX_CREDENTIAL_SCOPE_FORBIDDEN');
  }

  async assertActorCanSelectOwnership(
    actorUserId: number,
    ownership: CodexCredentialOwnership
  ): Promise<void> {
    if (
      ownership.ownerType !== 'PERSONAL' &&
      (await this.authorization.isPersonalAdmin(actorUserId))
    )
      throw new Error('CODEX_CREDENTIAL_SCOPE_FORBIDDEN');
    await this.assertActorCanManageOwnership(actorUserId, ownership);
  }

  async canActorManageCredential(actorUserId: number, credentialId: string): Promise<boolean> {
    const ownership = await this.readOwnership(credentialId);
    return ownership !== undefined && (await this.canActorManageOwnership(actorUserId, ownership));
  }

  async assertUserInCredentialScope(userId: number, credentialId: string): Promise<void> {
    const ownership = await this.readOwnership(credentialId);
    if (ownership === undefined || !(await this.isUserInOwnership(userId, ownership)))
      throw new Error('CODEX_CREDENTIAL_SCOPE_FORBIDDEN');
  }

  /** The resource owner is from the authorized, persisted binding, never caller input. */
  private async bindingScope(
    credentialId: string,
    resourceType: ResourceOwnership['ownerType'],
    connection?: Pick<PoolConnection, 'execute'>
  ) {
    const ownership = await this.readOwnership(credentialId, connection);
    if (resourceType !== 'ORGANIZATION' || ownership?.ownerType !== 'PERSONAL') return ownership;
    const active = await this.maintenanceOwners([ownership], connection);
    return active.get('PERSONAL:' + ownership.ownerUserId) === 'active'
      ? ('RESOURCE_GRANT' as const)
      : undefined;
  }

  async assertConnectorCredentialScope(
    userId: number,
    credentialId: string,
    owner: ResourceOwnership
  ) {
    const scope = await this.bindingScope(credentialId, owner.ownerType);
    if (scope === 'RESOURCE_GRANT') return;
    if (!scope || !(await this.isUserInOwnership(userId, scope)))
      throw new Error('CODEX_CREDENTIAL_SCOPE_FORBIDDEN');
  }

  private async managedBinding(
    actor: number,
    id: string,
    resource: ResourceOwnership | undefined,
    connection?: Pick<PoolConnection, 'execute'>
  ) {
    const credential = await this.readOwnership(id, connection);
    if (!credential || !(await this.canActorManageOwnership(actor, credential, connection)))
      throw new Error('CODEX_CREDENTIAL_NOT_FOUND');
    if (resource?.ownerType === 'ORGANIZATION' && credential.ownerType === 'PERSONAL')
      return 'RESOURCE_GRANT' as const;
    if (
      resource &&
      !(await this.isGrantWithinOwnership(ownerTarget(resource), credential, connection))
    )
      throw new Error('CODEX_CREDENTIAL_SCOPE_FORBIDDEN');
    return credential;
  }

  async assertModelCredentialBinding(
    actorUserId: number,
    credentialId: string,
    modelId?: string,
    modelOwnership?: ResourceOwnership,
    connection?: Pick<PoolConnection, 'execute'>
  ): Promise<void> {
    const ownership = await this.managedBinding(
      actorUserId,
      credentialId,
      modelOwnership,
      connection
    );
    if (ownership === 'RESOURCE_GRANT') return;
    if (modelId !== undefined)
      await this.assertModelGrantsWithinOwnership(modelId, ownership, connection);
  }

  async assertModelGrantWithinScope(
    modelId: string,
    target: GrantTarget,
    connection?: Pick<PoolConnection, 'execute'>
  ): Promise<void> {
    const ownership = await this.modelCredentialScope(modelId, connection);
    if (ownership === 'RESOURCE_GRANT') return;
    if (ownership === undefined) throw new Error('CODEX_CREDENTIAL_NOT_FOUND');
    if (!(await this.isGrantWithinOwnership(target, ownership, connection)))
      throw new Error('CODEX_CREDENTIAL_SCOPE_FORBIDDEN');
  }

  async assertConnectorCredentialBinding(
    actorUserId: number,
    credentialId: string,
    ownership: ResourceOwnership,
    connection: Pick<PoolConnection, 'execute'>,
    instanceId?: string
  ): Promise<void> {
    const credential = await this.managedBinding(actorUserId, credentialId, ownership, connection);
    if (instanceId === undefined) return;

    const [instances] = await connection.execute<RowDataPacket[]>(
      `SELECT owner_type,owner_user_id,owner_organization_id
       FROM mar_agent_image_models WHERE id=? FOR UPDATE`,
      [instanceId]
    );
    const instance = instances[0];
    if (
      instance === undefined ||
      (ownership.ownerType === 'PERSONAL'
        ? instance['owner_type'] !== 'PERSONAL' ||
          Number(instance['owner_user_id']) !== ownership.ownerUserId
        : instance['owner_type'] !== 'ORGANIZATION' ||
          Number(instance['owner_organization_id']) !== ownership.ownerOrganizationId)
    )
      throw new Error('CONNECTOR_INSTANCE_NOT_FOUND');

    if (credential === 'RESOURCE_GRANT') return;
    const [rows] = await connection.execute<RowDataPacket[]>(
      `SELECT target_type,target_user_id,target_organization_id FROM resource_grants
       WHERE resource_type='CONNECTOR' AND connector_id=? FOR UPDATE`,
      [instanceId]
    );
    for (const row of rows)
      if (!(await this.isGrantWithinOwnership(grantTarget(row), credential, connection)))
        throw new Error('CODEX_CREDENTIAL_SCOPE_FORBIDDEN');
  }

  async assertConnectorGrantWithinScope(
    credentialId: string,
    target: GrantTarget,
    connection: Pick<PoolConnection, 'execute'>,
    ownerType: ResourceOwnership['ownerType']
  ): Promise<void> {
    const ownership = await this.bindingScope(credentialId, ownerType, connection);
    if (ownership === 'RESOURCE_GRANT') return;
    if (ownership === undefined) throw new Error('CODEX_CREDENTIAL_NOT_FOUND');
    if (!(await this.isGrantWithinOwnership(target, ownership, connection)))
      throw new Error('CODEX_CREDENTIAL_SCOPE_FORBIDDEN');
  }

  async canUserUseModelCredential(
    userId: number,
    modelId: string,
    expectedCredentialId?: string
  ): Promise<boolean> {
    const ownership = await this.modelCredentialScope(modelId, undefined, expectedCredentialId);
    if (ownership === 'RESOURCE_GRANT') return true;
    return ownership !== undefined && this.isUserInOwnership(userId, ownership);
  }

  async assertCredentialScopeChangeAllowed(
    credentialId: string,
    ownership: CodexCredentialOwnership,
    connection: Pick<PoolConnection, 'execute'> = this.database.raw
  ): Promise<void> {
    // An unused or disabled model still owns its binding, independently of grants.
    const [models] = await connection.execute<RowDataPacket[]>(
      `SELECT id,owner_type,owner_user_id,owner_organization_id FROM mar_agent_models
       WHERE credential->>'$.type'='CREDENTIAL_REF' AND credential->>'$.credentialId'=?`,
      [credentialId]
    );
    const modelReferences = models.map((row) => ({
      id: String(row['id']),
      ownership: storedOwnership(row)!
    }));
    await this.assertReferencesInScope('MODEL', modelReferences, ownership, connection);
    await this.assertReferencesInScope(
      'CONNECTOR',
      await codexConnectorReferences(connection, credentialId),
      ownership,
      connection
    );
  }

  private async assertReferencesInScope(
    type: 'MODEL' | 'CONNECTOR',
    references: readonly { id: string; ownership: ResourceOwnership }[],
    ownership: CodexCredentialOwnership,
    connection: Pick<PoolConnection, 'execute'>
  ) {
    if (!references.length) return;
    // Existing grants never substitute for the independently required owner scope.
    for (const reference of references)
      if (
        !(await this.isGrantWithinOwnership(
          ownerTarget(reference.ownership),
          ownership,
          connection
        ))
      )
        throw new Error('CODEX_CREDENTIAL_SCOPE_CONFLICT');
    const [grants] = await connection.execute<RowDataPacket[]>(
      `SELECT target_type,target_user_id,target_organization_id FROM resource_grants
       WHERE resource_type='${type}' AND ${type === 'MODEL' ? 'model_id' : 'connector_id'} IN (${references.map(() => '?').join(',')})`,
      references.map((reference) => reference.id)
    );
    for (const grant of grants)
      if (!(await this.isGrantWithinOwnership(grantTarget(grant), ownership, connection)))
        throw new Error('CODEX_CREDENTIAL_SCOPE_CONFLICT');
  }

  // The shared credential lock excludes new grants. Do not lock grant rows ahead of the model.
  private async assertModelGrantsWithinOwnership(
    modelId: string,
    ownership: CodexCredentialOwnership,
    connection?: Pick<PoolConnection, 'execute'>
  ): Promise<void> {
    const [rows] = await (connection ?? this.database.raw).execute<RowDataPacket[]>(
      `SELECT model_id,target_type,target_user_id,target_organization_id
       FROM resource_grants
       WHERE resource_type='MODEL' AND model_id=?`,
      [modelId]
    );
    for (const row of rows)
      if (!(await this.isGrantWithinOwnership(grantTarget(row), ownership, connection)))
        throw new Error('CODEX_CREDENTIAL_SCOPE_CONFLICT');
  }

  /** RESOURCE_GRANT requires the caller to enforce resource access. It never authorizes direct credential use. */
  private async modelCredentialScope(
    modelId: string,
    connection?: Pick<PoolConnection, 'execute'>,
    expectedCredentialId?: string
  ): Promise<CodexCredentialOwnership | 'RESOURCE_GRANT' | undefined> {
    const [rows] = await (connection ?? this.database.raw).execute<RowDataPacket[]>(
      `SELECT credential,owner_type FROM mar_agent_models WHERE id=?${expectedCredentialId === undefined ? '' : ' AND enabled=1'}${connection ? ' FOR SHARE' : ''}`,
      [modelId]
    );
    const raw = rows[0]?.['credential'];
    if (raw === undefined || raw === null) return undefined;
    try {
      const parsed = marAgentModelCredentialSchema.parse(
        typeof raw === 'string'
          ? JSON.parse(raw)
          : Buffer.isBuffer(raw)
            ? JSON.parse(raw.toString('utf8'))
            : raw
      );
      if (parsed.type !== 'CREDENTIAL_REF')
        return expectedCredentialId === undefined ? 'RESOURCE_GRANT' : undefined;
      if (expectedCredentialId !== undefined && parsed.credentialId !== expectedCredentialId)
        return undefined;
      return await this.bindingScope(parsed.credentialId, rows[0]!['owner_type'], connection);
    } catch {
      return undefined;
    }
  }

  private async isUserInOwnership(
    userId: number,
    ownership: CodexCredentialOwnership
  ): Promise<boolean> {
    if (ownership.ownerType === 'PERSONAL') return ownership.ownerUserId === userId;
    const [rows] = await this.database.raw.execute<RowDataPacket[]>(
      'SELECT organization_id FROM users WHERE id=? AND enabled=TRUE',
      [userId]
    );
    const organizationId = Number(rows[0]?.['organization_id']);
    return (
      Number.isSafeInteger(organizationId) &&
      (await this.isOrganizationInScope(organizationId, ownership.ownerOrganizationId))
    );
  }

  private async isGrantWithinOwnership(
    target: GrantTarget & { targetOrganizationId?: number },
    ownership: CodexCredentialOwnership,
    connection?: Pick<PoolConnection, 'execute'>
  ): Promise<boolean> {
    if (ownership.ownerType === 'PERSONAL')
      return target.targetType === 'USER' && target.targetUserId === ownership.ownerUserId;
    const organizationId =
      target.targetType === 'USER' && target.targetOrganizationId === undefined
        ? await this.userOrganizationId(target.targetUserId, connection)
        : target.targetOrganizationId;
    return (
      organizationId !== undefined &&
      this.isOrganizationInScope(organizationId, ownership.ownerOrganizationId, connection)
    );
  }

  private async userOrganizationId(
    userId: number,
    connection?: Pick<PoolConnection, 'execute'>
  ): Promise<number | undefined> {
    const [rows] = await (connection ?? this.database.raw).execute<RowDataPacket[]>(
      'SELECT organization_id FROM users WHERE id=?',
      [userId]
    );
    const organizationId = Number(rows[0]?.['organization_id']);
    return Number.isSafeInteger(organizationId) ? organizationId : undefined;
  }

  private async isOrganizationInScope(
    organizationId: number,
    ownerOrganizationId: number,
    connection?: Pick<PoolConnection, 'execute'>
  ): Promise<boolean> {
    const [rows] = await (connection ?? this.database.raw).execute<RowDataPacket[]>(
      `WITH RECURSIVE ancestors AS (
         SELECT id,parent_organization_id FROM organizations WHERE id=?
         UNION ALL
         SELECT parent.id,parent.parent_organization_id FROM organizations parent
         JOIN ancestors child ON child.parent_organization_id=parent.id
       ) SELECT 1 AS present FROM ancestors WHERE id=? LIMIT 1`,
      [organizationId, ownerOrganizationId]
    );
    return rows.length === 1;
  }
}

function grantTarget(row: RowDataPacket): GrantTarget {
  if (row['target_type'] === 'USER')
    return { targetType: 'USER', targetUserId: Number(row['target_user_id']) };
  if (row['target_type'] === 'ORGANIZATION')
    return {
      targetType: 'ORGANIZATION',
      targetOrganizationId: Number(row['target_organization_id'])
    };
  throw new Error('CODEX_CREDENTIAL_SCOPE_CONFLICT');
}

function ownerTarget(ownership: ResourceOwnership): GrantTarget {
  return ownership.ownerType === 'PERSONAL'
    ? { targetType: 'USER', targetUserId: ownership.ownerUserId }
    : { targetType: 'ORGANIZATION', targetOrganizationId: ownership.ownerOrganizationId };
}
