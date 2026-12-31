import { WorkspaceOperations } from '../../packages/server-core/src/workspace-operations.js';
import { PersonalAgentWake } from '../../packages/server-core/src/personal-agent-wake.js';
import { ConversationCollaborationService } from '../../packages/server-core/src/conversation-collaboration-service.js';
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import mysql, { type Pool } from 'mysql2/promise';
import { ConversationActivityService } from '../../packages/server-core/src/conversation-activity-service.js';
import { ConversationDirectoryService } from '../../packages/server-core/src/conversation-directory-service.js';
import {
  CORE_MYSQL_MIGRATIONS,
  CORE_MYSQL_SCHEMA
} from '../../packages/server-core/src/mysql-schema.js';
import {
  createPlaywrightTestDatabase,
  dropPlaywrightTestDatabase,
  resolvePlaywrightTestDatabase
} from './support/playwright-test-database.js';

type ConversationDirectoryChange = Parameters<ConversationDirectoryService['applyNodeChange']>[1];
type ConversationCreatedChange = Extract<ConversationDirectoryChange, { kind: 'created' }>;

async function withIsolatedDatabase(run: (pool: Pool) => Promise<void>): Promise<void> {
  const runId = process.env['MAR_TEST_RUN_ID'];
  if (!runId) throw new Error('MAR_TEST_RUN_ID_REQUIRED');
  const database = resolvePlaywrightTestDatabase(`conversation-directory-${runId}-${randomUUID()}`);
  await createPlaywrightTestDatabase(database);
  const pool = mysql.createPool(database.databaseUrl);
  try {
    await run(pool);
  } finally {
    await pool.end();
    await dropPlaywrightTestDatabase(database);
  }
}

async function seedOwners(db: mysql.PoolConnection) {
  await db.execute(
    "INSERT INTO users(id,username,enabled,is_fixed_admin,created_at,updated_at) VALUES(71,'owner',1,0,1,1),(72,'other',1,0,1,1)"
  );
}

async function installDirectory(db: mysql.PoolConnection) {
  await db.query(CORE_MYSQL_SCHEMA.users!);
  await seedOwners(db);
  for (const table of [
    'conversation_projects',
    'conversation_directory',
    'conversation_directory_tombstones',
    'conversation_create_intents',
    'work_subscriptions',
    'conversation_memory_sources'
  ])
    await db.query(CORE_MYSQL_SCHEMA[table]!);
}

function created(
  conversationId: string,
  clientRequestId: string,
  templateId: string,
  createdAt: number
): ConversationCreatedChange {
  return {
    kind: 'created',
    userId: 71,
    conversationId,
    version: 1,
    templateId,
    clientRequestId,
    templateName: templateId,
    createdAt
  };
}

test('Personal Agent bindings default to disabled and survive baseline retry', async () => {
  await withIsolatedDatabase(async (pool) => {
    const connection = await pool.getConnection();
    try {
      await CORE_MYSQL_MIGRATIONS[0].up(connection);
      await connection.execute(
        'INSERT INTO personal_agents(user_id,revision,node_id,conversation_id) VALUES (71,2,?,?)',
        ['Node-A', 'Conversation-A']
      );
      await CORE_MYSQL_MIGRATIONS[0].up(connection);
      const [migrated] = await connection.execute(
        'SELECT revision,node_id,conversation_id,auto_handle,auto_revision FROM personal_agents WHERE user_id=71'
      );
      expect((migrated as Record<string, unknown>[])[0]).toMatchObject({
        revision: 2,
        node_id: 'Node-A',
        conversation_id: 'Conversation-A',
        auto_handle: 0,
        auto_revision: 0
      });

      await connection.execute(
        'UPDATE personal_agents SET auto_handle=1,auto_revision=7 WHERE user_id=71'
      );
      await CORE_MYSQL_MIGRATIONS[0].up(connection);
      const [preserved] = await connection.execute(
        'SELECT auto_handle,auto_revision FROM personal_agents WHERE user_id=71'
      );
      expect((preserved as Record<string, unknown>[])[0]).toMatchObject({
        auto_handle: 1,
        auto_revision: 7
      });
    } finally {
      connection.release();
    }
  });
});

