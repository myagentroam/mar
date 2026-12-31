import { CredentialDocumentStore } from '../../packages/server-core/src/credential-document-store.js';
import { ResourceGrantService } from '../../ee/server/src/rbac/resource-grant-service.js';
import { randomUUID } from 'node:crypto';
import {
  expect,
  request as playwrightRequest,
  test,
  type APIRequestContext,
  type APIResponse
} from '@playwright/test';
import mysql from 'mysql2/promise';
import type { RuntimeCredentialTicket } from '../../packages/protocol/src/index.js';
import { MysqlServerDatabase } from '../../ee/server/src/mysql/server-database.js';
import { AuthorizationService } from '../../ee/server/src/rbac/authorization-service.js';
import { ResourceAccessService } from '../../ee/server/src/rbac/resource-access-service.js';
import { CodexCredentialService } from '../../ee/server/src/service/codex-credential-service.js';
import { MarAgentModelService } from '../../ee/server/src/service/mar-agent-model-service.js';
import { RuntimeCredentialService } from '../../packages/server-core/src/runtime-credential-service.js';
import { createPlaywrightTestLicenseDocument } from './support/playwright-test-license.js';
import { createEnterpriseTestServer } from './support/enterprise-test-server.js';

type AuthenticatedContext = {
  readonly context: APIRequestContext;
  readonly csrfToken: string;
};

