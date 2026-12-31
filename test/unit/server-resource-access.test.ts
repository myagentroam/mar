import {
  unrestrictedCredentialScope,
  mutationFor,
  resourceFixture
} from './support/server-resource-access-fixture.js';
import { hashOpaque } from '../../ee/server/src/database.js';
import Fastify from '../../ee/server/node_modules/fastify/fastify.js';
import { describe, expect, it, vi } from 'vitest';
import {
  resourceGrantSchema,
  type ServerWorkbenchCapabilities
} from '../../packages/protocol/src/index.js';
import type { MysqlServerDatabase } from '../../ee/server/src/mysql/server-database.js';
import { createTestMysqlEnvironmentSecretService } from '../support/mysql-environment-secret-service.js';
import type { NodeControl } from '../../ee/server/src/node-control.js';
import { ResourceAccessService } from '../../ee/server/src/rbac/resource-access-service.js';
import { ResourceGrantService } from '../../ee/server/src/rbac/resource-grant-service.js';
import { registerNodeRoutes } from '../../ee/server/src/route/node-routes.js';
import type { EnvironmentSecretService } from '../../ee/server/src/service/environment-secret-service.js';
import type { NodeUpgradeService } from '../../packages/server-core/src/node-upgrade-service.js';

describe('Server Node/Workspace ownership and grants', () => {
  it('isolates private upgrade events but keeps them available to organization managers', async () => {
    const fixture = resourceFixture();
    fixture.node = { owner_type: 'PERSONAL', owner_user_id: 1, owner_organization_id: null };
    fixture.authorization.authorize = vi.fn(async (_userId, permission, context) => ({
      allowed: permission === 'NODE_MANAGE' && context?.ownerType === 'SYSTEM'
    }));
    const service = new ResourceAccessService(fixture.database, fixture.authorization);
    expect(await service.canRelay(8, 'node-1', 'workbench.node.receive', {})).toBe(false);
    expect(await service.canRelay(8, 'node-1', 'workbench.node.upgrade.receive', {})).toBe(false);
    fixture.node = { owner_type: 'ORGANIZATION', owner_user_id: null, owner_organization_id: 2 };
    fixture.authorization.authorize = vi.fn(async (_actor, permission) => ({
      allowed: permission === 'RESOURCE_MANAGE'
    }));
    expect(await service.canRelay(8, 'node-1', 'workbench.node.upgrade.receive', {})).toBe(true);
    fixture.authorization.authorize = vi.fn(async () => ({ allowed: false }));
    expect(await service.canRelay(8, 'node-1', 'workbench.node.upgrade.receive', {})).toBe(false);
  });
  it.each(['NODE', 'WORKSPACE'] as const)(
    'freezes %s secret CRUD ownership without auditing values',
    async (scope) => {
      const owner = { owner_type: 'ORGANIZATION', owner_user_id: null, owner_organization_id: 7 };
      let displayName = 'Historical resource';
      let secret: Record<string, unknown> | undefined;
      const audit = vi.fn(async (_event: unknown) => undefined);
      const execute = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
        if (sql.includes('FROM nodes'))
          return [[{ id: 'node-1', nodeName: displayName, ...owner }], []];
        if (sql.includes('FROM workspaces'))
          return [
            [
              {
                workspace_id: 'workspace-1',
                node_id: 'node-1',
                workspaceName: displayName,
                ...owner
              }
            ],
            []
          ];
        if (sql.includes('COUNT(*)')) return [[{ count: 0 }], []];
        if (sql.startsWith('INSERT INTO environment_secrets')) {
          secret = {
            id: values[0],
            name: values[1],
            secret_value: values[2],
            scope: values[3],
            owner_user_id: values[4],
            organization_id: values[5],
            visibility: values[6],
            node_id: values[7],
            workspace_id: values[8],
            owner_key: values[9],
            created_at: values[10],
            updated_at: values[11]
          };
        }
        if (sql.startsWith('SELECT * FROM environment_secrets WHERE id=?'))
          return [[{ ...secret }], []];
        return [{ affectedRows: 1 }, []];
      });
      const connection = {
        execute,
        beginTransaction: vi.fn(async () => undefined),
        commit: vi.fn(async () => {
          owner.owner_organization_id = 8;
          displayName = 'Later resource';
        }),
        rollback: vi.fn(async () => undefined),
        release: vi.fn()
      };
      const service = createTestMysqlEnvironmentSecretService(
        {
          raw: { execute, getConnection: async () => connection },
          audit
        } as unknown as MysqlServerDatabase,
        async () => true,
        async () => true,
        async () => [],
        async () => true,
        async () => true
      );
      const created = await service.create(
        { userId: 1, isAdmin: true },
        {
          scope,
          nodeId: 'node-1',
          ...(scope === 'WORKSPACE' ? { workspaceId: 'workspace-1' } : {}),
          name: 'TEAM_KEY',
          value: 'private-original'
        }
      );
      owner.owner_organization_id = 7;
      displayName = 'Historical resource';
      await service.replace({ userId: 1, isAdmin: true }, created.id, 'private-replaced');
      owner.owner_organization_id = 7;
      displayName = 'Historical resource';
      await service.remove({ userId: 1, isAdmin: true }, created.id);
      expect(audit).toHaveBeenCalledTimes(3);
      for (const [event] of audit.mock.calls) {
        expect(event).toMatchObject({ organizationId: 7, targetName: 'TEAM_KEY' });
        expect(JSON.parse((event as { metadata: string }).metadata)).toMatchObject({
          scope,
          ownerType: 'ORGANIZATION',
          [scope === 'NODE' ? 'nodeName' : 'workspaceName']: 'Historical resource'
        });
      }
      expect(audit.mock.invocationCallOrder[0]!).toBeGreaterThan(
        connection.commit.mock.invocationCallOrder[0]!
      );
      expect(JSON.stringify(audit.mock.calls)).not.toContain('private-original');
      expect(JSON.stringify(audit.mock.calls)).not.toContain('private-replaced');
      expect(JSON.stringify(audit.mock.calls)).not.toContain('Later resource');
      expect(connection.rollback).not.toHaveBeenCalled();
    }
  );
  it.each(['MODEL', 'CONNECTOR', 'TEMPLATE'] as const)(
    'retains the %s business name in grant and revoke snapshots',
    async (type) => {
      const fixture = resourceFixture();
      fixture.node = { owner_type: 'ORGANIZATION', owner_organization_id: 4, owner_user_id: null };
      fixture.model.name = 'Team model';
      fixture.connector.name = 'Team connector';
      const grants = new ResourceGrantService(
        fixture.database,
        fixture.authorization,
        unrestrictedCredentialScope
      );
      const resourceId =
        type === 'MODEL' ? 'model-1' : type === 'CONNECTOR' ? 'connector-1' : 'template-1';
      const name =
        type === 'MODEL' ? 'Team model' : type === 'CONNECTOR' ? 'Team connector' : 'Team template';
      await grants.createGrant(
        1,
        type,
        resourceId,
        null,
        type === 'TEMPLATE'
          ? { targetType: 'ORGANIZATION', targetOrganizationId: 4 }
          : { targetType: 'USER', targetUserId: 8 }
      );
      expect(fixture.audit).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: 'resource.grant.created',
          targetName: name,
          organizationId: 4
        })
      );
      fixture.grant = {
        resource_type: type,
        model_id: type === 'MODEL' ? resourceId : null,
        connector_id: type === 'CONNECTOR' ? resourceId : null,
        template_id: type === 'TEMPLATE' ? resourceId : null,
        node_id: null,
        workspace_id: null,
        target_type: type === 'TEMPLATE' ? 'ORGANIZATION' : 'USER',
        target_user_id: type === 'TEMPLATE' ? null : 8,
        target_organization_id: type === 'TEMPLATE' ? 4 : null
      };
      await expect(grants.removeGrant(1, 'grant-1')).resolves.toEqual({
        resourceType: type,
        resourceId
      });
      expect(fixture.audit).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: 'resource.grant.revoked',
          targetName: name,
          organizationId: 4
        })
      );
      if (type === 'TEMPLATE') {
        const events = fixture.audit.mock.calls.map(
          ([event]) =>
            event as {
              eventType: string;
              metadata: string;
            }
        );
        for (const eventType of ['resource.grant.created', 'resource.grant.revoked']) {
          const event = events.find((candidate) => candidate.eventType === eventType);
          expect(event).toBeDefined();
          expect(JSON.parse(event!.metadata)).toMatchObject({
            nodeId: 'source-node',
            workspaceId: 'source-workspace',
            nodeName: 'Source Node'
          });
        }
      }
    }
  );
  it('allows ADMIN to operate their personal Nodes and every organization Node only', async () => {
    const fixture = resourceFixture();
    const service = new ResourceAccessService(fixture.database, fixture.authorization);

    fixture.node = { owner_type: 'PERSONAL', owner_user_id: 1, owner_organization_id: null };
    await expect(service.canUseNode(1, 'personal-admin')).resolves.toBe(true);
    await expect(service.canUseNode(8, 'personal-other')).resolves.toBe(false);
    expect(fixture.authorization.authorize).not.toHaveBeenCalled();

    fixture.node = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 99
    };
    await expect(service.canUseNode(1, 'organization-any')).resolves.toBe(true);
    expect(fixture.authorization.authorize).toHaveBeenCalledWith(1, 'RESOURCE_USE', {
      ownerType: 'ORGANIZATION',
      organizationId: 99,
      granted: false
    });
  });
  it('supports personal hosting only through explicit product admission for the owner', async () => {
    const fixture = resourceFixture();
    fixture.node = { owner_type: 'PERSONAL', owner_user_id: 1, owner_organization_id: null };
    let personal = true;
    const service = new ResourceAccessService(
      fixture.database,
      fixture.authorization,
      Date.now,
      undefined,
      async (userId) => personal && userId === 1
    );
    await expect(service.assertCanHostConversationTemplate('node-1')).resolves.toBeUndefined();
    await expect(service.canUseTemplate(1, 'template-1')).resolves.toBe(true);
    await expect(service.canUseTemplate(8, 'template-1')).resolves.toBe(false);
    personal = false;
    await expect(service.assertCanHostConversationTemplate('node-1')).rejects.toThrow(
      'CONVERSATION_TEMPLATE_HOST_NODE_INVALID'
    );
    await expect(service.canUseTemplate(1, 'template-1')).resolves.toBe(false);
  });
  it('limits template access grants to organizations inside the hosting Node subtree', async () => {
    const fixture = resourceFixture();
    const service = new ResourceAccessService(fixture.database, fixture.authorization, () => 2_000);
    const grants = new ResourceGrantService(
      fixture.database,
      fixture.authorization,
      unrestrictedCredentialScope,
      () => 2_000
    );
    fixture.node = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 2
    };
    fixture.authorization.actorContext = vi.fn(async () => ({
      role: 'MEMBER' as const,
      organizationId: 4
    }));
    fixture.templateGranted = true;
    await expect(service.canUseTemplate(8, 'template-1')).resolves.toBe(true);
    const templateGrantQuery = fixture.raw.execute.mock.calls.find(([sql]) =>
      String(sql).includes("resource_type='TEMPLATE'")
    )?.[0];
    expect(String(templateGrantQuery)).toContain("target_type='ORGANIZATION'");
    expect(String(templateGrantQuery)).not.toContain("target_type='USER'");
    expect(String(templateGrantQuery)).not.toContain("target_type='ENTERPRISE'");
    fixture.templateGranted = false;
    await expect(service.canUseTemplate(8, 'template-1')).resolves.toBe(false);

    fixture.authorization.actorContext = vi.fn(async () => ({
      role: 'ADMIN' as const,
      organizationId: 1
    }));
    await expect(
      grants.createGrant(1, 'TEMPLATE', 'template-1', null, {
        targetType: 'ORGANIZATION',
        targetOrganizationId: 4
      })
    ).resolves.toBeTypeOf('string');
    expect(fixture.connection.execute).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO resource_grants'),
      expect.arrayContaining(['TEMPLATE', null, null, null, 'template-1', 'ORGANIZATION', null, 4])
    );
    await expect(
      grants.createGrant(1, 'TEMPLATE', 'template-1', null, {
        targetType: 'USER',
        targetUserId: 8
      })
    ).rejects.toThrow('CONVERSATION_TEMPLATE_GRANT_SCOPE_INVALID');
    await expect(
      grants.createGrant(1, 'TEMPLATE', 'template-1', null, { targetType: 'ENTERPRISE' } as never)
    ).rejects.toThrow('CONVERSATION_TEMPLATE_GRANT_SCOPE_INVALID');

    fixture.placementAllowed = false;
    await expect(
      grants.createGrant(1, 'TEMPLATE', 'template-1', null, {
        targetType: 'ORGANIZATION',
        targetOrganizationId: 1
      })
    ).rejects.toThrow('CONVERSATION_TEMPLATE_GRANT_SCOPE_INVALID');

    fixture.placementAllowed = true;
    fixture.node = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 1
    };
    await expect(
      grants.createGrant(1, 'TEMPLATE', 'template-1', null, {
        targetType: 'ORGANIZATION',
        targetOrganizationId: 1
      })
    ).resolves.toBeTypeOf('string');

    fixture.authorization.actorContext = vi.fn(async () => ({
      role: 'ORG_ADMIN' as const,
      organizationId: 2
    }));
    await expect(grants.listGrants(2, 'TEMPLATE', 'template-1', null)).rejects.toThrow(
      'TEMPLATE_RESOURCE_ADMIN_REQUIRED'
    );
  });
  it('rejects template hosting and use on personal Nodes', async () => {
    const fixture = resourceFixture();
    fixture.node = { owner_type: 'PERSONAL', owner_user_id: 1, owner_organization_id: null };
    fixture.templateGranted = true;
    const service = new ResourceAccessService(fixture.database, fixture.authorization);
    const grants = new ResourceGrantService(
      fixture.database,
      fixture.authorization,
      unrestrictedCredentialScope
    );

    await expect(service.assertCanHostConversationTemplate('node-1')).rejects.toThrow(
      'CONVERSATION_TEMPLATE_HOST_NODE_INVALID'
    );
    await expect(service.canUseTemplate(8, 'template-1')).resolves.toBe(false);
    await expect(
      grants.createGrant(1, 'TEMPLATE', 'template-1', null, {
        targetType: 'ORGANIZATION',
        targetOrganizationId: 1
      })
    ).rejects.toThrow('CONVERSATION_TEMPLATE_HOST_NODE_INVALID');
  });
  it('returns protocol-complete grant DTOs for templates and scoped workspaces', async () => {
    const fixture = resourceFixture();
    const grants = new ResourceGrantService(
      fixture.database,
      fixture.authorization,
      unrestrictedCredentialScope
    );
    fixture.listedGrants = [
      {
        id: 'grant-template',
        target_type: 'ORGANIZATION',
        target_user_id: null,
        target_organization_id: 4,
        grant_scope_organization_id: 1,
        created_by_user_id: 1,
        created_at: 2_000
      }
    ];

    expect(
      (await grants.listGrants(1, 'TEMPLATE', 'template-1', null)).map((grant) =>
        resourceGrantSchema.parse(grant)
      )
    ).toEqual([
      {
        id: 'grant-template',
        resourceType: 'TEMPLATE',
        templateId: 'template-1',
        targetType: 'ORGANIZATION',
        targetOrganizationId: 4,
        grantScopeOrganizationId: 1,
        createdByUserId: 1,
        createdAt: 2_000
      }
    ]);

    fixture.workspace = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 2
    };
    fixture.listedGrants = [
      {
        id: 'grant-workspace',
        target_type: 'USER',
        target_user_id: 8,
        target_organization_id: null,
        grant_scope_organization_id: 2,
        created_by_user_id: 3,
        created_at: 2_100
      }
    ];

    expect(
      (await grants.listGrants(1, 'WORKSPACE', 'node-1', 'workspace-1')).map((grant) =>
        resourceGrantSchema.parse(grant)
      )
    ).toEqual([
      {
        id: 'grant-workspace',
        resourceType: 'WORKSPACE',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        targetType: 'USER',
        targetUserId: 8,
        grantScopeOrganizationId: 2,
        createdByUserId: 3,
        createdAt: 2_100
      }
    ]);
  });
  it('separates model management from organization and root use grants', async () => {
    const fixture = resourceFixture();
    const service = new ResourceAccessService(fixture.database, fixture.authorization, () => 2_000);
    const grants = new ResourceGrantService(
      fixture.database,
      fixture.authorization,
      unrestrictedCredentialScope,
      () => 2_000
    );
    fixture.authorization.actorContext = vi.fn(async () => ({
      role: 'MEMBER' as const,
      organizationId: 4
    }));
    fixture.modelGranted = true;
    await expect(service.canUseModel(8, 'model-1')).resolves.toBe(true);
    fixture.modelGranted = false;
    await expect(service.canUseModel(8, 'model-1')).resolves.toBe(false);

    fixture.authorization.actorContext = vi.fn(async () => ({
      role: 'ADMIN' as const,
      organizationId: 1
    }));
    await expect(service.canUseModel(1, 'model-1')).resolves.toBe(false);
    fixture.modelGranted = true;
    await expect(service.canUseModel(1, 'model-1')).resolves.toBe(true);
    await expect(
      grants.createGrant(1, 'MODEL', 'model-1', null, {
        targetType: 'ORGANIZATION',
        targetOrganizationId: 1
      })
    ).resolves.toBeTypeOf('string');
    expect(fixture.connection.execute).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO resource_grants'),
      expect.arrayContaining(['MODEL', null, null, 'model-1', 'ORGANIZATION'])
    );

    fixture.authorization.actorContext = vi.fn(async () => ({
      role: 'ORG_ADMIN' as const,
      organizationId: 2
    }));
    fixture.modelManageAllowed = false;
    await expect(
      grants.createGrant(2, 'MODEL', 'model-1', null, {
        targetType: 'ORGANIZATION',
        targetOrganizationId: 4
      })
    ).rejects.toThrow('RBAC_DENIED');
  });
  it('applies the same ownership and grant rules to connectors', async () => {
    const fixture = resourceFixture();
    const service = new ResourceAccessService(fixture.database, fixture.authorization);
    const grants = new ResourceGrantService(
      fixture.database,
      fixture.authorization,
      unrestrictedCredentialScope
    );
    fixture.authorization.actorContext = vi.fn(async () => ({
      role: 'MEMBER' as const,
      organizationId: 4
    }));

    const owner = { ownerType: 'ORGANIZATION', ownerOrganizationId: 4 } as const;
    await expect(service.canUseConnector(8, 'connector-1', owner)).resolves.toBe(false);
    fixture.connectorGranted = true;
    await expect(service.canUseConnector(8, 'connector-1', owner)).resolves.toBe(true);

    fixture.authorization.actorContext = vi.fn(async () => ({
      role: 'ADMIN' as const,
      organizationId: 1
    }));
    await expect(
      grants.createGrant(1, 'CONNECTOR', 'connector-1', null, {
        targetType: 'ORGANIZATION',
        targetOrganizationId: 4
      })
    ).resolves.toBeTypeOf('string');
    expect(fixture.connection.execute).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO resource_grants'),
      expect.arrayContaining(['CONNECTOR', null, null, null, 'connector-1'])
    );

    fixture.listedGrants = [
      {
        id: 'grant-connector',
        target_type: 'ORGANIZATION',
        target_user_id: null,
        target_organization_id: 4,
        grant_scope_organization_id: 1,
        created_by_user_id: 1,
        created_at: 2_000
      }
    ];
    await expect(grants.listGrants(1, 'CONNECTOR', 'connector-1', null)).resolves.toEqual([
      expect.objectContaining({
        resourceType: 'CONNECTOR',
        connectorId: 'connector-1',
        targetOrganizationId: 4
      })
    ]);

    fixture.connector = {
      owner_type: 'PERSONAL',
      owner_user_id: 8,
      owner_organization_id: null
    };
    await expect(
      grants.createGrant(1, 'CONNECTOR', 'connector-1', null, {
        targetType: 'ORGANIZATION',
        targetOrganizationId: 1
      })
    ).rejects.toThrow('PERSONAL_RESOURCE_NOT_SHAREABLE');
  });
  it('does not apply a replacement organization connector grant to the old owner', async () => {
    const fixture = resourceFixture();
    fixture.connectorGranted = true;
    const service = new ResourceAccessService(fixture.database, fixture.authorization);

    await expect(
      service.canUseConnector(8, 'connector-1', {
        ownerType: 'ORGANIZATION',
        ownerOrganizationId: 3
      })
    ).resolves.toBe(false);
    await expect(
      service.canUseConnector(8, 'connector-1', {
        ownerType: 'ORGANIZATION',
        ownerOrganizationId: 4
      })
    ).resolves.toBe(true);
  });
  it('keeps personal text and connectors private even from system administrators', async () => {
    const fixture = resourceFixture();
    const service = new ResourceAccessService(fixture.database, fixture.authorization);
    fixture.model = {
      owner_type: 'PERSONAL',
      owner_user_id: 8,
      owner_organization_id: null
    };
    fixture.connector = { ...fixture.model };

    await expect(service.canManageModel(1, 'model-1')).resolves.toBe(false);
    await expect(service.canManageConnector(1, 'connector-1')).resolves.toBe(false);
    await expect(service.canManageModel(8, 'model-1')).resolves.toBe(true);
    await expect(service.canManageConnector(8, 'connector-1')).resolves.toBe(true);
    await expect(
      service.canManageConnector(8, 'connector-1', {
        ownerType: 'PERSONAL',
        ownerUserId: 9
      })
    ).resolves.toBe(false);
    await expect(service.canUseModel(1, 'model-1')).resolves.toBe(false);
    await expect(
      service.canUseConnector(1, 'connector-1', { ownerType: 'PERSONAL', ownerUserId: 8 })
    ).resolves.toBe(false);
    await expect(
      service.canUseConnector(8, 'connector-1', { ownerType: 'PERSONAL', ownerUserId: 9 })
    ).resolves.toBe(false);
    await expect(
      service.canUseConnector(8, 'connector-1', { ownerType: 'PERSONAL', ownerUserId: 8 })
    ).resolves.toBe(true);
    expect(fixture.authorization.authorize).not.toHaveBeenCalledWith(
      1,
      'RESOURCE_MANAGE',
      expect.anything()
    );
  });
  it('rejects a model grant targeting an organization that does not exist', async () => {
    const fixture = resourceFixture();
    fixture.organizationExists = false;
    const grants = new ResourceGrantService(
      fixture.database,
      fixture.authorization,
      unrestrictedCredentialScope
    );

    await expect(
      grants.createGrant(1, 'MODEL', 'model-1', null, {
        targetType: 'ORGANIZATION',
        targetOrganizationId: 404
      })
    ).rejects.toThrow('ORGANIZATION_NOT_FOUND');
    expect(fixture.database.raw.execute).not.toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO resource_grants'),
      expect.any(Array)
    );
  });
  it('rejects model grants outside the bound credential scope', async () => {
    const fixture = resourceFixture();
    const credentialScopes = {
      ...unrestrictedCredentialScope,
      assertModelGrantWithinScope: vi.fn(async () => {
        throw new Error('CODEX_CREDENTIAL_SCOPE_FORBIDDEN');
      }),
      canUserUseModelCredential: vi.fn(async () => true)
    };
    const grants = new ResourceGrantService(
      fixture.database,
      fixture.authorization,
      credentialScopes,
      () => 2_000
    );

    await expect(
      grants.createGrant(1, 'MODEL', 'model-1', null, {
        targetType: 'ORGANIZATION',
        targetOrganizationId: 1
      })
    ).rejects.toThrow('CODEX_CREDENTIAL_SCOPE_FORBIDDEN');
    expect(credentialScopes.assertModelGrantWithinScope).toHaveBeenCalledWith(
      'model-1',
      {
        targetType: 'ORGANIZATION',
        targetOrganizationId: 1
      },
      fixture.connection
    );
    expect(fixture.database.raw.execute).not.toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO resource_grants'),
      expect.any(Array)
    );
  });
  it('filters model use when a grant exists but the user has left the credential scope', async () => {
    const fixture = resourceFixture();
    fixture.modelGranted = true;
    const credentialScopes = {
      assertModelGrantWithinScope: vi.fn(async () => undefined),
      canUserUseModelCredential: vi.fn(async () => false)
    };
    const service = new ResourceAccessService(
      fixture.database,
      fixture.authorization,
      () => 2_000,
      credentialScopes
    );

    await expect(service.canUseModel(8, 'model-1')).resolves.toBe(false);
    expect(credentialScopes.canUserUseModelCredential).toHaveBeenCalledWith(
      8,
      'model-1',
      undefined
    );
  });
  it('rejects model use for a disabled user even when a direct grant still exists', async () => {
    const fixture = resourceFixture();
    fixture.modelGranted = true;
    fixture.authorization.actorContext = vi.fn(async () => undefined);
    const credentialScopes = {
      assertModelGrantWithinScope: vi.fn(async () => undefined),
      canUserUseModelCredential: vi.fn(async () => true)
    };
    const service = new ResourceAccessService(
      fixture.database,
      fixture.authorization,
      () => 2_000,
      credentialScopes
    );

    await expect(service.canUseModel(8, 'model-1')).resolves.toBe(false);
    expect(credentialScopes.canUserUseModelCredential).not.toHaveBeenCalled();
  });
  it('rejects model grant management when the model no longer exists', async () => {
    const fixture = resourceFixture();
    fixture.modelExists = false;
    fixture.authorization.actorContext = vi.fn(async () => ({
      role: 'ORG_ADMIN' as const,
      organizationId: 2
    }));
    const grants = new ResourceGrantService(
      fixture.database,
      fixture.authorization,
      unrestrictedCredentialScope
    );

    await expect(
      grants.createGrant(2, 'MODEL', 'missing-model', null, {
        targetType: 'ORGANIZATION',
        targetOrganizationId: 1
      })
    ).rejects.toThrow('RESOURCE_NOT_FOUND');
    await expect(grants.listGrants(2, 'MODEL', 'missing-model', null)).rejects.toThrow(
      'RESOURCE_NOT_FOUND'
    );
    expect(fixture.database.raw.execute).not.toHaveBeenCalledWith(
      'SELECT id FROM mar_agent_models WHERE id=?',
      ['missing-model']
    );
  });
  it('rejects model grant removal when the model no longer exists', async () => {
    const fixture = resourceFixture();
    fixture.modelExists = false;
    fixture.grant = {
      resource_type: 'MODEL',
      node_id: null,
      workspace_id: null,
      model_id: 'missing-model',
      connector_id: null,
      grant_authority: 'ENTERPRISE'
    };
    fixture.authorization.actorContext = vi.fn(async () => ({
      role: 'ORG_ADMIN' as const,
      organizationId: 2
    }));
    const grants = new ResourceGrantService(
      fixture.database,
      fixture.authorization,
      unrestrictedCredentialScope
    );

    await expect(grants.removeGrant(2, 'grant-model')).rejects.toThrow('RESOURCE_NOT_FOUND');
    expect(fixture.database.raw.execute).toHaveBeenCalledWith(
      expect.stringContaining('FROM mar_agent_models WHERE id=?'),
      ['missing-model']
    );
  });
  it('enforces personal co-ownership, organization descendant placement and tombstones', async () => {
    const fixture = resourceFixture();
    const service = new ResourceAccessService(fixture.database, fixture.authorization, () => 2_000);
    fixture.node = { owner_type: 'PERSONAL', owner_user_id: 1, owner_organization_id: null };
    await expect(
      mutationFor(fixture, service).registerWorkspace(1, 'node-1', 'workspace-1', {
        ownerType: 'PERSONAL',
        ownerUserId: 1
      })
    ).resolves.toBeUndefined();
    await expect(
      mutationFor(fixture, service).registerWorkspace(2, 'node-1', 'workspace-2', {
        ownerType: 'PERSONAL',
        ownerUserId: 2
      })
    ).rejects.toThrow('WORKSPACE_NODE_OWNERSHIP_INCOMPATIBLE');

    fixture.node = { owner_type: 'ORGANIZATION', owner_user_id: null, owner_organization_id: 2 };
    fixture.placementAllowed = true;
    await expect(
      mutationFor(fixture, service).registerWorkspace(1, 'node-1', 'workspace-3', {
        ownerType: 'ORGANIZATION',
        ownerOrganizationId: 4
      })
    ).resolves.toBeUndefined();
    fixture.placementAllowed = false;
    await expect(
      mutationFor(fixture, service).registerWorkspace(1, 'node-1', 'workspace-4', {
        ownerType: 'ORGANIZATION',
        ownerOrganizationId: 5
      })
    ).rejects.toThrow('WORKSPACE_NODE_OWNERSHIP_INCOMPATIBLE');

    fixture.placementAllowed = true;
    fixture.tombstoned = true;
    await expect(
      mutationFor(fixture, service).registerWorkspace(1, 'node-1', 'workspace-deleted', {
        ownerType: 'ORGANIZATION',
        ownerOrganizationId: 4
      })
    ).rejects.toThrow('WORKSPACE_ID_REUSED');
  });
  it('lets a directly granted user register organization Workspaces and manage only that Node secrets', async () => {
    const fixture = resourceFixture();
    fixture.node = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 2
    };
    fixture.directNodeGranted = true;
    fixture.authorization.authorize = vi.fn(async (_userId, permission, context) => ({
      allowed: permission === 'RESOURCE_USE' && context?.granted === true
    }));
    const service = new ResourceAccessService(fixture.database, fixture.authorization);

    const ownership = await service.resolveWorkspaceOwnership(8, 'node-1', {
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: 999
    });
    expect(ownership).toEqual({ ownerType: 'ORGANIZATION', ownerOrganizationId: 2 });
    await expect(service.canUseNode(8, 'node-1')).resolves.toBe(true);
    await expect(service.canRegisterWorkspace(8, 'node-1')).resolves.toBe(true);
    await expect(service.canManageNode(8, 'node-1')).resolves.toBe(false);
    await expect(service.canManageNodeSecrets(8, 'node-1')).resolves.toBe(true);
    await expect(
      mutationFor(fixture, service).registerWorkspace(
        8,
        'node-1',
        'workspace-direct-grant',
        ownership
      )
    ).resolves.toBeUndefined();
    expect(fixture.connection.execute).toHaveBeenCalledWith(
      expect.stringContaining('LIMIT 1 FOR SHARE'),
      [8, 'NODE:node-1:', 8]
    );

    fixture.directNodeGranted = false;
    await expect(service.resolveWorkspaceOwnership(8, 'node-1', undefined)).rejects.toThrow(
      'WORKSPACE_NODE_OWNERSHIP_INCOMPATIBLE'
    );
    await expect(service.canRegisterWorkspace(8, 'node-1')).resolves.toBe(false);
    await expect(service.canManageNodeSecrets(8, 'node-1')).resolves.toBe(false);
  });
  it('rechecks the direct Node grant before registering a Workspace', async () => {
    const fixture = resourceFixture();
    fixture.node = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 2
    };
    fixture.directNodeGranted = true;
    fixture.authorization.authorize = vi.fn(async (_userId, permission, context) => ({
      allowed: permission === 'RESOURCE_USE' && context?.granted === true
    }));
    const service = new ResourceAccessService(fixture.database, fixture.authorization);
    const ownership = await service.resolveWorkspaceOwnership(8, 'node-1');

    fixture.directNodeGranted = false;
    await expect(
      mutationFor(fixture, service).registerWorkspace(
        8,
        'node-1',
        'workspace-after-revoke',
        ownership
      )
    ).rejects.toThrow('RBAC_DENIED');
    expect(fixture.connection.execute).not.toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO workspaces'),
      expect.any(Array)
    );
  });
  it('rejects registration when Node management is revoked after preflight and before the transaction', async () => {
    const fixture = resourceFixture();
    fixture.node = { owner_type: 'ORGANIZATION', owner_user_id: null, owner_organization_id: 2 };
    const service = new ResourceAccessService(fixture.database, fixture.authorization);
    vi.mocked(fixture.authorization.authorize).mockImplementation(async () => ({
      allowed: fixture.modelManageAllowed
    }));
    fixture.connection.beginTransaction.mockImplementation(async () => {
      fixture.modelManageAllowed = false;
    });
    await expect(
      mutationFor(fixture, service).registerWorkspace(8, 'node-1', 'late-workspace', {
        ownerType: 'ORGANIZATION',
        ownerOrganizationId: 2
      })
    ).rejects.toThrow('WORKSPACE_NODE_OWNERSHIP_INCOMPATIBLE');
    expect(fixture.connection.execute).not.toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO workspaces'),
      expect.anything()
    );
    expect(fixture.connection.rollback).toHaveBeenCalledOnce();
  });
  it('does not treat a non-user Node grant as a secret-management grant', async () => {
    const fixture = resourceFixture();
    fixture.node = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 2
    };
    fixture.nodeGranted = true;
    fixture.authorization.authorize = vi.fn(async (_userId, permission, context) => ({
      allowed: permission === 'RESOURCE_USE' && context?.granted === true
    }));
    const service = new ResourceAccessService(fixture.database, fixture.authorization);

    await expect(service.canUseNode(8, 'node-1')).resolves.toBe(true);
    await expect(service.canRegisterWorkspace(8, 'node-1')).resolves.toBe(false);
    await expect(service.canManageNodeSecrets(8, 'node-1')).resolves.toBe(false);
  });
  it('uses Node access rather than Node ownership when resolving Node secrets', async () => {
    let directlyGranted = true;
    const service = createTestMysqlEnvironmentSecretService(
      {
        listNodes: vi.fn(async () => [
          { id: 'node-1', metadata: JSON.stringify({ nodeAppVersion: '0.1.4' }) }
        ]),
        raw: {
          execute: vi.fn(async () => [[{ name: 'NODE_SECRET', secret_value: 'granted-value' }], []])
        }
      } as unknown as MysqlServerDatabase,
      async () => false,
      async () => directlyGranted
    );

    await expect(service.resolve(8, 'node-1')).resolves.toEqual({ NODE_SECRET: 'granted-value' });
    directlyGranted = false;
    await expect(service.resolve(8, 'node-1')).rejects.toThrow('NODE_FORBIDDEN');
  });
  it('submits a combined Node edit once and revalidates live access only after success', async () => {
    const app = Fastify();
    const csrf = 'csrf-token';
    const database = {
      findCurrentUserSession: () => ({ userId: 1, csrfTokenHash: hashOpaque(csrf) })
    } as unknown as MysqlServerDatabase;
    const changeNodeOwnership = vi.fn(async () => ({
      id: 'node-1',
      displayName: 'Renamed',
      metadata: '{}',
      disabled: false,
      ownerUserId: 1,
      registeredAddress: 'localhost',
      lastHeartbeatAt: null
    }));
    const revalidateDataAuthorizations = vi.fn(async () => {});
    const nodeControl = {
      revalidateDataAuthorizations,
      isNodeConnected: () => true,
      listNodes: async () => [{ id: 'node-1', displayName: 'Later edit', metadata: '{}' }]
    } as unknown as NodeControl;
    registerNodeRoutes({
      app,
      database,
      nodeControl,
      nodeUpgrades: {} as NodeUpgradeService,
      publicOrigin: undefined,
      capabilities: {} as ServerWorkbenchCapabilities,
      secrets: {} as EnvironmentSecretService,
      resources: { assertCanManageNode: async () => {} } as unknown as ResourceAccessService,
      mutations: { changeNodeOwnership }
    });
    const ownership = { ownerType: 'ORGANIZATION', ownerOrganizationId: 3 };
    const patch = (displayName: string) =>
      app.inject({
        method: 'PATCH',
        url: '/api/nodes/node-1',
        headers: { cookie: 'mar_user_session=session-id', 'x-csrf-token': csrf },
        payload: { displayName, ownership }
      });
    try {
      expect((await patch('x'.repeat(129))).statusCode).toBe(400);
      expect(changeNodeOwnership).not.toHaveBeenCalled();
      changeNodeOwnership.mockRejectedValueOnce(new Error('NODE_NOT_FOUND'));
      expect((await patch('Missing')).statusCode).toBe(404);
      expect(revalidateDataAuthorizations).not.toHaveBeenCalled();
      const result = await patch('Renamed');
      expect(result.statusCode).toBe(200);
      expect(result.json().node).toMatchObject({ displayName: 'Renamed', connected: true });
      expect(changeNodeOwnership).toHaveBeenLastCalledWith(1, 'node-1', ownership, 'Renamed');
      expect(revalidateDataAuthorizations).toHaveBeenCalledExactlyOnceWith({ nodeId: 'node-1' });
    } finally {
      await app.close();
    }
  });
  it('projects only the separate Workspace and secret capabilities for directly granted Nodes', async () => {
    const app = Fastify();
    const database = {
      findCurrentUserSession: vi.fn(() => ({
        userId: 8,
        username: 'member',
        isAdmin: false,
        sessionHash: 'session-hash',
        mustChangePassword: false,
        csrfTokenHash: 'csrf-token-hash'
      }))
    } as unknown as MysqlServerDatabase;
    const nodeControl = {
      isNodeConnected: (id: string) => id === 'node-1'
    } as unknown as NodeControl;
    const resources = {
      listVisibleNodes: vi.fn(async () => [
        {
          node: {
            id: 'node-1',
            metadata: JSON.stringify({ nodeAppVersion: '0.9.63' }),
            disabled: false,
            lastHeartbeatAt: null
          },
          ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 2 },
          manageable: false,
          usable: false,
          workspaceCreatable: true,
          secretManageable: true
        }
      ])
    } as unknown as ResourceAccessService;
    registerNodeRoutes({
      app,
      database,
      nodeControl,
      nodeUpgrades: {
        availability: vi.fn(async () => ({ state: 'CURRENT', targetVersion: '0.9.63' }))
      } as unknown as NodeUpgradeService,
      publicOrigin: undefined,
      capabilities: {} as ServerWorkbenchCapabilities,
      secrets: {} as EnvironmentSecretService,
      resources,
      mutations: {
        changeNodeOwnership: vi.fn(async () => {
          throw new Error('UNEXPECTED_MUTATION');
        })
      }
    });

    const response = await app.inject({
      method: 'GET',
      url: '/api/nodes',
      headers: { cookie: 'mar_user_session=session-id' }
    });

    expect(resources.listVisibleNodes).toHaveBeenCalledExactlyOnceWith(8);
    expect(response.statusCode).toBe(200);
    expect(response.json().nodes).toEqual([
      expect.objectContaining({
        id: 'node-1',
        connected: true,
        ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 2 },
        manageable: false,
        usable: false,
        workspaceCreatable: true,
        secretManageable: true
      })
    ]);
    await app.close();
  });
});