test('Collaboration is scoped to a directory entry and cannot survive revocation or PA promotion', async () => {
  await withIsolatedDatabase(async (pool) => {
    const db = await pool.getConnection();
    try {
      await CORE_MYSQL_MIGRATIONS[0].up(db);
      await seedOwners(db);
      await db.execute(
        `INSERT INTO conversation_directory (user_id,node_id,conversation_id,template_id,template_name,title,title_source,created_at,last_activity_at,updated_at,source_version,directory_version) VALUES (71,'n','c','tpl','A','keep','CUSTOM',1,1,1,1,1)`
      );
      const migration = CORE_MYSQL_MIGRATIONS.find((step) => step.version === 85)!;
      await migration.up(db);
      await migration.up(db);
    } finally {
      db.release();
    }
    const directory = new ConversationDirectoryService(
      pool,
      async () => true,
      () => {}
    );
    const actor = { userId: 71 };
    const target = { nodeId: 'n', conversationId: 'c' };
    const received: unknown[] = [];
    const wake: PersonalAgentWake = new PersonalAgentWake(
      pool,
      {
        submit: async (input: unknown) => {
          received.push(input);
          return true;
        }
      } as never,
      async () => revision(),
      (node, input) => service.invoke(node, input)
    );
    let authorized = true;
    let workspaceAllowed = true;
    const service: ConversationCollaborationService = new ConversationCollaborationService(
      pool,
      async () => authorized,
      new WorkspaceOperations({
        requestNode: async (
          _node: string,
          _operation: string,
          data: { clientMessageId: string }
        ) => ({
          view: 'turn',
          workspaceId: 'w',
          sessionId: 's',
          turnId: 'turn',
          status: 'SUCCEEDED',
          clientMessageId: data.clientMessageId,
          text: 'verified',
          truncated: false
        }),
        workspaces: async () => [{ id: 'w' }],

        canUseWorkspace: async () => workspaceAllowed,
        nodes: async () => [],
        wake: () => wake
      } as never)
    );
    const revision = () => service.revision(71, target);
    const invoke = (revision: number) =>
      service.invoke('n', {
        ...actor,
        source: 'MANUAL',
        conversationId: 'c',
        revision,
        command: { action: 'nodes' }
      });
    const toggle = (agentCollaboration: boolean) =>
      directory.updateConversation(actor, 'n', 'c', { agentCollaboration });
    expect(await revision()).toBeUndefined();
    expect((await toggle(true)).agentCollaboration).toBe(true);
    const before = (await revision())!;
    expect(await invoke(before)).toEqual({ nodes: [], truncated: false });
    const origin = {
      userId: 71,
      sourceNode: 'n',
      conversationId: 'c',
      revision: before,
      messageId: 'source'
    };
    const follow = async (clientMessageId: string) => {
      const input = { origin, workspaceId: 'w', sessionId: 's', clientMessageId };
      return wake.bind(await wake.register('producer', input), 'producer', input);
    };
    const list = async () => (await wake.list(origin, async () => [{ id: 'w' }])).subscriptions;
    const result = await follow('done');
    await wake.subscriptions.signal('producer', result.subscriptionId);
    wake.subscriptions.start();
    try {
      await expect.poll(list).toHaveLength(0);
      expect(received).toEqual([
        expect.objectContaining({
          channel: 'WORK_SUBSCRIPTION',
          nodeId: 'n',
          conversationId: 'c',
          revision: before,
          messageId: result.subscriptionId,
          prompt: expect.stringContaining('verified')
        })
      ]);
    } finally {
      await wake.subscriptions.close();
    }
    const queued = () =>
      service.invoke('n', {
        ...actor,
        source: 'MANUAL',
        conversationId: 'c',
        revision: before,
        command: { action: 'receipt.check', subscriptionId: result.subscriptionId }
      });
    expect(await queued()).toEqual({ allowed: true });
    await follow('one');
    workspaceAllowed = false;
    await service.revalidate({ userId: 71, nodeId: 'producer', workspaceId: 'other' });
    expect(await list()).toHaveLength(1);
    expect(await queued()).toEqual({ allowed: false });
    await service.revalidate({ userId: 71, nodeId: 'producer', workspaceId: 'w' });
    workspaceAllowed = true;
    await service.revalidate({ userId: 71, nodeId: 'producer', workspaceId: 'w' });
    expect(await list()).toHaveLength(0);
    expect(await queued()).toEqual({ allowed: false });
    await follow('two');
    authorized = false;
    await service.revalidate({ templateId: 'tpl' });
    authorized = true;
    expect(await list()).toHaveLength(0);
    expect(await directory.autoTarget(71)).toBeUndefined();
    expect((await directory.personalAgent(actor)).bound).toBe(false);
    const late = await follow('late');
    await toggle(false);
    // Revoked subscriptions must not occupy the shared account cap until their TTL.
    expect(await wake.subscriptions.list(71, 'pa.completion')).toHaveLength(0);
    await expect(invoke(before)).rejects.toThrow('RESOURCE_ACCESS_DENIED');
    await toggle(true);
    const after = (await revision())!;
    expect(after).not.toBe(before);
    await expect(follow('delayed')).rejects.toThrow('RESOURCE_ACCESS_DENIED');
    expect(await wake.subscriptions.list(71, 'pa.completion')).toHaveLength(0);
    await wake.subscriptions.signal('producer', late.subscriptionId);
    wake.subscriptions.start();
    try {
      await expect.poll(list).toHaveLength(0);
      expect(received).toHaveLength(1);
    } finally {
      await wake.subscriptions.close();
    }
    await expect(invoke(before)).rejects.toThrow('RESOURCE_ACCESS_DENIED');
    const pa = await directory.setPersonalAgent(actor, { revision: 0, target });
    expect(pa.item).toMatchObject({ agentCollaboration: false, title: 'keep' });
    await expect(invoke(after)).rejects.toThrow('RESOURCE_ACCESS_DENIED');
    await expect(toggle(true)).rejects.toThrow('PERSONAL_AGENT_REVISION_CONFLICT');
    expect(await invoke(pa.revision)).toMatchObject({ nodes: [] });
    await directory.setPersonalAgent(actor, { revision: pa.revision, target: null });
    expect(await revision()).toBeUndefined();
    await expect(invoke(pa.revision)).rejects.toThrow('RESOURCE_ACCESS_DENIED');
  });
});