test('Codex credential scope governs management, model grants, visibility, and runtime revalidation', async ({
  browserName
}) => {
  test.skip(browserName !== 'chromium', 'The shared credential document is exercised once.');
  const server = await createEnterpriseTestServer('credential-scope');
  const baseURL = server.baseURL;
  const database = new MysqlServerDatabase(mysql.createPool(server.databaseUrl));
  const contexts: AuthenticatedContext[] = [];

  try {
    const admin = await login(baseURL, 'admin', server.initialPassword, 'CredentialScopeAdmin123!');
    contexts.push(admin);
    await writeJson(admin, 'POST', '/api/license/import', {
      document: createPlaywrightTestLicenseDocument()
    });
    const [adminRows] = await database.raw.execute<mysql.RowDataPacket[]>(
      'SELECT id,organization_id FROM users WHERE is_fixed_admin=TRUE'
    );
    const adminUserId = Number(adminRows[0]?.['id']);
    const rootOrganizationId = Number(adminRows[0]?.['organization_id']);

    const organizationA = await createOrganization(admin, 'Credential Scope A', rootOrganizationId);
    const organizationAChild = await createOrganization(
      admin,
      'Credential Scope A Child',
      organizationA
    );
    const organizationB = await createOrganization(admin, 'Credential Scope B', rootOrganizationId);
    const orgAdminRecord = await createUser(
      admin,
      'credential-scope-org-admin',
      'ORG_ADMIN',
      organizationA
    );
    const memberARecord = await createUser(
      admin,
      'credential-scope-member-a',
      'MEMBER',
      organizationAChild
    );
    const memberBRecord = await createUser(
      admin,
      'credential-scope-member-b',
      'MEMBER',
      organizationB
    );
    const orgAdmin = await login(
      baseURL,
      'credential-scope-org-admin',
      orgAdminRecord.temporaryPassword,
      'CredentialScopeOrgAdmin123!'
    );
    const memberA = await login(
      baseURL,
      'credential-scope-member-a',
      memberARecord.temporaryPassword,
      'CredentialScopeMemberA123!'
    );
    const memberB = await login(
      baseURL,
      'credential-scope-member-b',
      memberBRecord.temporaryPassword,
      'CredentialScopeMemberB123!'
    );
    contexts.push(orgAdmin, memberA, memberB);

    const now = Date.now();
    await saveCredentialDocument(database, {
      version: 3,
      credentials: [
        credential(
          'credential-enterprise',
          'Root Organization Codex',
          { ownerType: 'ORGANIZATION', ownerOrganizationId: 1 },
          now
        ),
        credential(
          'credential-org-a',
          'Organization A Codex',
          { ownerType: 'ORGANIZATION', ownerOrganizationId: organizationA },
          now
        ),
        credential(
          'credential-org-b',
          'Organization B Codex',
          { ownerType: 'ORGANIZATION', ownerOrganizationId: organizationB },
          now
        ),
        credential(
          'credential-member-a',
          'Member A Codex',
          { ownerType: 'PERSONAL', ownerUserId: memberARecord.id },
          now
        )
      ]
    });

    expect(await credentialIds(admin.context)).toEqual([
      'credential-enterprise',
      'credential-org-a',
      'credential-org-b'
    ]);
    expect(await credentialIds(orgAdmin.context)).toEqual(['credential-org-a']);
    expect(await credentialIds(memberA.context)).toEqual(['credential-member-a']);
    expect(await credentialIds(memberB.context)).toEqual([]);

    await writeJson(orgAdmin, 'PATCH', '/api/admin/mar-agent/codex-credentials/credential-org-a', {
      name: 'Organization A Codex Updated'
    });
    await expectError(
      orgAdmin,
      'PATCH',
      '/api/admin/mar-agent/codex-credentials/credential-org-b',
      { name: 'Forbidden Rename' },
      404,
      'CODEX_CREDENTIAL_NOT_FOUND'
    );

    const organizationModelId = await createModel(
      admin,
      'credential-org-a',
      'Organization Scoped',
      { ownerType: 'ORGANIZATION', ownerOrganizationId: organizationA }
    );
    await writeJson(
      admin,
      'POST',
      '/api/resource-grants',
      {
        resourceType: 'MODEL',
        modelId: organizationModelId,
        targetType: 'ORGANIZATION',
        targetOrganizationId: organizationAChild
      },
      201
    );
    await writeJson(
      admin,
      'POST',
      '/api/resource-grants',
      {
        resourceType: 'MODEL',
        modelId: organizationModelId,
        targetType: 'USER',
        targetUserId: memberARecord.id
      },
      201
    );
    await expectError(
      admin,
      'POST',
      '/api/resource-grants',
      {
        resourceType: 'MODEL',
        modelId: organizationModelId,
        targetType: 'ORGANIZATION',
        targetOrganizationId: organizationB
      },
      403,
      'CODEX_CREDENTIAL_SCOPE_FORBIDDEN'
    );

    const enterpriseModelId = await createModel(
      admin,
      'credential-enterprise',
      'Enterprise Scoped',
      { ownerType: 'ORGANIZATION', ownerOrganizationId: organizationB }
    );
    await test.step('an ungranted model still constrains credential ownership', async () => {
      await expectError(
        admin,
        'PATCH',
        '/api/admin/mar-agent/codex-credentials/credential-enterprise',
        { ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: organizationA } },
        409,
        'CODEX_CREDENTIAL_SCOPE_CONFLICT'
      );
    });
    await writeJson(
      admin,
      'POST',
      '/api/resource-grants',
      {
        resourceType: 'MODEL',
        modelId: enterpriseModelId,
        targetType: 'ORGANIZATION',
        targetOrganizationId: organizationB
      },
      201
    );
    await expectError(
      admin,
      'PATCH',
      '/api/admin/mar-agent/codex-credentials/credential-enterprise',
      { ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: organizationA } },
      409,
      'CODEX_CREDENTIAL_SCOPE_CONFLICT'
    );

    const authorization = new AuthorizationService(database);
    const credentials = new CodexCredentialService(database, {
      authorization,
      now: () => now,
      request: async () => {
        throw new Error('Unexpected external credential request');
      }
    });
    const resources = new ResourceAccessService(database, authorization, () => now, credentials);
    const models = new MarAgentModelService(
      database,
      () => now,
      randomUUID,
      resources,
      credentials
    );
    await test.step('a grant uses the locked credential rather than its earlier transaction snapshot', async () => {
      const connection = await database.raw.getConnection();
      try {
        await connection.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        await connection.beginTransaction();
        await connection.execute('SELECT id FROM users WHERE id=?', [adminUserId]);
        await credentials.update(adminUserId, 'credential-enterprise', {
          ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: organizationB }
        });
        await credentials.lockCredentialDocument(connection);
        await expect(
          credentials.assertModelGrantWithinScope(
            enterpriseModelId,
            { targetType: 'ORGANIZATION', targetOrganizationId: organizationA },
            connection
          )
        ).rejects.toThrow('CODEX_CREDENTIAL_SCOPE_FORBIDDEN');
      } finally {
        await connection.rollback();
        connection.release();
      }
    });
    const visibleToMemberA = await models.listForUser(memberARecord.id);
    expect(visibleToMemberA.map((model) => model.id)).toContain(organizationModelId);
    expect(visibleToMemberA[0]).not.toHaveProperty('credentialId');
    expect(visibleToMemberA[0]).not.toHaveProperty('credential');
    expect((await models.listForUser(memberBRecord.id)).map((model) => model.id)).not.toContain(
      organizationModelId
    );

    let nonce = 0;
    const runtimeCredentials = new RuntimeCredentialService({
      resolveCredential: (credentialId, reason, user) =>
        credentials.resolve(credentialId, reason, user),
      canUseImageCredential: (user, id) => credentials.assertUserInScope(user, id),
      readModel: (modelId) => models.stored(modelId),
      canUseModel: (userId, modelId, credentialId) =>
        resources.canUseModel(userId, modelId, credentialId),
      now: () => now,
      nonce: () => `scope-nonce-${++nonce}`,
      hmacKey: Buffer.alloc(32, 7)
    });
    const nodeId = 'credential-scope-node';
    runtimeCredentials.activateNodeConnection(nodeId);
    await test.step('only an authorized organization model can consume its owner’s personal subscription', async () => {
      const store = new CredentialDocumentStore(database.raw, Date.now);
      const personalId = 'personal-subscription';
      await store.mutate((doc) => {
        doc.credentials.push(
          credential(
            personalId,
            'Personal subscription',
            { ownerType: 'PERSONAL', ownerUserId: orgAdminRecord.id },
            now
          )
        );
      });
      const owner = { ownerType: 'ORGANIZATION', ownerOrganizationId: organizationA } as const;
      await expect(
        credentials.assertModelCredentialBinding(adminUserId, personalId, undefined, owner)
      ).rejects.toThrow('CODEX_CREDENTIAL_NOT_FOUND');
      const modelId = await createModel(orgAdmin, personalId, 'Shared subscription', owner);
      await models.update(adminUserId, modelId, { name: 'Renamed by a model manager' });
      await expect(
        models.duplicate(adminUserId, modelId, {
          ...(await models.stored(modelId)),
          name: 'Unapproved copy',
          ownership: owner,
          credential: undefined,
          id: undefined
        })
      ).rejects.toThrow('CODEX_CREDENTIAL_NOT_FOUND');
      const visible = () => resources.visibleModelIds(memberARecord.id, 'conversation');
      expect(await visible()).not.toContain(modelId);
      await writeJson(
        admin,
        'POST',
        '/api/resource-grants',
        {
          resourceType: 'MODEL',
          modelId,
          targetType: 'ORGANIZATION',
          targetOrganizationId: organizationA
        },
        201
      );
      expect(await visible()).toContain(modelId);
      expect(await resources.canUseModel(memberBRecord.id, modelId)).toBe(false);
      expect(await credentialIds(memberA.context)).not.toContain(personalId);
      await expect(credentials.assertUserInScope(memberARecord.id, personalId)).rejects.toThrow(
        'CODEX_CREDENTIAL_SCOPE_FORBIDDEN'
      );
      const scope = {
        userId: memberARecord.id,
        credentialId: personalId,
        nodeId,
        workspaceId: 'workspace',
        runtimeScopeId: 'shared-model',
        allowedModelIds: [modelId]
      };
      expect(await resources.canUseModel(memberARecord.id, modelId, 'credential-member-a')).toBe(
        false
      );
      const summary = (await models.listForUser(memberARecord.id)).find(
        (model) => model.id === modelId
      );
      expect(summary).toBeDefined();
      expect(summary).not.toHaveProperty('credential');
      expect(summary).not.toHaveProperty('credentialId');
      await expect(
        runtimeCredentials.issue({ ...scope, userId: memberBRecord.id })
      ).rejects.toThrow('MAR_AGENT_RUNTIME_MODEL_FORBIDDEN');
      const ticket = await runtimeCredentials.issue(scope);
      const resolve = () => resolveRuntime(runtimeCredentials, nodeId, ticket, modelId);
      expect(await resolve()).toMatchObject({
        credential: { bearer: 'access-personal-subscription' }
      });
      await expect(
        runtimeCredentials.issue({ ...scope, purpose: 'IMAGE_GENERATION' })
      ).rejects.toThrow('CODEX_CREDENTIAL_SCOPE_FORBIDDEN');
      await database.raw.execute('UPDATE mar_agent_models SET enabled=0 WHERE id=?', [modelId]);
      expect(await resources.canUseModel(memberARecord.id, modelId, personalId)).toBe(false);
      await database.raw.execute('UPDATE mar_agent_models SET enabled=1 WHERE id=?', [modelId]);
      expect(await resources.canUseModel(memberARecord.id, modelId, personalId)).toBe(true);
      await database.raw.execute('UPDATE users SET enabled=0 WHERE id=?', [orgAdminRecord.id]);
      expect(await visible()).not.toContain(modelId);
      expect(await resolve()).toMatchObject({
        error: { code: 'MAR_AGENT_RUNTIME_MODEL_FORBIDDEN' }
      });
      await database.raw.execute('UPDATE users SET enabled=1 WHERE id=?', [orgAdminRecord.id]);
      expect(await visible()).toContain(modelId);
      await database.raw.execute(
        "DELETE FROM resource_grants WHERE resource_type='MODEL' AND model_id=?",
        [modelId]
      );
      expect(await resolve()).toMatchObject({
        error: { code: 'MAR_AGENT_RUNTIME_MODEL_FORBIDDEN' }
      });
    });
    const ticket = await runtimeCredentials.issue({
      userId: memberARecord.id,
      credentialId: 'credential-org-a',
      nodeId,
      workspaceId: 'credential-scope-workspace',
      runtimeScopeId: 'credential-scope-runtime',
      allowedModelIds: [organizationModelId]
    });
    await expect(
      runtimeCredentials.issue({
        userId: memberBRecord.id,
        credentialId: 'credential-org-a',
        nodeId,
        workspaceId: 'credential-scope-workspace',
        runtimeScopeId: 'credential-scope-runtime-b',
        allowedModelIds: [organizationModelId]
      })
    ).rejects.toThrow('MAR_AGENT_RUNTIME_MODEL_FORBIDDEN');
    expect(
      await resolveRuntime(runtimeCredentials, nodeId, ticket, organizationModelId)
    ).toMatchObject({
      credential: { bearer: 'access-credential-org-a' }
    });

    await writeJson(admin, 'PATCH', `/api/enterprise/users/${memberARecord.id}/membership`, {
      role: 'MEMBER',
      organizationId: organizationB
    });
    expect(
      await resolveRuntime(runtimeCredentials, nodeId, ticket, organizationModelId)
    ).toMatchObject({
      error: { code: 'MAR_AGENT_RUNTIME_MODEL_FORBIDDEN' }
    });
    await writeJson(admin, 'PATCH', `/api/enterprise/users/${memberARecord.id}/membership`, {
      role: 'MEMBER',
      organizationId: organizationAChild
    });

    await database.raw.execute(
      'UPDATE mar_agent_models SET credential=CAST(? AS JSON),updated_at=? WHERE id=?',
      [
        JSON.stringify({ type: 'CREDENTIAL_REF', credentialId: 'credential-enterprise' }),
        now,
        organizationModelId
      ]
    );
    expect(
      await resolveRuntime(runtimeCredentials, nodeId, ticket, organizationModelId)
    ).toMatchObject({
      error: { code: 'MAR_AGENT_RUNTIME_MODEL_CREDENTIAL_CHANGED' }
    });
    await database.raw.execute(
      'UPDATE mar_agent_models SET credential=CAST(? AS JSON),updated_at=? WHERE id=?',
      [
        JSON.stringify({ type: 'CREDENTIAL_REF', credentialId: 'credential-org-a' }),
        now,
        organizationModelId
      ]
    );
    await updateCredentialStatus(database, 'credential-org-a', 'REAUTH_REQUIRED');
    expect(
      await resolveRuntime(runtimeCredentials, nodeId, ticket, organizationModelId)
    ).toMatchObject({
      error: { code: 'CODEX_CREDENTIAL_REAUTH_REQUIRED' }
    });
    // Suspended identities must not be mistaken for missing owners.
    await database.raw.execute('UPDATE users SET enabled=0 WHERE id=?', [memberARecord.id]);
    expect(await resources.visibleModelIds(memberARecord.id, 'runtime')).toEqual([]);
    await saveCredentialDocument(database, {
      version: 3,
      credentials: [
        credential(
          'orphan',
          'Missing owner',
          { ownerType: 'PERSONAL', ownerUserId: 99999999 },
          now
        ),
        credential(
          'retained',
          'Paused account',
          { ownerType: 'PERSONAL', ownerUserId: memberARecord.id },
          now
        ),
        credential(
          'credential-org-a',
          'Missing organization',
          { ownerType: 'ORGANIZATION', ownerOrganizationId: 99999999 },
          now
        )
      ]
    });
    expect(await credentials.orphanSummary(orgAdminRecord.id)).toBeUndefined();
    const orphans = await credentials.orphanSummary(adminUserId);
    expect(orphans).toEqual(['orphan', 'credential-org-a']);
    await expect(credentials.cleanupOrphans(adminUserId, orphans)).rejects.toThrow(
      'CODEX_CREDENTIAL_IN_USE'
    );
    await database.raw.execute(
      "UPDATE mar_agent_models SET credential=JSON_OBJECT('type','INLINE_API_KEY','value','fixture') WHERE id=?",
      [organizationModelId]
    );
    await credentials.cleanupOrphans(adminUserId, orphans);
    expect(await credentials.orphanSummary(adminUserId)).toBeUndefined();
    await database.raw.execute('UPDATE users SET enabled=1 WHERE id=?', [memberARecord.id]);
    expect((await credentials.list(memberARecord.id)).map((c) => c.id)).toEqual(['retained']);
    await test.step('credential document capacity failures preserve the last committed rows', async () => {
      const store = new CredentialDocumentStore(database.raw, Date.now);
      const entries = Array.from({ length: 257 }, (_, i) =>
        credential(
          'capacity-' + i,
          'Capacity ' + i,
          { ownerType: 'ORGANIZATION', ownerOrganizationId: 1 },
          now
        )
      );
      await store.mutate((doc) => {
        doc.credentials = entries.slice(0, 256);
      });
      await expect(
        store.mutate((doc) => {
          doc.credentials.push(entries[256]!);
        })
      ).rejects.toThrow('CODEX_CREDENTIAL_LIMIT_REACHED');
      await expect(
        store.mutate((doc) => {
          for (const item of doc.credentials) item.accessToken = 'x'.repeat(16384);
        })
      ).rejects.toThrow('CODEX_CREDENTIAL_STORE_LIMIT_REACHED');
      expect((await store.read()).credentials).toEqual(entries.slice(0, 256));
    });
    await test.step('connector grants lock their target before credentials, including a concurrent account deletion', async () => {
      const pool = database.raw;
      await pool.execute(
        "INSERT INTO users(id,username,role,organization_id,enabled,created_at,updated_at) VALUES(98765,'retired','MEMBER',1,0,1,1)"
      );
      await pool.execute(
        `INSERT INTO mar_agent_image_models(id,owner_type,owner_organization_id,name,package_id,config_version,config,enabled,default_enabled,revision,binding_revision,created_by,created_at,updated_at) VALUES ('lock-instance','ORGANIZATION',1,'Lock','custom-lock',1,JSON_OBJECT(),1,1,1,1,?,1,1)`,
        [adminUserId]
      );
      await saveCredentialDocument(database, {
        version: 3,
        credentials: [
          credential('doomed', 'Doomed', { ownerType: 'PERSONAL', ownerUserId: 98765 }, now),
          credential('keep', 'Keep', { ownerType: 'ORGANIZATION', ownerOrganizationId: 1 }, now)
        ]
      });
      const summary = await database.userDeletionSummary(98765);
      expect(summary?.credentials).toBe(1);
      const locked = Promise.withResolvers<void>(),
        targetRead = Promise.withResolvers<void>();
      const order: string[] = [];
      const observed = new Proxy(pool, {
        get(source, key) {
          if (key !== 'getConnection') return Reflect.get(source, key);
          return async () => {
            const connection = await source.getConnection();
            const execute = connection.execute.bind(connection);
            connection.execute = (async (sql: string, params: Parameters<typeof execute>[1]) => {
              const pending = execute(sql, params);
              if (
                sql.startsWith('SELECT username,organization_id,is_fixed_admin,enabled FROM users')
              ) {
                const result = await pending;
                locked.resolve();
                await targetRead.promise;
                return result;
              }
              if (sql.startsWith('SELECT organization_id FROM users WHERE id=? AND enabled=TRUE')) {
                order.push('target');
                targetRead.resolve();
              }
              if (
                sql.includes('INSERT INTO system_settings') &&
                sql.includes('mar_agent_credentials')
              )
                order.push('document');
              if (sql.includes('FROM mar_agent_image_models') && sql.includes('FOR UPDATE'))
                order.push('instance');
              if (sql.includes('INSERT INTO resource_grants')) order.push('grant');
              return pending;
            }) as typeof connection.execute;
            return connection;
          };
        }
      });
      const db = new MysqlServerDatabase(observed);
      const grants = new ResourceGrantService(db, authorization, credentials);
      const grant = (id: number) =>
        grants.createGrant(adminUserId, 'CONNECTOR', 'lock-instance', null, {
          targetType: 'USER',
          targetUserId: id
        });
      await grant(memberARecord.id);
      expect(order.slice(0, 4)).toEqual(['target', 'document', 'instance', 'grant']);
      order.length = 0;
      const deletion = db.deleteUser(98765, adminUserId, summary);
      await Promise.race([locked.promise, deletion]);
      const attempted = grant(98765).finally(() => targetRead.resolve());
      await Promise.all([
        expect(deletion).resolves.toEqual([]),
        expect(attempted).rejects.toThrow('USER_NOT_FOUND')
      ]);
      expect(order.filter((k) => k === 'document')).toHaveLength(1);
      expect((await credentials.list(adminUserId)).map((c) => c.id)).toEqual(['keep']);
      expect(await credentials.orphanSummary(adminUserId)).toBeUndefined();
      const [left] = await pool.execute(
        'SELECT id FROM resource_grants WHERE target_user_id=98765'
      );
      expect(left).toEqual([]);
      const [instances] = await pool.execute(
        "SELECT id FROM mar_agent_image_models WHERE id='lock-instance'"
      );
      expect(instances).toHaveLength(1);
    });
    expect(Number.isSafeInteger(adminUserId)).toBe(true);
  } finally {
    await Promise.all(contexts.map((value) => value.context.dispose()));
    await database.close();
    await server.close();
  }
});

