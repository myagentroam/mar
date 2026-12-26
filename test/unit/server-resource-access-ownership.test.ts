import {
  unrestrictedCredentialScope,
  mutationFor,
  resourceFixture
} from './support/server-resource-access-fixture.js';
import { hashOpaque } from '../../ee/server/src/database.js';
import Fastify from '../../ee/server/node_modules/fastify/fastify.js';
import type { PoolConnection } from 'mysql2/promise';
import { describe, expect, it, vi } from 'vitest';
import { ResourceAccessService } from '../../ee/server/src/rbac/resource-access-service.js';
import { ResourceManagementDirectory } from '../../ee/server/src/rbac/resource-management-directory.js';
import { ResourceGrantService } from '../../ee/server/src/rbac/resource-grant-service.js';
import { registerWorkspaceRoutes } from '../../ee/server/src/route/workspace-routes.js';

describe('Server Node/Workspace ownership and grants', () => {
  it('updates a Workspace group with node registration permission rather than Workspace management', async () => {
    const fixture = resourceFixture();
    fixture.workspace = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 2
    };
    const service = new ResourceAccessService(fixture.database, fixture.authorization);
    const canRegisterWorkspace = vi.spyOn(service, 'canRegisterWorkspace').mockResolvedValue(true);
    const canManageWorkspace = vi.spyOn(service, 'canManageWorkspace').mockResolvedValue(false);

    await expect(
      mutationFor(fixture, service).updateWorkspaceGroupName(
        8,
        'node-1',
        'workspace-1',
        ' Engineering '
      )
    ).resolves.toBeUndefined();

    expect(canRegisterWorkspace).toHaveBeenCalledWith(8, 'node-1', fixture.connection);
    expect(canManageWorkspace).not.toHaveBeenCalled();
    expect(fixture.connection.execute).toHaveBeenCalledWith(
      'UPDATE workspaces SET group_name=? WHERE workspace_id=? AND node_id=?',
      ['Engineering', 'workspace-1', 'node-1']
    );
  });
  it('rejects a Workspace group update when node registration is not allowed', async () => {
    const fixture = resourceFixture();
    const service = new ResourceAccessService(fixture.database, fixture.authorization);
    vi.spyOn(service, 'canRegisterWorkspace').mockResolvedValue(false);

    await expect(
      mutationFor(fixture, service).updateWorkspaceGroupName(
        8,
        'node-1',
        'workspace-1',
        'Engineering'
      )
    ).rejects.toThrow('WORKSPACE_FORBIDDEN');
    expect(fixture.connection.execute).not.toHaveBeenCalledWith(
      'UPDATE workspaces SET group_name=? WHERE workspace_id=? AND node_id=?',
      expect.anything()
    );
  });
  it('authorizes Workspace removal and relay only through ownership management', async () => {
    const fixture = resourceFixture();
    fixture.workspace = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 2
    };
    const service = new ResourceAccessService(fixture.database, fixture.authorization);
    const canRegisterWorkspace = vi.spyOn(service, 'canRegisterWorkspace').mockResolvedValue(false);
    await expect(
      service.assertCanUnregisterWorkspace(8, 'node-1', 'workspace-1')
    ).resolves.toBeUndefined();
    await expect(
      service.canRelay(8, 'node-1', 'workspace.remove', {}, 'workspace-1')
    ).resolves.toBe(true);
    expect(canRegisterWorkspace).not.toHaveBeenCalled();
    expect(fixture.authorization.authorize).toHaveBeenCalledWith(
      8,
      'RESOURCE_MANAGE',
      {
        ownerType: 'ORGANIZATION',
        organizationId: 2
      },
      undefined
    );
  });
  it('does not turn a direct Node grant into Workspace deletion authority', async () => {
    const fixture = resourceFixture();
    fixture.node = fixture.workspace = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 2
    };
    fixture.directNodeGranted = true;
    fixture.modelManageAllowed = false;
    const service = new ResourceAccessService(fixture.database, fixture.authorization);
    await expect(service.canRegisterWorkspace(8, 'node-1')).resolves.toBe(true);
    await expect(service.assertCanUnregisterWorkspace(8, 'node-1', 'workspace-1')).rejects.toThrow(
      'WORKSPACE_FORBIDDEN'
    );
    await expect(
      service.canRelay(8, 'node-1', 'workspace.remove', {}, 'workspace-1')
    ).resolves.toBe(false);
    await expect(
      mutationFor(fixture, service).unregisterWorkspace(8, 'node-1', 'workspace-1')
    ).rejects.toThrow('WORKSPACE_FORBIDDEN');
    expect(fixture.connection.beginTransaction).not.toHaveBeenCalled();
  });
  it('limits a cross-owner removal receipt to the ID and revalidates access after commit', async () => {
    const fixture = resourceFixture();
    fixture.node = fixture.workspace = {
      owner_type: 'PERSONAL',
      owner_user_id: 7,
      owner_organization_id: null
    };
    fixture.modelManageAllowed = false;
    const resources = new ResourceAccessService(fixture.database, fixture.authorization);
    const mutations = mutationFor(fixture, resources);
    const app = Fastify();
    const revalidateDataAuthorizations = vi.fn(async () => undefined);
    registerWorkspaceRoutes({
      app,
      publicOrigin: undefined,
      database: {
        findCurrentUserSession: () => ({
          userId: 8,
          username: 'admin',
          isAdmin: true,
          mustChangePassword: false,
          sessionHash: 'session-hash',
          csrfTokenHash: hashOpaque('csrf')
        })
      },
      resources: {
        projectNodeWorkspaces: resources.projectNodeWorkspaces.bind(resources),
        resolveWorkspaceOwnership: resources.resolveWorkspaceOwnership.bind(resources),
        assertCanManageWorkspace: resources.assertCanManageWorkspace.bind(resources),
        assertCanUnregisterWorkspace: resources.assertCanUnregisterWorkspace.bind(resources),
        registerWorkspace: mutations.registerWorkspace.bind(mutations),
        unregisterWorkspace: mutations.unregisterWorkspace.bind(mutations),
        updateWorkspaceGroupName: mutations.updateWorkspaceGroupName.bind(mutations),
        updateWorkspace: mutations.updateWorkspace.bind(mutations)
      },
      nodeControl: {
        ownsWorkbenchConnection: () => false,
        revalidateDataAuthorizations,
        requestNode: async () => ({
          workspace: {
            id: 'workspace-1',
            path: '/private',
            settings: {},
            gitSummary: { branch: 'private' }
          }
        })
      }
    });
    try {
      const response = await app.inject({
        method: 'DELETE',
        url: '/api/workspaces/workspace-1?nodeId=node-1',
        headers: { cookie: 'mar_user_session=session-id', 'x-csrf-token': 'csrf' }
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toStrictEqual({ workspace: { id: 'workspace-1' } });
      expect(fixture.connection.execute).toHaveBeenCalledWith(
        'DELETE FROM workspaces WHERE workspace_id=? AND node_id=?',
        ['workspace-1', 'node-1']
      );
      expect(fixture.connection.commit).toHaveBeenCalledOnce();
      expect(revalidateDataAuthorizations).toHaveBeenCalledExactlyOnceWith({
        nodeId: 'node-1',
        workspaceId: 'workspace-1'
      });
      expect(fixture.connection.commit).toHaveBeenCalledBefore(revalidateDataAuthorizations);
    } finally {
      await app.close();
    }
  });
  it('denies cross-owner removal without system registry access', async () => {
    const fixture = resourceFixture();
    fixture.authorization.authorize = vi.fn(async () => ({ allowed: false }));
    const service = new ResourceAccessService(fixture.database, fixture.authorization);
    await expect(service.assertCanUnregisterWorkspace(8, 'node-1', 'workspace-1')).rejects.toThrow(
      'WORKSPACE_FORBIDDEN'
    );
  });
  it('admits Workspace removal without modifying templates during authorization', async () => {
    const fixture = resourceFixture();
    fixture.workspace = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 2
    };
    const service = new ResourceAccessService(fixture.database, fixture.authorization);
    await expect(
      service.assertCanUnregisterWorkspace(8, 'node-1', 'workspace-1')
    ).resolves.toBeUndefined();
    await expect(
      service.canRelay(8, 'node-1', 'workspace.remove', {}, 'workspace-1')
    ).resolves.toBe(true);
    expect(fixture.connection.execute).not.toHaveBeenCalled();
  });
  it('rolls back removal if template retirement fails after locking the Workspace', async () => {
    const fixture = resourceFixture();
    fixture.node = fixture.workspace = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 2
    };
    const service = new ResourceAccessService(fixture.database, fixture.authorization);
    fixture.failTemplateRetirement = true;
    await expect(
      mutationFor(fixture, service).unregisterWorkspace(8, 'node-1', 'workspace-1')
    ).rejects.toThrow('TEMPLATE_WRITE_FAILED');
    expect(fixture.connection.execute).toHaveBeenCalledWith(
      expect.stringContaining('WHERE workspace_id=? AND node_id=? FOR UPDATE'),
      ['workspace-1', 'node-1']
    );
    expect(fixture.connection.execute).toHaveBeenCalledWith(
      expect.stringContaining('WHERE source_workspace_id=?'),
      [2000, 2000, 'workspace-1']
    );
    expect(fixture.connection.execute).not.toHaveBeenCalledWith(
      'DELETE FROM workspaces WHERE workspace_id=? AND node_id=?',
      ['workspace-1', 'node-1']
    );
    expect(fixture.connection.rollback).toHaveBeenCalledOnce();
  });
  it('cleans Workspace secrets and grants in the deletion transaction', async () => {
    const fixture = resourceFixture();
    fixture.node = fixture.workspace = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 2
    };
    const service = new ResourceAccessService(fixture.database, fixture.authorization);
    vi.spyOn(service, 'assertCanUnregisterWorkspace').mockResolvedValueOnce(undefined);

    await expect(
      mutationFor(fixture, service).unregisterWorkspace(8, 'node-1', 'workspace-1')
    ).resolves.toBeUndefined();

    expect(fixture.connection.execute).toHaveBeenCalledWith(
      "DELETE FROM environment_secrets WHERE scope='WORKSPACE' AND node_id=? AND workspace_id=?",
      ['node-1', 'workspace-1']
    );
    expect(fixture.connection.execute).toHaveBeenCalledWith(
      "DELETE FROM resource_grants WHERE resource_type='WORKSPACE' AND node_id=? AND workspace_id=?",
      ['node-1', 'workspace-1']
    );
    expect(fixture.connection.commit).toHaveBeenCalledOnce();
  });
  it('does not delete a Workspace when management is revoked after preflight', async () => {
    const fixture = resourceFixture();
    fixture.node = fixture.workspace = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 2
    };
    const service = new ResourceAccessService(fixture.database, fixture.authorization);
    fixture.connection.beginTransaction.mockImplementation(async () => {
      fixture.modelManageAllowed = false;
    });
    await expect(
      mutationFor(fixture, service).unregisterWorkspace(8, 'node-1', 'workspace-1')
    ).rejects.toThrow('WORKSPACE_FORBIDDEN');
    expect(fixture.authorization.authorize).toHaveBeenLastCalledWith(
      8,
      'RESOURCE_MANAGE',
      {
        ownerType: 'ORGANIZATION',
        organizationId: 2
      },
      fixture.connection
    );
    expect(
      fixture.connection.execute.mock.calls.some(([sql]) => /^(DELETE|INSERT|UPDATE) /u.test(sql))
    ).toBe(false);
    expect(fixture.connection.rollback).toHaveBeenCalledOnce();
    expect(fixture.connection.commit).not.toHaveBeenCalled();
  });
  it.each([undefined, 'MEMBER', 'ORG_ADMIN'] as const)(
    'rejects template writes for a disabled or non-admin actor (%s) in the transaction',
    async (role) => {
      const fixture = resourceFixture();
      vi.spyOn(fixture.authorization, 'actorContext').mockResolvedValue(
        role === undefined ? undefined : { role, organizationId: 2 }
      );
      const service = new ResourceAccessService(fixture.database, fixture.authorization);
      await expect(
        service.assertCanManageConversationTemplate(
          8,
          'node-1',
          'workspace-1',
          fixture.connection as unknown as PoolConnection
        )
      ).rejects.toThrow('ADMIN_REQUIRED');
      expect(fixture.authorization.actorContext).toHaveBeenCalledWith(8, fixture.connection);
      expect(fixture.connection.execute).not.toHaveBeenCalled();
    }
  );
  it('locks and rechecks the current template source under the same transaction', async () => {
    const fixture = resourceFixture();
    fixture.node = fixture.workspace = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 2
    };
    const service = new ResourceAccessService(fixture.database, fixture.authorization);
    await service.assertCanManageConversationTemplate(
      8,
      'node-1',
      'workspace-1',
      fixture.connection as unknown as PoolConnection
    );
    expect(fixture.authorization.actorContext).toHaveBeenCalledWith(8, fixture.connection);
    expect(fixture.authorization.authorize).toHaveBeenCalledWith(
      8,
      'RESOURCE_USE',
      { ownerType: 'ORGANIZATION', organizationId: 2 },
      fixture.connection
    );
    expect(fixture.connection.execute).toHaveBeenCalledWith(
      expect.stringContaining('WHERE id=? FOR SHARE'),
      ['node-1']
    );
    expect(fixture.connection.execute).toHaveBeenCalledWith(
      expect.stringContaining('WHERE workspace_id=? AND node_id=? FOR UPDATE'),
      ['workspace-1', 'node-1']
    );
  });
  it('exposes ownership and resource cleanup hooks for Core composition', async () => {
    const fixture = resourceFixture();
    const service = new ResourceAccessService(fixture.database, fixture.authorization);

    await service.lockOwnership(fixture.connection as unknown as PoolConnection, {
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: 2
    });
    await service.cleanupModelResources(fixture.connection as unknown as PoolConnection, 'model-1');
    await service.cleanupConnectorResources(
      fixture.connection as unknown as PoolConnection,
      'connector-1'
    );

    expect(fixture.connection.execute).toHaveBeenCalledWith(
      'SELECT id FROM organizations WHERE id=? FOR SHARE',
      [2]
    );
    expect(
      fixture.connection.execute.mock.calls.findIndex(
        ([sql, params]) =>
          sql === 'SELECT id FROM organizations WHERE id=? FOR SHARE' &&
          JSON.stringify(params) === JSON.stringify([1])
      )
    ).toBeLessThan(
      fixture.connection.execute.mock.calls.findIndex(
        ([sql, params]) =>
          sql === 'SELECT id FROM organizations WHERE id=? FOR SHARE' &&
          JSON.stringify(params) === JSON.stringify([2])
      )
    );
    expect(fixture.connection.execute).toHaveBeenCalledWith(
      "DELETE FROM resource_grants WHERE resource_type='MODEL' AND model_id=?",
      ['model-1']
    );
    expect(fixture.connection.execute).toHaveBeenCalledWith(
      "DELETE FROM resource_grants WHERE resource_type='CONNECTOR' AND connector_id=?",
      ['connector-1']
    );
  });
  it('removes grants for hosted templates outside the new Node organization subtree', async () => {
    const fixture = resourceFixture();
    fixture.node = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 2
    };
    fixture.workspace = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 4
    };
    const service = new ResourceAccessService(fixture.database, fixture.authorization, () => 2_000);

    await mutationFor(fixture, service).changeNodeOwnership(1, 'node-1', {
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: 4
    });

    const cleanup = fixture.connection.execute.mock.calls.find(
      ([sql]) =>
        String(sql).includes("grant_record.resource_type='TEMPLATE'") &&
        String(sql).includes('conversation_templates')
    );
    expect(cleanup?.[1]).toBeUndefined();
    expect(String(cleanup?.[0])).toContain(
      'LEFT JOIN nodes hosting_node ON hosting_node.id=template.source_node_id'
    );
    expect(String(cleanup?.[0])).toContain(
      'ancestors.ancestor_id=grant_record.grant_scope_organization_id'
    );
    expect(String(cleanup?.[0])).toContain(
      'ancestors.ancestor_id=hosting_node.owner_organization_id'
    );
    expect(String(cleanup?.[0])).not.toContain("grant_record.grant_authority='ORG_SUBTREE'");
  });
  it('moves organization Workspaces with their Node instead of rejecting the old placement', async () => {
    const fixture = resourceFixture();
    fixture.node = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 2
    };
    fixture.workspace = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 2
    };
    fixture.placementAllowed = false;
    const service = new ResourceAccessService(fixture.database, fixture.authorization);

    await mutationFor(fixture, service).changeNodeOwnership(1, 'node-1', {
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: 4
    });
    expect(fixture.connection.execute).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE workspaces SET owner_organization_id'),
      [4, 'node-1']
    );
    expect(fixture.connection.commit).toHaveBeenCalledOnce();
  });
  it('inherits Node use into Workspace while keeping personal resources unshareable', async () => {
    const fixture = resourceFixture();
    fixture.node = { owner_type: 'ORGANIZATION', owner_user_id: null, owner_organization_id: 2 };
    fixture.workspace = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 4
    };
    fixture.authorization.authorize = vi.fn(async (_userId, _permission, context) => ({
      allowed: context?.organizationId === 2
    }));
    const service = new ResourceAccessService(fixture.database, fixture.authorization);
    const grants = new ResourceGrantService(
      fixture.database,
      fixture.authorization,
      unrestrictedCredentialScope
    );
    await expect(service.canUseWorkspace(8, 'node-1', 'workspace-1')).resolves.toBe(true);

    fixture.node = { owner_type: 'PERSONAL', owner_user_id: 8, owner_organization_id: null };
    await expect(service.canUseNode(8, 'node-1')).resolves.toBe(true);
    await expect(
      grants.createGrant(8, 'NODE', 'node-1', null, {
        targetType: 'ORGANIZATION',
        targetOrganizationId: 1
      })
    ).rejects.toThrow('PERSONAL_RESOURCE_NOT_SHAREABLE');
  });
  it('allows only Workspace-scoped relay operations for a direct Workspace grant', async () => {
    const fixture = resourceFixture();
    fixture.node = { owner_type: 'ORGANIZATION', owner_user_id: null, owner_organization_id: 2 };
    fixture.workspace = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 4
    };
    fixture.workspaceGranted = true;
    fixture.authorization.authorize = vi.fn(async (_userId, _permission, context) => ({
      allowed: context?.granted === true
    }));
    const service = new ResourceAccessService(fixture.database, fixture.authorization);

    await expect(
      service.canRelay(8, 'node-1', 'workspace.file.read', {}, 'workspace-1')
    ).resolves.toBe(true);
    await expect(service.canRelay(8, 'node-1', 'workspace.list', {})).resolves.toBe(true);
    await expect(
      service.canRelay(8, 'node-1', 'workspace.git.settings.get', {}, 'workspace-1')
    ).resolves.toBe(true);
    await expect(
      service.canRelay(8, 'node-1', 'workspace.git.settings.update', {}, 'workspace-1')
    ).resolves.toBe(false);
    await expect(service.canRelay(8, 'node-1', 'node.metrics', {})).resolves.toBe(false);
  });
  it('ORG_ADMIN sees only owned personal resources and the managed organization subtree', async () => {
    const fixture = resourceFixture();
    fixture.authorization.actorContext = vi.fn(async () => ({
      role: 'ORG_ADMIN' as const,
      organizationId: 2
    }));
    const directory = new ResourceManagementDirectory(fixture.database, fixture.authorization);
    await expect(directory.listManagedResources(8)).resolves.toEqual({
      nodes: [
        {
          id: 'node-1',
          displayName: '研发节点',
          disabled: false,
          ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 2 }
        }
      ],
      workspaces: [
        {
          nodeId: 'node-1',
          nodeDisplayName: '研发节点',
          workspaceId: 'workspace-1',
          displayName: 'workspace-1',
          ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 4 }
        }
      ]
    });
    expect(fixture.authorization.managedOrganizationIds).toHaveBeenCalledWith(8);
  });
  it('system registry visibility includes both Nodes and Workspaces', async () => {
    const fixture = resourceFixture();
    await new ResourceManagementDirectory(
      fixture.database,
      fixture.authorization
    ).listManagedResources(8, true);

    expect(fixture.database.raw.query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('WHERE TRUE'),
      []
    );
    expect(fixture.database.raw.query).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('WHERE TRUE'),
      []
    );
  });
  it('Management resource projections include personal Node and Workspace owner accounts', async () => {
    const fixture = resourceFixture();
    fixture.listedNodes = [
      {
        id: 'node-1',
        display_name: '个人节点',
        connected: 1,
        disabled: 0,
        owner_type: 'PERSONAL',
        owner_user_id: 8,
        owner_organization_id: null,
        owner_username: 'member-a'
      }
    ];
    fixture.listedWorkspaces = [
      {
        node_id: 'node-1',
        node_display_name: '个人节点',
        workspace_id: 'workspace-1',
        display_name: '个人工作区',
        owner_type: 'PERSONAL',
        owner_user_id: 8,
        owner_organization_id: null,
        owner_username: 'member-a'
      }
    ];
    const directory = new ResourceManagementDirectory(fixture.database, fixture.authorization);

    await expect(directory.listManagedResources(8, true)).resolves.toMatchObject({
      nodes: [{ ownerUsername: 'member-a' }],
      workspaces: [{ ownerUsername: 'member-a' }]
    });
    expect(fixture.database.raw.query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('LEFT JOIN users owner ON owner.id=node.owner_user_id'),
      []
    );
    expect(fixture.database.raw.query).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('LEFT JOIN users owner ON owner.id=w.owner_user_id'),
      []
    );
  });
  it('ADMIN can govern other users personal Nodes without Workspace management or usage grants', async () => {
    const fixture = resourceFixture();
    fixture.node = { owner_type: 'PERSONAL', owner_user_id: 7, owner_organization_id: null };
    fixture.workspace = {
      owner_type: 'PERSONAL',
      owner_user_id: 7,
      owner_organization_id: null
    };
    const service = new ResourceAccessService(fixture.database, fixture.authorization);
    await expect(service.assertCanManageNode(8, 'node-1')).rejects.toThrow('RBAC_SCOPE_DENIED');
    expect(await service.canManageNodeSecrets(8, 'node-1')).toBe(false);
    await expect(service.assertCanManageWorkspace(8, 'node-1', 'workspace-1')).rejects.toThrow(
      'RBAC_SCOPE_DENIED'
    );
    await expect(service.canUseNode(8, 'node-1')).resolves.toBe(false);
    await expect(service.canUseWorkspace(8, 'node-1', 'workspace-1')).resolves.toBe(false);
    await expect(
      service.canRelay(8, 'node-1', 'workspace.git.settings.get', {}, 'workspace-1')
    ).resolves.toBe(false);
    await expect(
      service.canRelay(8, 'node-1', 'workspace.git.settings.update', {}, 'workspace-1')
    ).resolves.toBe(false);
    await expect(service.canRelay(8, 'node-1', 'node.skills.install', {})).resolves.toBe(false);
    await expect(
      service.canRelay(8, 'node-1', 'workspace.remove', {}, 'workspace-1')
    ).resolves.toBe(true);
    await expect(
      service.canRelay(8, 'node-1', 'workspace.mcps.install', {}, 'workspace-1')
    ).resolves.toBe(false);
    await expect(
      service.canRelay(8, 'node-1', 'workspace.file.read', {}, 'workspace-1')
    ).resolves.toBe(false);
    expect(fixture.database.raw.execute).toHaveBeenCalledWith(
      expect.not.stringContaining('disabled=FALSE'),
      ['node-1']
    );
  });
  it('denies configuration and upgrade relays for other personal Nodes', async () => {
    const fixture = resourceFixture();
    fixture.node = { owner_type: 'PERSONAL', owner_user_id: 7, owner_organization_id: null };
    const service = new ResourceAccessService(fixture.database, fixture.authorization);
    await expect(service.canRelay(8, 'node-1', 'node.skills.inspect', {})).resolves.toBe(false);
    expect(await service.canRelay(8, 'node-1', 'node.upgrade.request', {})).toBe(false);
    await expect(service.canRelay(8, 'node-1', 'node.metrics', {})).resolves.toBe(false);
    await expect(service.canUseNode(8, 'node-1')).resolves.toBe(false);
  });
  it('renames a managed organization Workspace without changing its ID', async () => {
    const fixture = resourceFixture();
    fixture.workspace = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 2
    };
    const service = new ResourceAccessService(fixture.database, fixture.authorization);
    await expect(
      mutationFor(fixture, service).updateWorkspace(8, 'node-1', 'workspace-1', {
        displayName: '平台工作区'
      })
    ).resolves.toBeUndefined();
    expect(fixture.connection.execute).toHaveBeenCalledWith(
      'UPDATE workspaces SET display_name=? WHERE workspace_id=? AND node_id=?',
      ['平台工作区', 'workspace-1', 'node-1']
    );
  });
  it('rejects Workspace rename when management authorization is revoked before the transaction check', async () => {
    const fixture = resourceFixture();
    fixture.workspace = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 2
    };
    fixture.modelManageAllowed = false;
    const service = new ResourceAccessService(fixture.database, fixture.authorization);
    await expect(
      mutationFor(fixture, service).updateWorkspace(8, 'node-1', 'workspace-1', {
        displayName: 'New'
      })
    ).rejects.toThrow('RBAC_DENIED');
    expect(fixture.authorization.authorize).toHaveBeenCalledWith(
      8,
      'RESOURCE_MANAGE',
      { ownerType: 'ORGANIZATION', organizationId: 2 },
      fixture.connection
    );
    expect(fixture.connection.execute).not.toHaveBeenCalledWith(
      expect.stringContaining('UPDATE workspaces'),
      expect.anything()
    );
    expect(fixture.connection.rollback).toHaveBeenCalledOnce();
  });
  it('checks target ownership on the active Workspace update transaction before mutation', async () => {
    const fixture = resourceFixture();
    fixture.workspace = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 2
    };
    const service = new ResourceAccessService(fixture.database, fixture.authorization);
    const selection = vi
      .spyOn(service, 'assertOwnershipSelection')
      .mockRejectedValue(new Error('RBAC_DENIED'));
    const ownership = { ownerType: 'ORGANIZATION', ownerOrganizationId: 4 } as const;

    await expect(
      mutationFor(fixture, service).updateWorkspace(8, 'node-1', 'workspace-1', { ownership })
    ).rejects.toThrow('RBAC_DENIED');
    expect(selection).toHaveBeenCalledWith(8, ownership, fixture.connection);
    const statements = fixture.connection.execute.mock.calls.map(([sql]) => String(sql));
    const nodeLock = statements.findIndex(
      (sql) => sql.includes('FROM nodes') && sql.includes('FOR UPDATE')
    );
    const workspaceLock = statements.findIndex(
      (sql) => sql.includes('FROM workspaces') && sql.includes('FOR UPDATE')
    );
    const rootLock = statements.findIndex(
      (sql) => sql.includes('FROM organizations') && sql.includes('FOR UPDATE')
    );
    expect(rootLock).toBeGreaterThanOrEqual(0);
    expect(nodeLock).toBeGreaterThan(rootLock);
    expect(workspaceLock).toBeGreaterThan(nodeLock);
    expect(fixture.connection.rollback).toHaveBeenCalledOnce();
    expect(fixture.connection.commit).not.toHaveBeenCalled();
    expect(fixture.connection.execute).not.toHaveBeenCalledWith(
      expect.stringContaining('UPDATE workspaces SET owner_organization_id'),
      expect.anything()
    );
  });
  it('rolls back a node-authorized group write when it fails', async () => {
    const fixture = resourceFixture();
    fixture.workspace = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 2
    };
    fixture.failWorkspaceGroupUpdate = true;
    const service = new ResourceAccessService(fixture.database, fixture.authorization);

    vi.spyOn(service, 'canRegisterWorkspace').mockResolvedValue(true);

    await expect(
      mutationFor(fixture, service).updateWorkspaceGroupName(
        8,
        'node-1',
        'workspace-1',
        'Engineering'
      )
    ).rejects.toThrow('WORKSPACE_GROUP_WRITE_FAILED');

    expect(fixture.connection.beginTransaction).toHaveBeenCalledOnce();
    expect(fixture.connection.commit).not.toHaveBeenCalled();
    expect(fixture.connection.rollback).toHaveBeenCalledOnce();
  });
  it('writes a display name when backfilling a legacy Node Workspace', async () => {
    const fixture = resourceFixture();
    const service = new ResourceAccessService(fixture.database, fixture.authorization, () => 2_000);
    await expect(
      mutationFor(fixture, service).backfillNodeWorkspaces('node-1', [
        { id: 'workspace-1', path: '/srv/projects/demo' }
      ])
    ).resolves.toEqual(['workspace-1']);
    expect(fixture.connection.execute).toHaveBeenCalledWith(
      expect.stringContaining('(workspace_id,display_name,node_id'),
      ['workspace-1', 'demo', 'node-1', 'PERSONAL', 1, null, 2_000]
    );
  });
  it('rejects a Node deleted after the preflight snapshot', async () => {
    const fixture = resourceFixture();
    fixture.nodeMissingOnLock = true;
    const service = new ResourceAccessService(fixture.database, fixture.authorization);

    await expect(
      mutationFor(fixture, service).backfillNodeWorkspaces('node-1', [{ id: 'workspace-1' }])
    ).rejects.toThrow('NODE_NOT_FOUND');
    expect(fixture.connection.execute).not.toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO workspaces'),
      expect.anything()
    );
  });
  it('uses the Node ownership locked inside the Workspace backfill transaction', async () => {
    const fixture = resourceFixture();
    fixture.lockedNode = {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 2
    };
    const service = new ResourceAccessService(fixture.database, fixture.authorization);

    await mutationFor(fixture, service).backfillNodeWorkspaces('node-1', [
      { id: 'workspace-locked' }
    ]);
    expect(fixture.connection.execute).toHaveBeenCalledWith(
      expect.stringContaining('(workspace_id,display_name,node_id'),
      [
        'workspace-locked',
        'workspace-locked',
        'node-1',
        'ORGANIZATION',
        null,
        2,
        expect.any(Number)
      ]
    );
  });
});
