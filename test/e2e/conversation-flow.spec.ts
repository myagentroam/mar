import { verifyMiniAppChat, publishMiniAppFixture } from './support/mini-app-chat.js';
import { build } from 'esbuild';
import { speechFixture } from './support/speech-connector.js';
import { createHmac, randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import type { Server } from 'node:http';
import {
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import mysql from 'mysql2/promise';
// @ts-expect-error The production Server owns this runtime-only WebSocket client dependency.
import { WebSocket as RelayWebSocket } from '../../ee/server/node_modules/ws/wrapper.mjs';
import { openNodeRelayPath } from '../../packages/protocol/src/node-relay-path.js';
import { sendFileUploadBody } from '../../packages/web-core/src/service/workspace-upload-stream.js';
import {
  expect,
  request as playwrightRequest,
  test as base,
  type APIRequestContext,
  type APIResponse,
  type Browser,
  type BrowserContext,
  type Page
} from '@playwright/test';
import {
  conversationBrowserKey,
  type ConversationFileProjection,
  type ConversationFiles,
  type ConversationSnapshot
} from '../../packages/protocol/src/index.js';
import { MysqlServerDatabase } from '../../ee/server/src/mysql/server-database.js';
import { AuthorizationService } from '../../ee/server/src/rbac/authorization-service.js';
import { loadPermissionMatrix } from '../../ee/server/src/rbac/permission-matrix.js';
import { ResourceGrantService } from '../../ee/server/src/rbac/resource-grant-service.js';
import { CodexCredentialService } from '../../ee/server/src/service/codex-credential-service.js';
import {
  createEnterpriseTestServer,
  type EnterpriseTestServer
} from './support/enterprise-test-server.js';
import { createPlaywrightTestLicenseDocument } from './support/playwright-test-license.js';
import {
  makeWritable,
  startResponsesServer,
  templateDraft
} from './support/conversation-flow-fixture.js';
import { isolatedRunnerEnvironment } from '../support/isolate-runner-environment.js';

interface AuthenticatedContext {
  readonly context: APIRequestContext;
  readonly csrfToken: string;
  readonly cookie: string;
}

interface NodeProcess {
  readonly child: ChildProcess;
  readonly output: () => string;
}

interface ConversationImageSeed {
  readonly runId: string;
  readonly root: string;
  readonly path: string;
  readonly name: string;
  readonly mime: string;
}

interface ConversationDiskSession {
  readonly homeDirectory: string;
  readonly sessionId: string;
}

interface WorkbenchWatchClient {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly connectionId: string;
}

// A cold MySQL bootstrap can dominate the flow. Give the isolated fixture its own
// lifetime so a test failure never skips server shutdown or database cleanup.
const test = base.extend<{ server: EnterpriseTestServer }>({
  server: [
    // Playwright requires object destructuring even for a standalone fixture.
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const server = await createEnterpriseTestServer('conversation');
      try {
        await use(server);
      } finally {
        await server.close();
      }
    },
    { timeout: 180_000 }
  ]
});

test('Real Server and Node cover template publication, user isolation, Run-boundary upgrades, template switching, index rebuilding, and permanent deletion', async ({
  browser,
  browserName,
  server
}, testInfo) => {
  test.skip(browserName !== 'chromium', 'Chromium-only API integration coverage');
  test.setTimeout(180_000);

  const runsDirectory = join(process.cwd(), 'test', 'runs');
  await mkdir(runsDirectory, { recursive: true });
  const root = await mkdtemp(join(runsDirectory, 'mar-conversation-e2e-'));
  const workspace = join(root, 'workspace');
  const knowledge = join(workspace, 'knowledge');
  const nodeData = await mkdtemp(join(tmpdir(), 'my-agent-roam-conversation-node-'));
  const conversationRoot = join(nodeData, 'conversations');
  const configPath = join(root, 'node.json');
  const nodeDatabasePath = join(nodeData, 'node-runtime.sqlite');
  const modelRequests: unknown[] = [];
  let modelServer: Server | undefined;
  let node: NodeProcess | undefined;
  let database: MysqlServerDatabase | undefined;
  let admin: AuthenticatedContext | undefined;
  let member: AuthenticatedContext | undefined;
  let adminWatch: WorkbenchWatchClient | undefined;
  let memberWatch: WorkbenchWatchClient | undefined;

  try {
    const webUrl = server.baseURL;
    await mkdir(knowledge, { recursive: true });
    await mkdir(join(workspace, '.venv', 'bin'), { recursive: true });
    await writeFile(join(workspace, 'README.md'), 'Template maintainer guide only.\n');
    await writeFile(join(workspace, 'AGENTS.md'), 'Template maintainer instructions only.\n');
    await writeFile(join(workspace, 'AGENTS.template.md'), 'Use template version one.\n');
    await writeFile(join(knowledge, 'guide.md'), 'template version one\n');
    await symlink('/usr/bin/python3', join(workspace, '.venv', 'bin', 'python'));
    await writeFile(
      join(workspace, '.venv', 'bin', 'template-tool'),
      `#!${join(workspace, '.venv', 'bin', 'python')}\nprint("template tool")\n`,
      { mode: 0o755 }
    );
    const fakeModel = await startResponsesServer(modelRequests, workspace);
    modelServer = fakeModel.server;

    admin = await login(webUrl, 'admin', server.initialPassword, 'HostedAdminPassword123!');
    await writeJson(admin, 'POST', '/api/license/import', {
      document: createPlaywrightTestLicenseDocument()
    });
    const pool = mysql.createPool(server.databaseUrl);
    database = new MysqlServerDatabase(pool);
    const [adminRows] = await database.raw.execute<mysql.RowDataPacket[]>(
      'SELECT id,organization_id FROM users WHERE is_fixed_admin=TRUE'
    );
    const adminUserId = Number(adminRows[0]?.['id']);
    const rootOrganizationId = Number(adminRows[0]?.['organization_id']);
    expect(Number.isSafeInteger(adminUserId)).toBe(true);
    expect(Number.isSafeInteger(rootOrganizationId)).toBe(true);
    const registration = await writeJson<{ token: string }>(
      admin,
      'POST',
      '/api/node-registration-tokens',
      {
        displayName: 'Hosted E2E Node',
        ownership: {
          ownerType: 'ORGANIZATION',
          ownerOrganizationId: rootOrganizationId
        }
      }
    );
    const udp = createSocket('udp4');
    await new Promise<void>((resolve, reject) => {
      udp.once('error', reject);
      udp.bind(0, '127.0.0.1', resolve);
    });
    const udpPort = udp.address().port;
    await new Promise<void>((resolve) => udp.close(() => resolve()));
    await writeFile(
      configPath,
      `${JSON.stringify(
        {
          serverUrl: webUrl,
          allowedRoots: [workspace],
          dataDirectory: nodeData,
          registrationToken: registration.token,
          directTransfer: { udpPortRangeBegin: udpPort, udpPortRangeEnd: udpPort },
          conversationHosting: {
            enabled: true,
            storeDirectory: 'conversations',
            inactiveRetentionDays: 60
          }
        },
        undefined,
        2
      )}\n`
    );

    node = startNodeConnector(configPath);
    const nodeId = await waitForConversationNode(admin.context);

    const workspaceResult = await writeJson<{ workspace: { id: string } }>(
      admin,
      'POST',
      '/api/workspaces',
      {
        nodeId,
        path: workspace,
        ownership: {
          ownerType: 'ORGANIZATION',
          ownerOrganizationId: rootOrganizationId
        }
      },
      201
    );
    const workspaceId = workspaceResult.workspace.id;

    const hostedModel = {
      name: 'Hosted E2E',
      ownership: {
        ownerType: 'ORGANIZATION',
        ownerOrganizationId: rootOrganizationId
      },
      protocol: 'OPENAI_RESPONSES',
      baseUrl: 'https://models.example.test/v1',
      apiKey: 'hosted-e2e-key',
      modelId: 'hosted-e2e-model',
      contextWindowTokens: 128_000,
      maxOutputTokens: 4_096,
      inputCapabilities: ['TEXT'],
      outputCapabilities: ['TEXT'],
      reasoningEfforts: ['low', 'high'],
      defaultReasoningEffort: 'high',
      hostedWebSearch: false,
      responsesPreviousResponseId: false,
      enabled: true,
      sortOrder: 0
    };
    const modelResult = await writeJson<{ model: { id: string } }>(
      admin,
      'POST',
      '/api/admin/mar-agent/models',
      hostedModel,
      201
    );
    const modelId = modelResult.model.id;
    const authorization = new AuthorizationService(database, loadPermissionMatrix());
    const resources = new ResourceGrantService(
      database,
      authorization,
      new CodexCredentialService(database, { authorization })
    );
    await resources.createGrant(adminUserId, 'MODEL', modelId, null, {
      targetType: 'ORGANIZATION',
      targetOrganizationId: 1
    });
    await writeJson(admin, 'PUT', '/api/admin/mar-agent/memory', {
      enabled: true,
      modelId,
      reasoningEffort: 'low'
    });
    const modelOptions = await readJson<{
      models: Array<{ modelId: string; name: string }>;
    }>(admin.context, `/api/admin/conversation-templates/model-options?nodeId=${nodeId}`);
    expect(modelOptions.models).toContainEqual({ modelId, name: 'Hosted E2E' });
    expect(modelOptions.models.some((option) => option.modelId === 'hosted-e2e-model')).toBe(false);
    expect(modelId).not.toBe('hosted-e2e-model');

    await writeJson(
      admin,
      'POST',
      '/api/admin/conversation-templates',
      templateDraft(nodeId, workspaceId, 'hosted-e2e-model'),
      400
    );
    const { instance } = await writeJson<{ instance: { id: string } }>(
      admin,
      'POST',
      '/api/connectors/instances',
      {
        packageId: 'imagegen',
        configVersion: 1,
        enabled: true,
        defaultEnabled: true,
        config: {
          provider: 'OPENAI',
          authType: 'API_KEY',
          modelId: 'fixture-image',
          apiKey: 'hosted-connector-secret'
        }
      },
      201
    );
    const options = await readJson<{ connectors: { id: string }[] }>(
      admin.context,
      `/api/admin/conversation-templates/connector-options?nodeId=${nodeId}&workspaceId=${workspaceId}`
    );
    expect(options.connectors.map((item) => item.id)).toContain(instance.id);
    expect(JSON.stringify(options)).not.toContain('hosted-connector-secret');
    const draft = { ...templateDraft(nodeId, workspaceId, modelId), connectorIds: [instance.id] };
    const createdTemplate = await writeJson<{
      template: { id: string };
      draft: { revision: number };
    }>(admin, 'POST', '/api/admin/conversation-templates', draft, 201);
    expect(createdTemplate.draft).toMatchObject({ quotas: draft.quotas });
    const templateId = createdTemplate.template.id;

    expect(
      await readJson<{ templates: unknown[] }>(admin.context, '/api/conversation-templates')
    ).toEqual({ templates: [] });

    const orderPath = '/api/admin/conversation-templates/order';
    const extra = await writeJson<{ template: { id: string } }>(
      admin,
      'POST',
      '/api/admin/conversation-templates',
      { ...draft, name: 'Order draft' },
      201
    );
    const templateIds = [templateId, extra.template.id];
    await writeJson(admin, 'POST', orderPath, { templateIds: [templateId, templateId] }, 400);
    await writeJson(admin, 'POST', orderPath, { templateIds: [templateId] }, 409);
    await writeNoContent(admin, 'POST', orderPath, { templateIds });
    const ordered = await readJson<{ templates: Array<{ id: string }> }>(
      admin.context,
      '/api/admin/conversation-templates?page=1&limit=20'
    );
    expect(ordered.templates.map((row) => row.id)).toEqual(templateIds);
    const directory = '/api/admin/conversation-templates';
    const extraPath = `${directory}/${extra.template.id}`;
    await writeNoContent(admin, 'POST', `${extraPath}/archive`, {});
    const archived = await readJson<{ templates: { id: string }[] }>(
      admin.context,
      directory + '?status=ARCHIVED'
    );
    expect(archived.templates.map((row) => row.id)).toEqual([extra.template.id]);
    await writeNoContent(admin, 'DELETE', extraPath, {});
    // The picker, searches and page counts must agree even when a client requests deleted rows.
    for (const [suffix, expectedIds] of [
      ['', [templateId]],
      ['?page=1&limit=1', [templateId]],
      ['?keyword=Order%20draft', []],
      ['?status=DELETED&page=1&limit=1', []]
    ] as const) {
      const result = await readJson<{ templates: { id: string }[]; total?: number }>(
        admin.context,
        directory + suffix
      );
      expect(result.templates.map((row) => row.id)).toEqual(expectedIds);
      if (suffix.includes('page=')) expect(result.total).toBe(expectedIds.length);
    }
    const versionOne = await publishTemplate(
      admin,
      templateId,
      createdTemplate.draft.revision,
      'hosted-e2e-publish-v1',
      1
    );
    await writeFile(join(knowledge, 'guide.md'), 'live source changed without publish\n');

    await database.raw.execute('UPDATE mar_agent_models SET base_url=? WHERE id=?', [
      `${fakeModel.baseUrl}/v1`,
      modelId
    ]);
    const memberPassword = 'HostedMemberPassword123!';
    const memberUserId = await database.createUser({
      username: 'hosted-member',
      email: null,
      nickname: 'Hosted Member',
      password: memberPassword
    });
    await database.raw.execute(
      `UPDATE users SET organization_id=?,role='MEMBER',updated_at=? WHERE id=?`,
      [rootOrganizationId, Date.now(), memberUserId]
    );
    const templateGrant = {
      targetType: 'ORGANIZATION',
      targetOrganizationId: rootOrganizationId
    } as const;
    const templateGrantId = await resources.createGrant(
      adminUserId,
      'TEMPLATE',
      templateId,
      null,
      templateGrant
    );

    member = await login(webUrl, 'hosted-member', memberPassword, 'HostedMemberChanged123!');
    await writeJson(member, 'POST', orderPath, { templateIds: [templateId] }, 403);
    const memberCatalog = await readJson<{ templates: Array<{ id: string }> }>(
      member.context,
      '/api/conversation-templates'
    );
    expect(memberCatalog.templates.map((template) => template.id)).toEqual([templateId]);

    const ownModel = await writeJson<{ model: { id: string } }>(
      admin,
      'POST',
      '/api/admin/mar-agent/models',
      {
        ...hostedModel,
        ownership: { ownerType: 'PERSONAL', ownerUserId: adminUserId },
        name: 'Personal E2E'
      },
      201
    );
    const optionsPath = `/api/nodes/${nodeId}/conversation-templates/${templateId}/model-options`;
    // A grant changes Chat choices without editing or republishing the template.
    const direct = await writeJson<{ model: { id: string } }>(
      admin,
      'POST',
      '/api/admin/mar-agent/models',
      { ...hostedModel, name: 'Direct grant E2E' },
      201
    );
    const directGrant = await resources.createGrant(adminUserId, 'MODEL', direct.model.id, null, {
      targetType: 'USER',
      targetUserId: adminUserId
    });
    const mine = await readJson<{
      models: Array<{ id: string; hostedPersonal?: boolean }>;
      defaultModelId: string;
    }>(admin.context, optionsPath);
    expect(mine.defaultModelId).toBe(modelId);
    expect(mine.models).toContainEqual(
      expect.objectContaining({ id: ownModel.model.id, hostedPersonal: true })
    );
    const granted = mine.models.find((model) => model.id === direct.model.id);
    expect(granted).toBeDefined();
    expect(granted).not.toHaveProperty('hostedPersonal');
    const theirs = await readJson<{ models: Array<{ id: string }> }>(member.context, optionsPath);
    expect(theirs.models.map((model) => model.id)).toEqual([modelId]);
    await resources.removeGrant(adminUserId, directGrant);
    const revoked = await readJson<typeof mine>(admin.context, optionsPath);
    expect(revoked.models.map((model) => model.id)).not.toContain(direct.model.id);
    const sharedGrant = await resources.createGrant(
      adminUserId,
      'MODEL',
      direct.model.id,
      null,
      templateGrant
    );
    const shared = await readJson<typeof mine>(member.context, optionsPath);
    expect(shared.models.map((model) => model.id)).toContain(direct.model.id);
    expect(shared.defaultModelId).toBe(modelId);
    await resources.removeGrant(adminUserId, sharedGrant);

    const project = await writeJson<{ id: string }>(
      admin,
      'POST',
      '/api/conversation-projects',
      { name: 'Research' },
      201
    );
    const adminConversation = await createConversation(
      admin,
      nodeId,
      templateId,
      'hosted-e2e-admin-create',
      project.id
    );
    const memberConversation = await createConversation(
      member,
      nodeId,
      templateId,
      'hosted-e2e-member-create'
    );
    expect(adminConversation.activeVersionId).toBe(versionOne);
    expect(memberConversation.activeVersionId).toBe(versionOne);
    expect(adminConversation).toMatchObject({
      projectId: project.id,
      title: 'New conversation',
      titleSource: 'DEFAULT'
    });
    expect(memberConversation).toMatchObject({
      title: 'New conversation',
      titleSource: 'DEFAULT'
    });

    await expectOwnConversation(admin.context, nodeId, adminConversation.id, memberConversation.id);
    await expectOwnConversation(
      member.context,
      nodeId,
      memberConversation.id,
      adminConversation.id
    );
    const peerClient = await openWorkbenchWatch(browser, webUrl, member.cookie);
    try {
      const bundle = await build({
        entryPoints: ['test/e2e/support/conversation-peer.ts'],
        bundle: true,
        write: false,
        format: 'iife',
        globalName: 'chatPeer',
        platform: 'browser'
      });
      await peerClient.page.addScriptTag({ content: bundle.outputFiles[0]!.text });
      const paths = await peerClient.page.evaluate(
        ([node, chat, connection, csrf]) =>
          (
            globalThis as typeof globalThis & {
              chatPeer: typeof import('./support/conversation-peer.js');
            }
          ).chatPeer.exercise(node, chat, connection, csrf),
        [nodeId, memberConversation.id, peerClient.connectionId, member.csrfToken] as const
      );
      expect(paths).toEqual(['ice', 'ice', 'ice']);
    } finally {
      await closeWorkbenchWatch(peerClient);
    }
    await expectTemplateMemberUploads(
      webUrl,
      member,
      nodeId,
      memberConversation.id,
      adminConversation.id,
      async () => {
        const response = await admin!.context.delete(`/api/resource-grants/${templateGrantId}`, {
          headers: { 'x-csrf-token': admin!.csrfToken }
        });
        expect(response.status()).toBe(204);
      }
    );
    await resources.createGrant(adminUserId, 'TEMPLATE', templateId, null, templateGrant);
    const diskSessions = await expectUserDirectories(conversationRoot, [
      adminConversation.id,
      memberConversation.id
    ]);
    const adminDiskSession = diskSessions.get(adminConversation.id);
    if (adminDiskSession === undefined) throw new Error('HOSTED_ADMIN_DISK_SESSION_MISSING');
    await Promise.all(
      [...diskSessions.values()].map(({ homeDirectory }) =>
        writeFile(join(homeDirectory, 'sdk-home-marker.txt'), 'sdk home marker must stay private\n')
      )
    );
    const { secret: personal } = await writeJson<{ secret: { id: string } }>(
      admin,
      'POST',
      '/api/environment-secrets',
      { scope: 'PERSONAL', name: 'HOSTED_PERSONAL', value: 'fixture-private-value' },
      201
    );
    await writeJson(
      member,
      'POST',
      '/api/environment-secrets',
      { scope: 'PERSONAL', name: 'HOSTED_OTHER', value: 'other-user-value' },
      201
    );
    await writeJson(
      admin,
      'POST',
      '/api/environment-secrets',
      { scope: 'NODE', nodeId, name: 'HOSTED_NODE_ONLY', value: 'node-private-value' },
      201
    );
    await writeJson(
      admin,
      'POST',
      '/api/personal-git/credentials',
      {
        name: 'Hosted fixture',
        protocol: 'HTTPS',
        host: 'git.example.test',
        port: 443,
        pathPrefix: 'team/demo',
        username: 'fixture',
        commitName: 'Hosted User',
        commitEmail: 'hosted@example.test',
        secret: 'fixture-git-password'
      },
      201
    );
    const prefsPath = join(adminDiskSession.homeDirectory, '..', 'data', 'files', 'AGENTS.md');
    await writeFile(prefsPath, 'PRIVATE_INBOX_ONE');
    for (const [scope, content] of [
      ['COMMON', 'WORK_ONLY_HINT'],
      ['MAR_AGENT', 'RUNNER_ONLY_HINT'],
      ['CONVERSATION', 'PRIVATE_CHAT_HINT']
    ]) {
      const saved = await admin.context.put(`/api/personal-instructions/${scope}`, {
        headers: { 'x-csrf-token': admin.csrfToken },
        data: { content }
      });
      expect(saved.status()).toBe(200);
    }
    adminWatch = await openWorkbenchWatch(browser, webUrl, admin.cookie);
    const browserRequest = async (page: Page, request: Record<string, unknown>) => {
      const requestId = randomUUID();
      await page.evaluate(
        (message) => {
          const client = globalThis as typeof globalThis & {
            __marConversationWatchSocket: WebSocket;
          };
          client.__marConversationWatchSocket.send(JSON.stringify(message));
        },
        { type: 'browser.request', requestId, request }
      );
      return waitForWatchFrame(
        page,
        (frame) => frame.type === 'browser.response' && frame.requestId === requestId
      );
    };
    const openBrowser = (id: string, binding = templateId, page = adminWatch!.page) =>
      browserRequest(page, {
        action: 'resource',
        nodeId,
        workspaceId: conversationBrowserKey(id, binding),
        command: { action: 'open', preserveLogin: true }
      });
    expect((await openBrowser(adminConversation.id)).error).toBeTruthy();
    await startConversationWatch(
      admin,
      nodeId,
      adminConversation.id,
      adminWatch.connectionId,
      'hosted-e2e-admin-watch'
    );
    await waitForWatchFrame(
      adminWatch.page,
      (frame) =>
        frame.type === 'watch.event' &&
        record(frame.event)?.type === 'watch.conversation.snapshot' &&
        record(frame.event)?.conversationId === adminConversation.id
    );

    const forged = await member.context.post(
      `/api/nodes/${nodeId}/conversations/${memberConversation.id}/messages`,
      {
        headers: { 'x-csrf-token': member.csrfToken },
        data: {
          clientMessageId: 'hosted-e2e-forged',
          prompt: 'forged',
          attachmentIds: [],
          modelId,
          reasoningEffort: 'high',
          runner: 'codex',
          access: 'full-access',
          command: '/compact'
        }
      }
    );
    expect(forged.status()).toBe(400);
    await writeJson(
      admin,
      'POST',
      `/api/nodes/${nodeId}/conversations/${adminConversation.id}/messages`,
      {
        clientMessageId: 'unsupported-effort',
        prompt: 'Unsupported effort',
        modelId,
        reasoningEffort: 'medium'
      },
      400
    );
    expect(modelRequests).toHaveLength(0);

    await sendMessage(
      admin,
      nodeId,
      adminConversation.id,
      modelId,
      'hosted-e2e-admin-message-1',
      '第一轮',
      'low'
    );
    const firstSnapshot = await waitForSnapshot(
      admin.context,
      nodeId,
      adminConversation.id,
      (snapshot) => JSON.stringify(snapshot).includes('First hosted reply')
    );
    const startedFrame = await waitForWatchFrame(
      adminWatch.page,
      (frame) =>
        conversationWatchPayload(frame, adminConversation.id)?.kind === 'run' &&
        record(conversationWatchPayload(frame, adminConversation.id)?.run)?.status === 'RUNNING'
    );
    await waitForWatchFrame(
      adminWatch.page,
      (frame) =>
        conversationWatchPayload(frame, adminConversation.id)?.kind === 'runtime' &&
        record(conversationWatchPayload(frame, adminConversation.id)?.runtimeEvent)?.kind ===
          'DELTA'
    );
    await waitForWatchFrame(
      adminWatch.page,
      (frame) =>
        conversationWatchPayload(frame, adminConversation.id)?.kind === 'run' &&
        record(conversationWatchPayload(frame, adminConversation.id)?.run)?.status === 'SUCCEEDED'
    );
    const startedRun = record(conversationWatchPayload(startedFrame, adminConversation.id)?.run);
    const observed = (await watchFrames(adminWatch.page)).map((frame) =>
      conversationWatchPayload(record(frame)!, adminConversation.id)
    );
    expect(observed).toContainEqual(
      expect.objectContaining({
        kind: 'performance',
        performance: expect.objectContaining({
          runId: startedRun?.id,
          latencyMs: expect.any(Number)
        })
      })
    );
    const adminContext = admin.context;
    const activitySnapshot = () =>
      readJson<{
        notifications: import('../../packages/protocol/src/index.js').ServerNotification[];
        recentRuns: import('../../packages/protocol/src/index.js').RecentRun[];
      }>(adminContext, '/api/notifications');
    await expect
      .poll(async () =>
        (await activitySnapshot()).notifications.filter(
          ({ target }) =>
            target.targetType === 'CONVERSATION' && target.conversationId === adminConversation.id
        )
      )
      .toHaveLength(1);
    await expect
      .poll(async () =>
        (await activitySnapshot()).recentRuns.filter(
          (run) => run.conversationId === adminConversation.id
        )
      )
      .toEqual([
        expect.objectContaining({
          targetType: 'CONVERSATION',
          status: 'SUCCEEDED',
          userMessage: '第一轮'
        })
      ]);
    expect(firstSnapshot.conversation.activeVersionId).toBe(versionOne);
    const firstRequest = JSON.stringify(
      modelRequests.find((request) => JSON.stringify(request).includes('Use template version one.'))
    );
    expect(JSON.parse(firstRequest).reasoning.effort).toBe('low');
    expect(firstRequest).not.toMatch(/mar_browser|mar-browser-use|playwright-cli|MAR_PLAYWRIGHT/);
    expect(firstRequest).toContain('PRIVATE_CHAT_HINT');
    expect(firstRequest).toContain('PRIVATE_INBOX_ONE');
    expect(firstRequest).not.toMatch(/WORK_ONLY_HINT|RUNNER_ONLY_HINT/);
    expect(JSON.stringify(firstSnapshot.turns)).not.toMatch(/PRIVATE_INBOX_ONE|PRIVATE_CHAT_HINT/);
    await writeFile(prefsPath, 'PRIVATE_INBOX_TWO');
    const cleared = await admin.context.delete('/api/personal-instructions/CONVERSATION', {
      headers: { 'x-csrf-token': admin.csrfToken }
    });
    expect(cleared.status()).toBe(200);
    expect(JSON.stringify(modelRequests)).toContain('cr-imagegen-imagegen');
    expect(JSON.stringify(modelRequests)).toContain('contact the Node administrator');
    expect(JSON.stringify(modelRequests)).not.toContain('Install dependencies only if');
    expect(JSON.stringify(modelRequests)).not.toContain('hosted-connector-secret');
    expect(
      modelRequests.some((request) => JSON.stringify(request).includes('Use template version one.'))
    ).toBe(true);
    expect(
      modelRequests.every(
        (request) => !JSON.stringify(request).includes('Template maintainer instructions only.')
      )
    ).toBe(true);
    const sandboxCommand = firstSnapshot.turns
      .flatMap((turn) => turn.items)
      .find(
        (item) =>
          item.kind === 'command_execution' && item.payload.command.includes('HOSTED_SANDBOX_HOME')
      );
    expect(sandboxCommand).toBeDefined();
    if (sandboxCommand?.kind !== 'command_execution')
      throw new Error('HOSTED_SANDBOX_COMMAND_MISSING');
    expect(sandboxCommand).toMatchObject({
      status: 'COMPLETED',
      payload: {
        exitCode: 0,
        output: {
          blocks: expect.arrayContaining([
            { channel: 'STDOUT', text: expect.stringContaining('HOSTED_SANDBOX_HOME=/home/mar') }
          ])
        }
      }
    });
    const sandboxOutput = sandboxCommand.payload.output;
    if (!sandboxOutput || !('blocks' in sandboxOutput)) throw new Error('HOSTED_OUTPUT_MISSING');
    const sandboxStdout = sandboxOutput.blocks.find((block) => block.channel === 'STDOUT')?.text;
    expect(sandboxStdout).toContain('SDK_SESSION_HOME_MARKER=hidden');
    expect(JSON.stringify([firstSnapshot, modelRequests])).not.toMatch(
      /fixture-private-value|fixture-git-password/
    );
    await writeNoContent(admin, 'DELETE', `/api/environment-secrets/${personal.id}`, {});
    expect(sandboxStdout).toContain('HOSTED_ALIAS_GUIDE=template version one');
    expect(sandboxStdout).toContain('HOSTED_TEMPLATE_TOOL=template tool');
    expect(sandboxStdout).toMatch(
      /HOSTED_ADDRESS_LIMIT=(?:unlimited|4194304|[5-9][0-9]{6,}|[1-9][0-9]{7,})/u
    );
    for (const { homeDirectory } of diskSessions.values()) {
      await expect(readFile(join(homeDirectory, 'sdk-home-marker.txt'), 'utf8')).resolves.toBe(
        'sdk home marker must stay private\n'
      );
      await expect(lstat(join(homeDirectory, 'sandbox-write-marker.txt'))).rejects.toMatchObject({
        code: 'ENOENT'
      });
    }
    await expect(
      readFile(
        join(
          adminDiskSession.homeDirectory,
          '..',
          'data',
          'sandbox-home',
          'sandbox-write-marker.txt'
        ),
        'utf8'
      )
    ).resolves.toBe('saved\n');
    const generatedImageSessionDirectory = join(
      adminDiskSession.homeDirectory,
      '.mar',
      'agent',
      'sessions',
      adminDiskSession.sessionId
    );
    const generatedImagesDirectory = join(generatedImageSessionDirectory, 'generated_images');
    const previousImageBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    );
    await mkdir(generatedImagesDirectory, { recursive: true, mode: 0o700 });
    await writeFile(join(generatedImagesDirectory, 'previous.png'), previousImageBytes);
    await writeFile(
      join(generatedImageSessionDirectory, 'private-session-marker.txt'),
      'must stay hidden\n'
    );
    const generatedImagesLogicalPath = `/home/mar/.mar/agent/sessions/${adminDiskSession.sessionId}/generated_images`;
    // Age only the isolated source. The real scheduler must pass both Node authorization
    // checks before the local upstream can extract a cue and update the profile.
    const memoryPool = database.raw;
    await expect
      .poll(async () => {
        const [result] = await memoryPool.execute<mysql.ResultSetHeader>(
          'UPDATE conversation_memory_sources SET updated_at=? WHERE user_id=? AND conversation_id=? AND pending=1',
          [Date.now() - 301_000, adminUserId, adminConversation.id]
        );
        return result.affectedRows;
      })
      .toBe(1);
    await expect
      .poll(() => readJson(adminContext, '/api/memory'), { timeout: 45_000, intervals: [1000] })
      .toMatchObject({ summary: '工作与协作：\n- Hosted memory fixture', revision: 1 });
    expect(await readJson(member.context, '/api/memory')).toMatchObject({
      summary: '',
      revision: 0
    });
    const [memoryUsage] = await memoryPool.execute<mysql.RowDataPacket[]>(
      "SELECT user_id FROM model_usage_records WHERE purpose='memory'"
    );
    expect(memoryUsage.map((row) => Number(row['user_id']))).toEqual([
      adminUserId,
      adminUserId,
      adminUserId
    ]);
    const requestsBeforeImageCopy = modelRequests.length;

    await sendMessage(
      admin,
      nodeId,
      adminConversation.id,
      modelId,
      'hosted-e2e-admin-copy-generated-image',
      '复制之前生成的图片'
    );
    const copiedImageSnapshot = await waitForSnapshot(
      admin.context,
      nodeId,
      adminConversation.id,
      (snapshot) => JSON.stringify(snapshot).includes('Copied previous generated image')
    );
    const copyCommand = copiedImageSnapshot.turns
      .flatMap((turn) => turn.items)
      .find(
        (item) =>
          item.kind === 'command_execution' &&
          item.payload.command.includes('HOSTED_GENERATED_IMAGE_COPY')
      );
    expect(copyCommand).toBeDefined();
    if (copyCommand?.kind !== 'command_execution')
      throw new Error('HOSTED_GENERATED_IMAGE_COPY_COMMAND_MISSING');
    expect(copyCommand).toMatchObject({
      status: 'COMPLETED',
      payload: {
        exitCode: 0,
        output: {
          blocks: expect.arrayContaining([
            { channel: 'STDOUT', text: expect.stringContaining('HOSTED_GENERATED_IMAGE_COPY=ok') }
          ])
        }
      }
    });
    await expect(
      readFile(join(adminDiskSession.homeDirectory, '..', 'data', 'files', 'copied-previous.png'))
    ).resolves.toEqual(previousImageBytes);
    const projectedImage = await waitForConversationFile(
      admin.context,
      nodeId,
      adminConversation.id,
      'copied-previous.png'
    );
    expect(projectedImage).toMatchObject({
      category: 'FILE',
      relativePath: 'copied-previous.png',
      size: previousImageBytes.length
    });
    const folder = join(adminDiskSession.homeDirectory, '..', 'data', 'files', 'paged');
    await mkdir(folder);
    await Promise.all(
      Array.from({ length: 101 }, (_, i) => writeFile(join(folder, `${i}.txt`), 'x'))
    );
    const listUrl = `/api/nodes/${nodeId}/conversations/${adminConversation.id}/files`;
    const rootPage = await readJson<ConversationFiles>(admin.context, listUrl + '?path=&refresh=1');
    expect(rootPage.directories).toContain('paged');
    expect(rootPage.files.some((f) => f.relativePath.startsWith('paged/'))).toBe(false);
    const firstPage = await readJson<ConversationFiles>(admin.context, listUrl + '?path=paged');
    expect(firstPage.files).toHaveLength(100);
    const lastPage = await readJson<ConversationFiles>(
      admin.context,
      listUrl + '?path=paged&cursor=' + encodeURIComponent(firstPage.nextCursor!)
    );
    expect(lastPage.files).toHaveLength(1);
    const emptyRoot = join(folder, 'empty');
    await mkdir(emptyRoot);
    await Promise.all(Array.from({ length: 101 }, (_, i) => mkdir(join(emptyRoot, String(i)))));
    const branchUrl = listUrl + '?path=paged%2Fempty&view=branch';
    const preview = await readJson<ConversationFiles>(admin.context, branchUrl);
    expect(preview.files).toEqual([]);
    expect(preview.directories).toHaveLength(100);
    expect(preview.nextCursor).toBeTruthy();
    const tail = await readJson<ConversationFiles>(
      admin.context,
      branchUrl + '&cursor=' + encodeURIComponent(preview.nextCursor!)
    );
    expect(tail.files).toEqual([]);
    expect(tail.directories).toHaveLength(1);
    expect(tail.nextCursor).toBeUndefined();
    const exact = await readJson<{ logicalPath: string; relativePath: string }>(
      admin.context,
      listUrl + '/metadata?path=paged%2F12.txt'
    );
    expect(exact).toMatchObject({ logicalPath: 'paged/12.txt', relativePath: 'paged/12.txt' });
    const generated = await admin.context.get(
      listUrl + '/content?path=' + encodeURIComponent(generatedImagesLogicalPath + '/previous.png')
    );
    expect(generated.status()).toBe(200);
    expect(await generated.body()).toEqual(previousImageBytes);
    const privatePath = generatedImagesLogicalPath.replace(
      /generated_images$/u,
      'private-session-marker.txt'
    );
    expect(
      (
        await admin.context.get(listUrl + '/metadata?path=' + encodeURIComponent(privatePath))
      ).status()
    ).toBe(404);
    const deletedFolder = await writeJson<{ deletedPath: string }>(
      admin,
      'DELETE',
      `/api/nodes/${nodeId}/conversations/${adminConversation.id}/directories`,
      { path: 'paged', expectedRevision: rootPage.directoryRevision }
    );
    expect(deletedFolder).toEqual({ deletedPath: 'paged' });
    await expect(readFile(join(folder, '12.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    await readJson<ConversationFiles>(admin.context, listUrl + '?path=&refresh=1');
    const projectedImageResponse = await admin.context.get(
      `/api/nodes/${nodeId}/conversations/${adminConversation.id}/files/${projectedImage.id}/content`
    );
    expect(projectedImageResponse.status()).toBe(200);
    expect(projectedImageResponse.headers()['content-type']).toBe('image/png');
    expect(await projectedImageResponse.body()).toEqual(previousImageBytes);
    const projectedImagePreview = await admin.context.get(
      `/api/nodes/${nodeId}/conversations/${adminConversation.id}/files/${projectedImage.id}/content?revision=${projectedImage.updatedAt}-${projectedImage.size}&maxWidth=320&maxHeight=240`
    );
    expect(projectedImagePreview.status()).toBe(200);
    expect(projectedImagePreview.headers()['content-type']).toBe('image/webp');
    expect((await projectedImagePreview.body()).subarray(8, 12).toString('ascii')).toBe('WEBP');
    await expect(readFile(join(generatedImagesDirectory, 'previous.png'))).resolves.toEqual(
      previousImageBytes
    );
    await expect(
      readFile(join(generatedImageSessionDirectory, 'private-session-marker.txt'), 'utf8')
    ).resolves.toBe('must stay hidden\n');
    const imageCopyRequests = modelRequests.slice(requestsBeforeImageCopy);
    const afterEdit = JSON.stringify(
      imageCopyRequests.find((request) => JSON.stringify(request).includes('PRIVATE_INBOX_TWO'))
    );
    expect(afterEdit).toContain('PRIVATE_INBOX_TWO');
    expect(afterEdit).toContain('Hosted memory fixture');
    expect(afterEdit).toMatch(/mar.node.conversation.account.{0,180}\(none\)/);
    await rm(prefsPath);
    expect(
      imageCopyRequests.some((request) =>
        JSON.stringify(request).includes(generatedImagesLogicalPath)
      )
    ).toBe(true);
    expect(
      imageCopyRequests.every(
        (request) => !JSON.stringify(request).includes(adminDiskSession.homeDirectory)
      )
    ).toBe(true);
    const requestsAfterImageCopy = modelRequests.length;

    await writeFile(join(knowledge, 'guide.md'), 'template version two\n');
    await writeFile(join(workspace, 'AGENTS.template.md'), 'Use template version two.\n');
    // A shared script connector needs its own grant in addition to template access.
    const { upload } = await expectJson<{ upload: { instanceId: string } }>(
      await admin.context.post('/api/connectors/uploads?organizationId=' + rootOrganizationId, {
        headers: { 'x-csrf-token': admin.csrfToken, 'content-type': 'application/zip' },
        data: speechFixture()
      }),
      201
    );
    const { instance: speech } = await writeJson<{ instance: { id: string } }>(
      admin,
      'PATCH',
      '/api/connectors/instances/' + upload.instanceId,
      {
        expectedRevision: 1,
        expectedVersion: '1.0.0',
        configVersion: 1,
        enabled: true,
        defaultEnabled: true,
        config: {
          engine: 'Fixture',
          asrApiKey: 'hosted-asr-fixture',
          ttsApiKey: 'hosted-tts-fixture',
          voice: 'cedar'
        }
      }
    );
    await resources.createGrant(adminUserId, 'CONNECTOR', speech.id, null, {
      targetType: 'USER',
      targetUserId: adminUserId
    });
    // A new upload is distributed on the next Node sync, unlike an already installed built-in.
    node.child.send('sync-connectors');
    await expect
      .poll(
        async () => {
          const { overrides } = await readJson<{
            overrides: { instanceId: string; syncStatus: string }[];
          }>(adminContext, `/api/connectors/nodes/${nodeId}/workspaces/${workspaceId}/overrides`);
          return overrides.find((row) => row.instanceId === speech.id)?.syncStatus;
        },
        { timeout: 15000 }
      )
      .toBe('READY');
    const updatedTemplate = await writeJson<{ draft: { revision: number } }>(
      admin,
      'PUT',
      `/api/admin/conversation-templates/${templateId}`,
      {
        ...draft,
        connectorIds: [instance.id, speech.id],
        networkMode: 'UNRESTRICTED',
        draftRevision: createdTemplate.draft.revision
      }
    );
    const versionTwo = await publishTemplate(
      admin,
      templateId,
      updatedTemplate.draft.revision,
      'hosted-e2e-publish-v2',
      2
    );
    const beforeUpgrade = await readJson<ConversationSnapshot>(
      admin.context,
      `/api/nodes/${nodeId}/conversations/${adminConversation.id}`
    );
    expect(beforeUpgrade).toMatchObject({ fileListing: 'paged', files: [] });
    expect(beforeUpgrade.conversation.activeVersionId).toBe(versionOne);

    await sendMessage(
      admin,
      nodeId,
      adminConversation.id,
      modelId,
      'hosted-e2e-admin-message-2',
      '第二轮'
    );
    const upgradedSnapshot = await waitForSnapshot(
      admin.context,
      nodeId,
      adminConversation.id,
      (snapshot) =>
        snapshot.conversation.activeVersionId === versionTwo &&
        JSON.stringify(snapshot).includes('First hosted reply') &&
        JSON.stringify(snapshot).includes('Second hosted reply')
    );
    expect(upgradedSnapshot.conversation.status).toBe('ACTIVE');
    expect(upgradedSnapshot.browser?.apiVersion).toBe(1);
    expect((await openBrowser(memberConversation.id)).error).toBeTruthy();
    expect(await openBrowser(adminConversation.id)).toMatchObject({
      result: { browserId: expect.any(String) }
    });
    const upgradedRequests = JSON.stringify(modelRequests.slice(requestsAfterImageCopy));
    expect(upgradedRequests).toMatch(/mar.node.conversation.preferences.{0,180}\(none\)/);
    expect(upgradedRequests).toContain('cr-speech-tools-tts');
    expect(upgradedRequests).toContain('mar_browser');
    expect(upgradedRequests).toContain('mar-browser-use');
    // Unrestricted Chat keeps the isolated CLI even when the shared SDK is available.
    expect(upgradedRequests).toContain('playwright-cli');
    expect(upgradedRequests).not.toMatch(/MAR_PLAYWRIGHT|--mar-resource/);
    expect(upgradedRequests).not.toMatch(/hosted-(asr|tts)-fixture/u);
    const resumedWorkCommand = upgradedSnapshot.turns
      .flatMap((turn) => turn.items)
      .find(
        (item) =>
          item.kind === 'command_execution' &&
          item.payload.command.includes('HOSTED_OUTPUT_WORK_RESUME')
      );
    expect(resumedWorkCommand).toBeDefined();
    if (resumedWorkCommand?.kind !== 'command_execution')
      throw new Error('HOSTED_OUTPUT_WORK_RESUME_COMMAND_MISSING');
    expect(resumedWorkCommand).toMatchObject({
      status: 'COMPLETED',
      payload: {
        exitCode: 0,
        output: {
          blocks: expect.arrayContaining([
            { channel: 'STDOUT', text: expect.stringContaining('HOSTED_OUTPUT_WORK_RESUME=ok') }
          ])
        }
      }
    });
    expect(
      modelRequests.slice(requestsAfterImageCopy).some((request) => {
        const body = JSON.stringify(request);
        return (
          body.includes('第一轮') && body.includes('First hosted reply') && body.includes('第二轮')
        );
      })
    ).toBe(true);

    await stopNodeConnector(node);
    node = undefined;
    const address = `/api/nodes/${nodeId}/conversations/${adminConversation.id}`;
    const offline = await admin.context.get(address);
    expect(offline.status()).toBe(409);
    expect(await offline.json()).toMatchObject({ error: { code: 'NODE_OFFLINE' } });
    const grouped = `/api/conversations?scope=project&projectId=${project.id}`;
    expect(await readJson(admin.context, grouped)).toMatchObject({
      items: [{ id: adminConversation.id }]
    });
    expect((await member.context.get(grouped)).ok()).toBe(false);
    await writeJson(admin, 'PATCH', address, { title: 'Pinned offline', pinned: true });
    await writeNoContent(admin, 'DELETE', `/api/conversation-projects/${project.id}`, {});
    expect(await readJson(admin.context, '/api/conversations?scope=ungrouped')).toMatchObject({
      items: [
        {
          id: adminConversation.id,
          title: 'Pinned offline',
          pinnedAt: expect.any(Number),
          projectId: null
        }
      ]
    });
    clearConversationIndex(nodeDatabasePath);

    const conversationImageBytes = Buffer.from('hosted-member-image');
    const conversationImagePath = join(root, 'hosted-member-image.png');
    const conversationImageRunId = `native-history:conversation:${memberConversation.id}`;
    await writeFile(conversationImagePath, conversationImageBytes);
    node = startNodeConnector(configPath, {
      runId: conversationImageRunId,
      root,
      path: conversationImagePath,
      name: 'hosted-member-image.png',
      mime: 'image/png'
    });
    await waitForConversationNode(admin.context, nodeId);
    await expectOwnConversation(admin.context, nodeId, adminConversation.id, memberConversation.id);
    await expectOwnConversation(
      member.context,
      nodeId,
      memberConversation.id,
      adminConversation.id
    );
    const recoveredAdmin = await waitForSnapshot(
      admin.context,
      nodeId,
      adminConversation.id,
      (snapshot) =>
        snapshot.conversation.activeVersionId === versionTwo &&
        JSON.stringify(snapshot).includes('First hosted reply') &&
        JSON.stringify(snapshot).includes('Second hosted reply')
    );
    expect(recoveredAdmin.conversation.status).toBe('ACTIVE');

    await expect.poll(() => node!.output().match(/HOSTED_IMAGE_REF=(\S+)/u)?.[1]).toBeTruthy();
    const conversationImageRef = node.output().match(/HOSTED_IMAGE_REF=(\S+)/u)![1]!;
    const conversationImageUrl =
      `/api/nodes/${nodeId}/conversations/${memberConversation.id}` +
      `/runs/${encodeURIComponent(conversationImageRunId)}/images/${encodeURIComponent(conversationImageRef)}`;
    const conversationImage = await member.context.get(conversationImageUrl);
    expect(conversationImage.status()).toBe(200);
    expect(conversationImage.headers()['content-type']).toContain('image/png');
    expect(await conversationImage.body()).toEqual(conversationImageBytes);
    expect(conversationImage.headers()['cache-control']).toBe('private, no-store');
    const updatedHostedImageBytes = Buffer.from('updated-hosted-member-image');
    await writeFile(conversationImagePath, updatedHostedImageBytes);
    const refreshedHostedImage = await member.context.get(conversationImageUrl, {
      headers: { 'if-none-match': '"old-native-image"' }
    });
    expect(refreshedHostedImage.status()).toBe(200);
    expect(refreshedHostedImage.headers()['cache-control']).toBe('private, no-store');
    expect(await refreshedHostedImage.body()).toEqual(updatedHostedImageBytes);
    const ordinaryImage = await member.context.get(
      `/api/agent-runs/${encodeURIComponent(conversationImageRunId)}/images/${encodeURIComponent(conversationImageRef)}?nodeId=${encodeURIComponent(nodeId)}`
    );
    expect(ordinaryImage.status()).toBe(400);
    expect(await ordinaryImage.json()).toMatchObject({ error: { code: 'RUN_IMAGE_INVALID' } });
    const crossConversationImage = await admin.context.get(conversationImageUrl);
    expect(crossConversationImage.status()).toBe(403);
    expect(await crossConversationImage.json()).toMatchObject({
      error: { code: 'CONVERSATION_NOT_AUTHORIZED' }
    });

    const memberPrefs = join(
      diskSessions.get(memberConversation.id)!.homeDirectory,
      '..',
      'data',
      'files',
      'AGENTS.md'
    );
    const memberRules = 'Use concrete examples.\n'.repeat(1500) + 'MEMBER_FINAL_RULE';
    await writeFile(memberPrefs, memberRules);
    const setMemberBrowserUse = async (enabled: boolean) => {
      const response = await member!.context.put('/api/auth/preferences/browser-use', {
        headers: { 'x-csrf-token': member!.csrfToken },
        data: { enabled }
      });
      expect(response.status()).toBe(204);
    };
    await setMemberBrowserUse(false);
    const requestsBeforeMemberRun = modelRequests.length;
    await sendMessage(
      member,
      nodeId,
      memberConversation.id,
      modelId,
      'hosted-e2e-member-message-1',
      '成员恢复轮'
    );
    const recoveredMember = await waitForSnapshot(
      member.context,
      nodeId,
      memberConversation.id,
      (snapshot) =>
        snapshot.conversation.activeVersionId === versionTwo &&
        JSON.stringify(snapshot).includes('Recovered member reply')
    );
    expect(recoveredMember.conversation.status).toBe('ACTIVE');
    const memberRequest = JSON.stringify(modelRequests.slice(requestsBeforeMemberRun));
    expect(memberRequest).toContain('playwright-cli');
    expect(memberRequest).toContain('mar-browser-use');
    expect(memberRequest).not.toMatch(/mar_browser|MAR_PLAYWRIGHT|--mar-resource/);
    // A member with only template access must be able to use the entire lease lifecycle.
    const memberClient = await openWorkbenchWatch(browser, webUrl, member.cookie);
    try {
      const opened = await openBrowser(memberConversation.id, templateId, memberClient.page);
      expect(opened.error).toBeUndefined();
      const browserId = record(opened.result)?.browserId;
      expect(typeof browserId).toBe('string');
      const attached = await browserRequest(memberClient.page, {
        action: 'attach',
        nodeId,
        workspaceId: conversationBrowserKey(memberConversation.id, templateId),
        browserId
      });
      expect(attached.error).toBeUndefined();
      const attachmentId = record(attached.result)?.attachmentId;
      expect(typeof attachmentId).toBe('string');
      const renew = { action: 'renew', attachmentId };
      expect((await browserRequest(adminWatch.page, renew)).error).toBeTruthy();
      expect((await browserRequest(memberClient.page, renew)).error).toBeUndefined();
      expect(
        (await browserRequest(memberClient.page, { action: 'release', attachmentId })).error
      ).toBeUndefined();
      expect((await browserRequest(memberClient.page, renew)).error).toBeTruthy();
    } finally {
      await closeWorkbenchWatch(memberClient);
      await setMemberBrowserUse(true);
    }
    expect(JSON.stringify(modelRequests.slice(requestsBeforeMemberRun))).toContain(
      'MEMBER_FINAL_RULE'
    );
    expect(await readFile(memberPrefs, 'utf8')).toBe(memberRules);
    await rm(memberPrefs);
    expect(JSON.stringify(modelRequests.slice(requestsBeforeMemberRun))).not.toMatch(
      /PRIVATE_CHAT_HINT|PRIVATE_INBOX_/
    );
    // Template membership does not grant either the shared script or the personal connector.
    expect(JSON.stringify(modelRequests.slice(requestsBeforeMemberRun))).not.toContain(
      'cr-speech-tools-tts'
    );
    expect(JSON.stringify(modelRequests.slice(requestsBeforeMemberRun))).not.toContain(
      'contact the Node administrator'
    );
    expect(JSON.stringify(modelRequests.slice(requestsBeforeMemberRun))).not.toContain(
      'cr-imagegen-imagegen'
    );

    const appConversation = await createConversation(
      admin,
      nodeId,
      templateId,
      'hosted-mini-app-create'
    );
    await verifyMiniAppChat(admin, nodeId, appConversation.id);
    const appResult = await waitForSnapshot(admin.context, nodeId, appConversation.id, (s) =>
      s.turns.some((t) => t.status === 'SUCCEEDED')
    );
    const artifact = appResult.turns
      .flatMap((turn) => turn.items)
      .map((item) => record(record(item.payload)?.['toolPresentation']))
      .find((record) => record?.['name'] === 'mini_app_artifact');
    expect(artifact).toMatchObject({
      kind: 'EXTENSION',
      data: { name: 'Chat delivery', snapshotId: expect.any(String), appId: expect.any(String) }
    });
    expect(JSON.stringify(artifact)).not.toContain('index.html');
    expect(
      await writeJson(
        admin,
        'DELETE',
        `/api/nodes/${nodeId}/conversations/${appConversation.id}`,
        {}
      )
    ).toEqual({ deletedConversationId: appConversation.id });
    const chatScope = { nodeId, workspaceId: `@conversation:${memberUserId}` };
    const automation = {
      ...chatScope,
      target: { kind: 'existing', sessionId: memberConversation.id },
      name: 'Morning briefing',
      objective: 'Hosted automation report',
      triggers: [{ kind: 'daily', time: '09:00' }],
      notifyOnTerminal: true
    };
    const query = new URLSearchParams(chatScope);
    const tasks = await readJson<{ items: { id: string; enabled: boolean; nextRunAt: number }[] }>(
      member.context,
      `/api/automations?${query}`
    );
    expect(tasks.items).toMatchObject([{ enabled: true, nextRunAt: expect.any(Number) }]);
    const scheduled = tasks.items[0]!;
    const listIds = async (source: string) =>
      (
        await readJson<{ items: { id: string }[] }>(
          member!.context,
          `/api/automations?mine=true${source}`
        )
      ).items.map((item) => item.id);
    expect(await listIds('')).toContain(scheduled.id);
    expect(await listIds('&source=chat')).toContain(scheduled.id);
    expect(await listIds('&source=work')).not.toContain(scheduled.id);
    expect((await admin.context.get(`/api/automations/${scheduled.id}?${query}`)).status()).toBe(
      404
    );
    // No runtime or browser exists while the scheduled conversation writes.
    const report = await publishMiniAppFixture(member);
    fakeModel.briefing.appId = report.appId;
    // Advance the isolated cursor without waiting for a wall-clock minute; a draft wakes the real scheduler.
    await pool.execute('UPDATE workspace_automations SET next_run_at=? WHERE id=?', [
      Date.now(),
      scheduled.id
    ]);
    const beforeSchedule = modelRequests.length;
    await writeJson(member, 'POST', '/api/automations', { ...automation, enabled: false });
    const chatPath = `/api/nodes/${nodeId}/conversations/${memberConversation.id}`;
    const notices = async () =>
      (
        await readJson<{
          notifications: import('../../packages/protocol/src/index.js').ServerNotification[];
        }>(member!.context, '/api/notifications')
      ).notifications.filter(
        (n) =>
          n.target.targetType === 'CONVERSATION' &&
          n.target.conversationId === memberConversation.id
      );
    await expect
      .poll(
        async () => {
          const history = await readJson<{ items: { state: string; reason?: string }[] }>(
            member!.context,
            `/api/automation-runs?${query}&taskId=${scheduled.id}`
          );
          return history.items[0]?.reason ?? history.items[0]?.state;
        },
        { timeout: 6000 }
      )
      .toBe('SUBMITTED');
    await expect
      .poll(async () => (await notices()).map((n) => n.kind), { timeout: 15000 })
      .toContain('approval');
    expect((await notices()).some((n) => n.kind === 'agent')).toBe(false);
    expect(await readJson(member.context, report.app)).toMatchObject({
      indicator: { text: '1', status: 'info' }
    });
    expect((await admin.context.get(report.app)).status()).toBe(404);
    const reportRun = await writeJson<{ runtimeId: string; credential: string }>(
      member,
      'POST',
      report.app + '/runtime',
      {}
    );
    const reportData = await member.context.get(
      '/api/experimental/app-runtime/' + reportRun.runtimeId + '/data?key=report%2Ftoday',
      { headers: { 'x-mar-app-runtime': reportRun.credential } }
    );
    expect(await reportData.json()).toMatchObject({
      exists: true,
      value: { title: 'Daily report' }
    });
    const pending = await readJson<ConversationSnapshot>(member.context, chatPath);
    const approval = pending.turns
      .flatMap((t) => t.items)
      .find((i) => i.kind === 'approval_request');
    if (approval?.kind !== 'approval_request') throw new Error('Missing pending approval');
    const decision = {
      runId: pending.run!.id,
      approvalId: approval.payload.approvalId,
      decision: 'APPROVED'
    };
    expect(
      (
        await admin.context.post(chatPath + '/approval', {
          headers: { 'x-csrf-token': admin.csrfToken },
          data: decision
        })
      ).ok()
    ).toBe(false);
    // The pending approval keeps the real Hosted Run active without a timing race.
    const { task: hook } = await writeJson<{ task: { id: string; revision: number } }>(
      member,
      'POST',
      '/api/automations',
      {
        ...automation,
        name: 'Incoming events',
        objective: 'Check hosted event',
        triggers: [],
        enabled: false
      }
    );
    const secrets = '/api/automations/' + hook.id + '/webhook/secrets';
    expect((await admin.context.get(secrets + '?' + query)).status()).toBe(404);
    const key = await writeJson<{ id: string }>(
      member,
      'POST',
      secrets + '?' + query,
      { name: 'Chat hook' },
      201
    );
    const { secret } = await writeJson<{ secret: string }>(
      member,
      'POST',
      secrets + '/' + key.id + '/reveal?' + query,
      {}
    );
    await writeJson(member, 'PUT', '/api/automations/' + hook.id, {
      ...chatScope,
      expectedRevision: hook.revision,
      patch: { webhookEnabled: true, webhookContextEnabled: true, enabled: true }
    });
    const endpoint = '/webhooks/' + hook.id + '/channel/';
    const githubId = randomUUID();
    const github = (event: string) => {
      const body = JSON.stringify(
        event === 'ping'
          ? { zen: 'Test', hook_id: 1, hook: {} }
          : { repository: { full_name: 'org/project' }, ref: 'refs/heads/main' }
      );
      return member!.context.post(endpoint + 'github', {
        data: body,
        headers: {
          'content-type': 'application/json',
          'x-github-event': event,
          'x-github-delivery': githubId,
          'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex')
        }
      });
    };
    expect((await github('ping')).status()).toBe(204);
    for (let i = 0; i < 2; i++) {
      const response = await github('push');
      expect(response.status(), await response.text()).toBe(202);
    }
    const labId = randomUUID(),
      stamp = String(Math.floor(Date.now() / 1000)),
      body = JSON.stringify({
        object_kind: 'push',
        project: { path_with_namespace: 'org/project' }
      });
    const signature = createHmac('sha256', Buffer.from(secret.slice(6), 'base64'))
      .update(labId + '.' + stamp + '.' + body)
      .digest('base64');
    const lab = await member.context.post(endpoint + 'gitlab', {
      data: body,
      headers: {
        'content-type': 'application/json',
        'webhook-id': labId,
        'webhook-timestamp': stamp,
        'webhook-signature': 'v1,' + signature
      }
    });
    expect(lab.status(), await lab.text()).toBe(202);
    const hookStates = async () =>
      (
        await readJson<{ items: { state: string }[] }>(
          member!.context,
          '/api/automation-runs?' + query + '&taskId=' + hook.id
        )
      ).items.map((item) => item.state);
    expect(await hookStates()).toEqual(['QUEUED', 'QUEUED']);
    await writeNoContent(member, 'DELETE', secrets + '/' + key.id + '?' + query, {});
    expect((await github('push')).status()).toBe(401);
    await writeJson(member, 'POST', chatPath + '/approval', decision);
    await expect
      .poll(
        async () => {
          const history = await readJson<{ items: { state: string; reason?: string }[] }>(
            member!.context,
            `/api/automation-runs?${query}&taskId=${scheduled.id}`
          );
          return history.items.map((item) => item.reason ?? item.state);
        },
        { timeout: 20000 }
      )
      .toEqual(['SUCCEEDED']);
    expect((await notices()).filter((n) => n.kind === 'agent')).toMatchObject([
      { message: 'Hosted news ready', title: 'Briefing', label: 'urgent' }
    ]);
    for (const source of ['chat', 'work']) {
      const records = await readJson<{ items: { taskId: string }[] }>(
        member.context,
        `/api/automation-runs?source=${source}`
      );
      expect(records.items.some((record) => record.taskId === scheduled.id)).toBe(
        source === 'chat'
      );
    }
    await expect.poll(hookStates, { timeout: 20000 }).toEqual(['SUCCEEDED', 'SUCCEEDED']);
    const scheduledRequest = JSON.stringify(modelRequests.slice(beforeSchedule));
    expect(scheduledRequest).toContain('Hosted automation report');
    expect(scheduledRequest).toContain('Provider: GitHub');
    expect(scheduledRequest).toContain('Provider: GitLab');
    const scheduledTools = JSON.stringify(
      modelRequests.slice(beforeSchedule).map((request) => (request as { tools?: unknown }).tools)
    );
    expect(scheduledTools).not.toContain('create_automation');
    expect(scheduledTools).not.toContain('"name":"automation"');
    expect(scheduledRequest).toContain('mar_send_notification');
    expect(
      JSON.stringify(
        await readJson(
          member.context,
          `/api/nodes/${nodeId}/conversations/${memberConversation.id}`
        )
      )
    ).toContain('Hosted automation report');

    await writeFile(join(knowledge, 'guide.md'), 'template version three\n');
    await writeFile(join(workspace, 'AGENTS.template.md'), 'Use template version three.\n');
    const deletingTemplate = await writeJson<{ draft: { revision: number } }>(
      admin,
      'PUT',
      `/api/admin/conversation-templates/${templateId}`,
      {
        ...draft,
        draftRevision: updatedTemplate.draft.revision
      }
    );
    const versionThree = await publishTemplate(
      admin,
      templateId,
      deletingTemplate.draft.revision,
      'hosted-e2e-publish-v3-before-delete',
      3
    );
    expect(versionThree).not.toBe(versionTwo);
    const beforeDelete = await readJson<ConversationSnapshot>(
      member.context,
      `/api/nodes/${nodeId}/conversations/${memberConversation.id}`
    );
    expect(beforeDelete.conversation.activeVersionId).toBe(versionTwo);

    await writeNoContent(admin, 'DELETE', `/api/admin/conversation-templates/${templateId}`, {});
    expect(
      await readJson<{ templates: unknown[] }>(member.context, '/api/conversation-templates')
    ).toEqual({ templates: [] });
    const createAfterDelete = await member.context.post(`/api/nodes/${nodeId}/conversations`, {
      headers: { 'x-csrf-token': member.csrfToken },
      data: {
        templateId,
        clientRequestId: 'hosted-e2e-create-after-delete'
      }
    });
    expect(createAfterDelete.status()).toBe(409);
    expect(await createAfterDelete.json()).toMatchObject({
      error: { code: 'CONVERSATION_TEMPLATE_NOT_PUBLISHED' }
    });
    const retained = await readJson<Record<string, unknown>>(
      member.context,
      `/api/nodes/${nodeId}/conversations/${memberConversation.id}`
    );
    expect(retained).toMatchObject({
      conversation: {
        id: memberConversation.id,
        activeVersionId: versionTwo,
        status: 'ACTIVE'
      },
      template: { status: 'DELETED', available: false }
    });
    memberWatch = await openWorkbenchWatch(browser, webUrl, member.cookie);
    await startConversationWatch(
      member,
      nodeId,
      memberConversation.id,
      memberWatch.connectionId,
      'hosted-e2e-member-watch-after-template-delete'
    );
    await waitForWatchFrame(
      memberWatch.page,
      (frame) =>
        frame.type === 'watch.event' &&
        record(frame.event)?.type === 'watch.conversation.snapshot' &&
        record(frame.event)?.conversationId === memberConversation.id
    );
    const requestsBeforeRetainedRun = modelRequests.length;
    await sendMessage(
      member,
      nodeId,
      memberConversation.id,
      modelId,
      'hosted-e2e-member-message-after-delete',
      '删除后保留轮'
    );
    await waitForSnapshot(
      member.context,
      nodeId,
      memberConversation.id,
      (snapshot) =>
        snapshot.conversation.activeVersionId === versionTwo &&
        JSON.stringify(snapshot).includes('Retained after delete reply')
    );
    await waitForWatchFrame(
      memberWatch.page,
      (frame) =>
        conversationWatchPayload(frame, memberConversation.id)?.kind === 'runtime' &&
        record(conversationWatchPayload(frame, memberConversation.id)?.runtimeEvent)?.kind ===
          'DELTA'
    );
    await waitForWatchFrame(
      memberWatch.page,
      (frame) =>
        conversationWatchPayload(frame, memberConversation.id)?.kind === 'run' &&
        record(conversationWatchPayload(frame, memberConversation.id)?.run)?.status === 'SUCCEEDED'
    );
    const retainedRunRequest = JSON.stringify(modelRequests.at(requestsBeforeRetainedRun));
    expect(retainedRunRequest).toContain('Use template version two.');
    expect(retainedRunRequest).not.toContain('Use template version three.');

    const beforeSwitch = await readJson<ConversationSnapshot>(
      admin.context,
      `/api/nodes/${nodeId}/conversations/${adminConversation.id}`
    );
    await writeFile(join(workspace, 'AGENTS.template.md'), 'Use the switched office template.\n');
    await writeFile(join(knowledge, 'guide.md'), 'switched template guide\n');
    const switchTarget = await writeJson<{ template: { id: string }; draft: { revision: number } }>(
      admin,
      'POST',
      '/api/admin/conversation-templates',
      { ...draft, connectorIds: [], name: 'Hosted E2E Switch Target' },
      201
    );
    const targetVersion = await publishTemplate(
      admin,
      switchTarget.template.id,
      switchTarget.draft.revision,
      'hosted-e2e-switch-publish',
      1
    );
    await writeJson(
      admin,
      'POST',
      `/api/nodes/${nodeId}/conversations/${adminConversation.id}/template`,
      { expectedTemplateId: templateId, templateId: switchTarget.template.id },
      403
    );
    await resources.createGrant(adminUserId, 'TEMPLATE', switchTarget.template.id, null, {
      targetType: 'ORGANIZATION',
      targetOrganizationId: rootOrganizationId
    });
    await startConversationWatch(
      admin,
      nodeId,
      adminConversation.id,
      adminWatch.connectionId,
      'hosted-e2e-template-switch-watch'
    );
    await waitForWatchFrame(
      adminWatch.page,
      (frame) =>
        frame.type === 'watch.event' &&
        record(frame.event)?.type === 'watch.conversation.snapshot' &&
        record(frame.event)?.watchId === 'hosted-e2e-template-switch-watch'
    );
    const switched = await writeJson<{
      conversation: { id: string; templateId: string; activeVersionId: string };
    }>(admin, 'POST', `/api/nodes/${nodeId}/conversations/${adminConversation.id}/template`, {
      expectedTemplateId: templateId,
      templateId: switchTarget.template.id
    });
    expect(switched.conversation).toMatchObject({
      id: adminConversation.id,
      templateId: switchTarget.template.id,
      activeVersionId: targetVersion
    });
    await waitForWatchFrame(
      adminWatch.page,
      (frame) => conversationWatchPayload(frame, adminConversation.id)?.kind === 'template-changed'
    );
    const afterSwitch = await readJson<ConversationSnapshot>(
      admin.context,
      `/api/nodes/${nodeId}/conversations/${adminConversation.id}`
    );
    expect(afterSwitch.browser).toBeUndefined();
    expect((await openBrowser(adminConversation.id)).error).toBeTruthy();
    expect((await openBrowser(adminConversation.id, switchTarget.template.id)).error).toBeTruthy();
    expect(afterSwitch.turns).toEqual(beforeSwitch.turns);
    expect(afterSwitch.files).toEqual(beforeSwitch.files);
    const requestsBeforeSwitchedRun = modelRequests.length;
    await sendMessage(
      admin,
      nodeId,
      adminConversation.id,
      modelId,
      'hosted-e2e-switched-template-message',
      '验证切换模板'
    );
    const switchedRun = await waitForSnapshot(
      admin.context,
      nodeId,
      adminConversation.id,
      (snapshot) =>
        snapshot.conversation.templateId === switchTarget.template.id &&
        JSON.stringify(snapshot).includes('Switched template reply')
    );
    const switchedCommand = switchedRun.turns
      .flatMap((turn) => turn.items)
      .find(
        (item) =>
          item.kind === 'command_execution' && item.payload.command.includes('HOSTED_SWITCH_GUIDE')
      );
    expect(switchedCommand).toMatchObject({
      status: 'COMPLETED',
      payload: {
        exitCode: 0,
        output: {
          blocks: expect.arrayContaining([
            {
              channel: 'STDOUT',
              text: expect.stringContaining('HOSTED_SWITCH_GUIDE=switched template guide')
            }
          ])
        }
      }
    });
    expect(JSON.stringify(modelRequests.at(requestsBeforeSwitchedRun))).not.toContain(
      'Skill cr-imagegen-imagegen:'
    );
    expect(JSON.stringify(modelRequests.at(requestsBeforeSwitchedRun))).toContain(
      'Use the switched office template.'
    );
    const switchedDiskSessions = await expectUserDirectories(conversationRoot, [
      adminConversation.id,
      memberConversation.id
    ]);
    expect(switchedDiskSessions.get(adminConversation.id)).toEqual(adminDiskSession);

    const deleted = await writeJson<{ deletedConversationId: string }>(
      member,
      'DELETE',
      `/api/nodes/${nodeId}/conversations/${memberConversation.id}`,
      {}
    );
    expect(await readJson(member.context, '/api/conversations')).toMatchObject({ items: [] });
    expect(deleted).toEqual({ deletedConversationId: memberConversation.id });
    const deletedSnapshot = await member.context.get(
      `/api/nodes/${nodeId}/conversations/${memberConversation.id}`
    );
    expect(deletedSnapshot.status()).toBe(403);
    expect(await deletedSnapshot.json()).toMatchObject({
      error: { code: 'CONVERSATION_NOT_AUTHORIZED' }
    });
    const restoreAfterDelete = await member.context.post(
      `/api/nodes/${nodeId}/conversations/${memberConversation.id}/restore`,
      {
        headers: { 'x-csrf-token': member.csrfToken },
        data: {}
      }
    );
    expect(restoreAfterDelete.status()).toBe(404);
  } catch (error) {
    if (node !== undefined && node.output().length > 0)
      testInfo.attachments.push({
        name: 'hosted-node-output',
        contentType: 'text/plain',
        body: Buffer.from(node.output().slice(-20_000))
      });
    testInfo.attachments.push({
      name: 'hosted-model-requests',
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify(modelRequests, undefined, 2))
    });
    throw error;
  } finally {
    await Promise.all([closeWorkbenchWatch(adminWatch), closeWorkbenchWatch(memberWatch)]);
    if (node !== undefined) await stopNodeConnector(node);
    await Promise.all([admin?.context.dispose(), member?.context.dispose()]);
    await database?.close();
    if (modelServer !== undefined)
      await new Promise<void>((resolve, reject) =>
        modelServer!.close((error) => (error === undefined ? resolve() : reject(error)))
      );
    await makeWritable(root);
    await rm(root, { recursive: true, force: true });
    await makeWritable(nodeData);
    await rm(nodeData, { recursive: true, force: true });
  }
});

function startNodeConnector(
  configPath: string,
  conversationImageSeed?: ConversationImageSeed
): NodeProcess {
  const source = `
    import { NodeConnector } from './mar-node/src/connector.ts';
    import { unavailableCapabilities } from './mar-node/src/capabilities.ts';
    const conversationImageSeed = process.argv[2] === undefined
      ? undefined
      : JSON.parse(process.argv[2]);
    const connector = new NodeConnector({
      configPath: process.argv[1],
      capabilities: {
        ...unavailableCapabilities(),
        platform: 'linux',
        architecture: 'x64',
        marAgent: { available: true },
      },
      conversationHostingProbe: async () => ({ available: true, version: '0.11.1' }),
      reconnect: false
    });
    process.on('message',message=>{if(message==='sync-connectors')void connector.connectorSync.syncNow();});
    await connector.start();
    if (conversationImageSeed !== undefined) {
      const [image] = connector.runAttachmentService.registerNativeImages(
        conversationImageSeed.runId,
        [conversationImageSeed.root],
        [{
          name: conversationImageSeed.name,
          mime: conversationImageSeed.mime,
          localPath: conversationImageSeed.path
        }]
      );
      if (typeof image?.imageRef !== 'string') throw new Error('HOSTED_IMAGE_REF_MISSING');
      console.log('HOSTED_IMAGE_REF=' + image.imageRef);
    }
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      await connector.stop();
      process.exit(0);
    };
    process.on('SIGINT', () => void stop());
    process.on('SIGTERM', () => void stop());
  `;
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      source,
      configPath,
      ...(conversationImageSeed === undefined ? [] : [JSON.stringify(conversationImageSeed)])
    ],
    {
      cwd: process.cwd(),
      env: isolatedRunnerEnvironment(join(dirname(configPath), 'runner-home'), {
        ...process.env,
        PLAYWRIGHT_BROWSERS_PATH:
          process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(process.env.HOME!, '.cache', 'ms-playwright')
      }),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    }
  );
  let output = '';
  child.stdout?.on('data', (chunk) => (output += String(chunk)));
  child.stderr?.on('data', (chunk) => (output += String(chunk)));
  return { child, output: () => output };
}