test('Twenty-person team shares a template, suspends and moves a member, then absorbs their department', async () => {
  const server = await createEnterpriseTestServer('team-journey');
  const pool = mysql.createPool(server.databaseUrl);
  const database = new MysqlServerDatabase(pool);
  const admin = await login(
    server.baseURL,
    'admin',
    server.initialPassword,
    'TeamJourneyAdmin123!'
  );
  try {
    await writeJson(admin, 'POST', '/api/license/import', {
      document: createPlaywrightTestLicenseDocument()
    });
    const a = await createOrganization(admin, 'Design', 1),
      b = await createOrganization(admin, 'Engineering', 1);
    for (let i = 2; i <= 20; i++)
      await pool.execute(
        "INSERT INTO users(id,username,role,organization_id,created_at,updated_at) VALUES (?,?,'MEMBER',?,1,1)",
        [i, 'team-' + i, i === 2 ? a : b]
      );
    const owner = (id: number) => ({ ownerType: 'ORGANIZATION' as const, ownerOrganizationId: id });
    await saveCredentialDocument(database, {
      version: 3,
      credentials: [
        credential('design', 'Design', owner(a), Date.now()),
        credential('engineering', 'Engineering', owner(b), Date.now())
      ]
    });
    const first = await createModel(admin, 'design', 'Design', owner(a)),
      other = await createModel(admin, 'engineering', 'Engineering', owner(b));
    await pool.execute(
      "INSERT INTO nodes(id,owner_type,owner_organization_id,registered_address,metadata,created_at,updated_at) VALUES ('shared','ORGANIZATION',1,'test','{}',1,1)"
    );
    await pool.execute(
      "INSERT INTO workspaces(workspace_id,display_name,node_id,owner_type,owner_organization_id,registered_at) VALUES ('source','Source','shared','ORGANIZATION',1,1)"
    );
    await pool.execute(
      `INSERT INTO conversation_templates(id,source_node_id,source_workspace_id,name,normalized_name,description,status,draft_revision,draft_config,created_by_user_id,updated_by_user_id,created_at,updated_at) VALUES ('shared-tpl','shared','source','Shared','shared','','ACTIVE',1,'{"allowedModels":[]}',1,1,1,1),('design-tpl','shared','source','Design','design','','ACTIVE',1,'{"allowedModels":[]}',1,1,1,1)`
    );
    await pool.execute(
      "INSERT INTO environment_secrets(id,name,secret_value,scope,organization_id,visibility,owner_key,created_at,updated_at) VALUES ('design-secret','STYLE','fixture','ORGANIZATION',?,'PUBLIC',?,1,1)",
      [a, 'ORGANIZATION::' + a + ':']
    );
    await pool.execute(
      `INSERT INTO workspace_automations(id,node_id,workspace_id,owner_user_id,configuration,enabled,webhook_enabled,webhook_generation,revision,next_run_at,created_at,updated_at) VALUES ('paused','shared','source',2,'{}',1,0,0,1,?,1,1),('running','shared','source',3,'{}',1,0,0,1,?,1,1)`,
      [Date.now() + 86400000, Date.now() + 86400000]
    );
    await pool.execute(
      `INSERT INTO workspace_automation_runs(id,task_id,revision,due_at,trigger_key,admission_pending,snapshot,status) VALUES ('waiting','paused',1,1,'one',0,'{}','WAITING'),('admitted','paused',1,2,'two',1,'{}','SUBMITTING')`
    );
    const authorization = new AuthorizationService(database),
      credentials = new CodexCredentialService(database, {
        authorization,
        request: async () => {
          throw Error('No network');
        }
      });
    const resources = new ResourceAccessService(database, authorization, Date.now, credentials);
    const grants = new ResourceGrantService(database, authorization, credentials);
    const grant = (type: 'MODEL' | 'TEMPLATE', id: string, org: number) =>
      grants.createGrant(1, type, id, null, {
        targetType: 'ORGANIZATION',
        targetOrganizationId: org
      });
    await grant('MODEL', first, a);
    await grant('MODEL', other, b);
    await grant('TEMPLATE', 'shared-tpl', a);
    await grant('TEMPLATE', 'shared-tpl', b);
    await grant('TEMPLATE', 'design-tpl', a);
    expect(await resources.visibleModelIds(2, 'conversation')).toEqual([first]);
    expect(await resources.visibleModelIds(3, 'conversation')).toEqual([other]);
    const change = async (method: 'PATCH' | 'DELETE', path: string, data: object) => {
      const response = await admin.context.fetch(path, {
        method,
        headers: { 'x-csrf-token': admin.csrfToken },
        data
      });
      expect(response.status()).toBe(204);
    };
    const status = (enabled: boolean) =>
      change('PATCH', '/api/enterprise/users/2/status', { enabled });
    await status(false);
    const blocked = await admin.context.get('/api/management/users/2/deletion-summary');
    expect(blocked.status()).toBe(409);
    expect(await blocked.text()).toContain('SCHEDULE_ADMISSION_IN_PROGRESS');
    expect(await resources.visibleModelIds(2, 'conversation')).toEqual([]);
    await writeJson(admin, 'PATCH', '/api/enterprise/users/2/membership', {
      role: 'MEMBER',
      organizationId: b
    });
    const url = '/api/organizations/' + a;
    const preview = await admin.context.get(url + '/deletion-summary');
    expect(preview.status()).toBe(200);
    const { summary } = await preview.json();
    expect(summary).toMatchObject({
      parentId: 1,
      counts: { templates: 1, credentials: 1, publicSecrets: 1 },
      templates: [{ id: 'design-tpl', name: 'Design' }]
    });
    await change('DELETE', url, summary);
    await expect(credentials.update(1, 'design', { ownership: owner(a) })).rejects.toThrow(
      'CODEX_CREDENTIAL_SCOPE_FORBIDDEN'
    );
    expect((await credentials.list(1)).find((item) => item.id === 'design')?.ownership).toEqual(
      owner(1)
    );
    expect(
      (await pool.execute("SELECT owner_key FROM environment_secrets WHERE id='design-secret'"))[0]
    ).toEqual([{ owner_key: 'ORGANIZATION::1:' }]);
    await grant('TEMPLATE', 'design-tpl', b);
    await status(true);
    expect(await resources.visibleModelIds(2, 'conversation')).toEqual([other]);
    expect(await resources.visibleModelIds(3, 'conversation')).toEqual([other]);
    expect(
      (await pool.execute('SELECT id,enabled,revision FROM workspace_automations ORDER BY id'))[0]
    ).toEqual([
      { id: 'paused', enabled: 0, revision: 2 },
      { id: 'running', enabled: 1, revision: 1 }
    ]);
    expect(
      (await pool.execute('SELECT id,status FROM workspace_automation_runs ORDER BY id'))[0]
    ).toEqual([
      { id: 'admitted', status: 'SUBMITTING' },
      { id: 'waiting', status: 'SKIPPED' }
    ]);
  } finally {
    await admin.context.dispose();
    await database.close();
    await server.close();
  }
});

