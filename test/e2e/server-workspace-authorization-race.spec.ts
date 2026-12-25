import { expect, test } from '@playwright/test';
import mysql, { type RowDataPacket } from 'mysql2/promise';
import { randomUUID } from 'node:crypto';
import { ConversationTemplateService } from '../../packages/server-core/src/conversation-template-service.js';
import { prepareMysqlDatabase } from '../../ee/server/src/mysql/connection.js';
import { MysqlServerDatabase } from '../../ee/server/src/mysql/server-database.js';
import { AuthorizationService } from '../../ee/server/src/rbac/authorization-service.js';
import { ResourceAccessService } from '../../ee/server/src/rbac/resource-access-service.js';
import { ResourceMutationService } from '../../ee/server/src/rbac/resource-mutation-service.js';
import {
  createPlaywrightTestDatabase,
  dropPlaywrightTestDatabase,
  resolvePlaywrightTestDatabase
} from './support/playwright-test-database.js';

test('workspace mutations recheck access and follow Node moves and removal on real MySQL', async () => {
  const runId = process.env['MAR_TEST_RUN_ID'];
  if (!runId) throw new Error('MAR_TEST_RUN_ID_REQUIRED');
  const target = resolvePlaywrightTestDatabase(`${runId}-workspace-race-${randomUUID()}`);
  await createPlaywrightTestDatabase(target);
  const pool = mysql.createPool(target.databaseUrl);
  try {
    await prepareMysqlDatabase(pool);
    const database = new MysqlServerDatabase(pool);
    await database.initialize();
    await pool.execute(
      "INSERT INTO organizations(id,name,parent_organization_id,created_at,updated_at) VALUES (2,'Test',1,1,1)"
    );
    await pool.execute(
      "INSERT INTO users(id,username,role,organization_id,created_at,updated_at) VALUES (2,'actor','ORG_ADMIN',2,1,1)"
    );
    await pool.execute(
      "INSERT INTO nodes(id,owner_type,owner_organization_id,registered_address,metadata,created_at,updated_at) VALUES ('node','ORGANIZATION',2,'test','{}',1,1)"
    );
    await pool.execute(
      "INSERT INTO workspaces(workspace_id,display_name,node_id,owner_type,owner_organization_id,registered_at) VALUES ('workspace','Original','node','ORGANIZATION',2,1)"
    );
    const authorization = new AuthorizationService(database);
    const resources = new ResourceAccessService(database, authorization);
    const policy = {
      canManageNode: resources.canManageNode.bind(resources),
      canRegisterWorkspace: resources.canRegisterWorkspace.bind(resources),
      assertOwnershipSelection: resources.assertOwnershipSelection.bind(resources),
      assertCanUnregisterWorkspace: resources.assertCanUnregisterWorkspace.bind(resources),
      resolveWorkspaceOwnership: resources.resolveWorkspaceOwnership.bind(resources)
    };
    const mutations = new ResourceMutationService(database, authorization, policy);
    const originalResolve = policy.resolveWorkspaceOwnership;
    policy.resolveWorkspaceOwnership = async (...args) => {
      const result = await originalResolve(...args);
      if (args[3] === undefined) await pool.execute("UPDATE users SET role='MEMBER' WHERE id=2");
      return result;
    };
    await expect(
      mutations.registerWorkspace(2, 'node', 'new-workspace', {
        ownerType: 'ORGANIZATION',
        ownerOrganizationId: 2
      })
    ).rejects.toThrow('WORKSPACE_NODE_OWNERSHIP_INCOMPATIBLE');
    const [newRows] = await pool.execute<RowDataPacket[]>(
      "SELECT workspace_id FROM workspaces WHERE workspace_id='new-workspace'"
    );
    expect(newRows).toHaveLength(0);

    await pool.execute("UPDATE users SET role='ORG_ADMIN' WHERE id=2");
    const originalUnregister = policy.assertCanUnregisterWorkspace;
    policy.assertCanUnregisterWorkspace = async (...args) => {
      await originalUnregister(...args);
      if (args[3] === undefined) await pool.execute("UPDATE users SET role='MEMBER' WHERE id=2");
    };
    await expect(mutations.unregisterWorkspace(2, 'node', 'workspace')).rejects.toThrow(
      'WORKSPACE_FORBIDDEN'
    );
    const [rows] = await pool.execute<RowDataPacket[]>(
      "SELECT display_name FROM workspaces WHERE workspace_id='workspace'"
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.['display_name']).toBe('Original');
    const [tombstones] = await pool.execute<RowDataPacket[]>(
      "SELECT workspace_id FROM workspace_tombstones WHERE workspace_id='workspace'"
    );
    expect(tombstones).toHaveLength(0);

    await pool.execute(`INSERT INTO resource_grants
      (id,resource_type,node_id,target_type,target_user_id,grant_scope_organization_id,created_by_user_id,created_by_role,created_at,resource_key,target_key)
      VALUES ('node-grant','NODE','node','USER',2,1,1,'ADMIN',1,'NODE:node:','USER:2')`);
    await pool.execute(`INSERT INTO resource_grants
      (id,resource_type,node_id,workspace_id,target_type,target_user_id,grant_scope_organization_id,created_by_user_id,created_by_role,created_at,resource_key,target_key)
      VALUES ('workspace-grant','WORKSPACE','node','workspace','USER',2,1,1,'ADMIN',1,'WORKSPACE:node:workspace','USER:2')`);
    await mutations.registerWorkspace(2, 'node', 'granted-workspace', {
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: 2
    });
    const [granted] = await pool.execute<RowDataPacket[]>(
      "SELECT workspace_id FROM workspaces WHERE workspace_id='granted-workspace'"
    );
    expect(granted).toHaveLength(1);
    policy.assertCanUnregisterWorkspace = originalUnregister;
    await expect(resources.canRegisterWorkspace(2, 'node')).resolves.toBe(true);
    await expect(mutations.unregisterWorkspace(2, 'node', 'workspace')).rejects.toThrow(
      'WORKSPACE_FORBIDDEN'
    );
    const [afterDirectRevoke] = await pool.execute<RowDataPacket[]>(
      "SELECT display_name FROM workspaces WHERE workspace_id='workspace'"
    );
    expect(afterDirectRevoke).toHaveLength(1);
    expect(afterDirectRevoke[0]?.['display_name']).toBe('Original');
    const [remainingGrants] = await pool.execute<RowDataPacket[]>(
      "SELECT id FROM resource_grants WHERE id='workspace-grant'"
    );
    expect(remainingGrants).toHaveLength(1);

    await pool.execute("UPDATE users SET role='ADMIN',organization_id=1 WHERE id=2");
    await pool.execute('UPDATE nodes SET owner_organization_id=1 WHERE id=?', ['node']);
    const rootHolder = await pool.getConnection();
    const nodeProbe = await pool.getConnection();
    try {
      await rootHolder.beginTransaction();
      await rootHolder.execute('SELECT id FROM organizations WHERE id=1 FOR UPDATE');
      const update = new ResourceMutationService(
        database,
        authorization,
        resources
      ).updateWorkspace(2, 'node', 'workspace', {
        ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 1 }
      });
      const completedEarly = await Promise.race([
        update.then(
          () => true,
          () => true
        ),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 100))
      ]);
      expect(completedEarly).toBe(false);
      await nodeProbe.beginTransaction();
      await nodeProbe.execute('SET innodb_lock_wait_timeout=2');
      await nodeProbe.execute('SELECT id FROM nodes WHERE id=? FOR UPDATE', ['node']);
      await nodeProbe.rollback();
      await rootHolder.rollback();
      await expect(update).resolves.toBeUndefined();
    } finally {
      await nodeProbe.rollback();
      await rootHolder.rollback();
      nodeProbe.release();
      rootHolder.release();
    }

    const manager = new ResourceMutationService(database, authorization, resources);
    const move = (ownerOrganizationId: number, displayName?: string | null) =>
      manager.changeNodeOwnership(
        2,
        'node',
        {
          ownerType: 'ORGANIZATION',
          ownerOrganizationId
        },
        displayName
      );
    const owners = async () => {
      const [rows] = await pool.execute<RowDataPacket[]>(
        "SELECT owner_organization_id FROM workspaces WHERE node_id='node' ORDER BY workspace_id"
      );
      return rows.map((row) => Number(row['owner_organization_id']));
    };
    await expect(move(1)).resolves.toMatchObject({ id: 'node', displayName: null });
    expect(await owners()).toEqual([2, 1]);
    await pool.execute(
      "INSERT INTO organizations(id,name,parent_organization_id,created_at,updated_at) VALUES (3,'Other',1,1,1)"
    );
    await pool.query(`CREATE TRIGGER reject_rename BEFORE UPDATE ON nodes FOR EACH ROW
      BEGIN IF NEW.display_name='Rejected' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='RENAME_FAILED'; END IF; END`);
    await expect(move(3, 'Rejected')).rejects.toThrow('RENAME_FAILED');
    expect(await owners()).toEqual([2, 1]);
    const [unchanged] = await pool.query<RowDataPacket[]>(
      "SELECT owner_organization_id FROM nodes WHERE id='node'"
    );
    expect(Number(unchanged[0]?.['owner_organization_id'])).toBe(1);
    await pool.query(`CREATE TRIGGER reject_move BEFORE UPDATE ON workspaces FOR EACH ROW
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='WORKSPACE_MOVE_FAILED'`);
    await expect(move(3, 'Not committed')).rejects.toThrow('WORKSPACE_MOVE_FAILED');
    await pool.query('DROP TRIGGER reject_move');
    const [rolledBack] = await pool.query<RowDataPacket[]>(
      "SELECT display_name,owner_organization_id FROM nodes WHERE id='node'"
    );
    expect(rolledBack[0]?.['display_name']).toBeNull();
    expect(Number(rolledBack[0]?.['owner_organization_id'])).toBe(1);
    expect(await owners()).toEqual([2, 1]);
    await expect(move(3, 'Renamed')).resolves.toMatchObject({ id: 'node', displayName: 'Renamed' });
    const [renamed] = await pool.query<RowDataPacket[]>(
      "SELECT display_name FROM nodes WHERE id='node'"
    );
    expect(renamed[0]?.['display_name']).toBe('Renamed');
    expect(await owners()).toEqual([3, 3]);
    await expect(move(3, null)).resolves.toMatchObject({ id: 'node', displayName: null });
    await pool.execute(`INSERT INTO conversation_templates
      (id,source_node_id,source_workspace_id,name,normalized_name,description,status,draft_revision,draft_config,created_by_user_id,updated_by_user_id,created_at,updated_at)
      VALUES ('tpl','node','workspace','Example','example','','ACTIVE',1,'{}',2,2,1,1),
             ('sibling','node','granted-workspace','Sibling','sibling','','ACTIVE',1,'{}',2,2,1,1),
             ('old','node','granted-workspace','Old','old','','DELETED',1,'{}',2,2,1,1)`);
    await pool.execute(`INSERT INTO conversation_template_publish_jobs
      (id,template_id,source_node_id,source_workspace_id,draft_revision,stage,status,requested_by_user_id,created_at,updated_at)
      VALUES ('job','tpl','node','workspace',1,'COPYING','RUNNING',2,1,1)`);
    await pool.execute(`INSERT INTO resource_grants
      (id,resource_type,template_id,target_type,target_organization_id,grant_scope_organization_id,created_by_user_id,created_by_role,created_at,resource_key,target_key)
      VALUES ('tpl-grant','TEMPLATE','tpl','ORGANIZATION',3,1,2,'ADMIN',1,'TEMPLATE:tpl','ORGANIZATION:3')`);
    await pool.execute(
      "INSERT INTO users(id,username,role,organization_id,created_at,updated_at) VALUES (3,'reader','MEMBER',3,1,1)"
    );
    const runtime = new ConversationTemplateService(database, resources, {
      listTemplateOptionsForNode: async () => []
    });
    await expect(runtime.assertCanUse(3, 'tpl')).resolves.toMatchObject({ status: 'ACTIVE' });
    await resources.assertCanUnregisterWorkspace(2, 'node', 'workspace');
    await manager.unregisterWorkspace(2, 'node', 'workspace');
    expect(await owners()).toEqual([3]);
    const [remaining] = await pool.execute<RowDataPacket[]>(
      "SELECT id,status FROM conversation_templates WHERE id IN ('tpl','sibling') ORDER BY id"
    );
    expect(remaining).toEqual([
      { id: 'sibling', status: 'ACTIVE' },
      { id: 'tpl', status: 'DELETED' }
    ]);
    const [retained] = await pool.execute<RowDataPacket[]>(
      "SELECT id FROM resource_grants WHERE template_id='tpl'"
    );
    expect(retained).toHaveLength(1);
    await prepareMysqlDatabase(pool);
    await expect(runtime.assertCanUse(3, 'tpl')).resolves.toMatchObject({
      status: 'DELETED',
      name: 'Example'
    });
    await expect(runtime.requireForCreate(3, 'tpl')).rejects.toThrow(
      'CONVERSATION_TEMPLATE_NOT_PUBLISHED'
    );
    await expect(runtime.assertCanUse(3, 'sibling')).rejects.toThrow(
      'CONVERSATION_TEMPLATE_NOT_AUTHORIZED'
    );
    const [jobs] = await pool.execute<RowDataPacket[]>(
      "SELECT status FROM conversation_template_publish_jobs WHERE id='job'"
    );
    expect(jobs[0]?.['status']).toBe('FAILED');
    await expect(database.deleteNode('node', 2)).resolves.toBe(true);
    await expect(runtime.assertCanUse(3, 'tpl')).rejects.toThrow('CONVERSATION_TEMPLATE_NOT_FOUND');
    expect(await owners()).toEqual([]);
    const [templates] = await pool.execute<RowDataPacket[]>(
      'SELECT status,updated_at FROM conversation_templates ORDER BY id'
    );
    expect(templates.map((row) => row['status'])).toEqual(['DELETED', 'DELETED', 'DELETED']);
    expect(Number(templates[0]?.['updated_at'])).toBe(1);
    const [grants] = await pool.execute<RowDataPacket[]>(
      "SELECT id FROM resource_grants WHERE template_id='tpl' OR node_id='node'"
    );
    expect(grants).toHaveLength(0);
    await prepareMysqlDatabase(pool);
    await pool.execute("UPDATE conversation_templates SET status='ACTIVE' WHERE id='tpl'");
    await expect(prepareMysqlDatabase(pool)).rejects.toThrow('SERVER_DATABASE_REFERENCE_INVALID');
  } finally {
    await pool.end();
    await dropPlaywrightTestDatabase(target);
  }
});