async function stopNodeConnector(node: NodeProcess): Promise<void> {
  if (node.child.exitCode !== null) return;
  node.child.kill('SIGTERM');
  const exited = once(node.child, 'exit');
  const timeout = new Promise<never>((_, reject) => {
    const timer = setTimeout(() => {
      node.child.kill('SIGKILL');
      reject(new Error(`HOSTED_NODE_STOP_TIMEOUT\n${node.output().slice(-4_000)}`));
    }, 10_000);
    timer.unref();
  });
  await Promise.race([exited, timeout]);
}

function clearConversationIndex(databasePath: string): void {
  const database = new DatabaseSync(databasePath, {
    enableForeignKeyConstraints: true,
    timeout: 5_000
  });
  try {
    expect(
      database.prepare("SELECT name FROM sqlite_master WHERE name='conversation_files'").get()
    ).toBeUndefined();
    // Remove conversation metadata only. Files must remain recoverable from the directories.
    database.exec(`
      BEGIN IMMEDIATE;
      DELETE FROM hosted_conversation_messages;
      DELETE FROM hosted_conversations;
      COMMIT;
    `);
  } finally {
    database.close();
  }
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
  const context = await playwrightRequest.newContext({
    baseURL,
    extraHTTPHeaders: { cookie: changedCookie }
  });
  return { context, csrfToken: changedBody.csrfToken, cookie: changedCookie };
}