test('Core persists scoped conversation projects and applies ordered directory changes', async () => {
  await withIsolatedDatabase(async (pool) => {
    const connection = await pool.getConnection();
    try {
      // Project deletion clears scoped memory as well as updating the directory.
      await CORE_MYSQL_MIGRATIONS[0].up(connection);
      await CORE_MYSQL_MIGRATIONS.find((step) => step.version === 84)!.up(connection);
      await CORE_MYSQL_MIGRATIONS.find((step) => step.version === 85)!.up(connection);
      await seedOwners(connection);
    } finally {
      connection.release();
    }

    const pushes: { readonly userId: number; readonly message: object }[] = [];
    let authorizationPause: (() => Promise<void>) | undefined;
    const allowed = async (userId: number, nodeId: string, templateId: string) => {
      const pause = authorizationPause;
      authorizationPause = undefined;
      await pause?.();
      return userId === 71 && nodeId === 'Node-A' && templateId !== 'template-denied';
    };
    let clock = 100;
    const activity = new ConversationActivityService(
      { assertCanUse: async () => ({ nodeId: 'Node-A' }) } as never,
      () => {}
    );
    const directory = new ConversationDirectoryService(
      pool,
      allowed,
      (userId, message) => pushes.push({ userId, message }),
      () => ++clock,
      undefined,
      activity
    );
    const actor = { userId: 71 };

    const abandoned = await directory.createProject(actor, { name: '  Temporary  ' });
    expect(abandoned.name).toBe('Temporary');
    await directory.prepareCreate(actor, 'Node-A', {
      clientRequestId: 'Request-A',
      templateId: 'template-a',
      projectId: abandoned.id
    });
    await directory.deleteProject(actor, abandoned.id);
    // An admitted request retains its original target after project deletion.
    await directory.prepareCreate(actor, 'Node-A', {
      clientRequestId: 'Request-A',
      templateId: 'template-a',
      projectId: abandoned.id
    });
    await expect(
      directory.prepareCreate(actor, 'Node-A', {
        clientRequestId: 'Request-A',
        templateId: 'template-b',
        projectId: abandoned.id
      })
    ).rejects.toThrow('CONVERSATION_CREATE_INTENT_CONFLICT');

    const project = await directory.createProject(actor, { name: 'Work' });
    const archive = await directory.createProject(actor, { name: 'Archive' });
    const pinnedArchive = await directory.updateProject(actor, archive.id, { pinned: true });
    expect(pinnedArchive.pinnedAt).not.toBeNull();
    expect(await directory.updateProject(actor, archive.id, { pinned: true })).toMatchObject({
      pinnedAt: pinnedArchive.pinnedAt
    });
    await expect(directory.createProject(actor, { name: 'Work' })).rejects.toThrow(
      'CONVERSATION_PROJECT_NAME_CONFLICT'
    );

    const conversationA = created('Conversation-A', 'Request-A', 'template-a', 10);
    await expect(directory.applyNodeChange('node-a', conversationA)).rejects.toThrow(
      'CONVERSATION_NOT_AUTHORIZED'
    );
    await expect(
      directory.applyNodeChange('Node-A', {
        ...conversationA,
        clientRequestId: 'request-a'
      })
    ).rejects.toThrow('CONVERSATION_NOT_AUTHORIZED');
    const itemA = await directory.applyNodeChange('Node-A', conversationA);
    expect(itemA).toMatchObject({
      id: 'Conversation-A',
      projectId: null,
      title: 'New conversation',
      titleSource: 'DEFAULT',
      directoryVersion: 1,
      activity: { status: 'IDLE', version: 0, updatedAt: 0 }
    });
    const afterCreatePushCount = pushes.length;
    await expect(
      directory.applyNodeChange('Node-A', {
        ...conversationA,
        conversationId: 'conversation-a'
      })
    ).rejects.toThrow('CONVERSATION_CREATE_INTENT_CONFLICT');
    const replayedCreate = await directory.applyNodeChange('Node-A', conversationA);
    expect(replayedCreate?.id).toBe('Conversation-A');
    expect(replayedCreate?.directoryVersion).toBe(1);
    expect(pushes).toHaveLength(afterCreatePushCount);

    await directory.prepareCreate(actor, 'Node-A', {
      clientRequestId: 'Request-B',
      templateId: 'template-a',
      projectId: project.id
    });
    const conversationB = created('Conversation-B', 'Request-B', 'template-a', 11);
    await directory.applyNodeChange('Node-A', conversationB);
    await directory.prepareCreate(actor, 'Node-A', {
      clientRequestId: 'Request-C',
      templateId: 'template-a',
      projectId: project.id
    });
    const conversationC = created('Conversation-C', 'Request-C', 'template-a', 12);
    await directory.applyNodeChange('Node-A', conversationC);
    await directory.prepareCreate(actor, 'Node-A', {
      clientRequestId: 'Request-D',
      templateId: 'template-denied',
      projectId: project.id
    });
    await directory.applyNodeChange(
      'Node-A',
      created('Conversation-D', 'Request-D', 'template-denied', 13)
    );

    const running = { status: 'RUNNING', version: 1, updatedAt: 100 };
    await activity.consume('Node-A', {
      ...actor,
      templateId: 'template-a',
      conversationId: 'Conversation-A',
      activity: running
    });
    const moved = await directory.updateConversation(actor, 'Node-A', 'Conversation-A', {
      projectId: project.id
    });
    expect(moved.activity).toEqual(running);
    expect(pushes.at(-1)?.message).toMatchObject({ item: { activity: running } });

    const firstProjectPage = await directory.listProjects(actor, { limit: 1 });
    expect(firstProjectPage.items[0]?.id).toBe(archive.id);
    expect(firstProjectPage.nextCursor).not.toBeNull();
    await expect(
      directory.listProjects(actor, { limit: 2, cursor: firstProjectPage.nextCursor! })
    ).rejects.toThrow('CONVERSATION_INPUT_INVALID');
    await expect(
      directory.listProjects({ userId: 72 }, { limit: 1, cursor: firstProjectPage.nextCursor! })
    ).rejects.toThrow('CONVERSATION_INPUT_INVALID');
    const secondProjectPage = await directory.listProjects(actor, {
      limit: 1,
      cursor: firstProjectPage.nextCursor!
    });
    expect(secondProjectPage.items[0]?.id).toBe(project.id);
    expect(secondProjectPage.nextCursor).toBeNull();
    await expect(directory.listProjects({ userId: 72 }, { limit: 10 })).resolves.toMatchObject({
      items: [],
      nextCursor: null
    });
    await expect(directory.deleteProject({ userId: 72 }, project.id)).rejects.toThrow(
      'CONVERSATION_PROJECT_NOT_FOUND'
    );

    const matched = await directory.list(actor, { query: 'ConVerSation', limit: 1 });
    expect(matched.items).toHaveLength(1);
    expect(matched.nextCursor).not.toBeNull();
    await expect(
      directory.list(actor, { query: 'other', limit: 1, cursor: matched.nextCursor! })
    ).rejects.toThrow('CONVERSATION_INPUT_INVALID');
    const nextMatch = await directory.list(actor, {
      query: 'ConVerSation',
      limit: 1,
      cursor: matched.nextCursor!
    });
    expect(nextMatch.items[0]?.id).not.toBe(matched.items[0]?.id);
    await expect(directory.list(actor, { limit: 1, cursor: matched.nextCursor! })).rejects.toThrow(
      'CONVERSATION_INPUT_INVALID'
    );
    const allMatches = await directory.list(actor, { query: 'conversation', limit: 10 });
    expect(allMatches.items.map((item) => item.id).sort()).toEqual([
      'Conversation-A',
      'Conversation-B',
      'Conversation-C'
    ]);
    expect(allMatches.projects?.map((item) => item.id)).toContain(project.id);
    expect((await directory.list(actor, { query: '%_', limit: 10 })).items).toEqual([]);
    expect(
      (await directory.list({ userId: 72 }, { query: 'conversation', limit: 10 })).items
    ).toEqual([]);

    const firstDirectoryPage = await directory.list(actor, {
      limit: 2,
      scope: 'project',
      projectId: project.id
    });
    expect(firstDirectoryPage.items).toHaveLength(2);
    expect(firstDirectoryPage.items.every((item) => item.templateId === 'template-a')).toBe(true);
    expect(firstDirectoryPage.nextCursor).not.toBeNull();
    await expect(
      directory.list(actor, {
        limit: 1,
        scope: 'project',
        projectId: project.id,
        cursor: firstDirectoryPage.nextCursor!
      })
    ).rejects.toThrow('CONVERSATION_INPUT_INVALID');
    await expect(
      directory.list(actor, {
        limit: 2,
        scope: 'ungrouped',
        cursor: firstDirectoryPage.nextCursor!
      })
    ).rejects.toThrow('CONVERSATION_INPUT_INVALID');
    await expect(
      directory.list({ userId: 72 }, { limit: 2, cursor: firstDirectoryPage.nextCursor! })
    ).rejects.toThrow('CONVERSATION_INPUT_INVALID');
    const secondDirectoryPage = await directory.list(actor, {
      limit: 2,
      scope: 'project',
      projectId: project.id,
      cursor: firstDirectoryPage.nextCursor!
    });
    expect(secondDirectoryPage.items.map((item) => item.id)).toEqual(['Conversation-A']);
    expect(secondDirectoryPage.items[0]?.activity).toEqual(running);
    activity.disconnect('Node-A');
    expect(
      (await directory.getLocation(actor, 'Node-A', 'Conversation-A')).conversation.activity.status
    ).toBe('IDLE');
    expect(secondDirectoryPage.nextCursor).toBeNull();
    await expect(directory.list({ userId: 72 }, { limit: 10 })).resolves.toMatchObject({
      items: [],
      nextCursor: null
    });
    await expect(directory.getLocation({ userId: 72 }, 'Node-A', 'Conversation-A')).rejects.toThrow(
      'CONVERSATION_NOT_FOUND'
    );

    await directory.prepareCreate(actor, 'Node-A', {
      clientRequestId: 'Request-E',
      templateId: 'template-a',
      projectId: project.id
    });
    await directory.prepareCreate(actor, 'Node-A', {
      clientRequestId: 'Request-F',
      templateId: 'template-a',
      projectId: project.id
    });
    await directory.cancelCreate(actor, 'Node-A', 'Request-E');
    await expect(
      directory.applyNodeChange('Node-A', created('Conversation-E', 'Request-E', 'template-a', 14))
    ).rejects.toThrow('CONVERSATION_NOT_AUTHORIZED');
    const conversationF = await directory.applyNodeChange(
      'Node-A',
      created('Conversation-F', 'Request-F', 'template-a', 15)
    );
    expect(conversationF?.id).toBe('Conversation-F');
    expect(conversationF?.projectId).toBe(project.id);
    await directory.cancelCreate(actor, 'Node-A', 'Request-F');
    await expect(
      directory.prepareCreate(actor, 'Node-A', {
        clientRequestId: 'Request-F',
        templateId: 'template-b',
        projectId: project.id
      })
    ).rejects.toThrow('CONVERSATION_CREATE_INTENT_CONFLICT');
    await directory.removeConversation(actor, 'Node-A', 'Conversation-F');

    // One rejected retry must not erase an earlier attempt whose outcome is unknown.
    const retry = {
      clientRequestId: 'Request-Retry',
      templateId: 'template-a',
      projectId: project.id
    };
    await directory.prepareCreate(actor, 'Node-A', retry);
    await directory.prepareCreate(actor, 'Node-A', retry);
    await directory.cancelCreate(actor, 'Node-A', retry.clientRequestId);
    const recovered = await directory.applyNodeChange(
      'Node-A',
      created('Conversation-Retry', retry.clientRequestId, retry.templateId, 16)
    );
    expect(recovered?.projectId).toBe(project.id);
    await directory.removeConversation(actor, 'Node-A', 'Conversation-Retry');

    const failed = { ...retry, clientRequestId: 'Request-Failed' };
    await directory.prepareCreate(actor, 'Node-A', failed);
    await directory.prepareCreate(actor, 'Node-A', failed);
    await Promise.all([
      directory.cancelCreate(actor, 'Node-A', failed.clientRequestId),
      directory.cancelCreate(actor, 'Node-A', failed.clientRequestId)
    ]);
    await expect(
      directory.applyNodeChange(
        'Node-A',
        created('Conversation-Failed', failed.clientRequestId, failed.templateId, 17)
      )
    ).rejects.toThrow('CONVERSATION_NOT_AUTHORIZED');

    const version2: ConversationDirectoryChange = {
      userId: 71,
      conversationId: 'Conversation-A',
      version: 2,
      templateId: 'template-a',
      kind: 'title',
      title: 'Temporary title',
      final: false
    };
    await expect(
      directory.applyNodeChange('Node-A', { ...version2, templateId: 'template-b' })
    ).rejects.toThrow('CONVERSATION_TEMPLATE_CONFLICT');
    await expect(directory.applyNodeChange('Node-A', { ...version2, version: 3 })).rejects.toThrow(
      'CONVERSATION_CHANGE_VERSION_GAP'
    );
    await directory.applyNodeChange('Node-A', version2);
    await directory.applyNodeChange('Node-A', {
      ...version2,
      version: 3,
      title: 'Final title',
      final: true
    });
    await directory.applyNodeChange('Node-A', {
      ...version2,
      version: 4,
      title: 'Late temporary title',
      final: false
    });
    const manuallyUpdated = await directory.updateConversation(actor, 'Node-A', 'Conversation-A', {
      title: 'Manual title',
      pinned: true,
      projectId: project.id
    });
    expect(manuallyUpdated).toMatchObject({
      title: 'Manual title',
      titleSource: 'CUSTOM',
      projectId: project.id,
      pinnedAt: expect.any(Number)
    });
    // The newest denied item and the older pin cannot become the initial selection.
    await expect(directory.list(actor, { scope: 'latest', limit: 1 })).resolves.toMatchObject({
      items: [{ id: 'Conversation-C', projectId: project.id }],
      nextCursor: null
    });
    await expect(directory.list(actor, { scope: 'latest', limit: 2 })).rejects.toThrow(
      'CONVERSATION_INPUT_INVALID'
    );
    const recent = await directory.list(actor, { scope: 'recent', limit: 2 });
    expect(recent.items.map((item) => item.id)).toEqual(['Conversation-C', 'Conversation-B']);
    expect(recent.projects).toEqual([project]);
    expect(recent.nextCursor).not.toBeNull();
    const older = await directory.list(actor, {
      scope: 'recent',
      limit: 2,
      cursor: recent.nextCursor!
    });
    expect(older.items.map((item) => item.id)).toEqual(['Conversation-A']);
    // A newer activity on an older chat changes both latest and the unpinned cursor boundary.
    await directory.applyNodeChange('Node-A', {
      userId: 71,
      conversationId: 'Conversation-B',
      version: 2,
      templateId: 'template-a',
      kind: 'activity',
      lastActivityAt: 40
    });
    const reordered = await directory.list(actor, {
      scope: 'project',
      projectId: project.id,
      limit: 2
    });
    expect(reordered.items.map((item) => item.id)).toEqual(['Conversation-A', 'Conversation-B']);
    expect(reordered.nextCursor).not.toBeNull();
    const tail = await directory.list(actor, {
      scope: 'project',
      projectId: project.id,
      limit: 2,
      cursor: reordered.nextCursor!
    });
    expect(tail.items.map((item) => item.id)).toEqual(['Conversation-C']);
    expect(tail.nextCursor).toBeNull();
    await expect(directory.list(actor, { scope: 'latest', limit: 1 })).resolves.toMatchObject({
      items: [{ id: 'Conversation-B' }],
      nextCursor: null
    });
    const location = await directory.getLocation(actor, 'Node-A', 'Conversation-A');
    expect(location.project?.id).toBe(project.id);
    await directory.applyNodeChange('Node-A', {
      ...version2,
      version: 5,
      title: 'Node cannot replace custom title',
      final: true
    });
    await directory.applyNodeChange('Node-A', {
      userId: 71,
      conversationId: 'Conversation-A',
      version: 6,
      templateId: 'template-a',
      kind: 'activity',
      lastActivityAt: 50
    });
    const switched = await directory.applyNodeChange('Node-A', {
      userId: 71,
      conversationId: 'Conversation-A',
      version: 7,
      templateId: 'template-b',
      kind: 'template',
      previousTemplateId: 'template-a',
      templateName: 'Template B'
    });
    expect(switched).toMatchObject({
      templateId: 'template-b',
      title: 'Manual title',
      lastActivityAt: 50
    });
    await expect(
      directory.applyNodeChange('Node-A', {
        ...version2,
        version: 8,
        templateId: 'template-a',
        title: 'Stale template title'
      })
    ).rejects.toThrow('CONVERSATION_TEMPLATE_CONFLICT');
    await expect(
      directory.applyNodeChange('Node-A', {
        userId: 71,
        conversationId: 'Conversation-A',
        version: 8,
        templateId: 'template-a',
        kind: 'deleted'
      })
    ).rejects.toThrow('CONVERSATION_TEMPLATE_CONFLICT');

    await directory.removeConversation(actor, 'Node-A', 'Conversation-A');
    const afterUserDelete = pushes.length;
    await directory.removeConversation(actor, 'Node-A', 'Conversation-A');
    expect(pushes).toHaveLength(afterUserDelete);
    expect(pushes.at(-1)?.message).toMatchObject({ type: 'conversation.directory', item: null });
    await expect(
      directory.applyNodeChange('Node-A', {
        userId: 71,
        conversationId: 'Conversation-A',
        version: 9,
        templateId: 'template-b',
        kind: 'activity',
        lastActivityAt: 100
      })
    ).rejects.toThrow('CONVERSATION_CHANGE_VERSION_GAP');
    expect(
      await directory.applyNodeChange('Node-A', {
        userId: 71,
        conversationId: 'Conversation-A',
        version: 8,
        templateId: 'template-b',
        kind: 'deleted'
      })
    ).toBeNull();
    expect(await directory.applyNodeChange('Node-A', conversationA)).toBeNull();

    const expiringProjectPage = await directory.listProjects(actor, { limit: 1 });
    const expiringDirectoryPage = await directory.list(actor, { limit: 1 });
    expect(expiringProjectPage.nextCursor).not.toBeNull();
    expect(expiringDirectoryPage.nextCursor).not.toBeNull();
    clock += 24 * 60 * 60 * 1000;
    await expect(
      directory.listProjects(actor, { limit: 1, cursor: expiringProjectPage.nextCursor! })
    ).rejects.toThrow('CONVERSATION_INPUT_INVALID');
    await expect(
      directory.list(actor, {
        limit: 1,
        cursor: expiringDirectoryPage.nextCursor!
      })
    ).rejects.toThrow('CONVERSATION_INPUT_INVALID');

    const raceProject = await directory.createProject(actor, { name: 'Location race' });
    await directory.prepareCreate(actor, 'Node-A', {
      clientRequestId: 'Request-Race',
      templateId: 'template-a',
      projectId: raceProject.id
    });
    await directory.applyNodeChange(
      'Node-A',
      created('Conversation-Race', 'Request-Race', 'template-a', 16)
    );
    let signalAuthorizationStarted!: () => void;
    const authorizationStarted = new Promise<void>((resolve) => {
      signalAuthorizationStarted = resolve;
    });
    let releaseAuthorization!: () => void;
    const authorizationGate = new Promise<void>((resolve) => {
      releaseAuthorization = resolve;
    });
    authorizationPause = async () => {
      signalAuthorizationStarted();
      await authorizationGate;
    };
    const locationRead = directory.getLocation(actor, 'Node-A', 'Conversation-Race');
    try {
      await authorizationStarted;
      await directory.deleteProject(actor, raceProject.id);
    } finally {
      authorizationPause = undefined;
      releaseAuthorization();
    }
    const racedLocation = await locationRead;
    expect(racedLocation.conversation.projectId).toBe(raceProject.id);
    expect(racedLocation.project?.id).toBe(raceProject.id);
    await directory.removeConversation(actor, 'Node-A', 'Conversation-Race');

    const directoryPushCount = pushes.filter(
      ({ message }) => (message as { type?: string }).type === 'conversation.directory'
    ).length;
    await directory.deleteProject(actor, project.id);
    expect(
      pushes.filter(
        ({ message }) => (message as { type?: string }).type === 'conversation.directory'
      )
    ).toHaveLength(directoryPushCount);
    expect(pushes.at(-1)?.message).toMatchObject({
      type: 'conversation.project',
      projectId: project.id,
      operation: 'deleted'
    });
    const ungrouped = await directory.list(actor, { limit: 10, scope: 'ungrouped' });
    expect(ungrouped.items.map((item) => item.id)).toEqual(['Conversation-B', 'Conversation-C']);
  });
});