type CredentialOwnership =
  | { readonly ownerType: 'PERSONAL'; readonly ownerUserId: number }
  | { readonly ownerType: 'ORGANIZATION'; readonly ownerOrganizationId: number };

function credential(id: string, name: string, ownership: CredentialOwnership, now: number) {
  return {
    id,
    name,
    type: 'CODEX_OAUTH' as const,
    ownership,
    status: 'ACTIVE' as const,
    accessToken: `access-${id}`,
    refreshToken: `refresh-${id}`,
    accountId: `account-${id}`,
    accessTokenExpiresAt: now + 60 * 60 * 1000,
    lastRefreshAt: now,
    lastCheckedAt: now,
    proxy: null,
    revision: 1,
    createdAt: now,
    updatedAt: now
  };
}

async function createOrganization(
  actor: AuthenticatedContext,
  name: string,
  parentOrganizationId: number
): Promise<number> {
  const result = await writeJson<{ organization: { id: number } }>(
    actor,
    'POST',
    '/api/organizations',
    { name, parentOrganizationId },
    201
  );
  return result.organization.id;
}

async function createUser(
  actor: AuthenticatedContext,
  username: string,
  role: 'ORG_ADMIN' | 'MEMBER',
  organizationId: number
): Promise<{ readonly id: number; readonly temporaryPassword: string }> {
  const result = await writeJson<{
    user: { id: number };
    temporaryPassword: string;
  }>(actor, 'POST', '/api/enterprise/users', { username, role, organizationId }, 201);
  return { id: result.user.id, temporaryPassword: result.temporaryPassword };
}