async function openWorkbenchWatch(
  browser: Browser,
  baseURL: string,
  cookie: string
): Promise<WorkbenchWatchClient> {
  const separator = cookie.indexOf('=');
  if (separator <= 0) throw new Error('SESSION_COOKIE_INVALID');
  const context = await browser.newContext({ baseURL });
  await context.addCookies([
    {
      name: cookie.slice(0, separator),
      value: cookie.slice(separator + 1),
      url: baseURL
    }
  ]);
  const page = await context.newPage();
  await page.route('**/*', (route) =>
    route.request().resourceType() === 'script' ? route.abort() : route.continue()
  );
  await page.goto('/console');
  await page.evaluate(() => {
    const state = globalThis as typeof globalThis & {
      __marConversationWatchFrames?: unknown[];
      __marConversationWatchSocket?: WebSocket;
    };
    state.__marConversationWatchFrames = [];
    const endpoint = new URL('/api/workbench/live', window.location.origin);
    endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(endpoint);
    state.__marConversationWatchSocket = socket;
    socket.addEventListener('open', () => socket.send(JSON.stringify({ type: 'resume' })));
    socket.addEventListener('message', (event) => {
      try {
        state.__marConversationWatchFrames!.push(JSON.parse(String(event.data)) as unknown);
      } catch {
        // The diagnostic client only records valid JSON Workbench frames.
      }
    });
    socket.addEventListener('close', (event) =>
      state.__marConversationWatchFrames!.push({
        type: 'socket.closed',
        code: event.code,
        reason: event.reason
      })
    );
    socket.addEventListener('error', () =>
      state.__marConversationWatchFrames!.push({ type: 'socket.error' })
    );
  });
  let ready: Record<string, unknown>;
  try {
    ready = await waitForWatchFrame(
      page,
      (frame) =>
        frame.type === 'workbench.ready' &&
        typeof frame.workbenchConnectionId === 'string' &&
        frame.resumed === false
    );
  } catch (error) {
    throw new Error(`HOSTED_WORKBENCH_READY_TIMEOUT\n${JSON.stringify(await watchFrames(page))}`, {
      cause: error
    });
  }
  return {
    context,
    page,
    connectionId: ready.workbenchConnectionId as string
  };
}