test('Fork titles are numbered once across retries, nested copies and automatic title events', async () => {
  await withIsolatedDatabase(async (pool) => {
    const db = await pool.getConnection();
    try {
      await installDirectory(db);
    } finally {
      db.release();
    }
    const directory = new ConversationDirectoryService(
      pool,
      async () => true,
      () => {}
    );
    const actor = { userId: 71 };
    const node = 'Node-A';
    async function create(id: string, source?: string) {
      await directory.prepareCreate(actor, node, { clientRequestId: id, templateId: 'template-a' });
      return directory.applyNodeChange(node, {
        ...created(id, id, 'template-a', 1),
        ...(source ? { forkSourceId: source } : {})
      });
    }
    await create('original');
    await directory.updateConversation(actor, node, 'original', { title: 'Research' });
    await directory.prepareCreate(actor, node, {
      clientRequestId: 'one',
      templateId: 'template-a'
    });
    const fork = { ...created('one', 'one', 'template-a', 1), forkSourceId: 'original' };
    // Warm both connections so the HTTP confirmation and outbox delivery race on first insert.
    const connections = await Promise.all([pool.getConnection(), pool.getConnection()]);
    for (const connection of connections) connection.release();
    const confirmations = await Promise.all([
      directory.applyNodeChange(node, fork),
      directory.applyNodeChange(node, fork)
    ]);
    expect(confirmations[0]).toMatchObject({ id: 'one', title: 'Research (Copy 1)' });
    expect(confirmations[1]).toEqual(confirmations[0]);
    expect((await create('one', 'original'))?.title).toBe('Research (Copy 1)');
    expect((await create('two', 'one'))?.title).toBe('Research (Copy 2)');
    expect(
      (
        await directory.applyNodeChange(node, {
          kind: 'title',
          userId: 71,
          templateId: 'template-a',
          conversationId: 'two',
          version: 2,
          title: 'Override',
          final: true
        })
      )?.title
    ).toBe('Research (Copy 2)');

    // Distinct requests can also land in the same directory index gap.
    const siblings = ['original', 'original', 'one'].map((forkSourceId, index) => {
      const id = `sibling-${index}`;
      return {
        ...created(id, id, 'template-a', 2),
        forkSourceId
      };
    });
    for (const { clientRequestId, templateId } of siblings)
      await directory.prepareCreate(actor, node, { clientRequestId, templateId });
    const copies = await Promise.all(
      siblings.map((change) => directory.applyNodeChange(node, change))
    );
    expect(copies.map((item) => item?.title).sort()).toEqual([
      'Research (Copy 3)',
      'Research (Copy 4)',
      'Research (Copy 5)'
    ]);
  });
});

