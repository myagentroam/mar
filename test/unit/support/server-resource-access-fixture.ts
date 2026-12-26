import { vi } from 'vitest';
import type { MysqlServerDatabase } from '../../../ee/server/src/mysql/server-database.js';
import type { AuthorizationService } from '../../../ee/server/src/rbac/authorization-service.js';
import { ResourceAccessService } from '../../../ee/server/src/rbac/resource-access-service.js';
import { ResourceMutationService } from '../../../ee/server/src/rbac/resource-mutation-service.js';

export const unrestrictedCredentialScope = {
  assertConnectorGrantWithinScope: async () => undefined,
  lockCredentialDocument: async () => undefined,
  assertModelGrantWithinScope: async () => undefined
};

export function mutationFor(
  fixture: ReturnType<typeof resourceFixture>,
  policy: ResourceAccessService
) {
  return new ResourceMutationService(fixture.database, fixture.authorization, policy, () => 2_000);
}

export function resourceFixture() {
  const fixture: {
    node: Record<string, unknown>;
    workspace: Record<string, unknown>;
    placementAllowed: boolean;
    tombstoned: boolean;
    workspaceGranted: boolean;
    directNodeGranted: boolean;
    nodeGranted: boolean;
    modelGranted: boolean;
    connectorGranted: boolean;
    templateGranted: boolean;
    modelExists: boolean;
    model: Record<string, unknown>;
    connector: Record<string, unknown>;
    modelManageAllowed: boolean;
    templateExists: boolean;
    organizationExists: boolean;
    grant?: Record<string, unknown>;
    listedGrants?: readonly Record<string, unknown>[];
    listedNodes?: readonly Record<string, unknown>[];
    listedWorkspaces?: readonly Record<string, unknown>[];
    failWorkspaceGroupUpdate?: boolean;
    failTemplateRetirement?: boolean;
    nodeMissingOnLock?: boolean;
    lockedNode?: Record<string, unknown>;
  } = {
    node: { owner_type: 'PERSONAL', owner_user_id: 1, owner_organization_id: null },
    workspace: { owner_type: 'PERSONAL', owner_user_id: 1, owner_organization_id: null },
    placementAllowed: true,
    tombstoned: false,
    workspaceGranted: false,
    directNodeGranted: false,
    nodeGranted: false,
    modelGranted: false,
    connectorGranted: false,
    templateGranted: false,
    modelExists: true,
    model: {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 4
    },
    connector: {
      owner_type: 'ORGANIZATION',
      owner_user_id: null,
      owner_organization_id: 4
    },
    modelManageAllowed: true,
    templateExists: true,
    organizationExists: true
  };
  const connection = {
    beginTransaction: vi.fn(async () => undefined),
    commit: vi.fn(async () => undefined),
    rollback: vi.fn(async () => undefined),
    release: vi.fn(),
    execute: vi.fn(async (sql: string, params?: readonly unknown[]) => {
      if (fixture.failWorkspaceGroupUpdate && sql.startsWith('UPDATE workspaces SET group_name'))
        throw new Error('WORKSPACE_GROUP_WRITE_FAILED');
      if (
        sql.includes("grant_record.resource_type='NODE'") &&
        sql.includes("grant_record.target_type='USER'") &&
        sql.includes('grant_record.target_user_id=?')
      )
        return [fixture.directNodeGranted ? [{ granted: 1 }] : [], []];
      if (sql.startsWith('SELECT id FROM organizations WHERE id=?'))
        return [fixture.organizationExists ? [{ id: 1 }] : [], []];
      if (sql.startsWith('SELECT id FROM users WHERE id IN')) return [[{ id: params?.[0] }], []];
      if (sql.includes('legacy_ownership_backfill_pending'))
        return [fixture.nodeMissingOnLock ? [] : [fixture.lockedNode ?? fixture.node], []];
      if (fixture.failTemplateRetirement && sql.startsWith('UPDATE conversation_templates'))
        throw new Error('TEMPLATE_WRITE_FAILED');
      if (sql.includes('workspace_tombstones')) return [fixture.tombstoned ? [{ id: 1 }] : [], []];
      if (sql.includes('SELECT node_id FROM workspaces')) return [[], []];
      if (sql.includes('FROM nodes')) return [[fixture.node], []];
      if (sql.startsWith('DELETE FROM workspaces')) return [{ affectedRows: 1 }, []];
      if (sql.includes('FROM workspaces')) return [[fixture.workspace], []];
      if (sql.startsWith('SELECT') || sql.startsWith('WITH')) return raw.execute(sql, params);
      return [{ affectedRows: 1 }, []];
    })
  };
  const raw = {
    getConnection: vi.fn(async () => connection),
    query: vi.fn(async (sql: string) => {
      if (sql.includes('FROM nodes'))
        return [
          fixture.listedNodes ?? [
            {
              id: 'node-1',
              display_name: '研发节点',
              connected: 1,
              disabled: 0,
              owner_type: 'ORGANIZATION',
              owner_user_id: null,
              owner_organization_id: 2
            }
          ],
          []
        ];
      return [
        fixture.listedWorkspaces ?? [
          {
            node_id: 'node-1',
            node_display_name: '研发节点',
            workspace_id: 'workspace-1',
            owner_type: 'ORGANIZATION',
            owner_user_id: null,
            owner_organization_id: 4
          }
        ],
        []
      ];
    }),
    execute: vi.fn(async (sql: string, params?: readonly unknown[]) => {
      if (fixture.failWorkspaceGroupUpdate && sql.startsWith('UPDATE workspaces SET group_name'))
        throw new Error('WORKSPACE_GROUP_WRITE_FAILED');
      if (sql.includes('WITH RECURSIVE actor_organizations')) {
        const matchesOwner =
          !sql.includes('resource.owner_organization_id=?') ||
          (fixture.connector.owner_type === 'ORGANIZATION' &&
            fixture.connector.owner_organization_id === params?.[2]);
        const granted =
          (fixture.workspaceGranted && sql.includes("resource_type='WORKSPACE'")) ||
          ((fixture.directNodeGranted || fixture.nodeGranted) &&
            sql.includes("resource_type='NODE'")) ||
          (fixture.modelGranted && sql.includes("resource_type='MODEL'")) ||
          (fixture.connectorGranted && matchesOwner && sql.includes("resource_type='CONNECTOR'")) ||
          (fixture.templateGranted && sql.includes("resource_type='TEMPLATE'"));
        return [granted ? [{ granted: 1 }] : [], []];
      }
      if (sql.includes('FROM nodes')) return [[fixture.node], []];
      if (
        sql.includes("grant_record.resource_type='NODE'") &&
        sql.includes("grant_record.target_type='USER'") &&
        sql.includes('grant_record.target_user_id=?')
      )
        return [fixture.directNodeGranted ? [{ granted: 1 }] : [], []];
      if (sql.startsWith('SELECT organization_id FROM users'))
        return [[{ organization_id: 4 }], []];
      if (sql.includes('FROM resource_grants WHERE id=?'))
        return [fixture.grant === undefined ? [] : [fixture.grant], []];
      if (sql.includes('FROM resource_grants WHERE resource_key=?'))
        return [fixture.listedGrants ?? [], []];
      if (sql.includes('FROM mar_agent_models'))
        return [
          fixture.modelExists
            ? [
                {
                  id: 'model-1',
                  ...fixture.model,
                  ...(sql.includes('name AS display_name')
                    ? { display_name: fixture.model.name }
                    : {})
                }
              ]
            : [],
          []
        ];
      if (sql.includes('FROM mar_agent_image_models'))
        return [
          [
            {
              id: 'connector-1',
              ...fixture.connector,
              ...(sql.includes('name AS display_name')
                ? { display_name: fixture.connector.name }
                : {})
            }
          ],
          []
        ];
      if (sql.includes('FROM conversation_templates')) {
        if (sql.includes('JOIN nodes'))
          return [
            fixture.templateExists
              ? [
                  {
                    ...fixture.node,
                    ...(sql.includes('template.name AS display_name')
                      ? {
                          display_name: 'Team template',
                          nodeId: 'source-node',
                          workspaceId: 'source-workspace',
                          nodeName: 'Source Node'
                        }
                      : {})
                  }
                ]
              : [],
            []
          ];
        return [fixture.templateExists ? [{ id: 'template-1' }] : [], []];
      }
      if (sql === 'SELECT id FROM organizations WHERE id=?')
        return [fixture.organizationExists ? [{ id: 1 }] : [], []];
      if (sql.includes('SELECT workspace_id FROM workspaces WHERE node_id'))
        return [[{ workspace_id: 'workspace-1' }], []];
      if (sql.includes('FROM workspaces')) return [[fixture.workspace], []];
      if (sql.includes('WITH RECURSIVE ancestors'))
        return [fixture.placementAllowed ? [{ allowed: 1 }] : [], []];
      if (sql.startsWith('UPDATE workspaces')) return [{ affectedRows: 1 }, []];
      return [[], []];
    })
  };
  const audit = vi.fn(async (_event: unknown) => undefined);
  const database = { raw, audit } as unknown as MysqlServerDatabase;
  const authorization = {
    authorize: vi.fn(async (_userId: number, permission: string) => ({
      allowed:
        permission === 'RESOURCE_MANAGE' || permission === 'RESOURCE_GRANT_MANAGE'
          ? fixture.modelManageAllowed
          : true
    })),
    actorContext: vi.fn(async () => ({ role: 'ADMIN', organizationId: 1 })),
    managedOrganizationIds: vi.fn(async () => [1, 2, 4]),
    grantScope: vi.fn(async () => {
      const actor = await authorization.actorContext(1);
      return actor?.role === 'ADMIN' || actor?.role === 'ORG_ADMIN'
        ? { role: actor.role, organizationId: actor.organizationId }
        : undefined;
    }),
    isPersonalAdmin: vi.fn(async () => false)
  } as unknown as AuthorizationService;
  return Object.assign(fixture, { database, authorization, connection, raw, audit });
}
