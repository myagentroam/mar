import { connectorCodexCredential } from '@myagentroam/server-core/connector-credential-references';
import {
  CodexCredentialService as CoreCodexCredentialService,
  type CodexCredentialServiceOptions as CoreOptions
} from '@myagentroam/server-core/codex-credential-service';
import { CredentialDocumentStore } from '@myagentroam/server-core/credential-document-store';
import type { MysqlServerDatabase } from '../mysql/server-database.js';
import type { AuthorizationProvider } from '../product/product-policy.js';
import type { GrantTarget } from '../rbac/resource-grant-contracts.js';
import type { ResourceOwnership } from '@myagentroam/protocol';
import type { PoolConnection } from 'mysql2/promise';
import {
  CodexCredentialScopeService,
  type CodexCredentialScopeChecker
} from './codex-credential-scope-service.js';
export type { CodexCredentialMaintenanceResult } from '@myagentroam/server-core/codex-credential-service';
export interface CodexCredentialServiceOptions extends Omit<
  CoreOptions,
  'scopePolicy' | 'documentStore'
> {
  readonly authorization: AuthorizationProvider;
}
export class CodexCredentialService
  extends CoreCodexCredentialService
  implements CodexCredentialScopeChecker
{
  private readonly enterpriseScopes: CodexCredentialScopeService;
  private readonly documentStore: CredentialDocumentStore;
  constructor(database: MysqlServerDatabase, options: CodexCredentialServiceOptions) {
    const documentStore = new CredentialDocumentStore(database.raw, options.now ?? Date.now);
    const scopes = new CodexCredentialScopeService(
      database,
      options.authorization,
      async (credentialId, connection) =>
        (
          await (connection === undefined
            ? documentStore.read()
            : documentStore.readWithConnection(connection, 'current'))
        ).credentials.find((credential) => credential.id === credentialId)?.ownership
    );
    super(database, {
      ...options,
      scopePolicy: scopes,
      documentStore
    });
    this.enterpriseScopes = scopes;
    this.documentStore = documentStore;
  }
  async assertModelGrantWithinScope(
    modelId: string,
    target: GrantTarget,
    connection?: Pick<PoolConnection, 'execute'>
  ): Promise<void> {
    await this.enterpriseScopes.assertModelGrantWithinScope(modelId, target, connection);
  }
  /** Resolve only ownership metadata, once per model directory request. */
  async modelCredentialVisibility(
    user: number,
    ancestors: ReadonlySet<number>,
    organizationRefs: ReadonlySet<string>
  ) {
    const { credentials } = await this.documentStore.read();
    const personal = credentials.filter(
      (c) => organizationRefs.has(c.id) && c.ownership.ownerType === 'PERSONAL'
    );
    const states = await this.enterpriseScopes.maintenanceOwners(personal.map((c) => c.ownership));
    const direct = new Set<string>(),
      delegated = new Set<string>();
    for (const { id, ownership } of credentials) {
      if (ownership.ownerType === 'PERSONAL') {
        if (ownership.ownerUserId === user) direct.add(id);
        if (
          organizationRefs.has(id) &&
          states.get('PERSONAL:' + ownership.ownerUserId) === 'active'
        )
          delegated.add(id);
      } else if (ancestors.has(ownership.ownerOrganizationId)) direct.add(id);
    }
    return (id: string, organizationModel: boolean) =>
      direct.has(id) || (organizationModel && delegated.has(id));
  }

  async canUserUseModelCredential(
    userId: number,
    modelId: string,
    expectedCredentialId?: string
  ): Promise<boolean> {
    return this.enterpriseScopes.canUserUseModelCredential(userId, modelId, expectedCredentialId);
  }
  async assertModelCredentialBinding(
    actorUserId: number,
    credentialId: string,
    modelId?: string,
    ownership?: ResourceOwnership,
    connection?: Pick<PoolConnection, 'execute'>
  ): Promise<void> {
    await this.enterpriseScopes.assertModelCredentialBinding(
      actorUserId,
      credentialId,
      modelId,
      ownership,
      connection
    );
  }

  async lockCredentialDocument(connection: Pick<PoolConnection, 'execute'>): Promise<void> {
    // Credential-document locking precedes connector/grant row locks to keep binding writes ordered.
    await this.documentStore.lockForUpdate(connection);
  }

  async assertConnectorCredentialScope(user: number, id: string, owner: ResourceOwnership) {
    return this.enterpriseScopes.assertConnectorCredentialScope(user, id, owner);
  }

  async assertConnectorCredentialBinding(
    actorUserId: number,
    credentialId: string,
    ownership: ResourceOwnership,
    connection: Pick<PoolConnection, 'execute'>,
    instanceId?: string
  ): Promise<void> {
    await this.enterpriseScopes.assertConnectorCredentialBinding(
      actorUserId,
      credentialId,
      ownership,
      connection,
      instanceId
    );
  }

  async assertConnectorGrantWithinScope(
    connectorId: string,
    target: GrantTarget,
    connection: Pick<PoolConnection, 'execute'>
  ): Promise<void> {
    const binding = await connectorCodexCredential(connection, connectorId);
    if (binding === undefined) return;
    await this.enterpriseScopes.assertConnectorGrantWithinScope(
      binding.id,
      target,
      connection,
      binding.ownerType
    );
  }
}