test('Quick Open ranks authorized title hits before paging without changing history order', async () => {
  await withIsolatedDatabase(async (pool) => {
    const db = await pool.getConnection();
    try {
      await installDirectory(db);
    } finally {
      db.release();
    }
    const directory = new ConversationDirectoryService(
      pool,
      async (_user, _node, template) => template !== 'hidden',
      () => {}
    );
    const actor = { userId: 71 };
    // The exact match predates an entire page of newer hits. Denied hits span an internal scan batch.
    const rows = [
      ['literal', '100%!_done', 1, null, 'ok'],
      ['exact', 'CAFE', 1, null, 'ok'],
      ['prefix', 'Cafe project', 2, null, 'ok'],
      ['accent', 'Café', 50, null, 'ok'],
      ...Array.from({ length: 30 }, (_, i) => [
        'part-' + i,
        'my cafe ' + i,
        10 + i,
        i === 0 ? 100 : null,
        'ok'
      ]),
      ...Array.from({ length: 101 }, (_, i) => ['hidden-' + i, 'cafe', 60 + i, null, 'hidden'])
    ];
    await pool.query(
      'INSERT INTO conversation_directory (user_id,node_id,conversation_id,title,last_activity_at,pinned_at,template_id,template_name,title_source,created_at,updated_at,source_version,directory_version) VALUES ?',
      [rows.map((row) => [71, 'node', ...row, 'Assistant', 'CUSTOM', 1, 1, 1, 1])]
    );
    const request = { query: 'cafe', limit: 20 };
    const history = await directory.list(actor, request);
    expect(history.items[0]?.id).toBe('part-0');
    expect(history.items[0]).not.toHaveProperty('score');
    const quick = { ...request, scope: 'quick-open' as const };
    for (const query of ['%', '_', '!', '%!_']) {
      const literal = await directory.list(actor, { ...quick, query });
      expect(literal.items.map((item) => item.id)).toEqual(['literal']);
    }
    const upper = await directory.list(actor, { ...quick, query: 'CAFE', limit: 1 });
    expect(upper.items[0]).toMatchObject({ id: 'exact', score: 1000 });
    const next = await directory.list(actor, {
      ...quick,
      query: 'CAFE',
      limit: 1,
      cursor: upper.nextCursor!
    });
    expect(next.items[0]).toMatchObject({ id: 'prefix', score: 700 });
    const first = await directory.list(actor, quick);
    expect(first.items.slice(0, 4).map((item) => [item.id, item.score])).toEqual([
      ['exact', 1000],
      ['prefix', 700],
      ['accent', 500],
      ['part-29', 500]
    ]);
    expect(first.items).toHaveLength(20);
    expect(first.nextCursor).not.toBeNull();
    await expect(directory.list(actor, { ...request, cursor: first.nextCursor! })).rejects.toThrow(
      'CONVERSATION_INPUT_INVALID'
    );
    const rest = await directory.list(actor, { ...quick, cursor: first.nextCursor! });
    expect(rest.nextCursor).toBeNull();
    expect([...first.items, ...rest.items].map((item) => item.id)).toEqual([
      'exact',
      'prefix',
      'accent',
      ...Array.from({ length: 30 }, (_, i) => 'part-' + (29 - i))
    ]);
  });
});