async function closeWorkbenchWatch(client: WorkbenchWatchClient | undefined): Promise<void> {
  if (client === undefined) return;
  await client.page
    .evaluate(() => {
      const state = globalThis as typeof globalThis & {
        __marConversationWatchSocket?: WebSocket;
      };
      state.__marConversationWatchSocket?.close(1000, 'TEST_COMPLETE');
    })
    .catch(() => undefined);
  await client.context.close();
}

async function startConversationWatch(
  actor: AuthenticatedContext,
  nodeId: string,
  conversationId: string,
  workbenchConnectionId: string,
  watchId: string
): Promise<void> {
  await writeJson(actor, 'POST', `/api/nodes/${nodeId}/conversations/${conversationId}/watch`, {
    mode: 'initial',
    workbenchConnectionId,
    watchId
  });
}

async function waitForWatchFrame(
  page: Page,
  predicate: (frame: Record<string, unknown>) => boolean
): Promise<Record<string, unknown>> {
  let selected: Record<string, unknown> | undefined;
  await expect
    .poll(
      async () => {
        const frames = await watchFrames(page);
        selected = frames.find((frame): frame is Record<string, unknown> => {
          const parsed = record(frame);
          return parsed !== undefined && predicate(parsed);
        });
        return selected !== undefined;
      },
      { timeout: 30_000 }
    )
    .toBe(true);
  if (selected === undefined) throw new Error('HOSTED_WORKBENCH_WATCH_FRAME_MISSING');
  return selected;
}

