import { createHmac, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test';
import mysql, { type RowDataPacket } from 'mysql2/promise';
import { createServerApp, type ServerApplication } from '../../ee/server/src/app.js';
import { NodeConnector } from '../../mar-node/src/connector.js';
import { FakeRunner } from '../../mar-node/src/fake-runner.js';
import type { CodexAppServerClient } from '../../mar-node/src/codex-app-server.js';
import nodePackage from '../../mar-node/package.json' with { type: 'json' };
import { INITIAL_ADMIN_PASSWORD } from '../../packages/server-core/src/password.js';
import {
  CORE_MYSQL_MIGRATIONS,
  MYSQL_NOTIFICATION_GROUPS_SCHEMA
} from '../../packages/server-core/src/mysql-schema.js';
import {
  createPlaywrightTestDatabase,
  dropPlaywrightTestDatabase,
  resolvePlaywrightTestDatabase
} from './support/playwright-test-database.js';

test('Scheduled task MySQL migrations preserve existing rows on retry', async () => {
  const database = resolvePlaywrightTestDatabase(
    `${process.env.MAR_TEST_RUN_ID}-scheduled-migration-${randomUUID()}`
  );
  await createPlaywrightTestDatabase(database);
  const pool = mysql.createPool(database.databaseUrl);
  let connection: Awaited<ReturnType<typeof pool.getConnection>> | undefined;
  try {
    connection = await pool.getConnection();
    await connection.execute(MYSQL_NOTIFICATION_GROUPS_SCHEMA.workbench_notifications!);
    await connection.execute(`INSERT INTO workbench_notifications
      (id,user_id,source_id,source_key,kind,title,message,node_id,workspace_id,session_id,
       session_title,run_id,created_at,expires_at)
      VALUES ('legacy',1,'legacy','legacy','run','Title','Legacy message','node','workspace',
              'native-session','Session','run',1,2)`);

    const index = CORE_MYSQL_MIGRATIONS.find((migration) => migration.version === 41)!;
    const notifications = CORE_MYSQL_MIGRATIONS.find((migration) => migration.version === 42)!;
    await index.up(connection);
    await notifications.up(connection);
    await connection.execute(`INSERT INTO scheduled_task_index
      (node_id,workspace_id,task_id,owner_user_id,name,runner,target_kind,enabled,next_run_at,synced_at)
      VALUES ('node','workspace','task',1,'Task','mar-agent','newSession',1,2,1)`);
    await connection.execute(`INSERT INTO workbench_notifications
      (id,user_id,source_id,source_key,kind,title,message,node_id,workspace_id,session_title,
       run_id,created_at,expires_at,target_type,task_id,task_reference)
      VALUES ('scheduled',1,'scheduled','scheduled','schedule','Title','Task message','node',
              'workspace','Task','',1,2,'SCHEDULED_TASK','task',
              JSON_OBJECT('kind','occurrence','occurrenceId','occurrence'))`);

    await index.up(connection);
    await notifications.up(connection);
    const webhooks = CORE_MYSQL_MIGRATIONS.find((migration) => migration.version === 49)!;
    await webhooks.up(connection);
    await webhooks.up(connection);
    const [rows] = await connection.execute<RowDataPacket[]>(`SELECT id,target_type,session_id,
      task_id,task_reference,message FROM workbench_notifications ORDER BY id`);
    expect(rows).toEqual([
      {
        id: 'legacy',
        target_type: 'WORKSPACE_SESSION',
        session_id: 'native-session',
        task_id: null,
        task_reference: null,
        message: 'Legacy message'
      },
      {
        id: 'scheduled',
        target_type: 'SCHEDULED_TASK',
        session_id: null,
        task_id: 'task',
        task_reference: { kind: 'occurrence', occurrenceId: 'occurrence' },
        message: 'Task message'
      }
    ]);
    const [tasks] = await connection.execute<RowDataPacket[]>(
      'SELECT task_id,next_run_at,webhook_enabled FROM scheduled_task_index'
    );
    expect(tasks).toEqual([{ task_id: 'task', next_run_at: 2, webhook_enabled: 0 }]);
  } finally {
    connection?.release();
    await pool.end();
    await dropPlaywrightTestDatabase(database);
  }
});

test('Scheduled tasks run through the real Server, Node and execution history', async ({
  playwright
}) => {
  test.setTimeout(180_000);
  const database = resolvePlaywrightTestDatabase(
    `${process.env.MAR_TEST_RUN_ID}-scheduled-${randomUUID()}`
  );
  const root = await mkdtemp(join(tmpdir(), 'mar-scheduled-execution-'));
  const workspace = join(root, 'workspace');
  let node: NodeConnector | undefined;
  let app: ServerApplication | undefined;
  let requestContext: APIRequestContext | undefined;
  let databaseCreated = false;
  const previousTZ = process.env.TZ;
  const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const previousHome = process.env[homeKey];
  process.env.TZ = 'UTC';
  process.env[homeKey] = root;
  const inputs: unknown[] = [];
  try {
    await mkdir(workspace);
    await createPlaywrightTestDatabase(database);
    databaseCreated = true;
    ({ app } = await createServerApp({
      databaseUrl: database.databaseUrl,
      dataDirectory: join(root, 'server'),
      secureCookies: false
    }));
    const baseURL = await app.listen({ host: '127.0.0.1', port: 0 });
    const request = (requestContext = await playwright.request.newContext({ baseURL }));
    const login = await read<{ csrfToken: string }>(
      await request.post('/api/auth/login', {
        data: { username: 'admin', password: INITIAL_ADMIN_PASSWORD }
      })
    );
    const changed = await read<{ csrfToken: string }>(
      await request.post('/api/auth/change-password', {
        headers: { 'x-csrf-token': login.csrfToken },
        data: { currentPassword: INITIAL_ADMIN_PASSWORD, password: 'ScheduledExecutionTest123!' }
      })
    );
    const headers = { 'x-csrf-token': changed.csrfToken };
    const registration = await read<{ token: string }>(
      await request.post('/api/node-registration-tokens', {
        headers,
        data: { displayName: 'Scheduled execution test Node' }
      })
    );
    const capabilities = {
      platform: 'linux' as const,
      architecture: 'x64',
      nodeAppVersion: nodePackage.version,
      nodeVersion: process.version,
      codex: { available: true },
      claudeCode: { available: false }
    };
    node = new NodeConnector({
      configPath: join(root, 'node.json'),
      config: {
        serverUrl: baseURL,
        allowedRoots: [workspace],
        dataDirectory: join(root, 'node'),
        registrationToken: registration.token
      },
      capabilities,
      capabilityDetector: () => capabilities,
      reconnect: false,
      codexProfileClientFactory: () =>
        ({
          start: async () => undefined,
          stop: () => undefined,
          listModels: async () => ({ data: [], nextCursor: null })
        }) as unknown as CodexAppServerClient,
      fakeRunner: new FakeRunner(),
      fakeScript(input) {
        inputs.push(input);
        const text = JSON.stringify(input);
        if (text.includes('Hold manual execution'))
          return [{ type: 'approval', id: 'hold-manual', timeoutMs: 20_000 }, { type: 'success' }];
        if (text.includes('Run the saved webhook objective'))
          return [
            { type: 'approval', id: 'automated-approval', timeoutMs: 6_000 },
            { type: 'success' }
          ];
        return [{ type: 'success' }];
      }
    });
    await node.start();
    let nodeId = '';
    await expect
      .poll(
        async () => {
          const { nodes } = await read<{ nodes: { id: string; connected: boolean }[] }>(
            await request.get('/api/nodes')
          );
          nodeId = nodes.find((entry) => entry.connected)?.id ?? '';
          return nodeId;
        },
        { timeout: 15_000 }
      )
      .not.toBe('');
    const created = await read<{ workspace: { id: string } }>(
      await request.post('/api/workspaces', {
        headers,
        data: { nodeId, path: workspace }
      }),
      201
    );
    const scope = { nodeId, workspaceId: created.workspace.id };
    const seeded = await read<{ session: { id: string } }>(
      await request.post('/api/agent-sessions/start', {
        headers,
        data: {
          ...scope,
          runner: 'codex',
          cwd: workspace,
          modelId: 'gpt-5.6-sol',
          title: 'Schedule integration',
          content: 'Seed the conversation',
          clientMessageId: 'schedule-seed'
        }
      }),
      201
    );
    const sessionId = seeded.session.id;
    await expect
      .poll(async () => {
        const { runs } = await read<{ runs: { status: string }[] }>(
          await request.get(`/api/agent-sessions/${encodeURIComponent(sessionId)}/runs`, {
            params: { nodeId }
          })
        );
        return runs.map((run) => run.status);
      })
      .toEqual(['SUCCEEDED']);

    const base = Math.floor(Date.now() / 60_000) * 60_000;
    const dueAt = base + (Date.now() - base > 48_000 ? 120_000 : 60_000);
    const at = (timestamp: number) => {
      const iso = new Date(timestamp).toISOString();
      return {
        kind: 'once',
        date: iso.slice(0, 10),
        time: iso.slice(11, 16)
      };
    };
    const preview = await read<{ timezone: string; times: { dueAt: number }[] }>(
      await request.post('/api/scheduled-tasks/preview', {
        headers,
        data: { ...scope, triggers: [at(dueAt)] }
      })
    );
    expect(preview).toMatchObject({ timezone: 'UTC', times: [{ dueAt }] });
    const schedule = async (name: string, objective: string, triggers: ReturnType<typeof at>[]) =>
      (
        await read<{ task: { id: string; revision: number } }>(
          await request.post('/api/scheduled-tasks', {
            headers,
            data: { ...scope, target: { kind: 'existing', sessionId }, name, objective, triggers }
          })
        )
      ).task;
    const a = await schedule('Later task', 'Do not run yet', [at(dueAt + 3_600_000)]);
    const b = await schedule('Due task', 'Old instruction', [at(dueAt), at(dueAt + 7_200_000)]);
    expect(a.id).not.toBe(b.id);
    await read(
      await request.put(`/api/scheduled-tasks/${b.id}`, {
        headers,
        data: {
          ...scope,
          expectedRevision: b.revision,
          patch: { objective: 'Use the revised instruction' }
        }
      })
    );
    const taskPage = async (page: number) =>
      await read<{
        items: { id: string }[];
        page: number;
        pageSize: number;
        total: number;
        hasMore: boolean;
        nodes: { id: string; supported: boolean }[];
      }>(
        await request.get('/api/scheduled-tasks', {
          params: { ...scope, sessionId, page, limit: 1 }
        })
      );
    const [firstId, secondId] = [a.id, b.id].sort();
    expect(await taskPage(1)).toMatchObject({
      nodes: [{ id: nodeId, supported: true }],
      items: [{ id: firstId }],
      page: 1,
      pageSize: 1,
      total: 2,
      hasMore: true
    });
    expect(await taskPage(2)).toMatchObject({
      items: [{ id: secondId }],
      page: 2,
      pageSize: 1,
      total: 2,
      hasMore: false
    });
    const history = async () =>
      await read<{
        page: number;
        pageSize: number;
        total: number;
        hasMore: boolean;
        items: {
          occurrenceId: string;
          taskId: string;
          state: string;
          dueAt: number;
          run: { runId: string; sessionId: string };
        }[];
      }>(
        await request.get('/api/scheduled-occurrences', {
          params: { ...scope, sessionId, page: 99, limit: 1 }
        })
      );
    await expect
      .poll(async () => (await history()).items.map((item) => item.state), {
        timeout: 125_000,
        intervals: [250, 1000]
      })
      .toEqual(['SUCCEEDED']);
    const historyPage = await history();
    expect(historyPage).toMatchObject({ page: 1, pageSize: 1, total: 1, hasMore: false });
    const [entry] = historyPage.items;
    expect(entry).toMatchObject({ taskId: b.id, dueAt, run: { sessionId } });
    expect(inputs).toHaveLength(2);
    expect(JSON.stringify(inputs[1])).toContain('Use the revised instruction');
    expect(JSON.stringify(inputs[1])).not.toContain('Old instruction');
    const detail = await read(
      await request.get(`/api/scheduled-occurrences/${entry!.occurrenceId}`, { params: scope })
    );
    expect(detail).toMatchObject({
      snapshot: { revision: 2, objective: 'Use the revised instruction' }
    });
    const run = await read(
      await request.get(`/api/agent-runs/${entry!.run.runId}`, { params: scope })
    );
    expect(run).toMatchObject({
      run: { id: entry!.run.runId, status: 'SUCCEEDED', sessionId, workspaceId: scope.workspaceId }
    });

    const { task } = await read<{ task: { id: string; revision: number } }>(
      await request.post('/api/automations', {
        headers,
        data: {
          ...scope,
          target: { kind: 'existing', sessionId },
          name: 'Webhook integration',
          objective: 'Run the saved webhook objective',
          triggers: [],
          enabled: false
        }
      })
    );
    const secretsPath = `/api/automations/${task.id}/webhook/secrets`;
    const enableWebhook = () =>
      request.put(`/api/automations/${task.id}`, {
        headers,
        data: {
          ...scope,
          expectedRevision: task.revision,
          patch: { enabled: true, webhookEnabled: true }
        }
      });
    expect((await enableWebhook()).status()).toBe(409);
    const addSecret = async (name: string) =>
      read<{ id: string }>(
        await request.post(secretsPath, { headers, params: scope, data: { name } }),
        201
      );
    const first = await addSecret('GitHub');
    const second = await addSecret('GitLab');
    const { secrets } = await read<{ secrets: object[] }>(
      await request.get(secretsPath, { params: scope })
    );
    expect(secrets).toHaveLength(2);
    expect(secrets.every((entry) => !('secret' in entry))).toBe(true);
    const reveal = async (id: string) =>
      (
        await read<{ secret: string }>(
          await request.post(`${secretsPath}/${id}/reveal`, { headers, params: scope })
        )
      ).secret;
    const github = await reveal(first.id);
    const gitlab = await reveal(second.id);
    expect(
      (await request.post(`${secretsPath}/${first.id}/reveal`, { params: scope })).status()
    ).toBe(403);
    expect(github !== gitlab && github.startsWith('whsec_') && gitlab.startsWith('whsec_')).toBe(
      true
    );
    await read(await enableWebhook());
    const body = '{ "input": "Do not forward this payload" }';
    const githubId = randomUUID();
    const githubDelivery = (id = githubId, event = 'push', payload = body) =>
      request.post(`/webhooks/${task.id}/channel/github`, {
        data: payload,
        headers: {
          'content-type': 'application/json',
          'x-github-event': event,
          'x-github-delivery': id,
          'x-hub-signature-256': `sha256=${createHmac('sha256', github).update(payload).digest('hex')}`
        }
      });
    const pingPayload = JSON.stringify({ zen: 'Keep it simple.', hook_id: 42, hook: {} });
    expect((await githubDelivery(randomUUID(), 'ping', pingPayload)).status()).toBe(204);
    const accepted = await read<{ run: { id: string } }>(
      await request.post(`/api/agent-sessions/${sessionId}/messages`, {
        headers,
        data: { ...scope, content: 'Hold manual execution', clientMessageId: 'hold-manual' }
      }),
      202
    );
    await expect.poll(() => inputs.length).toBe(3);
    expect((await githubDelivery()).status()).toBe(202);
    expect((await githubDelivery()).status()).toBe(202);
    expect((await githubDelivery(randomUUID())).status()).toBe(202);
    const gitlabId = randomUUID();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signed = createHmac('sha256', Buffer.from(gitlab.slice(6), 'base64'))
      .update(`${gitlabId}.${timestamp}.${body}`)
      .digest('base64');
    const gitlabDelivery = () =>
      request.post(`/webhooks/${task.id}/channel/gitlab`, {
        data: body,
        headers: {
          'content-type': 'application/json',
          'webhook-id': gitlabId,
          'webhook-timestamp': timestamp,
          'webhook-signature': `v1,${signed}`
        }
      });
    expect((await gitlabDelivery()).status()).toBe(202);
    const webhookRuns = async () =>
      (
        await read<{
          items: { state: string; webhookChannel: string; run: { runId: string } | null }[];
        }>(await request.get('/api/automation-runs', { params: { ...scope, taskId: task.id } }))
      ).items;
    expect((await webhookRuns()).map(({ state }) => state)).toEqual(['QUEUED', 'QUEUED']);
    expect(inputs).toHaveLength(3);
    await expect
      .poll(async () =>
        (
          await request.post(`/api/agent-runs/${accepted.run.id}/approvals/hold-manual/decision`, {
            headers,
            data: { nodeId, decision: 'APPROVED' }
          })
        ).status()
      )
      .toBe(200);
    await expect
      .poll(async () => (await webhookRuns()).map(({ state }) => state))
      .toEqual(['SUCCEEDED', 'SUCCEEDED']);
    const records = await webhookRuns();
    expect(records.map(({ webhookChannel }) => webhookChannel).sort()).toEqual([
      'github',
      'gitlab'
    ]);
    expect(new Set(records.map((record) => record.run?.runId)).size).toBe(2);
    expect(records.every((record) => record.run?.runId !== accepted.run.id)).toBe(true);
    expect(
      inputs
        .slice(3)
        .every((input) => JSON.stringify(input).includes('Run the saved webhook objective'))
    ).toBe(true);
    expect(
      inputs
        .slice(3)
        .every((input) => !JSON.stringify(input).includes('Do not forward this payload'))
    ).toBe(true);
    expect(
      (await request.delete(`${secretsPath}/${first.id}`, { headers, params: scope })).status()
    ).toBe(204);
    expect((await githubDelivery(randomUUID())).status()).toBe(401);
    expect((await gitlabDelivery()).status()).toBe(202);
    await node.stop();
    node = undefined;
    expect((await gitlabDelivery()).status()).toBe(503);
  } finally {
    try {
      try {
        await node?.stop();
      } finally {
        try {
          await requestContext?.dispose();
        } finally {
          await app?.shutdown();
        }
      }
    } finally {
      if (previousTZ === undefined) delete process.env.TZ;
      else process.env.TZ = previousTZ;
      if (previousHome === undefined) delete process.env[homeKey];
      else process.env[homeKey] = previousHome;
      if (databaseCreated) await dropPlaywrightTestDatabase(database);
      await rm(root, { recursive: true, force: true });
    }
  }
});

async function read<T = unknown>(response: APIResponse, status = 200): Promise<T> {
  const body = (await response.json()) as T & { code?: string; error?: { code?: string } };
  expect(
    response.status(),
    `${new URL(response.url()).pathname} ${body?.error?.code ?? body?.code ?? ''}`
  ).toBe(status);
  return body;
}
