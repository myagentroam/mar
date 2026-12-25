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
  async visibleCredentialIds(user: number, ancestors: ReadonlySet<number>) {
    const { credentials } = await this.documentStore.read();
    return new Set(
      credentials
        .filter(({ ownership: o }) =>
          o.ownerType === 'PERSONAL' ? o.ownerUserId === user : ancestors.has(o.ownerOrganizationId)
        )
        .map((c) => c.id)
    );
  }

  async canUserUseModelCredential(userId: number, modelId: string): Promise<boolean> {
    return this.enterpriseScopes.canUserUseModelCredential(userId, modelId);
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
    const credentialId = await connectorCodexCredential(connection, connectorId);
    if (credentialId === undefined) return;
    await this.enterpriseScopes.assertConnectorGrantWithinScope(credentialId, target, connection);
  }
}