test('Pin moves persist across pages, respect scope and access, and break timestamp ties', async () => {
  await withIsolatedDatabase(async (pool) => {
    const db = await pool.getConnection();
    try {
      await installDirectory(db);
    } finally {
      db.release();
    }
    let allowed = true;
    const directory = new ConversationDirectoryService(
      pool,
      async (_userId, _nodeId, templateId) => allowed && templateId !== 'hidden',
      () => {},
      () => 100
    );
    const actor = { userId: 71 };
    for (const name of ['First', 'Second']) {
      const p = await directory.createProject(actor, { name });
      await directory.updateProject(actor, p.id, { pinned: true });
    }
    const [a, b] = (await directory.listProjects(actor, { limit: 2 })).items;
    const move = { kind: 'project', source: b!.id, target: a!.id, position: 'before' } as const;
    await expect(directory.movePin({ userId: 72 }, move)).rejects.toThrow();
    await directory.movePin(actor, move);
    const first = await directory.listProjects(actor, { limit: 1 });
    expect(first.items[0]?.id).toBe(b!.id);
    expect(
      (await directory.listProjects(actor, { limit: 1, cursor: first.nextCursor! })).items[0]?.id
    ).toBe(a!.id);
    const nodeId = 'Node-A';
    for (const id of ['A', 'B', 'C']) {
      await directory.prepareCreate(actor, nodeId, {
        clientRequestId: id,
        templateId: 'template-a'
      });
      await directory.applyNodeChange(nodeId, created(id, id, 'template-a', 1));
      await directory.updateConversation(actor, nodeId, id, { pinned: true });
    }
    // This inaccessible pin ties with the destination and must not be rewritten.
    await directory.prepareCreate(actor, nodeId, {
      clientRequestId: 'hidden',
      templateId: 'hidden'
    });
    await directory.applyNodeChange(nodeId, created('BB', 'hidden', 'hidden', 1));
    await pool.execute(
      'UPDATE conversation_directory SET pinned_at=100 WHERE user_id=71 AND conversation_id=?',
      ['BB']
    );
    const hidden = await directory.readItem(actor.userId, nodeId, 'BB');
    await directory.movePin(actor, {
      kind: 'conversation',
      projectId: null,
      source: { nodeId, id: 'A' },
      target: { nodeId, id: 'C' },
      position: 'before'
    });
    expect(await directory.readItem(actor.userId, nodeId, 'BB')).toEqual(hidden);
    await directory.movePin(actor, {
      kind: 'conversation',
      projectId: null,
      source: { nodeId, id: 'A' },
      target: { nodeId, id: 'B' },
      position: 'after'
    });
    const chat = {
      kind: 'conversation',
      projectId: null,
      source: { nodeId, id: 'C' },
      target: { nodeId, id: 'A' },
      position: 'after'
    } as const;
    allowed = false;
    await expect(directory.movePin(actor, chat)).rejects.toThrow('CONVERSATION_NOT_AUTHORIZED');
    allowed = true;
    await directory.movePin(actor, chat);
    expect(
      (await directory.list(actor, { scope: 'ungrouped', limit: 3 })).items.map((i) => i.id)
    ).toEqual(['B', 'A', 'C']);
    await directory.updateConversation(actor, nodeId, 'C', { projectId: a!.id });
    await expect(directory.movePin(actor, chat)).rejects.toThrow();
    await directory.updateConversation(actor, nodeId, 'A', { projectId: a!.id });
    await directory.movePin(actor, { ...chat, projectId: a!.id, position: 'before' });
    expect(
      (await directory.list(actor, { scope: 'project', projectId: a!.id, limit: 3 })).items.map(
        (i) => i.id
      )
    ).toEqual(['C', 'A']);
    await directory.updateConversation(actor, nodeId, 'A', { pinned: false });
    await expect(directory.movePin(actor, { ...chat, projectId: a!.id })).rejects.toThrow();
  });
});
