import { describe, expect, it, vi } from 'vitest';
import { CodexCredentialScopeService } from '../../src/service/codex-credential-scope-service.js';
import type { MysqlServerDatabase } from '../../src/mysql/server-database.js';
import type { AuthorizationProvider } from '../../src/product/product-policy.js';

describe('Codex connector credential binding scope', () => {
  it.each([
    [8, 7],
    [7, 8]
  ])('checks both owner %s and grantee %s before narrowing a credential', async (owner, user) => {
    const execute = vi.fn(async (sql: string) => {
      if (sql.includes('FROM mar_agent_image_models'))
        return [[{ id: 'instance', owner_type: 'PERSONAL', owner_user_id: owner }], []];
      if (sql.includes("resource_type='CONNECTOR'"))
        return [[{ target_type: 'USER', target_user_id: user }], []];
      return [[], []];
    });
    const service = new CodexCredentialScopeService(
      {} as MysqlServerDatabase,
      {} as AuthorizationProvider,
      async () => undefined
    );
    await expect(
      service.assertCredentialScopeChangeAllowed(
        'codex',
        { ownerType: 'PERSONAL', ownerUserId: 7 },
        { execute } as never
      )
    ).rejects.toThrow('CODEX_CREDENTIAL_SCOPE_CONFLICT');
  });
  it('rejects a new connector grant outside the referenced credential ownership', async () => {
    const databaseExecute = vi.fn(async () => [[], []]);
    const service = new CodexCredentialScopeService(
      { raw: { execute: databaseExecute } } as unknown as MysqlServerDatabase,
      {} as AuthorizationProvider,
      async () => ({ ownerType: 'PERSONAL', ownerUserId: 7 })
    );

    await expect(
      service.assertConnectorGrantWithinScope(
        'codex-credential',
        { targetType: 'USER', targetUserId: 8 },
        { execute: vi.fn() } as never,
        'PERSONAL'
      )
    ).rejects.toThrow('CODEX_CREDENTIAL_SCOPE_FORBIDDEN');
    expect(databaseExecute).not.toHaveBeenCalled();
  });

  it('checks the instance owner and every existing connector grant using the caller transaction', async () => {
    const connectionExecute = vi.fn(async (sql: string) => {
      if (sql.includes('FROM mar_agent_image_models'))
        return [[{ owner_type: 'PERSONAL', owner_user_id: 7, owner_organization_id: null }], []];
      if (sql.includes('FROM resource_grants'))
        return [[{ target_type: 'USER', target_user_id: 8, target_organization_id: null }], []];
      throw new Error('Unexpected connector credential SQL');
    });
    const databaseExecute = vi.fn(async () => [[], []]);
    const service = new CodexCredentialScopeService(
      { raw: { execute: databaseExecute } } as unknown as MysqlServerDatabase,
      {
        actorContext: vi.fn(async () => ({ userId: 7 })),
        isPersonalAdmin: vi.fn(async () => false),
        authorize: vi.fn(async () => ({ allowed: true }))
      } as unknown as AuthorizationProvider,
      async () => ({ ownerType: 'PERSONAL', ownerUserId: 7 })
    );

    await expect(
      service.assertConnectorCredentialBinding(
        7,
        'codex-credential',
        { ownerType: 'PERSONAL', ownerUserId: 7 },
        { execute: connectionExecute } as never,
        'connector-1'
      )
    ).rejects.toThrow('CODEX_CREDENTIAL_SCOPE_FORBIDDEN');
    expect(connectionExecute).toHaveBeenCalledTimes(2);
    expect(connectionExecute.mock.calls[0]?.[0]).toContain('FOR UPDATE');
    expect(connectionExecute.mock.calls[1]?.[0]).toContain('connector_id=? FOR UPDATE');
    expect(databaseExecute).not.toHaveBeenCalled();
  });
});