async function createModel(
  actor: AuthenticatedContext,
  credentialId: string,
  name: string,
  ownership: { readonly ownerType: 'ORGANIZATION'; readonly ownerOrganizationId: number }
): Promise<string> {
  const result = await writeJson<{ model: { id: string } }>(
    actor,
    'POST',
    '/api/admin/mar-agent/models',
    {
      name,
      ownership,
      protocol: 'OPENAI_RESPONSES',
      baseUrl: 'https://chatgpt.com/backend-api/codex',
      credential: { type: 'CREDENTIAL_REF', credentialId },
      modelId: `${credentialId}-model`,
      contextWindowTokens: 200_000,
      maxOutputTokens: 16_384,
      inputCapabilities: ['TEXT'],
      outputCapabilities: ['TEXT'],
      reasoningEfforts: ['high'],
      defaultReasoningEffort: 'high',
      hostedWebSearch: false,
      responsesTransport: { transport: 'WEBSOCKET' },
      responsesPreviousResponseId: true,
      enabled: true,
      sortOrder: 0
    },
    201
  );
  return result.model.id;
}

async function saveCredentialDocument(
  database: MysqlServerDatabase,
  document: Readonly<Record<string, unknown>>
): Promise<void> {
  await database.raw.execute(
    `INSERT INTO system_settings (setting_key,setting_value,updated_at)
     VALUES ('mar_agent_credentials',CAST(? AS JSON),?)
     ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value),updated_at=VALUES(updated_at)`,
    [JSON.stringify(document), Date.now()]
  );
}