async function watchFrames(page: Page): Promise<unknown[]> {
  return page.evaluate(() => {
    const state = globalThis as typeof globalThis & {
      __marConversationWatchFrames?: unknown[];
    };
    return state.__marConversationWatchFrames ?? [];
  });
}

function conversationWatchPayload(
  frame: Record<string, unknown>,
  conversationId: string
): Record<string, unknown> | undefined {
  if (frame.type !== 'watch.event') return undefined;
  const event = record(frame.event);
  if (event?.type !== 'watch.conversation.event' || event.conversationId !== conversationId)
    return undefined;
  const workbenchEvent = record(event.event);
  if (workbenchEvent?.category !== 'conversation') return undefined;
  return record(workbenchEvent.payload);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

async function waitForConversationNode(
  context: APIRequestContext,
  expectedNodeId?: string
): Promise<string> {
  let selected: string | undefined;
  // Registration can appear before the first capability report from initialized hosting storage.
  await expect
    .poll(
      async () => {
        const response = await context.get('/api/nodes');
        if (!response.ok()) return undefined;
        const body = (await response.json()) as {
          nodes?: Array<{
            id?: string;
            connected?: boolean;
            capabilities?: { conversationHosting?: { state?: string } };
          }>;
        };
        const node = body.nodes?.find(
          (candidate) =>
            candidate.connected === true &&
            (expectedNodeId === undefined || candidate.id === expectedNodeId)
        );
        if (typeof node?.id !== 'string') return undefined;
        const hosting = node.capabilities?.conversationHosting;
        if (hosting?.state === 'AVAILABLE') selected = node.id;
        return hosting;
      },
      { timeout: 30_000 }
    )
    .toMatchObject({ state: 'AVAILABLE' });
  if (selected === undefined) throw new Error('HOSTED_NODE_NOT_CONNECTED');
  return selected;
}

async function publishTemplate(
  admin: AuthenticatedContext,
  templateId: string,
  draftRevision: number,
  requestId: string,
  expectedVersion: number
): Promise<string> {
  await writeJson(
    admin,
    'POST',
    `/api/admin/conversation-templates/${templateId}/publish`,
    { templateId, draftRevision, requestId },
    202
  );
  let versionId: string | null = null;
  await expect
    .poll(
      async () => {
        const response = await admin.context.get(
          `/api/admin/conversation-templates/${templateId}/publish-jobs/${requestId}`
        );
        if (!response.ok()) return false;
        const body = (await response.json()) as {
          job?: { status?: string; versionId?: string | null };
        };
        if (body.job?.status !== 'SUCCEEDED' || typeof body.job.versionId !== 'string')
          return false;
        versionId = body.job.versionId;
        return true;
      },
      { timeout: 30_000 }
    )
    .toBe(true);
  if (versionId === null) throw new Error('TEMPLATE_VERSION_NOT_PUBLISHED');
  const detail = await readJson<{
    template: { publishedVersion: number | null };
    versions: Array<{ version: number }>;
  }>(admin.context, `/api/admin/conversation-templates/${templateId}`);
  expect(detail.template.publishedVersion).toBe(expectedVersion);
  expect(detail.versions.map((item) => item.version)).toEqual(
    Array.from({ length: expectedVersion }, (_, index) => expectedVersion - index)
  );
  expect(detail).not.toHaveProperty('publishJobs');
  return versionId;
}

async function createConversation(
  actor: AuthenticatedContext,
  nodeId: string,
  templateId: string,
  clientRequestId: string,
  projectId?: string
): Promise<{ id: string; activeVersionId: string; title: string; titleSource: string }> {
  const body = await writeJson<{
    conversation: {
      id: string;
      activeVersionId: string;
      title: string;
      titleSource: string;
    };
  }>(
    actor,
    'POST',
    `/api/nodes/${nodeId}/conversations`,
    {
      templateId,
      clientRequestId,
      projectId
    },
    201
  );
  return body.conversation;
}

async function sendMessage(
  actor: AuthenticatedContext,
  nodeId: string,
  conversationId: string,
  modelId: string,
  clientMessageId: string,
  prompt: string,
  reasoningEffort?: string
): Promise<void> {
  await writeJson(actor, 'POST', `/api/nodes/${nodeId}/conversations/${conversationId}/messages`, {
    clientMessageId,
    prompt,
    attachmentIds: [],
    reasoningEffort,
    modelId
  });
}

async function expectOwnConversation(
  context: APIRequestContext,
  nodeId: string,
  ownConversationId: string,
  otherConversationId: string
): Promise<void> {
  const body = await readJson<{ items: Array<{ id: string }> }>(
    context,
    '/api/conversations?limit=20'
  );
  expect(body.items.map((conversation) => conversation.id)).toContain(ownConversationId);
  expect(body.items.map((conversation) => conversation.id)).not.toContain(otherConversationId);
  const denied = await context.get(`/api/nodes/${nodeId}/conversations/${otherConversationId}`);
  expect(denied.ok()).toBe(false);
}

async function expectUserDirectories(
  conversationRoot: string,
  conversationIds: readonly string[]
): Promise<ReadonlyMap<string, ConversationDiskSession>> {
  const userDirectories = (
    await readdir(join(conversationRoot, 'users'), { withFileTypes: true })
  ).filter((entry) => entry.isDirectory());
  expect(userDirectories).toHaveLength(2);
  const sessionsByConversation = new Map<string, ConversationDiskSession>();
  const sessionDirectories: string[] = [];
  for (const user of userDirectories) {
    const sessions = (
      await readdir(join(conversationRoot, 'users', user.name, 'sessions'), { withFileTypes: true })
    ).filter((entry) => entry.isDirectory());
    expect(sessions).toHaveLength(1);
    const session = sessions[0];
    if (session === undefined) throw new Error('HOSTED_SESSION_DIRECTORY_MISSING');
    sessionDirectories.push(session.name);
    const conversationDirectory = join(
      conversationRoot,
      'users',
      user.name,
      'sessions',
      session.name
    );
    const manifest = JSON.parse(
      await readFile(join(conversationDirectory, 'manifest', 'conversation.json'), 'utf8')
    ) as { readonly id?: unknown; readonly sessionId?: unknown };
    if (typeof manifest.id !== 'string' || typeof manifest.sessionId !== 'string')
      throw new Error('CONVERSATION_MANIFEST_INVALID');
    sessionsByConversation.set(manifest.id, {
      homeDirectory: await realpath(join(conversationDirectory, 'home')),
      sessionId: manifest.sessionId
    });
  }
  expect(
    new Set([...sessionsByConversation.values()].map((entry) => entry.homeDirectory)).size
  ).toBe(2);
  for (const conversationId of conversationIds)
    expect(sessionsByConversation.has(conversationId)).toBe(true);
  expect(
    conversationIds.every((conversationId) =>
      sessionDirectories.every((directory) => !directory.includes(conversationId))
    )
  ).toBe(true);
  return sessionsByConversation;
}

async function waitForSnapshot(
  context: APIRequestContext,
  nodeId: string,
  conversationId: string,
  predicate: (snapshot: ConversationSnapshot) => boolean
): Promise<ConversationSnapshot> {
  let snapshot: ConversationSnapshot | undefined;
  let lastResponse: { readonly status: number; readonly body: string } | undefined;
  try {
    await expect
      .poll(
        async () => {
          const response = await context.get(
            `/api/nodes/${nodeId}/conversations/${conversationId}`
          );
          const body = await response.text();
          if (!response.ok()) {
            lastResponse = { status: response.status(), body };
            return false;
          }
          snapshot = JSON.parse(body) as ConversationSnapshot;
          // Reply text can arrive before the command's terminal projection. Do not
          // retain an intermediate snapshot and assert its output after a later Watch frame.
          return (
            predicate(snapshot) &&
            !snapshot.turns.some((turn) =>
              turn.items.some(
                (item) => item.kind === 'command_execution' && item.status === 'IN_PROGRESS'
              )
            )
          );
        },
        { timeout: 60_000 }
      )
      .toBe(true);
  } catch (error) {
    throw new Error(
      `HOSTED_SNAPSHOT_TIMEOUT\n${JSON.stringify({ snapshot, lastResponse }, undefined, 2)}`,
      { cause: error }
    );
  }
  if (snapshot === undefined) throw new Error('HOSTED_SNAPSHOT_MISSING');
  return snapshot;
}

async function waitForConversationFile(
  context: APIRequestContext,
  nodeId: string,
  conversationId: string,
  relativePath: string
): Promise<ConversationFileProjection> {
  let selected: ConversationFileProjection | undefined;
  await expect
    .poll(
      async () => {
        const response = await context.get(
          `/api/nodes/${nodeId}/conversations/${conversationId}/files`
        );
        if (!response.ok()) return false;
        const body = (await response.json()) as ConversationFiles;
        selected = body.files.find(
          (file) => file.category === 'FILE' && file.relativePath === relativePath
        );
        return selected !== undefined;
      },
      { timeout: 30_000 }
    )
    .toBe(true);
  if (selected === undefined) throw new Error('CONVERSATION_OUTPUT_FILE_MISSING');
  return selected;
}

async function expectTemplateMemberUploads(
  baseURL: string,
  member: AuthenticatedContext,
  nodeId: string,
  conversationId: string,
  otherConversationId: string,
  revokeTemplate: () => Promise<void>
): Promise<void> {
  const endpoint = new URL(`/api/relay/${nodeId}`, baseURL);
  endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
  const headers = { cookie: member.cookie, origin: new URL(baseURL).origin };
  const withoutContext = new RelayWebSocket(endpoint, { headers });
  const [deniedCode] = await once(withoutContext, 'close');
  expect(deniedCode).toBe(1008);

  endpoint.searchParams.set('conversationId', otherConversationId);
  const foreignContext = new RelayWebSocket(endpoint, { headers });
  expect((await once(foreignContext, 'close'))[0]).toBe(1008);

  endpoint.searchParams.set('conversationId', conversationId);
  const socket = new RelayWebSocket(endpoint, { headers });
  socket.binaryType = 'arraybuffer';
  const signal = AbortSignal.timeout(20_000);
  const relay = await openNodeRelayPath({
    carrier: {
      send: (bytes) =>
        new Promise((resolve, reject) =>
          socket.send(bytes, (error?: Error) => (error ? reject(error) : resolve()))
        ),
      close: () => socket.close(),
      onMessage: (receive) => socket.on('message', receive),
      onClose: (receive) => socket.once('close', receive)
    },
    maxStreams: 4,
    signal
  });
  try {
    const base = `/api/nodes/${nodeId}/conversations/${conversationId}`;
    const bytes = Uint8Array.from({ length: 400_017 }, (_, index) => (index * 97) % 251);
    const file = new File([bytes], 'relay-body.bin', { type: 'application/octet-stream' });
    const post = (path: string, data: object) =>
      member.context.post(path, {
        headers: { 'x-csrf-token': member.csrfToken },
        data
      });
    const create = await post(`${base}/uploads`, {
      name: file.name,
      mimeType: file.type,
      size: file.size,
      clientRequestId: 'hosted-relay-body'
    });
    expect(create.ok()).toBe(true);
    const {
      upload: { uploadId }
    } = (await create.json()) as { upload: { uploadId: string } };
    const target = `${base}/uploads/${uploadId}`;
    const response = await post(`${target}/stream-ticket`, {});
    expect(response.ok()).toBe(true);
    const { ticket } = (await response.json()) as { ticket: string };
    await expect(relay.openStream({ kind: 'terminal', grant: ticket }, signal)).rejects.toThrow(
      'RESOURCE_DENIED'
    );
    await expect(relay.openStream({ kind: 'file-upload', grant: ticket }, signal)).rejects.toThrow(
      'RESOURCE_DENIED'
    );
    const uploadStream = await relay.openStream(
      { kind: 'conversation-file-upload', grant: ticket },
      signal
    );
    if (uploadStream === undefined) throw new Error('Expected Hosted upload stream');
    await sendFileUploadBody(uploadStream, file, signal);
    await expect(
      relay.openStream({ kind: 'conversation-file-upload', grant: ticket }, signal)
    ).rejects.toThrow('RESOURCE_DENIED');
    const complete = await post(`${target}/complete`, {});
    expect(complete.ok()).toBe(true);
    const { upload } = (await complete.json()) as {
      upload: { receivedBytes: number; file: ConversationFileProjection };
    };
    expect(upload.receivedBytes).toBe(file.size);
    const matches = await member.context.get(`${base}/files?view=search&query=relay-body`);
    expect(await matches.json()).toMatchObject({
      files: [],
      matches: { entries: [{ path: upload.file.relativePath, kind: 'FILE' }] }
    });
    expect(
      (await member.context.get(`${base}/files?view=search&query=relay-body&path=sub`)).status()
    ).toBe(400);
    const legacy = await member.context.get(
      `${base}/files/${upload.file.id}?offset=0&limit=${file.size}`
    );
    expect(legacy.status()).toBe(404);
    expect((await member.context.get(`${base}/files/${upload.file.id}/content`)).status()).toBe(
      415
    );
    const projection = await readJson<ConversationFileProjection>(
      member.context,
      `${base}/files/${upload.file.id}/metadata`
    );
    expect(projection).toMatchObject({ id: upload.file.id, size: file.size });
    const readTicket = await post(`${base}/files/${upload.file.id}/stream-ticket`, {
      range: { offset: 3, length: file.size - 5 }
    });
    const { ticket: downloadGrant } = await expectJson<{ ticket: string }>(readTicket, 200);
    await expect(
      relay.openStream({ kind: 'conversation-file-upload', grant: downloadGrant }, signal)
    ).rejects.toThrow('RESOURCE_DENIED');
    const download = await relay.openStream(
      { kind: 'conversation-file-download', grant: downloadGrant },
      signal
    );
    if (download === undefined) throw new Error('Expected Hosted download stream');
    const downloaded: Uint8Array[] = [];
    for await (const chunk of download) downloaded.push(chunk);
    await download.endWrite();
    expect(Buffer.concat(downloaded)).toEqual(Buffer.from(bytes.subarray(3, -2)));

    // The same member can read the logical path without a file-list grant or a file ID.
    const path = '/workspace/files/' + upload.file.relativePath;
    const linked = await readJson<ConversationFileProjection>(
      member.context,
      `${base}/files/metadata?path=${encodeURIComponent(path)}`
    );
    expect(linked.logicalPath).toBe(path);
    expect(linked.deleteRevision).toBeUndefined();
    const linkTicket = await post(`${base}/files/stream-ticket`, {
      path,
      range: { offset: 7, length: 121 }
    });
    const { ticket: linkedGrant } = await expectJson<{ ticket: string }>(linkTicket, 200);
    const linkedStream = await relay.openStream(
      { kind: 'conversation-file-download', grant: linkedGrant },
      signal
    );
    if (!linkedStream) throw new Error('Expected linked file stream');
    const linkedBytes: Uint8Array[] = [];
    for await (const chunk of linkedStream) linkedBytes.push(chunk);
    await linkedStream.endWrite();
    expect(Buffer.concat(linkedBytes)).toEqual(Buffer.from(bytes.subarray(7, 128)));

    // Use the same name and request id as the durable upload. Only the purpose differs.
    for (const attachment of [file, new File([bytes], 'clip.mp4', { type: 'video/mp4' })]) {
      const temporary = await expectJson<{ upload: { uploadId: string } }>(
        await post(`${base}/uploads`, {
          purpose: 'MESSAGE_ATTACHMENT',
          name: attachment.name,
          mimeType: attachment.type,
          size: attachment.size,
          clientRequestId: attachment === file ? 'hosted-relay-body' : 'hosted-video'
        }),
        200
      );
      const attachmentTarget = `${base}/uploads/${temporary.upload.uploadId}`;
      const temporaryGrant = await expectJson<{ ticket: string }>(
        await post(`${attachmentTarget}/stream-ticket`, {}),
        200
      );
      const attachmentStream = await relay.openStream(
        { kind: 'conversation-file-upload', grant: temporaryGrant.ticket },
        signal
      );
      if (!attachmentStream) throw new Error('Expected attachment stream');
      await sendFileUploadBody(attachmentStream, attachment, signal);
      const receipt = await expectJson<{ upload: { file: ConversationFileProjection } }>(
        await post(`${attachmentTarget}/complete`, {}),
        200
      );
      expect(receipt.upload.file.category).toBe('ATTACHMENT');
      const metadata = '/files/' + receipt.upload.file.id + '/metadata';
      expect(await readJson(member.context, base + metadata)).toMatchObject({
        id: receipt.upload.file.id,
        category: 'ATTACHMENT'
      });
      expect(
        (
          await member.context.get(
            '/api/nodes/' + nodeId + '/conversations/' + otherConversationId + metadata
          )
        ).ok()
      ).toBe(false);
      if (attachment === file) {
        const { id } = receipt.upload.file;
        const grant = await expectJson<{ ticket: string }>(
          await post(`${base}/files/${id}/stream-ticket`, {
            range: { offset: 0, length: 32 }
          }),
          200
        );
        const stream = await relay.openStream(
          { kind: 'conversation-file-download', grant: grant.ticket },
          signal
        );
        if (!stream) throw new Error('Expected attachment download');
        const chunks: Uint8Array[] = [];
        for await (const chunk of stream) chunks.push(chunk);
        await stream.endWrite();
        expect(Buffer.concat(chunks)).toEqual(Buffer.from(bytes.subarray(0, 32)));
      } else {
        const content = await member.context.get(
          base + '/files/' + receipt.upload.file.id + '/content',
          { headers: { Range: 'bytes=0-31' } }
        );
        expect(content.status()).toBe(206);
        expect(await content.body()).toEqual(Buffer.from(bytes.subarray(0, 32)));
      }
      const listed = await readJson<ConversationFiles>(member.context, `${base}/files`);
      expect(listed.files.map((item) => item.id)).toContain(upload.file.id);
      expect(listed.files.map((item) => item.id)).not.toContain(receipt.upload.file.id);
    }
    const pendingUpload = await post(`${base}/uploads`, {
      name: 'revoked.bin',
      mimeType: file.type,
      size: file.size,
      clientRequestId: 'hosted-relay-revoked'
    });
    expect(pendingUpload.ok(), await pendingUpload.text()).toBe(true);
    const pending = (await pendingUpload.json()) as { upload: { uploadId: string } };
    const pendingTarget = `${base}/uploads/${pending.upload.uploadId}`;
    const pendingTicket = await post(`${pendingTarget}/stream-ticket`, {});
    expect(pendingTicket.ok()).toBe(true);
    const grant = ((await pendingTicket.json()) as { ticket: string }).ticket;
    const stream = await relay.openStream({ kind: 'conversation-file-upload', grant }, signal);
    if (stream === undefined) throw new Error('Expected Hosted upload stream');
    const acks = stream[Symbol.asyncIterator]();
    expect((await acks.next()).done).toBe(false);
    await revokeTemplate();
    await expect(acks.next()).rejects.toThrow('RESOURCE_DENIED');
    expect(relay.closed).toBe(false);
    expect((await post(`${pendingTarget}/complete`, {})).ok()).toBe(false);
  } finally {
    relay.close();
  }
}

async function readJson<T>(context: APIRequestContext, url: string): Promise<T> {
  return expectJson<T>(await context.get(url), 200);
}

async function writeJson<T = unknown>(
  actor: AuthenticatedContext,
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  data: unknown,
  expectedStatus = 200
): Promise<T> {
  const response = await actor.context.fetch(url, {
    method,
    headers: { 'x-csrf-token': actor.csrfToken },
    data
  });
  return expectJson<T>(response, expectedStatus);
}

async function writeNoContent(
  actor: AuthenticatedContext,
  method: 'POST' | 'DELETE',
  url: string,
  data: unknown
): Promise<void> {
  const response = await actor.context.fetch(url, {
    method,
    headers: { 'x-csrf-token': actor.csrfToken },
    data
  });
  expect(response.status(), await response.text()).toBe(204);
}

async function expectJson<T>(response: APIResponse, status: number): Promise<T> {
  const text = await response.text();
  expect(response.status(), text).toBe(status);
  return JSON.parse(text) as T;
}

function responseCookie(response: APIResponse): string {
  const value = response.headers()['set-cookie']?.split(';', 1)[0];
  if (value === undefined || value.length === 0) throw new Error('SESSION_COOKIE_REQUIRED');
  return value;
}
