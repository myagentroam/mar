import type { CodexCredentialOwnership } from '@myagentroam/protocol';

export interface CredentialScopePolicy {
  lockOwner?(
    connection: import('./credential-document.js').CredentialTransaction,
    owner: CodexCredentialOwnership
  ): Promise<void>;
  maintenanceOwners?(
    owners: readonly CodexCredentialOwnership[],
    connection?: import('./credential-document.js').CredentialTransaction
  ): Promise<ReadonlyMap<string, 'active' | 'suspended'>>;
  canCleanOrphans?(actorUserId: number): Promise<boolean>;

  canActorManageOwnership(
    actorUserId: number,
    ownership: CodexCredentialOwnership
  ): Promise<boolean>;
  assertActorCanSelectOwnership(
    actorUserId: number,
    ownership: CodexCredentialOwnership
  ): Promise<void>;
  assertCredentialScopeChangeAllowed(
    credentialId: string,
    ownership: CodexCredentialOwnership,
    connection?: import('./credential-document.js').CredentialTransaction
  ): Promise<void>;
  assertUserInCredentialScope(userId: number, credentialId: string): Promise<void>;
  assertModelCredentialBinding(
    actorUserId: number,
    credentialId: string,
    modelId?: string
  ): Promise<void>;
}