async function updateCredentialStatus(
  database: MysqlServerDatabase,
  credentialId: string,
  status: 'ACTIVE' | 'DEGRADED' | 'REAUTH_REQUIRED'
): Promise<void> {
  const [rows] = await database.raw.execute<mysql.RowDataPacket[]>(
    "SELECT setting_value FROM system_settings WHERE setting_key='mar_agent_credentials'"
  );
  const raw = rows[0]?.['setting_value'];
  const document = (
    typeof raw === 'string'
      ? JSON.parse(raw)
      : Buffer.isBuffer(raw)
        ? JSON.parse(raw.toString())
        : raw
  ) as { credentials: Array<Record<string, unknown>> };
  const target = document.credentials.find((value) => value['id'] === credentialId);
  if (target === undefined) throw new Error('CREDENTIAL_FIXTURE_NOT_FOUND');
  target['status'] = status;
  target['revision'] = Number(target['revision']) + 1;
  target['updatedAt'] = Date.now();
  await saveCredentialDocument(database, document);
}

async function credentialIds(context: APIRequestContext): Promise<readonly string[]> {
  const response = await context.get('/api/admin/mar-agent/codex-credentials');
  const body = await expectJson<{ credentials: Array<{ id: string }> }>(response, 200);
  return body.credentials.map((credential) => credential.id);
}

