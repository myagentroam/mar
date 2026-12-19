import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import mysql, { type RowDataPacket } from 'mysql2/promise';
import type { AutomationRunsBefore } from '../../packages/protocol/src/index.js';
import type { AuditEvent } from '../../packages/server-core/src/audit.js';
import { conversationAutomationScope } from '../../packages/protocol/src/index.js';
import { CONVERSATION_DIRECTORY_SCHEMA } from '../../packages/server-core/src/conversation-directory-migration.js';
import { ConversationDirectoryService } from '../../packages/server-core/src/conversation-directory-service.js';
import { pauseConversationTasks } from '../../packages/server-core/src/conversation-automation-store.js';
import { AutomationCommands } from '../../packages/server-core/src/automation-commands.js';
import { AUTOMATION_SCHEMA_MIGRATION } from '../../packages/server-core/src/automation-schema.js';
import {
  AutomationStore,
  removeResourceAutomations
} from '../../packages/server-core/src/automation-store.js';
import { AutomationWebhookStore } from '../../packages/server-core/src/automation-webhook-store.js';
import {
  CORE_MYSQL_MIGRATIONS,
  CORE_MYSQL_SCHEMA_V46
} from '../../packages/server-core/src/mysql-schema.js';
import { withMysqlTransaction } from '../../packages/server-core/src/mysql-reference-store.js';
import {
  createPlaywrightTestDatabase,
  dropPlaywrightTestDatabase,
  resolvePlaywrightTestDatabase
} from './support/playwright-test-database.js';

