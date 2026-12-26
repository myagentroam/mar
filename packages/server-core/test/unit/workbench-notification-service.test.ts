import { describe, expect, it, vi } from 'vitest';
import { WorkbenchNotificationService } from '../../src/workbench-notification-service.js';
import { workbenchNotificationMessages } from '../../src/i18n/workbench-notifications.js';
import { createWorkbenchNotificationPool } from './support/workbench-notification-pool.js';

function transactionalDatabase(
  execute: (sql: string, parameters?: unknown[]) => Promise<unknown>,
  userCanRequestNode: () => Promise<boolean>
) {
  const transactionalExecute = vi.fn(async (sql: string, parameters: unknown[] = []) => {
    if (sql.includes('SELECT id FROM users')) return [[{ id: parameters[0] }], []];
    return execute(sql, parameters);
  });
  const connection = {
    beginTransaction: vi.fn(async () => undefined),
    execute: transactionalExecute,
    commit: vi.fn(async () => undefined),
    rollback: vi.fn(async () => undefined),
    release: vi.fn()
  };
  return {
    raw: { execute: transactionalExecute, getConnection: vi.fn(async () => connection) },
    userCanRequestNode,
    connection
  };
}

describe('Server Workbench notification service', () => {
  it('commits both Run terminal notifications when two transactions exhaust the pool', async () => {
    const pool = createWorkbenchNotificationPool(new Map([['node-1/workspace-1', 'Workspace']]));
    const assertCommitted = (userId: number) => {
      expect(pool.committed.some((row) => row.user_id === userId)).toBe(true);
    };
    const push = vi.fn(assertCommitted);
    const offline = vi.fn(assertCommitted);
    const service = new WorkbenchNotificationService(
      pool.database,
      async () => true,
      push,
      () => 1_000,
      undefined,
      offline
    );
    const consumes = [1, 2].map((userId) =>
      service.consume(`node-${userId}`, {
        userId,
        notificationId: `run:workspace-${userId}:run-${userId}`,
        kind: 'RUN_TERMINAL',
        workspaceId: `workspace-${userId}`,
        sessionId: `session-${userId}`,
        sessionTitle: `Session ${userId}`,
        runId: `run-${userId}`,
        occurredAt: 900,
        outcome: 'SUCCEEDED'
      })
    );
    const completed = Promise.all(consumes);

    try {
      // Observe two attempts to commit (fixed) or two queued pool reads (unfixed), not a timeout.
      await Promise.race([
        pool.boundary,
        completed.then(() => {
          throw new Error('Both consumes finished before the transaction checkpoint');
        })
      ]);
      expect({
        leased: pool.leased(),
        queuedTitleReads: pool.queuedTitleReads,
        pendingCommits: pool.pendingCommits(),
        committed: pool.committed.length
      }).toEqual({ leased: 2, queuedTitleReads: [], pendingCommits: 2, committed: 0 });
      expect(pool.lockedUsers.toSorted()).toEqual([1, 2]);
      expect(pool.poolTitleReads).toEqual([]);
      expect(pool.transactionTitleReads).toEqual(
        expect.arrayContaining([
          { userId: 1, values: ['workspace-1', 'node-1'] },
          { userId: 2, values: ['workspace-2', 'node-2'] }
        ])
      );
      expect(push).not.toHaveBeenCalled();
      expect(offline).not.toHaveBeenCalled();

      pool.finishCommit(1);
      expect(await consumes[0]).toBe(true);
      expect(pool.leased()).toBe(1);
      expect(pool.pendingCommits()).toBe(1);
      expect(pool.committed.map((row) => row.user_id)).toEqual([1]);
      expect(push.mock.calls.map(([userId]) => userId)).toEqual([1]);
      expect(offline.mock.calls.map(([userId]) => userId)).toEqual([1]);

      pool.finishCommit(2);
      expect(await completed).toEqual([true, true]);
      expect(pool.leased()).toBe(0);
      expect(pool.committed).toHaveLength(2);
      expect(push).toHaveBeenCalledTimes(2);
      expect(offline).toHaveBeenCalledTimes(2);
      for (const [userId, workspaceName] of [
        [1, 'Workspace'],
        [2, 'workspace-2']
      ] as const) {
        const title = `${workspaceName}${workbenchNotificationMessages['en-US'].titleSeparator}Session ${userId}`;
        const stored = pool.committed.find((row) => row.user_id === userId);
        expect(stored).toMatchObject({
          source_id: `run:workspace-${userId}:run-${userId}`,
          node_id: `node-${userId}`,
          title
        });
        const notification = expect.objectContaining({ id: stored?.id, title });
        expect(push).toHaveBeenCalledWith(userId, { type: 'notification.created', notification });
        expect(offline).toHaveBeenCalledWith(userId, notification, expect.any(Function), {
          runId: `run-${userId}`
        });
      }
    } finally {
      pool.stop();
      await Promise.allSettled(consumes);
    }
  });

  it('persists explicit Agent messages verbatim without inventing a Run terminal or double-enqueueing Push', async () => {
    let row: Record<string, unknown> | undefined;
    const execute = vi.fn(async (sql: string, values: unknown[] = []) => {
      if (sql.includes('DELETE FROM')) return [{ affectedRows: 0 }, []];
      if (sql.includes('SELECT locale')) return [[{ locale: 'en-US' }], []];
      if (sql.includes('INSERT INTO workbench_notifications')) {
        row = {
          id: values[0],
          user_id: values[1],
          source_id: values[2],
          source_key: values[3],
          kind: values[4],
          title: values[5],
          message: values[6],
          node_id: values[7],
          target_type: 'WORKSPACE_SESSION',
          workspace_id: values[8],
          session_id: values[9],
          session_title: values[10],
          run_id: values[11],
          created_at: values[12],
          expires_at: values[13],
          notification_label: values[15] ?? null,
          read_at: null,
          deleted_at: null
        };
        return [{ affectedRows: 1 }, []];
      }
      if (sql.includes('FROM workbench_notifications n LEFT JOIN personal_agents'))
        return [[row], []];
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const database = transactionalDatabase(execute, async () => true);
    const push = vi.fn();
    const offline = vi.fn();
    const service = new WorkbenchNotificationService(
      database as never,
      database.userCanRequestNode,
      push,
      () => 1000,
      undefined,
      offline
    );
    const event = {
      userId: 7,
      notificationId: 'mcp:call-1',
      kind: 'AGENT_MESSAGE',
      title: 'Agent report',
      message: '字'.repeat(4000),
      workspaceId: 'workspace-1',
      sessionId: 'session-1',
      sessionTitle: 'Session',
      runId: 'run-1',
      occurredAt: 900
    };
    await service.consume('node-1', event);
    expect(row).toMatchObject({ kind: 'agent', title: 'Agent report', message: event.message });
    expect(push).toHaveBeenCalledWith(
      7,
      expect.objectContaining({
        type: 'notification.created',
        notification: expect.objectContaining({ kind: 'agent', message: event.message })
      })
    );
    expect(offline).toHaveBeenCalledOnce();
    execute.mockClear();
    await service.consume('node-1', { ...event, message: event.message + 'x' });
    expect(execute).not.toHaveBeenCalled();

    await service.consume('node-1', {
      ...event,
      notificationId: 'mcp:call-2',
      label: 'review_requested'
    });
    expect(row).toMatchObject({ notification_label: 'review_requested' });
    expect(push).toHaveBeenLastCalledWith(
      7,
      expect.objectContaining({
        notification: expect.objectContaining({ label: 'review_requested' })
      })
    );
    execute.mockClear();
    expect(
      await service.consume('node-1', { ...event, notificationId: 'mcp:bad-label', label: 'other' })
    ).toBe(false);
    expect(
      await service.consume('node-1', {
        ...event,
        notificationId: 'mcp:non-agent-label',
        kind: 'RUN_TERMINAL',
        outcome: 'SUCCEEDED',
        label: 'urgent'
      })
    ).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  });

  it('publishes inbox creation immediately and defers only main-session attention previews', async () => {
    let enabled = true;
    const rows: Record<string, unknown>[] = [];
    const execute = vi.fn(async (sql: string, values: unknown[] = []) => {
      if (sql.includes('DELETE FROM workbench_notifications')) return [{ affectedRows: 0 }, []];
      if (sql.includes('SELECT locale FROM users')) return [[{ locale: 'en-US' }], []];
      if (sql.includes('SELECT display_name FROM workspaces'))
        return [[{ display_name: 'Workspace' }], []];
      if (sql.includes('INSERT INTO workbench_notifications')) {
        const row = {
          id: values[0],
          user_id: values[1],
          source_id: values[2],
          source_key: values[3],
          kind: values[4],
          title: values[5],
          message: values[6],
          node_id: values[7],
          target_type: 'WORKSPACE_SESSION',
          workspace_id: values[8],
          session_id: values[9],
          session_title: values[10],
          run_id: values[11],
          created_at: values[12],
          expires_at: values[13],
          session_group: values[14],
          ...(enabled ? { pa_node: 'host', pa_chat: 'chat', revision: 2, auto_revision: 4 } : {}),
          notification_label: null,
          read_at: null,
          deleted_at: null
        };
        rows.push(row);
        return [{ affectedRows: 1 }, []];
      }
      if (sql.includes('FROM workbench_notifications n LEFT JOIN personal_agents'))
        return [rows.filter((row) => row.id === values[0] && row.user_id === values[1]), []];
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const database = transactionalDatabase(execute, async () => true);
    const push = vi.fn();
    const offline = vi.fn();
    const events = vi.fn();
    const service = new WorkbenchNotificationService(
      database as never,
      database.userCanRequestNode,
      push,
      () => 1_000,
      undefined,
      offline,
      undefined,
      events
    );
    const notice = (notificationId: string, sessionGroup?: 'MAIN' | 'CHILD') => ({
      userId: 7,
      notificationId,
      kind: 'APPROVAL_REQUIRED',
      workspaceId: 'workspace-1',
      sessionId: 'session-1',
      ...(sessionGroup === undefined ? {} : { sessionGroup }),
      sessionTitle: 'Session',
      runId: 'run-1',
      attentionExpiresAt: 60_000,
      attentionId: `approval-${sessionGroup ?? 'unknown'}`,
      occurredAt: 900
    });

    await service.consume('node-1', notice('approval:main', 'MAIN'));
    expect(push.mock.calls.slice(0, 2)).toEqual([
      [
        7,
        {
          type: 'notification.preview',
          notificationId: rows[0]?.['id'],
          disposition: 'deferred',
          deadline: 16_000,
          expiresAt: rows[0]?.['expires_at']
        }
      ],
      [7, expect.objectContaining({ type: 'notification.created' })]
    ]);
    expect(offline).toHaveBeenCalledWith(
      7,
      expect.objectContaining({
        kind: 'approval',
        target: expect.objectContaining({ sessionGroup: 'MAIN' })
      }),
      expect.any(Function),
      expect.objectContaining({
        runId: 'run-1',
        sessionGroup: 'MAIN',
        previewDeadline: 16_000,
        attention: expect.objectContaining({
          kind: 'approval',
          id: 'approval-MAIN',
          sessionId: 'session-1'
        })
      })
    );

    expect(events).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ attention: expect.objectContaining({ id: 'approval-MAIN' }) }),
      { nodeId: 'host', conversationId: 'chat', revision: 2, autoRevision: 4 }
    );
    for (const attentionExpiresAt of [undefined, 1001, 16000]) {
      push.mockClear();
      await service.consume('node-1', {
        ...notice('expiring:' + attentionExpiresAt, 'MAIN'),
        attentionExpiresAt
      });
      expect(offline.mock.calls.at(-1)?.[3]?.attentionExpiresAt).toBe(attentionExpiresAt);
      expect(push).toHaveBeenCalledOnce();
      expect(push).toHaveBeenCalledWith(
        7,
        expect.objectContaining({ type: 'notification.created' })
      );
    }
    push.mockClear();
    await service.consume('node-1', notice('approval:child', 'CHILD'));
    expect(push).toHaveBeenCalledOnce();
    expect(push).toHaveBeenCalledWith(7, expect.objectContaining({ type: 'notification.created' }));
    expect(push).not.toHaveBeenCalledWith(
      7,
      expect.objectContaining({ type: 'notification.preview', disposition: 'deferred' })
    );

    push.mockClear();
    await service.consume('node-1', notice('approval:unknown-group'));
    expect(events).toHaveBeenCalledTimes(4);
    expect(push).toHaveBeenCalledExactlyOnceWith(
      7,
      expect.objectContaining({ type: 'notification.created' })
    );
    enabled = false;
    push.mockClear();
    await service.consume('node-1', notice('approval:disabled', 'MAIN'));
    expect(events).toHaveBeenCalledTimes(4);
    expect(offline.mock.calls.at(-1)?.[3]).not.toHaveProperty('previewDeadline');
    expect(push).toHaveBeenCalledOnce();
    expect(push).toHaveBeenCalledWith(7, expect.objectContaining({ type: 'notification.created' }));
  });

  it('stores localized final copy by user locale and pushes idempotently by stable source', async () => {
    const rows: Record<string, unknown>[] = [];
    let locale = 'zh-CN';
    const execute = vi.fn(async (sql: string, parameters: unknown[] = []) => {
      if (sql.includes('DELETE FROM workbench_notifications')) return [{ affectedRows: 0 }, []];
      if (sql.includes('SELECT locale FROM users')) return [[{ locale }], []];
      if (sql.includes('SELECT display_name FROM workspaces'))
        return [[{ display_name: '我的工作区' }], []];
      if (sql.includes('UPDATE users SET locale')) {
        locale = String(parameters[0]);
        return [{ affectedRows: 1 }, []];
      }
      if (sql.includes('INSERT INTO workbench_notifications')) {
        const sourceKey = String(parameters[3]);
        if (rows.some((row) => row.source_key === sourceKey)) return [{ affectedRows: 0 }, []];
        rows.push({
          id: parameters[0],
          user_id: parameters[1],
          source_id: parameters[2],
          source_key: sourceKey,
          kind: parameters[4],
          title: parameters[5],
          message: parameters[6],
          node_id: parameters[7],
          workspace_id: parameters[8],
          session_id: parameters[9],
          session_title: parameters[10],
          run_id: parameters[11],
          created_at: parameters[12],
          expires_at: parameters[13],
          read_at: null,
          deleted_at: null
        });
        return [{ affectedRows: 1 }, []];
      }
      if (sql.includes('FROM workbench_notifications n LEFT JOIN personal_agents'))
        return [[rows.find((row) => row.id === parameters[0])], []];
      throw new Error(`UNEXPECTED_SQL:${sql}`);
    });
    const push = vi.fn();
    const database = transactionalDatabase(
      execute,
      vi.fn(async () => true)
    );
    const offline =
      vi.fn<(userId: number, notification: unknown, authorize: () => Promise<boolean>) => void>();
    const service = new WorkbenchNotificationService(
      database as never,
      database.userCanRequestNode,
      push,
      () => 1_000,
      undefined,
      offline
    );
    const event = {
      userId: 7,
      notificationId: 'run:workspace-1:run-1',
      kind: 'RUN_TERMINAL',
      workspaceId: 'workspace-1',
      sessionId: 'session-1',
      sessionTitle: '测试会话',
      runId: 'run-1',
      occurredAt: 900,
      outcome: 'SUCCEEDED'
    };
    await service.consume('node-1', event);
    await service.setLocale(7, 'en-US');
    await service.consume('node-1', event);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(
      expect.objectContaining({
        title: '我的工作区：测试会话',
        message: '运行已完成，点击查看相关会话。'
      })
    );
    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith(7, expect.objectContaining({ type: 'notification.created' }));
    expect(offline).toHaveBeenCalledOnce();
    expect(offline.mock.invocationCallOrder[0]).toBeGreaterThan(
      database.connection.commit.mock.invocationCallOrder[0]!
    );
    const authorize = offline.mock.calls[0]![2];
    expect(await authorize()).toBe(true);
    vi.mocked(database.userCanRequestNode).mockResolvedValueOnce(false);
    expect(await authorize()).toBe(false);
    expect(
      execute.mock.calls.filter(([sql]) => sql.includes('DELETE FROM workbench_notifications'))
    ).toHaveLength(1);
    const insertSql = execute.mock.calls.find(([sql]) =>
      sql.includes('INSERT INTO workbench_notifications')
    )?.[0];
    expect(insertSql).toContain('ON DUPLICATE KEY UPDATE');
    expect(insertSql).not.toContain('IGNORE');
  });

  it('rolls back and releases when notification persistence fails before pushing', async () => {
    const execute = vi.fn(async (sql: string, parameters: unknown[] = []) => {
      if (sql.includes('DELETE FROM workbench_notifications')) return [{ affectedRows: 0 }, []];
      if (sql.includes('SELECT locale FROM users')) return [[{ locale: 'en-US' }], []];
      if (sql.includes('SELECT display_name FROM workspaces'))
        return [[{ display_name: 'Workspace' }], []];
      if (sql.includes('INSERT INTO workbench_notifications')) throw new Error('DB_WRITE_FAILED');
      throw new Error(`UNEXPECTED_SQL:${sql}:${JSON.stringify(parameters)}`);
    });
    const push = vi.fn();
    const database = transactionalDatabase(
      execute,
      vi.fn(async () => true)
    );
    const service = new WorkbenchNotificationService(
      database as never,
      database.userCanRequestNode,
      push,
      () => 1_000
    );

    await expect(
      service.consume('node-1', {
        userId: 7,
        notificationId: 'run:workspace-1:run-failed',
        kind: 'RUN_TERMINAL',
        workspaceId: 'workspace-1',
        sessionId: 'session-1',
        sessionTitle: 'Session',
        runId: 'run-failed',
        occurredAt: 900,
        outcome: 'FAILED'
      })
    ).rejects.toThrow('DB_WRITE_FAILED');
    expect(database.connection.commit).not.toHaveBeenCalled();
    expect(database.connection.rollback).toHaveBeenCalledOnce();
    expect(database.connection.release).toHaveBeenCalledOnce();
    expect(database.connection.rollback.mock.invocationCallOrder[0]!).toBeLessThan(
      database.connection.release.mock.invocationCallOrder[0]!
    );
    expect(push).not.toHaveBeenCalled();
  });

  it('uses workspace and session titles in English notifications while retaining the post-status open prompt', async () => {
    let inserted: Record<string, unknown> | undefined;
    const execute = vi.fn(async (sql: string, parameters: unknown[] = []) => {
      if (sql.includes('DELETE FROM workbench_notifications')) return [{ affectedRows: 0 }, []];
      if (sql.includes('SELECT locale FROM users')) return [[{ locale: 'en-US' }], []];
      if (sql.includes('SELECT display_name FROM workspaces'))
        return [[{ display_name: 'Workspace' }], []];
      if (sql.includes('INSERT INTO workbench_notifications')) {
        inserted = {
          id: parameters[0],
          kind: parameters[4],
          title: parameters[5],
          message: parameters[6],
          node_id: parameters[7],
          workspace_id: parameters[8],
          session_id: parameters[9],
          session_title: parameters[10],
          created_at: parameters[12],
          expires_at: parameters[13],
          read_at: null
        };
        return [{ affectedRows: 1 }, []];
      }
      if (sql.includes('FROM workbench_notifications n LEFT JOIN personal_agents'))
        return [[inserted], []];
      throw new Error(`UNEXPECTED_SQL:${sql}`);
    });
    const database = transactionalDatabase(
      execute,
      vi.fn(async () => true)
    );
    const service = new WorkbenchNotificationService(
      database as never,
      database.userCanRequestNode,
      vi.fn(),
      () => 1_000
    );

    await service.consume('node-1', {
      userId: 7,
      notificationId: 'run:workspace-1:run-1',
      kind: 'RUN_TERMINAL',
      workspaceId: 'workspace-1',
      sessionId: 'session-1',
      sessionTitle: 'Session',
      runId: 'run-1',
      occurredAt: 900,
      outcome: 'SUCCEEDED'
    });

    expect(inserted).toEqual(
      expect.objectContaining({
        title: 'Workspace: Session',
        message: 'Run completed. Open the related session.'
      })
    );
  });

  it('rejects notifications without an initiating user or resource access', async () => {
    const execute = vi.fn();
    const database = {
      raw: { execute },
      userCanRequestNode: vi.fn(async () => false)
    };
    const service = new WorkbenchNotificationService(
      database as never,
      database.userCanRequestNode,
      vi.fn(),
      () => 1_000
    );
    expect(await service.consume('node-1', { notificationId: 'missing-user' })).toBe(false);
    expect(
      await service.consume('node-1', {
        userId: 7,
        notificationId: 'run:1',
        kind: 'RUN_TERMINAL',
        workspaceId: 'workspace-1',
        sessionId: 'session-1',
        sessionTitle: 'Session',
        runId: 'run-1',
        occurredAt: 900,
        outcome: 'SUCCEEDED'
      })
    ).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  });

  it('rejects generic scheduling events and accepts only projected automation terminal notices', async () => {
    const execute = vi.fn(async (sql: string, _parameters?: unknown[]) => {
      void _parameters;
      if (sql.includes('DELETE FROM workbench_notifications')) return [{ affectedRows: 0 }, []];
      if (sql.includes('SELECT locale FROM users')) return [[{ locale: 'en-US' }], []];
      if (sql.includes('SELECT display_name FROM workspaces'))
        return [[{ display_name: 'Workspace' }], []];
      if (sql.includes('INSERT INTO workbench_notifications')) return [{ affectedRows: 1 }, []];
      if (sql.includes('FROM workbench_notifications n LEFT JOIN personal_agents')) return [[], []];
      throw new Error(`UNEXPECTED_SQL:${sql}`);
    });
    const userCanRequestNode = vi.fn(async () => true);
    const database = transactionalDatabase(execute, userCanRequestNode);
    const service = new WorkbenchNotificationService(
      database as never,
      database.userCanRequestNode,
      vi.fn(),
      () => 1_000
    );
    const event = {
      userId: 8,
      notificationId: 'schedule-terminal:task-1:due-2',
      kind: 'SCHEDULE_TERMINAL',
      workspaceId: 'workspace-1',
      sessionId: 'session-1',
      sessionTitle: 'Session',
      runId: 'run-2',
      occurredAt: 900,
      outcome: 'SUCCEEDED'
    };
    expect(await service.consume('node-1', event)).toBe(false);
    for (const kind of ['SCHEDULE_SKIPPED', 'SCHEDULE_FAILED', 'SCHEDULE_PROPOSAL']) {
      expect(await service.consume('node-1', { ...event, kind, outcome: undefined })).toBe(false);
      expect(
        await service.consumeAutomation('node-1', { ...event, kind, outcome: undefined })
      ).toBe(false);
    }
    expect(userCanRequestNode).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(await service.consumeAutomation('node-1', event)).toBe(true);
    expect(userCanRequestNode).toHaveBeenCalledExactlyOnceWith(
      8,
      'node-1',
      'automation.notification.receive',
      event,
      'workspace-1'
    );
    const insertions = execute.mock.calls.filter(([sql]) =>
      sql.includes('INSERT INTO workbench_notifications')
    );
    expect(insertions.map(([, values]) => [values?.[1], values?.[4]])).toEqual([[8, 'run']]);
    userCanRequestNode.mockResolvedValue(false);
    execute.mockClear();
    expect(await service.consumeAutomation('node-1', { ...event, notificationId: 'another' })).toBe(
      false
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it('deduplicates task-only notices and filters their exact Workspace on delivery and reads', async () => {
    let row: Record<string, unknown> | undefined;
    const execute = vi.fn(async (sql: string, parameters: unknown[] = []) => {
      if (sql.startsWith('DELETE FROM')) return [{ affectedRows: 0 }, []];
      if (sql.startsWith('SELECT locale FROM users')) return [[{ locale: 'en-US' }], []];
      if (sql.startsWith('SELECT username FROM users')) return [[{ username: 'test' }], []];
      if (sql.startsWith('SELECT id FROM nodes')) return [[{ id: 'node-1' }], []];
      if (sql.startsWith('SELECT workspace_id,node_id FROM workspaces'))
        return [[{ workspace_id: 'workspace-1', node_id: 'node-1' }], []];
      if (sql.startsWith('SELECT display_name FROM workspaces'))
        return [[{ display_name: 'Workspace' }], []];
      if (sql.startsWith('INSERT INTO workbench_notifications')) {
        expect(sql).toContain('task_id,task_reference,session_title,run_id');
        expect(sql).not.toContain('session_id');
        const keys = [
          'id',
          'user_id',
          'source_id',
          'source_key',
          'kind',
          'title',
          'message',
          'node_id',
          'target_type',
          'workspace_id',
          'task_id',
          'task_reference',
          'session_title',
          'run_id',
          'created_at',
          'expires_at'
        ];
        if (row?.source_key === parameters[3]) return [{ affectedRows: 0 }, []];
        row = {
          ...Object.fromEntries(keys.map((key, i) => [key, parameters[i]])),
          task_reference: JSON.parse(String(parameters[keys.indexOf('task_reference')])),
          read_at: null,
          deleted_at: null
        };
        return [{ affectedRows: 1 }, []];
      }
      if (
        sql.startsWith('SELECT * FROM workbench_notifications') ||
        sql.includes('FROM workbench_notifications n LEFT JOIN personal_agents')
      ) {
        const userId = sql.includes('WHERE user_id=?') ? parameters[0] : parameters[1];
        return [row?.user_id === userId ? [row] : [], []];
      }
      throw new Error(`UNEXPECTED_SQL:${sql}`);
    });
    let accessible = true;
    const authorize = vi.fn(
      async (
        userId: number,
        nodeId: string,
        operation: string,
        _payload: unknown,
        workspaceId?: string
      ) =>
        accessible &&
        userId === 7 &&
        nodeId === 'node-1' &&
        operation === 'automation.notification.receive' &&
        workspaceId === 'workspace-1'
    );
    const database = transactionalDatabase(execute, async () => true);
    const push = vi.fn();
    const offline =
      vi.fn<(userId: number, notification: unknown, authorize: () => Promise<boolean>) => void>();
    const service = new WorkbenchNotificationService(
      database as never,
      authorize,
      push,
      () => 1_000,
      undefined,
      offline
    );
    const event = {
      targetType: 'SCHEDULED_TASK',
      userId: 7,
      kind: 'SCHEDULE_TERMINAL',
      outcome: 'FAILED',
      workspaceId: 'workspace-1',
      taskId: 'task-1',
      taskName: 'Daily check',
      reference: { kind: 'occurrence', id: 'occurrence-1' },
      runId: 'occurrence-1',
      notificationId: 'schedule:task-1:occurrence-1',
      occurredAt: 900
    };
    expect(await service.consume('node-1', event)).toBe(false);
    expect(await service.consumeAutomation('node-other', event)).toBe(false);
    expect(await service.consumeAutomation('node-1', { ...event, sessionId: 'bootstrap' })).toBe(
      false
    );
    expect(execute).not.toHaveBeenCalled();
    expect(await service.consumeAutomation('node-1', event)).toBe(true);
    expect(await service.consumeAutomation('node-1', event)).toBe(true);
    expect(push).toHaveBeenCalledExactlyOnceWith(7, {
      type: 'notification.created',
      notification: expect.objectContaining({
        kind: 'schedule',
        id: row!.id,
        title: 'Workspace: Daily check',
        message: 'Scheduled task failed, open the scheduled task for details.',
        target: {
          targetType: 'SCHEDULED_TASK',
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          taskId: 'task-1',
          taskName: 'Daily check',
          reference: event.reference
        }
      })
    });
    expect(offline).toHaveBeenCalledOnce();
    const id = String(row!.id);
    expect(await service.list(7)).toHaveLength(1);
    expect(await service.list(8)).toEqual([]);
    expect(await service.resolveExternalDelivery(7, id)).toBeDefined();
    accessible = false;
    expect(await offline.mock.calls[0]![2]()).toBe(false);
    expect(await service.list(7)).toEqual([]);
    expect(await service.resolveExternalDelivery(7, id)).toBeUndefined();
    expect(await service.consumeAutomation('node-1', { ...event, notificationId: 'new' })).toBe(
      false
    );
  });

  it.each([
    ['W', 'Test Session', 147],
    ['工', '测试会话', 155]
  ] as const)(
    'limits notification titles with workspace names and separators to fit notification storage (%s)',
    async (character, sessionTitle, limit) => {
      let insertedTitle = '';
      const execute = vi.fn(async (sql: string, parameters: unknown[] = []) => {
        if (sql.includes('DELETE FROM workbench_notifications')) return [{ affectedRows: 0 }, []];
        if (sql.includes('SELECT locale FROM users')) return [[{ locale: 'zh-CN' }], []];
        if (sql.includes('SELECT display_name FROM workspaces'))
          return [[{ display_name: character.repeat(200) }], []];
        if (sql.includes('INSERT INTO workbench_notifications')) {
          insertedTitle = String(parameters[5]);
          return [{ affectedRows: 1 }, []];
        }
        if (sql.includes('FROM workbench_notifications n LEFT JOIN personal_agents'))
          return [[], []];
        throw new Error(`UNEXPECTED_SQL:${sql}`);
      });
      const database = transactionalDatabase(
        execute,
        vi.fn(async () => true)
      );
      const service = new WorkbenchNotificationService(
        database as never,
        database.userCanRequestNode,
        vi.fn(),
        () => 1_000
      );

      await service.consume('node-1', {
        userId: 7,
        notificationId: 'run:workspace-1:run-1',
        kind: 'RUN_TERMINAL',
        workspaceId: 'workspace-1',
        sessionId: 'session-1',
        sessionTitle,
        runId: 'run-1',
        occurredAt: 900,
        outcome: 'SUCCEEDED'
      });

      expect(insertedTitle).toBe(`${character.repeat(limit)}：${sessionTitle}`);
      expect(insertedTitle).toHaveLength(160);
    }
  );

  it('rejects Node events whose notification type and terminal outcome do not match', async () => {
    const database = {
      raw: { execute: vi.fn() },
      userCanRequestNode: vi.fn(async () => true)
    };
    const service = new WorkbenchNotificationService(
      database as never,
      database.userCanRequestNode,
      vi.fn(),
      () => 1_000
    );
    const base = {
      userId: 7,
      notificationId: 'run:1',
      workspaceId: 'workspace-1',
      sessionId: 'session-1',
      sessionTitle: 'Session',
      runId: 'run-1',
      occurredAt: 900
    };
    expect(
      await service.consume('node-1', { ...base, kind: 'RUN_TERMINAL', outcome: 'UNKNOWN' })
    ).toBe(false);
    expect(
      await service.consumeAutomation('node-1', {
        ...base,
        kind: 'SCHEDULE_TERMINAL',
        outcome: 'UNKNOWN'
      })
    ).toBe(false);
    expect(
      await service.consume('node-1', {
        ...base,
        kind: 'APPROVAL_REQUIRED',
        outcome: 'SUCCEEDED'
      })
    ).toBe(false);
    expect(database.userCanRequestNode).not.toHaveBeenCalled();
    expect(database.raw.execute).not.toHaveBeenCalled();
  });

  it('rejects ordinary notifications with an invalid session group before authorization or storage', async () => {
    const database = {
      raw: { execute: vi.fn() },
      userCanRequestNode: vi.fn(async () => true)
    };
    const push = vi.fn();
    const service = new WorkbenchNotificationService(
      database as never,
      database.userCanRequestNode,
      push,
      () => 1_000
    );
    const base = {
      userId: 7,
      notificationId: 'run:1',
      kind: 'RUN_TERMINAL',
      workspaceId: 'workspace-1',
      targetType: 'WORKSPACE_SESSION',
      sessionId: 'session-1',
      sessionTitle: 'Session',
      runId: 'run-1',
      occurredAt: 900,
      outcome: 'SUCCEEDED'
    };

    for (const sessionGroup of ['OTHER', 'main', null, 1])
      expect(await service.consume('node-1', { ...base, sessionGroup })).toBe(false);

    expect(database.userCanRequestNode).not.toHaveBeenCalled();
    expect(database.raw.execute).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });

  it('ignores expired notifications after authorization without accessing notification storage', async () => {
    const database = {
      raw: { execute: vi.fn() },
      userCanRequestNode: vi.fn(async () => true)
    };
    const service = new WorkbenchNotificationService(
      database as never,
      database.userCanRequestNode,
      vi.fn(),
      () => 24 * 60 * 60_000 + 1
    );

    expect(
      await service.consume('node-1', {
        userId: 7,
        notificationId: 'run:expired',
        kind: 'RUN_TERMINAL',
        workspaceId: 'workspace-1',
        sessionId: 'session-1',
        sessionTitle: 'Session',
        runId: 'run-expired',
        occurredAt: 0,
        outcome: 'SUCCEEDED'
      })
    ).toBe(true);
    expect(database.userCanRequestNode).toHaveBeenCalledOnce();
    expect(database.raw.execute).not.toHaveBeenCalled();
  });

  it('stores deep-linkable hosted conversation terminal notifications using template authorization alone', async () => {
    let inserted: Record<string, unknown> | undefined;
    let locale: 'zh-CN' | 'en-US' = 'zh-CN';
    const execute = vi.fn(async (sql: string, parameters: unknown[] = []) => {
      if (sql.includes('DELETE FROM workbench_notifications')) return [{ affectedRows: 0 }, []];
      if (sql.includes('SELECT locale FROM users')) return [[{ locale }], []];
      if (sql.includes('INSERT INTO workbench_notifications')) {
        inserted = {
          id: parameters[0],
          user_id: parameters[1],
          source_id: parameters[2],
          source_key: parameters[3],
          kind: parameters[4],
          title: parameters[5],
          message: parameters[6],
          node_id: parameters[7],
          target_type: parameters[8],
          workspace_id: parameters[9],
          session_id: parameters[10],
          session_title: parameters[11],
          conversation_id: parameters[12],
          run_id: parameters[13],
          created_at: parameters[14],
          expires_at: parameters[15],
          read_at: null,
          deleted_at: null
        };
        return [{ affectedRows: 1 }, []];
      }
      if (sql.includes('FROM workbench_notifications n LEFT JOIN personal_agents'))
        return [[inserted], []];
      throw new Error(`UNEXPECTED_SQL:${sql}`);
    });
    const authorizeConversationTarget = vi.fn(async () => true);
    const userCanRequestNode = vi.fn(async () => false);
    const push = vi.fn();
    const database = transactionalDatabase(execute, userCanRequestNode);
    const service = new WorkbenchNotificationService(
      database as never,
      database.userCanRequestNode,
      push,
      () => 1_000,
      authorizeConversationTarget,
      undefined,
      async () => (locale === 'en-US' ? 'Hosted research' : '托管研究')
    );

    expect(
      await service.consume('node-1', {
        targetType: 'CONVERSATION',
        userId: 7,
        templateId: 'template-1',
        notificationId: 'run:node-1:conversation-1:run-1',
        kind: 'RUN_TERMINAL',
        conversationId: 'conversation-1',
        runId: 'run-1',
        occurredAt: 900,
        outcome: 'FAILED'
      })
    ).toBe(true);

    expect(authorizeConversationTarget).toHaveBeenCalledWith(7, 'node-1', 'template-1');
    expect(userCanRequestNode).not.toHaveBeenCalled();
    expect(inserted).toMatchObject({
      title: '托管研究',
      message: '运行失败，点击查看对话。',
      target_type: 'HOSTED_CONVERSATION',
      workspace_id: null,
      session_id: null,
      session_title: '托管研究',
      conversation_id: 'conversation-1'
    });
    expect(push).toHaveBeenCalledWith(7, {
      type: 'notification.created',
      notification: expect.objectContaining({
        target: {
          targetType: 'CONVERSATION',
          nodeId: 'node-1',
          conversationId: 'conversation-1',
          conversationName: '托管研究'
        }
      })
    });

    const failure = {
      targetType: 'CONVERSATION',
      userId: 7,
      templateId: 'template-1',
      conversationId: 'conversation-1',
      notificationId: 'goal:chat:1',
      kind: 'GOAL_PREPARATION_FAILED',
      runId: 'goal-1',
      occurredAt: 940,
      errorCode: 'CONNECTOR_VERSION_UNAVAILABLE',
      extra: 'not for display'
    };
    expect(await service.consume('node-1', { ...failure, errorCode: 'private details' })).toBe(
      false
    );
    expect(
      await service.consume('node-1', {
        ...failure,
        targetType: 'WORKSPACE_SESSION',
        workspaceId: 'w',
        sessionId: 's',
        sessionTitle: 's'
      })
    ).toBe(false);
    expect(
      await service.consume('node-1', {
        ...failure,
        kind: [failure.kind],
        targetType: 'WORKSPACE_SESSION',
        workspaceId: 'w',
        sessionId: 's',
        sessionTitle: 's'
      })
    ).toBe(false);
    expect(userCanRequestNode).not.toHaveBeenCalled();
    expect(await service.consume('node-1', failure)).toBe(true);
    expect(inserted).toMatchObject({
      title: '托管研究',
      kind: 'run',
      message:
        '目标已终止，重试后仍无法准备运行环境：连接器版本不可用（CONNECTOR_VERSION_UNAVAILABLE）。'
    });
    locale = 'en-US';
    expect(
      await service.consume('node-1', {
        ...failure,
        notificationId: 'goal:chat:2',
        errorCode: 'CONVERSATION_START_FAILED'
      })
    ).toBe(true);
    expect(inserted).toMatchObject({
      title: 'Hosted research',
      message: 'Goal stopped. Run preparation failed after retries (CONVERSATION_START_FAILED).'
    });
    await service.consume('node-1', {
      targetType: 'CONVERSATION',
      userId: 7,
      templateId: 'template-1',
      notificationId: 'run:node-1:conversation-1:run-2',
      kind: 'RUN_TERMINAL',
      conversationId: 'conversation-1',
      runId: 'run-2',
      occurredAt: 950,
      outcome: 'SUCCEEDED'
    });

    expect(inserted).toMatchObject({
      title: 'Hosted research',
      message: 'Run completed. Open the conversation.'
    });
  });

  it('rejects hosted notifications when template authorization fails and synchronizes bulk conversation reads only when they change', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce([{ affectedRows: 2 }, []])
      .mockResolvedValueOnce([[{ id: 'notification-1' }, { id: 'notification-2' }], []]);
    const push = vi.fn();
    const service = new WorkbenchNotificationService(
      { raw: { execute } } as never,
      vi.fn(async () => true),
      push,
      () => 1_000,
      vi.fn(async () => false)
    );

    expect(
      await service.consume('node-1', {
        targetType: 'CONVERSATION',
        userId: 7,
        templateId: 'template-1',
        notificationId: 'run:node-1:conversation-1:run-1',
        kind: 'RUN_TERMINAL',
        conversationId: 'conversation-1',
        runId: 'run-1',
        occurredAt: 900,
        outcome: 'SUCCEEDED'
      })
    ).toBe(false);
    expect(execute).not.toHaveBeenCalled();

    await service.markConversationRead(7, 'node-1', 'conversation-1');
    expect(execute).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining("target_type='HOSTED_CONVERSATION'"),
      [1_000, 7, 'node-1', 'conversation-1', 1_000]
    );
    expect(execute).toHaveBeenNthCalledWith(2, expect.stringContaining('SELECT id'), [
      7,
      'node-1',
      'conversation-1',
      1_000,
      1_000
    ]);
    expect(push).toHaveBeenCalledWith(7, {
      type: 'notification.conversation-read',
      nodeId: 'node-1',
      conversationId: 'conversation-1',
      notificationIds: ['notification-1', 'notification-2'],
      readAt: 1_000
    });
  });

  it('preserves notification timestamps when stored notifications are read and restored', async () => {
    const createdAt = 1_000;
    let now = 10_000;
    const row = {
      id: 'notification-1',
      kind: 'run',
      title: 'Workspace: Session',
      message: 'Scheduled task skipped, open the session for details.',
      node_id: 'node-1',
      workspace_id: 'workspace-1',
      session_id: 'session-1',
      session_title: 'Session',
      created_at: createdAt,
      expires_at: createdAt + 24 * 60 * 60_000,
      read_at: null as number | null
    };
    const execute = vi.fn(async (sql: string) => {
      if (sql.includes('DELETE FROM')) return [{ affectedRows: 0 }, []];
      if (sql.includes('SELECT * FROM')) return [[row], []];
      if (sql.startsWith('SELECT id')) return [[{ id: row.id }], []];
      if (sql.includes('UPDATE workbench_notifications SET read_at=')) {
        row.read_at = now;
        return [{ affectedRows: 1 }, []];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const database = { raw: { execute } };
    const push = vi.fn();
    const authorizeNodeRequest = async () => true;
    const service = new WorkbenchNotificationService(
      database as never,
      authorizeNodeRequest,
      push,
      () => now
    );
    expect(await service.list(7)).toEqual([
      expect.objectContaining({
        createdAt,
        updatedAt: createdAt,
        read: false,
        target: expect.objectContaining({ sessionGroup: 'MAIN' })
      })
    ]);

    now = 20_000;
    await service.markSessionRead(7, 'node-1', 'workspace-1', 'session-1');
    expect(push).toHaveBeenCalledWith(7, {
      type: 'notification.session-read',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      sessionId: 'session-1',
      notificationIds: ['notification-1'],
      readAt: now
    });

    const restored = new WorkbenchNotificationService(
      database as never,
      authorizeNodeRequest,
      vi.fn(),
      () => now
    );
    expect(await restored.list(7)).toEqual([
      expect.objectContaining({
        createdAt,
        updatedAt: createdAt,
        read: true,
        target: expect.objectContaining({ sessionGroup: 'MAIN' })
      })
    ]);
  });

  it('reclassifies only active authorized Workspace notifications for the exact Session and preserves read state and TTL', async () => {
    const now = 1_000;
    const makeRow = (id: string, userId: number, overrides: Record<string, unknown> = {}) => ({
      id,
      user_id: userId,
      kind: 'run',
      title: 'Workspace: Session',
      message: 'Notification',
      node_id: 'node-1',
      target_type: 'WORKSPACE_SESSION',
      workspace_id: 'workspace-1',
      session_id: 'session-1',
      session_title: 'Session',
      run_id: 'run-1',
      created_at: 700,
      expires_at: 10_000,
      read_at: null as number | null,
      deleted_at: null as number | null,
      session_group: 'CHILD',
      ...overrides
    });
    const rows: Record<string, unknown>[] = [
      makeRow('unread-7', 7),
      makeRow('read-7', 7, { read_at: 900 }),
      makeRow('revoked-8', 8),
      makeRow('other-workspace', 9, { workspace_id: 'workspace-other' }),
      makeRow('other-session', 10, { session_id: 'session-other' }),
      makeRow('other-node', 11, { node_id: 'node-other' }),
      makeRow('conversation', 12, { target_type: 'HOSTED_CONVERSATION' }),
      makeRow('deleted', 13, { deleted_at: 900 }),
      makeRow('expired', 14, { expires_at: now })
    ];
    const before = rows.map((row) => ({ ...row }));
    const execute = vi.fn(async (sql: string, parameters: unknown[] = []) => {
      if (sql.startsWith('SELECT DISTINCT user_id FROM workbench_notifications')) {
        expect(sql).toContain('node_id=? AND workspace_id=? AND session_id=?');
        expect(sql).toContain("target_type='WORKSPACE_SESSION'");
        expect(sql).toContain('deleted_at IS NULL AND expires_at>?');
        const [nodeId, workspaceId, sessionId, timestamp] = parameters;
        const userIds = new Set(
          rows
            .filter(
              (row) =>
                row.node_id === nodeId &&
                row.workspace_id === workspaceId &&
                row.session_id === sessionId &&
                row.target_type === 'WORKSPACE_SESSION' &&
                row.deleted_at == null &&
                Number(row.expires_at) > Number(timestamp)
            )
            .map((row) => row.user_id)
        );
        return [[...userIds].map((user_id) => ({ user_id })), []];
      }
      if (sql.startsWith('UPDATE workbench_notifications SET session_group=')) {
        expect(sql).toContain(
          "node_id=? AND workspace_id=? AND session_id=? AND target_type='WORKSPACE_SESSION'"
        );
        expect(sql).toContain('deleted_at IS NULL AND expires_at>?');
        const [sessionGroup, userId, nodeId, workspaceId, sessionId, timestamp] = parameters;
        let affectedRows = 0;
        for (const row of rows) {
          if (
            row.user_id !== userId ||
            row.node_id !== nodeId ||
            row.workspace_id !== workspaceId ||
            row.session_id !== sessionId ||
            row.target_type !== 'WORKSPACE_SESSION' ||
            row.deleted_at != null ||
            Number(row.expires_at) <= Number(timestamp)
          )
            continue;
          row.session_group = sessionGroup;
          affectedRows += 1;
        }
        return [{ affectedRows }, []];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const userCanRequestNode = vi.fn(async (userId: number) => userId !== 8);
    const push = vi.fn();
    const service = new WorkbenchNotificationService(
      { raw: { execute }, userCanRequestNode } as never,
      userCanRequestNode,
      push,
      () => now
    );
    const change = {
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      sessionId: 'session-1',
      sessionGroup: 'MAIN'
    } as const;

    await service.reclassify(change);

    expect(userCanRequestNode).toHaveBeenCalledTimes(2);
    expect(userCanRequestNode).toHaveBeenCalledWith(
      7,
      'node-1',
      'workbench.event.receive',
      change,
      'workspace-1'
    );
    expect(userCanRequestNode).toHaveBeenCalledWith(
      8,
      'node-1',
      'workbench.event.receive',
      change,
      'workspace-1'
    );
    expect(rows.filter((row) => row.session_group === 'MAIN').map((row) => row.id)).toEqual([
      'unread-7',
      'read-7'
    ]);
    expect(rows.find((row) => row.id === 'revoked-8')?.session_group).toBe('CHILD');
    expect(rows.filter((row) => row.session_group === 'CHILD').map((row) => row.id)).toEqual([
      'revoked-8',
      'other-workspace',
      'other-session',
      'other-node',
      'conversation',
      'deleted',
      'expired'
    ]);
    for (const id of ['unread-7', 'read-7']) {
      const index = rows.findIndex((row) => row.id === id);
      expect(rows[index]).toMatchObject({
        read_at: before[index]?.read_at,
        expires_at: before[index]?.expires_at,
        created_at: before[index]?.created_at,
        deleted_at: before[index]?.deleted_at
      });
    }
    expect(push).toHaveBeenCalledExactlyOnceWith(7, { type: 'notification.updated' });
    expect(push).toHaveBeenCalledTimes(1);
  });

  it.each(['session', 'conversation'] as const)(
    'confirms only persisted reads for %s, not late notifications with an old occurrence time',
    async (target) => {
      const rows = [{ id: 'covered', created_at: 900, read_at: null as number | null }];
      const execute = vi.fn(async (sql: string, parameters: unknown[] = []) => {
        if (sql.startsWith('UPDATE workbench_notifications')) {
          rows[0]!.read_at = Number(parameters[0]);
          rows.push({ id: 'late', created_at: 800, read_at: null });
          return [{ affectedRows: 1 }, []];
        }
        expect(sql).toContain('SELECT id FROM workbench_notifications');
        expect(sql).toContain('read_at=?');
        expect(sql).toContain('LIMIT 251');
        expect(parameters).toEqual(
          target === 'session'
            ? [7, 'node-1', 'workspace-1', 'session-1', 1_000, 1_000]
            : [7, 'node-1', 'conversation-1', 1_000, 1_000]
        );
        return [rows.filter((row) => row.read_at === 1_000), []];
      });
      const push = vi.fn();
      const service = new WorkbenchNotificationService(
        { raw: { execute } } as never,
        vi.fn(async () => true),
        push,
        () => 1_000
      );
      if (target === 'session')
        await service.markSessionRead(7, 'node-1', 'workspace-1', 'session-1');
      else await service.markConversationRead(7, 'node-1', 'conversation-1');
      expect(push).toHaveBeenCalledExactlyOnceWith(
        7,
        expect.objectContaining({ notificationIds: ['covered'], readAt: 1_000 })
      );
      expect(rows[1]!.read_at).toBeNull();
    }
  );

  it.each([
    ['session', 250],
    ['session', 251],
    ['conversation', 250],
    ['conversation', 251]
  ] as const)('bounds %s confirmations with %s persisted reads', async (target, count) => {
    const ids = Array.from({ length: count }, (_, index) => ({ id: `notification-${index}` }));
    const execute = vi.fn(async (sql: string) =>
      sql.startsWith('SELECT id') ? [ids, []] : [{ affectedRows: count }, []]
    );
    const push = vi.fn();
    const service = new WorkbenchNotificationService(
      { raw: { execute } } as never,
      vi.fn(async () => true),
      push,
      () => 1_000
    );
    if (target === 'session')
      await service.markSessionRead(7, 'node-1', 'workspace-1', 'session-1');
    else await service.markConversationRead(7, 'node-1', 'conversation-1');
    expect(push).toHaveBeenCalledExactlyOnceWith(
      7,
      count === 250
        ? expect.objectContaining({ notificationIds: ids.map((row) => row.id) })
        : { type: 'notification.updated' }
    );
  });

  it('synchronizes other browsers only when read state actually changes', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce([{ affectedRows: 0 }, []])
      .mockResolvedValueOnce([{ affectedRows: 0 }, []])
      .mockResolvedValueOnce([{ affectedRows: 2 }, []])
      .mockResolvedValueOnce([[{ id: 'notification-1' }, { id: 'notification-2' }], []])
      .mockResolvedValueOnce([{ affectedRows: 3 }, []]);
    const push = vi.fn();
    const service = new WorkbenchNotificationService(
      { raw: { execute } } as never,
      vi.fn(async () => false),
      push,
      () => 1_000
    );

    await service.markSessionRead(7, 'node-1', 'workspace-1', 'session-1');
    await service.markAllRead(7);
    expect(push).not.toHaveBeenCalled();

    await service.markSessionRead(7, 'node-1', 'workspace-1', 'session-1');
    await service.markAllRead(7);
    expect(push).toHaveBeenCalledTimes(2);
    expect(push).toHaveBeenNthCalledWith(
      1,
      7,
      expect.objectContaining({
        type: 'notification.session-read',
        notificationIds: ['notification-1', 'notification-2']
      })
    );
    expect(push).toHaveBeenNthCalledWith(
      2,
      7,
      expect.objectContaining({ type: 'notification.all-read' })
    );
  });
});