function resolveRuntime(
  service: RuntimeCredentialService,
  nodeId: string,
  ticket: RuntimeCredentialTicket,
  modelId: string
) {
  return service.resolve(nodeId, {
    ticket,
    modelId,
    runtimeScopeId: ticket.runtimeScopeId,
    executionId: 'credential-scope-execution',
    reason: 'REQUEST'
  });
}

async function login(
  baseURL: string,
  username: string,
  currentPassword: string,
  password: string
): Promise<AuthenticatedContext> {
  const bootstrap = await playwrightRequest.newContext({ baseURL });
  const loginResponse = await bootstrap.post('/api/auth/login', {
    data: { username, password: currentPassword }
  });
  const loginBody = await expectJson<{ csrfToken: string }>(loginResponse, 200);
  const loginCookie = responseCookie(loginResponse);
  await bootstrap.dispose();
  const passwordContext = await playwrightRequest.newContext({
    baseURL,
    extraHTTPHeaders: { cookie: loginCookie }
  });
  const changed = await passwordContext.post('/api/auth/change-password', {
    headers: { 'x-csrf-token': loginBody.csrfToken },
    data: { currentPassword, password }
  });
  const changedBody = await expectJson<{ csrfToken: string }>(changed, 200);
  const changedCookie = responseCookie(changed);
  await passwordContext.dispose();
  return {
    context: await playwrightRequest.newContext({
      baseURL,
      extraHTTPHeaders: { cookie: changedCookie }
    }),
    csrfToken: changedBody.csrfToken
  };
}