test('Server automation owns the cursor, revision and deletion without a Node connection', async () => {
  // The isolated MySQL schema, transaction scenarios and database teardown share this budget.
  test.setTimeout(60_000);
  const database = resolvePlaywrightTestDatabase(`${process.env.MAR_TEST_RUN_ID}-${randomUUID()}`);
  await createPlaywrightTestDatabase(database);
  const pool = mysql.createPool(database.databaseUrl);
  try {
    // Only the schema owners used by this test; there is deliberately no Node connection.
    const connection = await pool.getConnection();
    try {
      await connection.query('CREATE TABLE users (id BIGINT PRIMARY KEY)');
      await connection.query('INSERT INTO users VALUES (1),(2)');
      await connection.query('CREATE TABLE nodes (id VARCHAR(128) PRIMARY KEY)');
      await connection.query("INSERT INTO nodes VALUES ('node'),('independent')");
      await connection.query(
        'CREATE TABLE workspaces (workspace_id VARCHAR(128) PRIMARY KEY,node_id VARCHAR(128) NOT NULL)'
      );
      await connection.query(
        "INSERT INTO workspaces VALUES ('workspace','node'),('other-workspace','independent')"
      );
      await connection.query(CORE_MYSQL_SCHEMA_V46.scheduled_task_index!);
      await CORE_MYSQL_MIGRATIONS.find(({ version }) => version === 49)!.up(connection);
      await connection.query(`INSERT INTO scheduled_task_index
        (node_id,workspace_id,task_id,owner_user_id,name,runner,target_kind,enabled,next_run_at,synced_at)
        VALUES ('node','workspace','old-task',1,'Old task','mar-agent','newSession',1,2,1)`);
      await AUTOMATION_SCHEMA_MIGRATION.up(connection);
      await AUTOMATION_SCHEMA_MIGRATION.up(connection);
    } finally {
      connection.release();
    }

    const scope = { nodeId: 'node', workspaceId: 'workspace' };
    let now = Date.parse('2026-12-11T00:00:00Z');
    const store = new AutomationStore(pool, () => now);
    expect(await store.get(scope, 'old-task')).toBeUndefined();
    expect(await store.nextWake()).toBeNull();
    const page = { page: 3, limit: 1 };
    expect(await store.taskPage([scope], {}, page)).toMatchObject({ total: 0, page: 1 });
    await test.step('keep hosted scheduling, updates, retention and unbinding isolated by owner', async () => {
      await pool.query(CONVERSATION_DIRECTORY_SCHEMA.conversation_directory);
      await pool.query(
        `INSERT INTO conversation_directory
         (user_id,node_id,conversation_id,template_id,template_name,title,title_source,
          created_at,last_activity_at,updated_at,source_version,directory_version) VALUES
         (1,'node','chat','previous','Template','Daily briefing','DEFAULT',1,1,1,1,1),
         (3,'node','chat','template','Template','Private','DEFAULT',1,1,1,1,1)`
      );
      const hosted = { nodeId: 'node', workspaceId: conversationAutomationScope(1) };
      const commandsForChat = new AutomationCommands({
        store,
        canUse: async () => true,
        timezone: () => 'UTC',
        changed: () => {},
        fence: async () => {}
      });
      const chat = { userId: 1, conversationId: 'chat', templateId: 'template' };
      const createChatTask = {
        ...chat,
        command: {
          action: 'create' as const,
          name: 'Morning',
          objective: 'Report',
          triggers: [{ kind: 'daily' as const, time: '09:00' }]
        }
      };
      const missingOwner = { ...chat, userId: 2 };
      await expect(
        commandsForChat.invokeConversation('node', { ...missingOwner, command: { action: 'list' } })
      ).resolves.toEqual({ items: [] });
      await expect(
        commandsForChat.invokeConversation('node', {
          ...missingOwner,
          command: createChatTask.command
        })
      ).rejects.toThrow('CONVERSATION_DIRECTORY_NOT_FOUND');
      await expect(commandsForChat.invokeConversation('node', createChatTask)).rejects.toThrow(
        'CONVERSATION_TEMPLATE_CONFLICT'
      );
      expect(await store.nextWake()).toBeNull();
      await pool.query(CONVERSATION_DIRECTORY_SCHEMA.conversation_directory_tombstones);
      const directory = new ConversationDirectoryService(
        pool,
        async () => true,
        () => {},
        () => now
      );
      const target = { nodeId: 'node', conversationId: chat.conversationId };
      expect(await directory.readBaseline(2, target)).toBeUndefined();
      const baseline = await directory.readBaseline(1, target);
      expect(baseline).toEqual({ templateId: 'previous', sourceVersion: 1 });
      await directory.applyNodeChange('node', {
        ...chat,
        kind: 'template',
        templateName: 'Template',
        previousTemplateId: baseline!.templateId,
        version: baseline!.sourceVersion + 1
      });
      const created = (await commandsForChat.invokeConversation('node', createChatTask)) as {
        taskId: string;
      };
      expect(created).toMatchObject({
        enabled: true,
        revision: 1,
        timezone: 'UTC',
        nextRunAt: now + 9 * 3600000
      });
      expect(await store.nextWake()).toBe(now + 9 * 3600000);
      expect(
        await store.get({ ...hosted, workspaceId: conversationAutomationScope(2) }, created.taskId)
      ).toBeUndefined();
      for (const command of [{ action: 'list' }, { action: 'list', limit: 30 }] as const) {
        expect(
          await commandsForChat.invokeConversation('node', { ...chat, command })
        ).toMatchObject({
          items: [{ taskId: created.taskId }]
        });
      }
      const active = (await store.get(hosted, created.taskId))!;
      expect(active.notifyOnTerminal).toBe(false);
      const chatSecrets = new AutomationWebhookStore(pool, Buffer.alloc(32, 2));
      const chatScope = {
        ...hosted,
        ownerUserId: 1,
        taskId: active.id,
        generation: active.webhookGeneration
      };
      await chatSecrets.create(chatScope, null);
      expect(await store.withoutScheduledConversations('node', ['chat', 'other'])).toEqual([
        'other'
      ]);
      expect(await store.dueSessionPins(now)).toHaveLength(0);
      expect(await store.taskPage([hosted], { sessionId: 'chat' }, page)).toMatchObject({
        items: [{ targetKind: 'conversation', sessionTitle: 'Daily briefing' }]
      });
      await expect(
        commandsForChat.invokeConversation('node', {
          ...chat,
          conversationId: 'other',
          command: { action: 'get', taskId: active.id }
        })
      ).rejects.toThrow('SCHEDULE_NOT_FOUND');
      await expect(
        commandsForChat.invokeConversation('node', {
          ...chat,
          command: { action: 'pause', taskId: active.id, expectedRevision: 1 }
        })
      ).resolves.toMatchObject({ enabled: false, nextRunAt: null });
      expect(await store.withoutScheduledConversations('node', ['chat'])).toEqual(['chat']);
      await expect(
        commandsForChat.invokeConversation('node', {
          ...chat,
          command: {
            action: 'update',
            taskId: active.id,
            expectedRevision: 2,
            patch: { name: 'Brief' }
          }
        })
      ).resolves.toMatchObject({ enabled: false, revision: 3 });
      await expect(
        commandsForChat.invokeConversation('node', {
          ...chat,
          templateId: 'stale',
          command: { action: 'resume', taskId: active.id, expectedRevision: 3 }
        })
      ).rejects.toThrow('CONVERSATION_TEMPLATE_CONFLICT');
      await expect(
        commandsForChat.invokeConversation('node', {
          ...chat,
          command: { action: 'resume', taskId: active.id, expectedRevision: 3 }
        })
      ).resolves.toMatchObject({ enabled: true, revision: 4 });
      await withMysqlTransaction(pool, (c) =>
        pauseConversationTasks(c, { ...chat, nodeId: 'node' }, false)
      );
      expect(await store.get(hosted, active.id)).toMatchObject({
        enabled: false,
        sessionId: 'chat',
        revision: 5
      });
      await withMysqlTransaction(pool, (c) =>
        pauseConversationTasks(c, { ...chat, nodeId: 'node' }, true)
      );
      expect(await store.get(hosted, active.id)).toMatchObject({ sessionId: null, revision: 6 });
      expect(await chatSecrets.list(chatScope)).toEqual([]);
      await expect(chatSecrets.create(chatScope, null)).rejects.toThrow('SCHEDULE_NOT_FOUND');
      await store.remove(hosted, active.id, 6);

      // Losing the template on a later trigger must settle earlier catch-up attempts too.
      let clock = now;
      const timed = new AutomationStore(pool, () => clock);
      const task = await timed.create({
        ...hosted,
        ownerUserId: 1,
        sessionId: 'chat',
        conversation: { id: 'chat', templateId: 'template' },
        newSession: null,
        runner: 'mar-agent',
        name: 'Catch up',
        objective: 'Brief',
        timezone: 'UTC',
        triggers: [
          { kind: 'once', date: '2026-12-11', time: '00:01' },
          { kind: 'once', date: '2026-12-11', time: '00:02' }
        ],
        graceMinutes: 5,
        notifyOnTerminal: true,
        enabled: true
      });
      clock += 60000;
      const waiting = (await timed.claimTimed(hosted, task.id, 1, clock))!;
      await timed.defer(waiting, 'CONVERSATION_RUN_ACTIVE');
      expect(await timed.waiting()).toMatchObject([{ id: waiting.id }]);
      clock += 60000;
      const denied = (await timed.claimTimed(hosted, task.id, 1, clock))!;
      await timed.closeUnaccepted(denied, 'SKIPPED', 'CONVERSATION_TEMPLATE_NOT_AUTHORIZED');
      expect(await timed.get(hosted, task.id)).toMatchObject({ enabled: false, revision: 2 });
      expect(await timed.historyDetail(hosted, denied.id)).toMatchObject({
        state: 'SKIPPED',
        reason: 'CONVERSATION_TEMPLATE_NOT_AUTHORIZED'
      });
      expect(await timed.historyDetail(hosted, waiting.id)).toMatchObject({
        state: 'SKIPPED',
        reason: 'SCHEDULE_TASK_CHANGED'
      });
      await timed.remove(hosted, task.id, 2);
    });
    const task = await store.create({
      ...scope,
      ownerUserId: 1,
      sessionId: null,
      newSession: { runner: 'mar-agent', model: { kind: 'default' } },
      runner: 'mar-agent',
      name: 'Task',
      objective: 'Check the workspace.',
      timezone: 'UTC',
      triggers: [{ kind: 'once', date: '2026-12-11', time: '00:05' }],
      graceMinutes: 5,
      notifyOnTerminal: false,
      enabled: true
    });
    now = task.nextRunAt!;
    expect(
      await store.taskPage([scope], { ownerUserId: 1, state: 'scheduled' }, page)
    ).toMatchObject({
      total: 1,
      page: 1,
      items: [{ id: task.id, targetKind: 'newSession' }]
    });
    expect(await store.taskPage([scope], { ownerUserId: 2 }, page)).toMatchObject({ total: 0 });
    expect(await store.due(now, 10)).toEqual([task]);
    expect(await store.due(now, 10, [scope.nodeId])).toEqual([]);
    expect(await store.nextWake([scope.nodeId])).toBeNull();
    const claims = await Promise.all([
      store.claimTimed(scope, task.id, task.revision, now),
      store.claimTimed(scope, task.id, task.revision, now)
    ]);
    const claimed = claims.filter((claim) => claim !== undefined);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({
      dueAt: now,
      expiresAt: now + 300_000,
      matchedTriggers: [0]
    });
    expect(await store.nextWake()).toBeNull();
    await store.defer(claimed[0]!, 'SCHEDULE_SESSION_BUSY');
    expect(await store.waiting()).toMatchObject([{ id: claimed[0]!.id, matchedTriggers: [0] }]);
    expect(await store.waiting([scope.nodeId])).toEqual([]);
    expect(await store.nextWake()).toBe(now + 300_000);
    const independent = await store.create({
      ...task,
      nodeId: 'independent',
      workspaceId: 'other-workspace',
      triggers: [{ kind: 'once', date: '2026-12-11', time: '00:15' }]
    });
    expect(await store.nextWake([scope.nodeId])).toBe(independent.nextRunAt);
    expect(await store.due(independent.nextRunAt!, 1, [scope.nodeId])).toEqual([independent]);
    await store.remove(independent, independent.id, independent.revision);
    const proposal = await store.propose(scope, task.id, task.revision, 2, { name: 'Renamed' });
    expect(await store.proposals(scope, task.id)).toMatchObject([{ id: proposal.proposalId }]);
    expect(
      await store.proposalNotificationTarget(scope, task.id, proposal.proposalId)
    ).toMatchObject({
      kind: 'SCHEDULE_PROPOSAL',
      userId: task.ownerUserId,
      targetType: 'SCHEDULED_TASK',
      taskId: task.id,
      reference: { kind: 'proposal', id: proposal.proposalId }
    });
    expect(
      await store.proposalNotificationTarget(
        { ...scope, workspaceId: 'other-workspace' },
        task.id,
        proposal.proposalId
      )
    ).toBeUndefined();
    const edited = await store.resolveProposal(
      scope,
      task.id,
      task.revision,
      proposal.proposalId,
      2,
      true
    );
    expect(edited).toMatchObject({ ownerUserId: 2, name: 'Renamed' });
    expect(await store.proposals(scope, task.id)).toEqual([]);
    expect(
      await store.proposalNotificationTarget(scope, task.id, proposal.proposalId)
    ).toBeUndefined();
    expect(await store.waiting()).toEqual([]);
    expect(await store.nextWake()).toBeNull();
    expect(edited.nextRunAt).toBeNull();
    expect(await store.beginSubmission(claimed[0]!)).toBe(false);
    expect(await store.historyDetail(scope, claimed[0]!.id)).toMatchObject({
      state: 'SKIPPED',
      reason: 'SCHEDULE_TASK_CHANGED',
      startedAt: null,
      endedAt: null,
      snapshot: { revision: 1, name: 'Task' }
    });
    expect(await store.historyPage([scope], { ownerUserId: 2 }, page)).toMatchObject({
      total: 1,
      page: 1,
      items: [{ occurrenceId: claimed[0]!.id, taskId: task.id }]
    });
    expect(await store.historyPage([scope], { sessionId: 'session-1' }, page)).toMatchObject({
      total: 0
    });
    await expect(store.remove(scope, task.id, task.revision)).rejects.toThrow(
      'SCHEDULE_REVISION_CONFLICT'
    );
    await expect(
      store.remove({ ...scope, workspaceId: 'foreign' }, task.id, edited.revision)
    ).rejects.toThrow('SCHEDULE_NOT_FOUND');
    expect(await store.remove(scope, task.id, edited.revision)).toEqual({ removed: true });
    expect(await store.get(scope, task.id)).toBeUndefined();
    expect(await store.beginSubmission(claimed[0]!)).toBe(false);
    const [runs] = await pool.query<RowDataPacket[]>(
      'SELECT id FROM workspace_automation_runs WHERE task_id=?',
      [task.id]
    );
    expect(runs).toEqual([]);

    const sameMinute = await store.create({
      ...task,
      triggers: [
        { kind: 'once', date: '2026-12-11', time: '00:06' },
        { kind: 'daily', time: '00:06' }
      ]
    });
    now = sameMinute.nextRunAt!;
    const combined = await store.claimTimed(scope, sameMinute.id, sameMinute.revision, now);
    expect(combined).toMatchObject({ matchedTriggers: [0, 1], expiresAt: now + 300_000 });
    expect(await store.claimTimed(scope, sameMinute.id, sameMinute.revision, now)).toBeUndefined();
    expect(await store.nextWake()).toBe(now + 24 * 60 * 60_000);
    await store.remove(scope, sameMinute.id, sameMinute.revision);

    const finite = await store.create({
      ...task,
      sessionId: 'finite-session',
      newSession: null,
      triggers: [{ kind: 'once', date: '2026-12-11', time: '00:07' }]
    });
    const [finitePin] = await store.dueSessionPins(now);
    expect(finitePin).toMatchObject({ sessionId: 'finite-session' });
    await store.settleSessionPin(finitePin!);
    now = finite.nextRunAt!;
    const finiteClaim = (await store.claimTimed(scope, finite.id, finite.revision, now))!;
    await store.closeUnaccepted(finiteClaim, 'SKIPPED', 'SCHEDULE_SESSION_BUSY');
    expect(await store.sessionIndicators(scope, ['finite-session'])).toEqual({
      sessionIds: [],
      automationSessionIds: ['finite-session']
    });
    await store.remove(scope, finite.id, finite.revision);

    const hookOnly = await store.create({
      ...task,
      sessionId: 'hook-session',
      newSession: null,
      enabled: false,
      triggers: []
    });
    const secrets = new AutomationWebhookStore(pool, Buffer.alloc(32, 1));
    const hookScope = {
      ...scope,
      taskId: hookOnly.id,
      generation: hookOnly.webhookGeneration,
      ownerUserId: 1
    };
    const hookSecret = await secrets.create(hookScope, null);
    const liveHook = await store.update(scope, hookOnly.id, hookOnly.revision, {
      enabled: true,
      webhookEnabled: true
    });
    expect(await store.sessionIndicators(scope, ['hook-session', 'not-bound'])).toEqual({
      sessionIds: [],
      automationSessionIds: ['hook-session']
    });
    expect(await store.checkSessionPin(scope, 'hook-session')).toBe(true);
    expect(await store.sessionIndicators(independent, ['hook-session'])).toEqual({
      sessionIds: [],
      automationSessionIds: []
    });
    const pausedHook = await store.update(scope, liveHook.id, liveHook.revision, {
      enabled: false
    });
    const resumedHook = await store.update(scope, pausedHook.id, pausedHook.revision, {
      enabled: true
    });
    expect(resumedHook).toMatchObject({ enabled: true, webhookEnabled: true, nextRunAt: null });
    const pausedAgain = await store.update(scope, resumedHook.id, resumedHook.revision, {
      enabled: false
    });
    await secrets.revoke(hookScope, hookSecret.id);
    await expect(
      store.update(scope, pausedAgain.id, pausedAgain.revision, { enabled: true })
    ).rejects.toThrow('AUTOMATION_WEBHOOK_SECRET_REQUIRED');
    expect(await store.get(scope, pausedAgain.id)).toEqual(pausedAgain);
    const timedFallback = await store.update(scope, pausedAgain.id, pausedAgain.revision, {
      enabled: true,
      triggers: [{ kind: 'hourly', minutes: [0] }]
    });
    expect(timedFallback).toMatchObject({ enabled: true, webhookEnabled: true });
    expect(timedFallback.nextRunAt).toBeGreaterThan(now);
    const [hookPin] = await store.dueSessionPins(now);
    expect(hookPin).toMatchObject({ ...scope, sessionId: 'hook-session' });
    await store.settleSessionPin(hookPin!);
    await store.remove(scope, timedFallback.id, timedFallback.revision);
    expect(await store.sessionIndicators(scope, ['hook-session'])).toEqual({
      sessionIds: [],
      automationSessionIds: []
    });

    const webhookTask = await store.create({
      ...scope,
      ownerUserId: 1,
      sessionId: null,
      newSession: task.newSession,
      runner: task.runner,
      name: 'Webhook task',
      objective: task.objective,
      timezone: task.timezone,
      triggers: [],
      graceMinutes: 0,
      notifyOnTerminal: false,
      enabled: false
    });
    const webhookScope = {
      ...scope,
      taskId: webhookTask.id,
      generation: webhookTask.webhookGeneration,
      ownerUserId: 1
    };
    const delivery = {
      taskId: webhookTask.id,
      generation: webhookTask.webhookGeneration,
      workspaceId: scope.workspaceId,
      channel: 'github' as const,
      target: {
        event: 'pull_request' as const,
        action: 'synchronize' as const,
        repository: 'org/repo',
        number: 42,
        sha: 'a'.repeat(40)
      },
      deliveryId: 'delivery-1'
    };
    await expect(
      store.update(scope, webhookTask.id, webhookTask.revision, { webhookEnabled: true })
    ).rejects.toThrow('AUTOMATION_WEBHOOK_SECRET_REQUIRED');
    const signing = await secrets.create(webhookScope, null);
    const enabled = await store.update(scope, webhookTask.id, webhookTask.revision, {
      enabled: true,
      webhookEnabled: true,
      webhookContextEnabled: true
    });
    const webhookClaim = await store.claimWebhook(webhookScope, delivery);
    if (typeof webhookClaim === 'string') throw new Error('Expected a fresh delivery claim');
    expect(await store.claimWebhook(webhookScope, delivery)).toBe('pending');
    expect(await store.beginSubmission(webhookClaim)).toBe(true);
    expect(await store.claimWebhook(webhookScope, delivery)).toBe('pending');
    await expect(store.remove(scope, webhookTask.id, enabled.revision)).rejects.toThrow(
      'SCHEDULE_ADMISSION_IN_PROGRESS'
    );
    await store.accepted(webhookClaim, { runId: 'run-1', sessionId: 'session-1' });
    expect(await store.claimWebhook(webhookScope, delivery)).toBe('duplicate');
    expect(await store.historyDetail(scope, webhookClaim.id)).toMatchObject({
      state: 'SUBMITTED',
      webhookChannel: 'github',
      snapshot: { webhookContext: { provider: 'github', target: delivery.target } },
      run: { runId: 'run-1', sessionId: 'session-1' }
    });
    expect(
      await store.receiveRunFact({ ...scope, nodeId: 'other' }, webhookClaim.id, {
        kind: 'started',
        at: now,
        runId: 'run-1'
      })
    ).toBe(false);
    expect(
      await store.receiveRunFact(scope, webhookClaim.id, {
        kind: 'finished',
        state: 'SUCCEEDED',
        at: now + 100,
        runId: 'run-1'
      })
    ).toBe(true);
    // The independent control handlers can commit the terminal fact before the start.
    expect(
      await store.receiveRunFact(scope, webhookClaim.id, {
        kind: 'started',
        at: now,
        runId: 'unrelated-run'
      })
    ).toBe(false);
    expect(
      await store.receiveRunFact(scope, webhookClaim.id, {
        kind: 'started',
        at: now,
        runId: 'run-1'
      })
    ).toBe(true);
    expect(await store.historyDetail(scope, webhookClaim.id)).toMatchObject({
      state: 'SUCCEEDED',
      startedAt: now,
      endedAt: now + 100
    });
    const failed = await store.claimWebhook(webhookScope, { ...delivery, deliveryId: 'failed' });
    if (typeof failed === 'string') throw new Error('Expected a fresh delivery claim');
    expect(await store.beginSubmission(failed)).toBe(true);
    await store.receiveRunFact(scope, failed.id, {
      kind: 'finished',
      state: 'FAILED',
      code: 'SCHEDULE_EXECUTION_FAILED',
      runId: 'failed-run',
      at: now + 100
    });
    await store.receiveRunFact(scope, failed.id, {
      kind: 'started',
      runId: 'failed-run',
      sessionId: 'session-1',
      at: now
    });
    // Receipt and start may both arrive after terminal settlement.
    await store.accepted(failed, { runId: 'failed-run' });
    expect(await store.historyDetail(scope, failed.id)).toMatchObject({
      state: 'FAILED',
      reason: 'SCHEDULE_EXECUTION_FAILED',
      startedAt: now,
      endedAt: now + 100,
      run: { runId: 'failed-run', sessionId: 'session-1' }
    });
    const queuedDelivery = { ...delivery, target: undefined, deliveryId: 'queued' };
    const queued = await store.claimWebhook(webhookScope, queuedDelivery);
    if (typeof queued === 'string') throw new Error('Expected a fresh delivery claim');
    expect((await store.historyDetail(scope, queued.id))?.snapshot.webhookContext).toEqual({
      provider: 'github'
    });
    expect(await store.beginSubmission(queued)).toBe(true);
    await store.accepted(queued, { queueItemId: 'queue-1', sessionId: 'session-1' });
    expect(
      await store.receiveRunFact(scope, queued.id, {
        kind: 'queueRemoved',
        queueItemId: 'other',
        at: now
      })
    ).toBe(false);
    expect(
      await store.receiveRunFact(scope, queued.id, {
        kind: 'queueRemoved',
        queueItemId: 'queue-1',
        at: now
      })
    ).toBe(true);
    expect(await store.historyDetail(scope, queued.id)).toMatchObject({
      state: 'CANCELLED',
      startedAt: null,
      endedAt: null,
      run: null
    });
    expect(await store.claimWebhook(webhookScope, queuedDelivery)).toBe('duplicate');
    const nextTarget = { ...delivery.target, sha: 'b'.repeat(40) };
    const nextDelivery = { ...delivery, target: nextTarget, deliveryId: 'delivery-2' };
    const pending = await store.claimWebhook(webhookScope, nextDelivery);
    if (typeof pending === 'string') throw new Error('Expected a fresh delivery claim');
    expect(await store.beginSubmission(pending)).toBe(true);
    await store.recoverInterrupted();
    expect(await store.historyDetail(scope, pending.id)).toMatchObject({
      state: 'FAILED',
      reason: 'SCHEDULE_RESTART_OUTCOME_UNKNOWN',
      run: null,
      snapshot: { webhookContext: { provider: 'github', target: nextTarget } }
    });
    expect(await store.pendingAdmissions(scope, webhookTask.id, enabled.revision)).toEqual([
      pending.id
    ]);
    await expect(store.remove(scope, webhookTask.id, enabled.revision)).rejects.toThrow(
      'SCHEDULE_ADMISSION_IN_PROGRESS'
    );
    expect(await store.claimWebhook(webhookScope, nextDelivery)).toBe('pending');
    await store.settleAdmissionFence(scope, webhookTask.id, {
      executionId: pending.id,
      state: 'FENCED'
    });
    expect(await store.historyDetail(scope, pending.id)).toMatchObject({
      state: 'CANCELLED',
      run: null,
      snapshot: { webhookContext: { provider: 'github', target: nextTarget } }
    });
    const retried = await store.claimWebhook(webhookScope, nextDelivery);
    if (typeof retried === 'string')
      throw new Error('Expected the fenced delivery to be retryable');
    expect(retried.id).not.toBe(pending.id);
    expect(await store.beginSubmission(retried)).toBe(true);
    await store.recoverInterrupted();
    await store.settleAdmissionFence(scope, webhookTask.id, {
      executionId: retried.id,
      state: 'UNKNOWN'
    });
    expect(await store.claimWebhook(webhookScope, nextDelivery)).toBe('pending');
    expect(
      await store.receiveRunFact(scope, retried.id, {
        kind: 'queueRemoved',
        queueItemId: 'queue-after-unknown',
        at: now
      })
    ).toBe(true);
    expect(await store.historyDetail(scope, retried.id)).toMatchObject({
      state: 'CANCELLED',
      endedAt: null
    });
    expect(await store.claimWebhook(webhookScope, nextDelivery)).toBe('duplicate');
    const revokedDelivery = { ...delivery, deliveryId: 'revoked' };
    const signingValue = await secrets.reveal(webhookScope, signing.id);
    const authenticated = await secrets.matchingScope(
      webhookTask.id,
      (value) => value === signingValue
    );
    if (authenticated === undefined) throw new Error('Expected an authenticated delivery');
    await secrets.revoke(webhookScope, signing.id);
    expect(
      await secrets.matchingScope(webhookTask.id, (value) => value === signingValue)
    ).toBeUndefined();
    const admitted = await store.claimWebhook(authenticated, revokedDelivery);
    if (typeof admitted === 'string') throw new Error('Expected a fresh delivery claim');
    expect(await store.beginSubmission(admitted)).toBe(true);
    await store.accepted(admitted, { runId: 'verified-before-revocation' });
    await secrets.create(webhookScope, null);
    await store.remove(scope, webhookTask.id, enabled.revision);
    await expect(secrets.create(webhookScope, null)).rejects.toThrow('SCHEDULE_NOT_FOUND');
    expect(await store.beginSubmission(pending)).toBe(false);
    expect(await secrets.list(webhookScope)).toEqual([]);

    const retained = await store.create({
      ...task,
      sessionId: 'retained',
      newSession: null,
      triggers: [{ kind: 'hourly', minutes: [0] }],
      graceMinutes: 0
    });
    const retainedScope = { ...webhookScope, taskId: retained.id };
    await secrets.create(retainedScope, null);
    const active = await store.update(scope, retained.id, retained.revision, {
      webhookEnabled: true
    });
    now = active.nextRunAt! - 1;
    const oldestDelivery = { ...delivery, taskId: retained.id, deliveryId: 'oldest' };
    const oldest = await store.claimWebhook(retainedScope, oldestDelivery);
    if (typeof oldest === 'string') throw new Error('Expected a fresh delivery claim');
    expect((await store.historyDetail(scope, oldest.id))?.snapshot).not.toHaveProperty(
      'webhookContext'
    );
    expect(await store.beginSubmission(oldest)).toBe(true);
    expect(
      await store.receiveRunFact(scope, oldest.id, {
        kind: 'queueRemoved',
        queueItemId: 'oldest',
        at: now
      })
    ).toBe(true);
    now += 1;
    // Seed the rest of the history limit without simulating 99 identical admissions.
    await pool.query(
      'INSERT INTO workspace_automation_runs (id,task_id,revision,due_at,trigger_key,snapshot,status) VALUES ?',
      [
        Array.from({ length: 99 }, (_, index) => [
          randomUUID(),
          retained.id,
          active.revision,
          now,
          `fixture:${index}`,
          JSON.stringify({ name: retained.name, sessionId: retained.sessionId }),
          'CANCELLED'
        ])
      ]
    );

    // Check each transition independently, with a full terminal history before it executes.
    now = active.nextRunAt!;
    const cancelledByEdit = (await store.claimTimed(scope, active.id, active.revision, now))!;
    const editedAgain = await store.update(scope, active.id, active.revision, { name: 'Edited' });
    expect(await store.historyDetail(scope, cancelledByEdit.id)).toMatchObject({
      state: 'SKIPPED',
      reason: 'SCHEDULE_TASK_CHANGED'
    });
    expect(await store.historyPage([scope], { taskId: active.id }, page)).toMatchObject({
      total: 100
    });

    now = editedAgain.nextRunAt!;
    const interrupted = (await store.claimTimed(scope, active.id, editedAgain.revision, now))!;
    await store.recoverInterrupted();
    expect(await store.historyDetail(scope, interrupted.id)).toMatchObject({
      state: 'SKIPPED',
      reason: 'SCHEDULE_SERVER_RESTARTED'
    });
    expect(await store.historyPage([scope], { taskId: active.id }, page)).toMatchObject({
      total: 100
    });

    now += 1;
    const fenced = await store.claimWebhook(retainedScope, {
      ...oldestDelivery,
      deliveryId: 'fenced'
    });
    if (typeof fenced === 'string') throw new Error('Expected a fresh delivery claim');
    expect(await store.beginSubmission(fenced)).toBe(true);
    await store.settleAdmissionFence(scope, retained.id, {
      executionId: fenced.id,
      state: 'FENCED'
    });
    expect(await store.historyDetail(scope, fenced.id)).toMatchObject({ state: 'CANCELLED' });
    expect(await store.historyPage([scope], { taskId: active.id }, page)).toMatchObject({
      total: 100
    });

    expect(await store.historyDetail(scope, oldest.id)).toBeUndefined();
    expect(await store.claimWebhook(retainedScope, oldestDelivery)).toBe('duplicate');

    // Both entry points see one task and revision without consulting the Node's legacy store.
    const events: AuditEvent[] = [];
    const commands = new AutomationCommands({
      store,
      canUse: async ({ userId }) => userId === 1 || userId === 2,
      timezone: () => 'UTC',
      changed: () => undefined,
      fence: async () => undefined,
      audits: { audit: (event) => void events.push(event) }
    });
    now += 1;
    for (const runId of ['same-time-a', 'same-time-b']) {
      const claim = await store.claimWebhook(retainedScope, {
        ...oldestDelivery,
        deliveryId: runId
      });
      if (typeof claim === 'string') throw new Error('Expected a fresh delivery claim');
      expect(await store.beginSubmission(claim)).toBe(true);
      expect(
        await store.receiveRunFact(scope, claim.id, {
          kind: 'finished',
          state: 'SUCCEEDED',
          runId,
          sessionId: 'retained',
          at: now
        })
      ).toBe(true);
    }
    const readRuns = (before?: AutomationRunsBefore) =>
      commands.invokeTool(scope.nodeId, {
        ...scope,
        sessionId: 'retained',
        runner: retained.runner,
        userId: 1,
        command: { action: 'runs', taskId: retained.id, limit: 1, before }
      }) as Promise<{
        items: { dueAt: number; runId?: string }[];
        nextBefore?: AutomationRunsBefore;
      }>;
    const first = await readRuns();
    expect(first.nextBefore).toEqual({ dueAt: now, occurrenceId: expect.any(String) });
    const second = await readRuns(first.nextBefore);
    expect([...first.items, ...second.items].map(({ dueAt }) => dueAt)).toEqual([now, now]);
    expect([...first.items, ...second.items].map(({ runId }) => runId).sort()).toEqual([
      'same-time-a',
      'same-time-b'
    ]);
    expect((await readRuns(now)).items[0]!.dueAt).toBeLessThan(now);
    await store.remove(scope, retained.id, editedAgain.revision);
    expect(await store.checkSessionPin(scope, 'retained')).toBe(true);

    const toolScope = {
      workspaceId: scope.workspaceId,
      sessionId: 'native',
      runner: 'codex' as const,
      userId: 1
    };
    const created = (await commands.invokeTool(scope.nodeId, {
      ...toolScope,
      command: {
        action: 'create',
        name: 'Agent task',
        objective: 'Read the workspace.',
        triggers: [{ kind: 'daily', time: '10:00' }]
      }
    })) as { taskId: string; revision: number };
    const noTargetLookup = async (): Promise<never> => {
      throw new Error('Unexpected Session lookup');
    };
    expect(
      await commands.execute(
        { ...scope, userId: 1 },
        { action: 'get', taskId: created.taskId },
        noTargetLookup
      )
    ).toMatchObject({ task: { ...created, objective: 'Read the workspace.' } });
    await expect(
      commands.invokeTool(scope.nodeId, {
        ...toolScope,
        sessionId: 'other',
        command: { action: 'get', taskId: created.taskId }
      })
    ).rejects.toThrow('SCHEDULE_NOT_FOUND');
    const command = {
      action: 'update' as const,
      taskId: created.taskId,
      expectedRevision: created.revision,
      patch: { name: 'Renamed' }
    };
    expect(
      await commands.invokeTool(scope.nodeId, { ...toolScope, userId: 2, command })
    ).toMatchObject({ proposalId: expect.any(String), baseRevision: created.revision });
    expect(await commands.execute({ ...scope, userId: 1 }, command, noTargetLookup)).toMatchObject({
      revision: created.revision + 1
    });
    await expect(commands.invokeTool(scope.nodeId, { ...toolScope, command })).rejects.toThrow(
      'SCHEDULE_REVISION_CONFLICT'
    );
    const pendingProposal = (await commands.invokeTool(scope.nodeId, {
      ...toolScope,
      userId: 2,
      command: { ...command, expectedRevision: created.revision + 1 }
    })) as { proposalId: string; baseRevision: number };
    expect(events).toEqual(
      [
        ['create', 1],
        ['propose', 2],
        ['update', 1],
        ['propose', 2]
      ].map(([action, actorUserId]) => ({
        ...scope,
        eventType: `schedule.task.${action}`,
        actorUserId,
        targetType: 'AUTOMATION_TASK',
        targetId: created.taskId,
        result: 'SUCCESS'
      }))
    );
    await withMysqlTransaction(pool, async (connection) => {
      await connection.execute('SELECT id FROM users WHERE id=2 FOR UPDATE');
      await removeResourceAutomations(connection, { ownerUserId: 2 });
      await connection.execute('DELETE FROM users WHERE id=2');
    });
    expect(await store.proposals(scope, created.taskId)).toEqual([]);
    await expect(
      store.resolveProposal(
        scope,
        created.taskId,
        pendingProposal.baseRevision,
        pendingProposal.proposalId,
        1,
        true
      )
    ).rejects.toThrow('SCHEDULE_PROPOSAL_NOT_FOUND');
    expect(await store.get(scope, created.taskId)).toMatchObject({
      ownerUserId: 1,
      revision: pendingProposal.baseRevision
    });
    const bound = (await store.get(scope, created.taskId))!;
    expect(bound.sessionId).not.toBeNull();
    const [firstPin] = await store.dueSessionPins(now);
    expect(firstPin).toMatchObject({ ...scope, sessionId: bound.sessionId });
    expect(await store.checkSessionPin(scope, bound.sessionId!)).toBe(false);
    expect(await store.checkSessionPin(scope, bound.sessionId!, firstPin!.receiptId)).toBe(true);
    const paused = await store.update(scope, bound.id, bound.revision, { enabled: false });
    expect(await store.sessionIndicators(scope, [bound.sessionId!, 'not-bound'])).toEqual({
      sessionIds: [],
      automationSessionIds: [bound.sessionId!]
    });
    expect(await store.checkSessionPin(scope, bound.sessionId!)).toBe(true);
    expect(await store.checkSessionPin(scope, bound.sessionId!, firstPin!.receiptId)).toBe(false);
    const resumed = await store.update(scope, bound.id, paused.revision, { enabled: true });
    await store.settleSessionPin(firstPin!);
    const pins = await store.dueSessionPins(now);
    expect(pins).toHaveLength(1);
    expect(pins[0]).toMatchObject({ ...scope, sessionId: bound.sessionId });
    expect(pins[0]?.receiptId).not.toBe(firstPin!.receiptId);
    expect(await store.unbindRemovedSession(scope, bound.sessionId!)).toBe(true);
    expect(await store.sessionIndicators(scope, [bound.sessionId!])).toEqual({
      sessionIds: [],
      automationSessionIds: []
    });
    expect(await store.dueSessionPins(now)).toEqual([]);
    expect(await store.unbindRemovedSession(scope, bound.sessionId!)).toBe(false);
    await expect(store.create(bound)).rejects.toThrow('SESSION_NOT_FOUND');
    await expect(
      store.update(scope, bound.id, resumed.revision + 1, { sessionId: bound.sessionId })
    ).rejects.toThrow('SESSION_NOT_FOUND');
    expect(await store.get(scope, bound.id)).toMatchObject({
      sessionId: null,
      enabled: false,
      revision: resumed.revision + 1
    });
    await withMysqlTransaction(pool, async (connection) => {
      await connection.execute(
        "SELECT workspace_id FROM workspaces WHERE workspace_id='workspace' FOR UPDATE"
      );
      await removeResourceAutomations(connection, scope);
      await connection.execute("DELETE FROM workspaces WHERE workspace_id='workspace'");
    });
    expect(await store.unbindRemovedSession(scope, bound.sessionId!)).toBe(false);
    const [removals] = await pool.query<RowDataPacket[]>(
      'SELECT * FROM workspace_automation_removed_sessions'
    );
    expect(removals).toEqual([]);
  } finally {
    await pool.end();
    await dropPlaywrightTestDatabase(database);
  }
});
