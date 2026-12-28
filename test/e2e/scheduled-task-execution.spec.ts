import { readInitialAdminPassword } from '../support/initial-admin-password.js';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test';
import mysql, { type RowDataPacket } from 'mysql2/promise';
import { createServerApp, type ServerApplication } from '../../ee/server/src/app.js';
import { NodeConnector } from '../../mar-node/src/connector.js';
import { loadNodeConfig, nodeDatabasePath } from '../../mar-node/src/config.js';
import { FakeRunner } from '../../mar-node/src/fake-runner.js';
import type { CodexAppServerClient } from '../../mar-node/src/runner/codex/codex-app-server.js';
import nodePackage from '../../mar-node/package.json' with { type: 'json' };
import {
  CORE_MYSQL_MIGRATIONS,
  CORE_MYSQL_SCHEMA
} from '../../packages/server-core/src/mysql-schema.js';
import {
  createPlaywrightTestDatabase,
  dropPlaywrightTestDatabase,
  resolvePlaywrightTestDatabase
} from './support/playwright-test-database.js';
import {
  createPlaywrightTestLicenseDocument,
  getPlaywrightTestLicensePublicKey,
  PLAYWRIGHT_LICENSE_PRODUCT_UUID
} from './support/playwright-test-license.js';

test('Scheduled task MySQL migrations preserve existing rows on retry', async () => {
  const database = resolvePlaywrightTestDatabase(
    `${process.env.MAR_TEST_RUN_ID}-scheduled-migration-${randomUUID()}`
  );
  await createPlaywrightTestDatabase(database);
  const pool = mysql.createPool(database.databaseUrl);
  let connection: Awaited<ReturnType<typeof pool.getConnection>> | undefined;
  try {
    connection = await pool.getConnection();
    await connection.execute(CORE_MYSQL_SCHEMA.workbench_notifications!);
    await connection.execute(CORE_MYSQL_SCHEMA.scheduled_task_index!);
    await connection.execute(`INSERT INTO workbench_notifications
      (id,user_id,source_id,source_key,kind,title,message,node_id,workspace_id,session_id,
       session_title,run_id,created_at,expires_at)
      VALUES ('legacy',1,'legacy','legacy','run','Title','Legacy message','node','workspace',
              'native-session','Session','run',1,2)`);

    await connection.execute(`INSERT INTO scheduled_task_index
      (node_id,workspace_id,task_id,owner_user_id,name,runner,target_kind,enabled,next_run_at,synced_at)
      VALUES ('node','workspace','task',1,'Task','mar-agent','newSession',1,2,1)`);
    await connection.execute(`INSERT INTO workbench_notifications
      (id,user_id,source_id,source_key,kind,title,message,node_id,workspace_id,session_title,
       run_id,created_at,expires_at,target_type,task_id,task_reference)
      VALUES ('scheduled',1,'scheduled','scheduled','schedule','Title','Task message','node',
              'workspace','Task','',1,2,'SCHEDULED_TASK','task',
              JSON_OBJECT('kind','occurrence','occurrenceId','occurrence'))`);

    const baseline = CORE_MYSQL_MIGRATIONS[0];
    await baseline.up(connection);
    await baseline.up(connection);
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
  // Fresh MySQL bootstrap shares this budget with the full scenario and teardown.
  // Keep the shorter per-operation assertions so dispatch stalls still fail promptly.
  test.setTimeout(240_000);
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
  const previousLicenseKey = process.env.MAR_LICENSE_PUBLIC_KEY;
  const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const previousHome = process.env[homeKey];
  process.env.TZ = 'UTC';
  process.env[homeKey] = root;
  const inputs: unknown[] = [];
  let advanceClock = 0;
  try {
    await mkdir(workspace);
    await createPlaywrightTestDatabase(database);
    databaseCreated = true;
    process.env.MAR_LICENSE_PUBLIC_KEY = getPlaywrightTestLicensePublicKey();
    ({ app } = await createServerApp({
      databaseUrl: database.databaseUrl,
      dataDirectory: join(root, 'server'),
      productUuid: PLAYWRIGHT_LICENSE_PRODUCT_UUID,
      secureCookies: false,
      now: () => Date.now() + advanceClock
    }));
    const baseURL = await app.listen({ host: '127.0.0.1', port: 0 });
    const initialPassword = readInitialAdminPassword(join(root, 'server'));
    const request = (requestContext = await playwright.request.newContext({ baseURL }));
    const login = await read<{ csrfToken: string }>(
      await request.post('/api/auth/login', {
        data: { username: 'admin', password: initialPassword }
      })
    );
    const changed = await read<{ csrfToken: string }>(
      await request.post('/api/auth/change-password', {
        headers: { 'x-csrf-token': login.csrfToken },
        data: { currentPassword: initialPassword, password: 'ScheduledExecutionTest123!' }
      })
    );
    const headers = { 'x-csrf-token': changed.csrfToken };
    await read(
      await request.post('/api/license/import', {
        headers,
        data: { document: createPlaywrightTestLicenseDocument() }
      })
    );
    const ownership = { ownerType: 'ORGANIZATION', ownerOrganizationId: 1 };
    const registration = await read<{ token: string }>(
      await request.post('/api/node-registration-tokens', {
        headers,
        data: { displayName: 'Scheduled execution test Node', ownership }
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
    const configPath = join(root, 'node.json');
    const makeNode = (config: Awaited<ReturnType<typeof loadNodeConfig>>) =>
      new NodeConnector({
        configPath,
        config,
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
            return [
              { type: 'approval', id: 'hold-manual', timeoutMs: 20_000 },
              { type: 'success' }
            ];
          if (text.includes('Run the saved webhook objective'))
            return [
              { type: 'approval', id: 'automated-approval', timeoutMs: 6_000 },
              { type: 'success' }
            ];
          return [{ type: 'success' }];
        }
      });
    node = makeNode({
      serverUrl: baseURL,
      allowedRoots: [workspace],
      dataDirectory: join(root, 'node'),
      registrationToken: registration.token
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
        data: { nodeId, path: workspace, ownership }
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
      await request.post('/api/automations/preview', {
        headers,
        data: { ...scope, triggers: [at(dueAt)] }
      })
    );
    expect(preview).toMatchObject({ timezone: 'UTC', times: [{ dueAt }] });
    const schedule = async (
      name: string,
      objective: string,
      triggers: ReturnType<typeof at>[],
      graceMinutes = 0
    ) =>
      (
        await read<{ task: { id: string; revision: number } }>(
          await request.post('/api/automations', {
            headers,
            data: {
              ...scope,
              target: { kind: 'existing', sessionId },
              name,
              objective,
              triggers,
              graceMinutes
            }
          })
        )
      ).task;
    const a = await schedule('Later task', 'Do not run yet', [at(dueAt + 3_600_000)]);
    const b = await schedule('Due task', 'Old instruction', [at(dueAt), at(dueAt + 7_200_000)]);
    expect(a.id).not.toBe(b.id);
    const sessionUrl = `/api/agent-sessions/${encodeURIComponent(sessionId)}`;
    await expect
      .poll(
        async () =>
          (
            await read<{ session: { pinOrder: number | null } }>(
              await request.get(sessionUrl, { params: { nodeId } })
            )
          ).session.pinOrder
      )
      .toEqual(0);
    expect(
      await read(
        await request.post('/api/automations/session-indicators', {
          headers,
          data: { ...scope, sessionIds: [sessionId, 'not-bound'] }
        })
      )
    ).toEqual({ sessionIds: [sessionId], automationSessionIds: [sessionId] });
    const unpin = await request.patch(`${sessionUrl}/metadata`, {
      headers,
      data: { nodeId, pinned: false }
    });
    expect(unpin.status()).toBe(409);
    expect(await unpin.json()).toMatchObject({
      error: { code: 'SESSION_AUTOMATION_PIN_REQUIRED' }
    });
    await read(
      await request.put(`/api/automations/${b.id}`, {
        headers,
        data: {
          ...scope,
          expectedRevision: b.revision,
          patch: { objective: 'Use the revised instruction', notifyOnTerminal: true }
        }
      })
    );
    const taskPage = async (page: number, q = '') =>
      await read<{
        items: { id: string; offline: boolean }[];
        page: number;
        pageSize: number;
        total: number;
        hasMore: boolean;
        nodes: { id: string; supported: boolean }[];
      }>(
        await request.get('/api/automations', {
          params: { ...scope, sessionId, page, limit: 1, ...(q && { q }) }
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
    const secondName = secondId === a.id ? 'aTeR' : 'uE t';
    expect(await taskPage(1, ` ${secondName} `)).toMatchObject({
      items: [{ id: secondId }],
      total: 1,
      hasMore: false
    });
    expect(await taskPage(1, 'revised instruction')).toMatchObject({ items: [], total: 0 });
    expect(await taskPage(1, '   ')).toMatchObject({ total: 2 });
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
        await request.get('/api/automation-runs', {
          params: { ...scope, sessionId, page: 99, limit: 1 }
        })
      );
    const notifications = async () =>
      (
        await read<{ notifications: { id: string; target: unknown }[] }>(
          await request.get('/api/notifications')
        )
      ).notifications;
    const previousNotifications = new Set((await notifications()).map(({ id }) => id));
    // Wake the Server clock with an ordinary edit; avoid waiting for a wall-clock minute.
    advanceClock = dueAt - Date.now();
    await read(
      await request.put(`/api/automations/${a.id}`, {
        headers,
        data: { ...scope, expectedRevision: a.revision, patch: { name: 'Later task renamed' } }
      })
    );
    // Execution history follows the ordered Node projection queue and MySQL transactions.
    // Use the same bounded convergence check for timed and queued Run facts.
    const historyProjection = { timeout: 15_000, intervals: [250, 1000] };
    await expect
      .poll(async () => (await history()).items.map((item) => item.state), historyProjection)
      .toEqual(['SUCCEEDED']);
    const historyPage = await history();
    expect(historyPage).toMatchObject({ page: 1, pageSize: 1, total: 1, hasMore: false });
    const [entry] = historyPage.items;
    expect(entry).toMatchObject({ taskId: b.id, dueAt, run: { sessionId } });
    await expect
      .poll(async () => (await notifications()).filter(({ id }) => !previousNotifications.has(id)))
      .toContainEqual(
        expect.objectContaining({
          target: expect.objectContaining({ targetType: 'WORKSPACE_SESSION', sessionId })
        })
      );
    expect(inputs).toHaveLength(2);
    expect(JSON.stringify(inputs[1])).toContain('Use the revised instruction');
    expect(JSON.stringify(inputs[1])).not.toContain('Old instruction');
    const detail = await read(
      await request.get(`/api/automation-runs/${entry!.occurrenceId}`, { params: scope })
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
          patch: { enabled: true, webhookEnabled: true, webhookContextEnabled: true }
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
    const body = JSON.stringify({
      action: 'synchronize',
      repository: { full_name: 'myagentroam/mar' },
      number: 128,
      pull_request: { head: { sha: 'a'.repeat(40) }, title: 'Do not forward this payload' }
    });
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
    const gitlabBody = JSON.stringify({
      object_kind: 'merge_request',
      project: { path_with_namespace: 'team/mar' },
      object_attributes: {
        iid: 17,
        action: 'update',
        last_commit: { id: 'b'.repeat(40), message: 'Do not forward this payload' }
      }
    });
    const gitlabId = randomUUID();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signed = createHmac('sha256', Buffer.from(gitlab.slice(6), 'base64'))
      .update(`${gitlabId}.${timestamp}.${gitlabBody}`)
      .digest('base64');
    const gitlabDelivery = () =>
      request.post(`/webhooks/${task.id}/channel/gitlab`, {
        data: gitlabBody,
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
    // The Node must drain both queue items promptly, independently of history projection.
    await expect.poll(() => inputs.length).toBe(5);
    await expect
      .poll(async () => (await webhookRuns()).map(({ state }) => state), historyProjection)
      .toEqual(['SUCCEEDED', 'SUCCEEDED']);
    const records = await webhookRuns();
    expect(records.map(({ webhookChannel }) => webhookChannel).sort()).toEqual([
      'github',
      'gitlab'
    ]);
    expect(new Set(records.map((record) => record.run?.runId)).size).toBe(2);
    expect(records.every((record) => record.run?.runId !== accepted.run.id)).toBe(true);
    expect(JSON.stringify(inputs[3])).toContain('pull_request.synchronize');
    expect(JSON.stringify(inputs[3])).toContain('a'.repeat(40));
    expect(JSON.stringify(inputs[3])).toContain('Pull request: #128');
    expect(JSON.stringify(inputs[4])).toContain('Provider: GitLab');
    expect(JSON.stringify(inputs[4])).toContain('Merge request: !17');
    expect(JSON.stringify(inputs[4])).toContain('b'.repeat(40));
    expect(JSON.stringify(inputs[4])).not.toContain('a'.repeat(40));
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
    // Retries and rejected reveals must not be recorded as successful mutations or reads.
    expect(
      (await request.delete(`${secretsPath}/${first.id}`, { headers, params: scope })).status()
    ).toBe(204);
    await expect
      .poll(async () => {
        const { events } = await read<{
          events: { eventType: string; targetId: string; organizationId: number }[];
        }>(await request.get('/api/audit-events?limit=100'));
        const audit = events.filter(
          ({ targetId }) => targetId === task.id || targetId === first.id
        );
        expect(audit.every(({ organizationId }) => organizationId === 1)).toBe(true);
        expect(JSON.stringify(audit).includes(github)).toBe(false);
        expect(JSON.stringify(audit)).not.toContain('Run the saved webhook objective');
        return audit.map(({ eventType }) => eventType).sort();
      })
      .toEqual([
        'automation.webhook.secret.create',
        'automation.webhook.secret.reveal',
        'automation.webhook.secret.revoke',
        'schedule.task.create',
        'schedule.task.update'
      ]);
    expect((await githubDelivery(randomUUID())).status()).toBe(401);
    expect((await gitlabDelivery()).status()).toBe(202);
    const later = await read<{ task: { revision: number } }>(
      await request.get(`/api/automations/${a.id}`, { params: scope })
    );
    const busy = await read<{ run: { id: string } }>(
      await request.post(`/api/agent-sessions/${sessionId}/messages`, {
        headers,
        data: { ...scope, content: 'Hold manual execution', clientMessageId: 'hold-for-grace' }
      }),
      202
    );
    await expect.poll(() => inputs.length).toBe(6);
    const delayedAt = dueAt + 60_000;
    const delayed = await schedule(
      'Wait for idle',
      'Run when the session is free',
      [at(delayedAt)],
      5
    );
    advanceClock = delayedAt - Date.now();
    const { task: renamedLater } = await read<{ task: { revision: number } }>(
      await request.put(`/api/automations/${a.id}`, {
        headers,
        data: {
          ...scope,
          expectedRevision: later.task.revision,
          patch: { name: 'Later task before Node restart' }
        }
      })
    );
    const delayedRuns = async () =>
      (
        await read<{ items: { state: string; reason: string | null }[] }>(
          await request.get('/api/automation-runs', { params: { ...scope, taskId: delayed.id } })
        )
      ).items;
    await expect
      .poll(delayedRuns)
      .toMatchObject([{ state: 'WAITING', reason: 'SCHEDULE_SESSION_BUSY' }]);
    await read(
      await request.post(`/api/agent-runs/${busy.run.id}/approvals/hold-manual/decision`, {
        headers,
        data: { nodeId, decision: 'APPROVED' }
      })
    );
    // No edit or reconnect after the manual Run finishes: its release must wake the scheduler.
    await expect.poll(() => inputs.length).toBe(7);
    await expect.poll(delayedRuns, historyProjection).toMatchObject([{ state: 'SUCCEEDED' }]);
    expect(inputs).toHaveLength(7);
    expect(JSON.stringify(inputs[6])).toContain('Run when the session is free');
    await read(
      await request.delete(`/api/automations/${delayed.id}`, {
        headers,
        data: { ...scope, expectedRevision: delayed.revision }
      })
    );

    await node.stop();
    node = undefined;
    expect((await gitlabDelivery()).status()).toBe(503);
    expect((await taskPage(1)).items[0]?.offline).toBe(true);
    expect((await history()).items.length).toBeGreaterThan(0);
    await read(await request.get(`/api/automations/${a.id}`, { params: scope }));
    expect(
      await read(
        await request.put(`/api/automations/${a.id}`, {
          headers,
          data: {
            ...scope,
            expectedRevision: renamedLater.revision,
            patch: { name: 'Cannot edit while offline' }
          }
        }),
        409
      )
    ).toMatchObject({ error: { code: 'NODE_OFFLINE' } });
    await read(
      await request.delete(`/api/automations/${a.id}`, {
        headers,
        data: { ...scope, expectedRevision: renamedLater.revision }
      })
    );
    expect((await taskPage(1)).total).toBe(2);
    expect([(await taskPage(1)).items[0]?.id, (await taskPage(2)).items[0]?.id].sort()).toEqual(
      [b.id, task.id].sort()
    );
    expect((await request.get(`/api/automations/${a.id}`, { params: scope })).status()).toBe(404);
    const restartedConfig = await loadNodeConfig(configPath);
    const legacy = new DatabaseSync(nodeDatabasePath(restartedConfig, configPath));
    try {
      legacy
        .prepare(
          `INSERT INTO scheduled_session_tasks
        (id,session_id,workspace_id,runner,owner_user_id,name,objective,triggers,timezone,
         enabled,revision,next_run_at,created_at,updated_at) VALUES
        ('retired-task',?,?,'codex',1,'Retired task','Must never run',?,'UTC',1,1,1,1,1)`
        )
        .run(sessionId, scope.workspaceId, JSON.stringify([{ kind: 'daily', time: '00:00' }]));
    } finally {
      legacy.close();
    }
    node = makeNode(restartedConfig);
    await node.start();
    await expect
      .poll(async () =>
        (await taskPage(1)).nodes.some(({ id, supported }) => id === nodeId && supported)
      )
      .toBe(true);
    expect((await request.get(`/api/automations/${a.id}`, { params: scope })).status()).toBe(404);
    expect((await taskPage(1)).total).toBe(2);
    expect(inputs).toHaveLength(7);
    const retired = new DatabaseSync(nodeDatabasePath(restartedConfig, configPath), {
      readOnly: true
    });
    try {
      expect(
        retired
          .prepare("SELECT next_run_at FROM scheduled_session_tasks WHERE id='retired-task'")
          .get()
      ).toMatchObject({ next_run_at: 1 });
    } finally {
      retired.close();
    }

    await read(
      await request.delete(`/api/agent-sessions/${encodeURIComponent(sessionId)}`, {
        headers,
        params: { nodeId }
      })
    );
    await expect
      .poll(
        async () =>
          (
            await read<{ task: unknown }>(
              await request.get(`/api/automations/${task.id}`, { params: scope })
            )
          ).task
      )
      .toMatchObject({ sessionId: null, nextRunAt: null, enabled: false, webhookEnabled: false });
    expect((await webhookRuns()).map(({ state }) => state)).toEqual(['SUCCEEDED', 'SUCCEEDED']);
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
      if (previousLicenseKey === undefined) delete process.env.MAR_LICENSE_PUBLIC_KEY;
      else process.env.MAR_LICENSE_PUBLIC_KEY = previousLicenseKey;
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