async function writeJson<T = unknown>(
  actor: AuthenticatedContext,
  method: 'POST' | 'PATCH',
  path: string,
  data: unknown,
  expectedStatus = 200
): Promise<T> {
  const response = await actor.context.fetch(path, {
    method,
    headers: { 'x-csrf-token': actor.csrfToken },
    data
  });
  return expectJson<T>(response, expectedStatus);
}

async function expectError(
  actor: AuthenticatedContext,
  method: 'POST' | 'PATCH',
  path: string,
  data: unknown,
  expectedStatus: number,
  code: string
): Promise<void> {
  const response = await actor.context.fetch(path, {
    method,
    headers: { 'x-csrf-token': actor.csrfToken },
    data
  });
  const body = await expectJson<{ error: { code: string } }>(response, expectedStatus);
  expect(body.error.code).toBe(code);
}

async function expectJson<T>(response: APIResponse, expectedStatus: number): Promise<T> {
  const body = (await response.json()) as T;
  expect(response.status(), JSON.stringify(body)).toBe(expectedStatus);
  return body;
}

function responseCookie(response: APIResponse): string {
  const raw = response.headers()['set-cookie'];
  if (raw === undefined) throw new Error('SESSION_COOKIE_MISSING');
  return raw.split(';', 1)[0]!;
}
