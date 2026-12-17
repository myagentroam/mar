import { deliverInitialAdminPassword } from '../../ee/server/src/composition/initial-admin-password.js';
import { readInitialAdminPassword } from '../support/initial-admin-password.js';
import {
  PLAYWRIGHT_LICENSE_PRODUCT_UUID,
  createPlaywrightTestLicenseDocument,
  getPlaywrightTestLicensePublicKey
} from './support/playwright-test-license.js';
import { startVoiceUpstream } from '../../packages/connectors/test/support/voice-upstream.js';
import { ResourceGrantService } from '../../ee/server/src/rbac/resource-grant-service.js';
import { ConnectorUploadService } from '../../packages/server-core/src/connector-upload-service.js';
import { UserApiKeyService } from '../../packages/server-core/src/user-api-key-service.js';
import { connectorAccess } from '../../ee/server/src/rbac/connector-access.js';
import { CodexCredentialService } from '../../ee/server/src/service/codex-credential-service.js';
import { CORE_MYSQL_MIGRATIONS } from '../../packages/server-core/src/mysql-schema.js';
import { runServerMysqlMigrations } from '../../packages/server-core/src/mysql-migrations.js';
import { ENTERPRISE_MYSQL_MIGRATIONS } from '../../ee/server/src/mysql/enterprise-migrations.js';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import mysql from 'mysql2/promise';
import { NodeConnector } from '../../mar-node/src/connector.js';
import { unavailableCapabilities } from '../../mar-node/src/capabilities.js';
import { createServerApp } from '../../ee/server/src/app.js';
import { prepareMysqlDatabase } from '../../ee/server/src/mysql/connection.js';
import { MysqlServerDatabase } from '../../ee/server/src/mysql/server-database.js';
import { AuthorizationService } from '../../ee/server/src/rbac/authorization-service.js';
import { ResourceAccessService } from '../../ee/server/src/rbac/resource-access-service.js';
import {
  createPlaywrightTestDatabase,
  dropPlaywrightTestDatabase,
  resolvePlaywrightTestDatabase
} from './support/playwright-test-database.js';
import { ConnectorConfigurationService } from '../../packages/server-core/src/connector-configuration-service.js';
import { connectorCatalog } from '../../packages/server-core/src/connector-catalog.js';
import { ModelSettingsStore } from '../../packages/server-core/src/model-settings.js';

const executeFile = promisify(execFile);
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('runtime image selection rejects a new organization grant for an old configuration', async () => {
  test.setTimeout(150_000);
  const target = resolvePlaywrightTestDatabase(
    `${requiredEnvironment('MAR_TEST_RUN_ID')}-image-owner`
  );
  await createPlaywrightTestDatabase(target);
  const pool = mysql.createPool(target.databaseUrl);
  try {
    await prepareMysqlDatabase(pool);
    const database = new MysqlServerDatabase(pool);
    await database.initialize();
    await pool.execute(`INSERT INTO organizations(id,name,parent_organization_id,created_at,updated_at)
      VALUES (2,'Original',1,1,1),(3,'Replacement',1,1,1)`);
    await pool.execute(`INSERT INTO users(id,username,role,organization_id,created_at,updated_at)
      VALUES (2,'image-user','MEMBER',3,1,1)`);
    const insertModel = (owner: number, apiKey: string) =>
      pool.execute(
        `INSERT INTO mar_agent_image_models
           (id,name,owner_type,owner_organization_id,package_id,config_version,config,created_by,created_at,updated_at)
         VALUES ('shared-image','Shared image','ORGANIZATION',?,'imagegen',1,?,1,1,1)`,
        [
          owner,
          JSON.stringify({
            provider: 'OPENAI',
            authType: 'API_KEY',
            modelId: 'fixture-image',
            apiKey
          })
        ]
      );
    await insertModel(2, 'old-fixture-key');
    const authorization = new AuthorizationService(database);
    const isPersonalAdmin = authorization.isPersonalAdmin.bind(authorization);
    let replaced = false;
    // Replace the row just before grant lookup, after any separate ownership read would have run.
    authorization.isPersonalAdmin = async (userId) => {
      if (!replaced) {
        replaced = true;
        await pool.execute("DELETE FROM mar_agent_image_models WHERE id='shared-image'");
        await insertModel(3, 'new-fixture-key');
        await pool.execute(`INSERT INTO resource_grants
          (id,resource_type,connector_id,target_type,target_user_id,grant_scope_organization_id,
           created_by_user_id,created_by_role,created_at,resource_key,target_key)
          VALUES ('image-grant','CONNECTOR','shared-image','USER',2,1,1,'ADMIN',1,'CONNECTOR:shared-image','USER:2')`);
      }
      return isPersonalAdmin(userId);
    };
    const access = new ResourceAccessService(database, authorization);
    const catalog = new ConnectorConfigurationService(database, {
      catalog: connectorCatalog.manifests,
      access: connectorAccess(
        database,
        access,
        new CodexCredentialService(database, { authorization })
      )
    });
    const select = () =>
      catalog.forLegacyExecution({ userId: 2, scene: 'RUN', nodeId: 'node' }, true);
    await expect(select()).resolves.toBeNull();
    await expect(select()).resolves.toMatchObject({
      id: 'shared-image',
      config: { apiKey: 'new-fixture-key' }
    });
  } finally {
    await pool.end();
    await dropPlaywrightTestDatabase(target);
  }
});

test('connector ownership resolves a granted descendant before its ancestor and follows tree moves', async () => {
  const target = resolvePlaywrightTestDatabase(
    `${requiredEnvironment('MAR_TEST_RUN_ID')}-connector-owner`
  );
  await createPlaywrightTestDatabase(target);
  const pool = mysql.createPool(target.databaseUrl);
  try {
    await prepareMysqlDatabase(pool);
    const database = new MysqlServerDatabase(pool);
    await database.initialize();
    await pool.execute(
      `INSERT INTO organizations(id,name,parent_organization_id,created_at,updated_at) VALUES (4,'Upper',1,1,1),(5,'Middle',4,1,1),(13,'Lower',5,1,1)`
    );
    await pool.execute(
      `INSERT INTO users(id,username,role,organization_id,created_at,updated_at) VALUES (2,'connector-user','MEMBER',13,1,1)`
    );
    for (const owner of [4, 13]) {
      const id = 'image-' + owner;
      await pool.execute(
        `INSERT INTO mar_agent_image_models (id,name,owner_type,owner_organization_id,package_id,config_version,config,created_by,created_at,updated_at) VALUES (?,?,'ORGANIZATION',?,'imagegen',1,?,1,1,1)`,
        [
          id,
          id,
          owner,
          JSON.stringify({
            provider: 'OPENAI',
            authType: 'API_KEY',
            modelId: 'fixture',
            apiKey: 'fixture'
          })
        ]
      );
      await pool.execute(
        `INSERT INTO resource_grants (id,resource_type,connector_id,target_type,target_user_id,grant_scope_organization_id,created_by_user_id,created_by_role,created_at,resource_key,target_key) VALUES (?,'CONNECTOR',?,'USER',2,1,1,'ADMIN',1,?,'USER:2')`,
        ['grant-' + owner, id, 'CONNECTOR:' + id]
      );
    }
    const auth = new AuthorizationService(database);
    const service = new ConnectorConfigurationService(database, {
      catalog: connectorCatalog.manifests,
      access: connectorAccess(
        database,
        new ResourceAccessService(database, auth),
        new CodexCredentialService(database, { authorization: auth })
      )
    });
    const selected = async () =>
      (await service.selectForExecution({ userId: 2, nodeId: 'node', scene: 'RUN' })).map(
        (item) => item.instanceId
      );
    expect(await selected()).toEqual(['image-13']);
    await pool.execute('UPDATE organizations SET parent_organization_id=1 WHERE id=5');
    // Independent branches use numeric owner ID, not depth or lexicographic instance ID.
    expect(await selected()).toEqual(['image-4']);
    await pool.execute(`DELETE FROM resource_grants WHERE id='grant-4'`);
    expect(await selected()).toEqual(['image-13']);
  } finally {
    await pool.end();
    await dropPlaywrightTestDatabase(target);
  }
});

for (const provider of ['CODEX_OAUTH', 'API_KEY'] as const) {
  test(`Independent image settings generate images for a static TEXT model through real Server, Node, and MAR Agent ${provider}`, async ({
    browserName
  }) => {
    // Fresh Server startup runs every MySQL migration, including on remote test databases.
    test.setTimeout(150_000);
    const toolPrefix = 'openai';
    const imageModelId = 'gpt-image-2';
    test.skip(browserName !== 'chromium', 'The cross-module runtime flow is exercised once.');
    const directory = await mkdtemp(join(tmpdir(), 'my-agent-roam-image-generation-e2e-'));
    const workspacePath = join(directory, 'workspace');
    const agentHome = join(directory, 'home');
    const inherited = new Map<string, string | undefined>();
    const modelServer = new ImageToolAnthropicServer(toolPrefix);
    const testDatabase = resolvePlaywrightTestDatabase(
      `${requiredEnvironment('MAR_TEST_RUN_ID')}-image-generation-${provider}`
    );
    await createPlaywrightTestDatabase(testDatabase);
    let serverApp: Awaited<ReturnType<typeof createServerApp>>['app'] | undefined;
    const originalFetch = globalThis.fetch;
    let voice: Awaited<ReturnType<typeof startVoiceUpstream>> | undefined;
    const imageRequests: CapturedImageRequest[] = [];
    let connector: NodeConnector | undefined;

    try {
      if (provider === 'API_KEY')
        await seedPreviousImageInstallation(
          testDatabase.databaseUrl,
          join(directory, 'server-data')
        );
      const { app } = await createServerApp({
        databaseUrl: testDatabase.databaseUrl,
        dataDirectory: join(directory, 'server-data'),
        secureCookies: false
      });
      serverApp = app;
      await Promise.all([
        prepareGitWorkspace(workspacePath),
        mkdir(agentHome, { recursive: true })
      ]);
      const modelBaseUrl = await modelServer.listen();
      const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
      await prepareAdminAuthentication(testDatabase.databaseUrl);
      const admin = await adminHeaders(
        app,
        readInitialAdminPassword(join(directory, 'server-data'))
      );
      const credentialId = `image-credential-${randomUUID()}`;
      await saveCredentialDocument(testDatabase.databaseUrl, credentialId);
      const config = {
        provider: 'OPENAI',
        modelId: imageModelId,
        ...(provider === 'CODEX_OAUTH'
          ? { authType: provider, credentialId }
          : { authType: provider, apiKey: 'openai-test-key' })
      };
      const create = () =>
        app.inject({
          method: 'POST',
          url: '/api/connectors/instances',
          headers: admin.headers,
          payload: {
            packageId: 'imagegen',
            configVersion: 1,
            config,
            enabled: true,
            defaultEnabled: true
          }
        });
      if (provider !== 'API_KEY') {
        const imageConfiguration = await create();
        expect(imageConfiguration.statusCode, imageConfiguration.body).toBe(201);
      }
      expect((await create()).statusCode).toBe(409);
      const readBack = await app.inject({
        method: 'GET',
        url: '/api/connectors/instances',
        headers: admin.headers
      });
      const instance = readBack.json().instances[0];
      if (provider === 'API_KEY') expect(instance.id).toBe('legacy-api');
      expect(readBack.json().instances).toMatchObject([
        {
          id: instance.id,
          packageId: 'imagegen',
          enabled: true,
          config: { provider: config.provider }
        }
      ]);
      expect(readBack.json().instances[0].config).not.toHaveProperty('apiKey');
      const updated = await app.inject({
        method: 'PATCH',
        url: `/api/connectors/instances/${instance.id}`,
        headers: admin.headers,
        payload: { expectedRevision: instance.revision, configVersion: 1, defaultEnabled: false }
      });
      expect(updated.statusCode, updated.body).toBe(200);
      expect(updated.json().instance).toMatchObject({ id: instance.id, defaultEnabled: false });
      expect(updated.json().instance.config).not.toHaveProperty('apiKey');
      const modelId = await provisionStaticTextModel(testDatabase.databaseUrl, modelBaseUrl);

      globalThis.fetch = async (input, init) => {
        const url =
          typeof input === 'string' || input instanceof URL
            ? String(input)
            : input instanceof Request
              ? input.url
              : String(input);
        if (
          ![
            'https://chatgpt.com/backend-api/codex/images/generations',
            'https://chatgpt.com/backend-api/codex/images/edits',
            'https://images.example.test/custom/generate',
            'https://api.openai.com/v1/images/generations',
            'https://api.openai.com/v1/images/edits'
          ].includes(url)
        )
          return originalFetch(input, init);
        const headers = new Headers(init?.headers);
        imageRequests.push({
          url,
          authorization: headers.get('authorization'),
          accountId: headers.get('chatgpt-account-id'),
          codexTurnId: headers.get('x-codex-image-turn-id'),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>
        });
        return new Response(JSON.stringify({ data: [{ b64_json: PNG_BASE64 }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      };

      // Isolate the credential bridge without changing the caller's command search path.
      inherited.set('HOME', process.env['HOME']);
      for (const key of Object.keys(process.env)) {
        if (!key.startsWith('NODE_CONNECTOR_')) continue;
        inherited.set(key, process.env[key]);
        delete process.env[key];
      }
      process.env['HOME'] = agentHome;
      const nodeDisplayName = `MAR Agent image generation ${randomUUID()}`;
      const registration = await app.inject({
        method: 'POST',
        url: '/api/node-registration-tokens',
        headers: admin.headers,
        payload: { displayName: nodeDisplayName }
      });
      expect(registration.statusCode, registration.body).toBe(200);
      connector = new NodeConnector({
        configPath: join(directory, 'node.json'),
        config: {
          serverUrl: baseUrl,
          allowedRoots: [directory],
          dataDirectory: join(directory, 'node-data'),
          registrationToken: registration.json<{ token: string }>().token
        },
        capabilities: unavailableCapabilities()
      });
      await connector.start();
      const nodeId = await waitForConnectedNode(app, admin.headers.cookie, nodeDisplayName);
      const workspaceId = await createWorkspace(app, admin.headers, nodeId, workspacePath);

      const nodeTarget = `/api/connectors/nodes/${nodeId}`;
      const workspaceTarget = `${nodeTarget}/workspaces/${workspaceId}`;
      async function setMode(target: string, mode: 'ON' | 'OFF') {
        const changed = await app.inject({
          method: 'PUT',
          url: `${target}/overrides/${instance.id}`,
          headers: admin.headers,
          payload: { mode, expectedRevision: null }
        });
        expect(changed.statusCode, changed.body).toBe(200);
        return changed.json().override;
      }
      expect(await setMode(nodeTarget, 'OFF')).toMatchObject({
        source: 'NODE',
        effectiveEnabled: false
      });
      expect(await setMode(workspaceTarget, 'ON')).toMatchObject({
        source: 'WORKSPACE',
        effectiveEnabled: true
      });
      await expect
        .poll(
          async () => {
            const list = await app.inject({
              method: 'GET',
              url: `${workspaceTarget}/overrides`,
              headers: admin.headers
            });
            return list.json().overrides[0]?.syncStatus;
          },
          { timeout: 15000 }
        )
        .toBe('READY');
      const started = await app.inject({
        method: 'POST',
        url: '/api/agent-sessions/start',
        headers: admin.headers,
        payload: {
          nodeId,
          workspaceId,
          runner: 'mar-agent',
          cwd: workspacePath,
          clientMessageId: 'image-generation-real-flow',
          ...(provider === 'CODEX_OAUTH'
            ? { deferredCommands: [{ commandId: 'plan', input: '/plan' }] }
            : {}),
          content: `Load the imagegen skill directly, then call ${toolPrefix}_imagegen exactly once to generate a simple blue square on a white background, no text. Do not use other tools. Report the generated path.`,
          modelId: modelId,
          effort: '',
          access: 'full-access'
        }
      });
      expect(started.statusCode, started.body).toBe(201);
      const result = started.json<{ session: { id: string }; run: { id: string } }>();
      await expectRunReleased(app, admin.headers.cookie, nodeId, result.run.id);

      expect(modelServer.sawImageTool()).toBe(true);
      expect(modelServer.sawImageSkillGuidance()).toBe(true);
      expect(modelServer.toolResult()).toContain('Generated image saved to');
      expect(imageRequests).toHaveLength(1);
      expect(imageRequests[0]?.authorization).toBe(
        provider === 'CODEX_OAUTH' ? 'Bearer image-access-token' : 'Bearer openai-test-key'
      );
      expect(imageRequests[0]?.body.model).toBe(imageModelId);
      if (provider === 'API_KEY')
        expect(imageRequests[0]).toMatchObject({
          url: 'https://api.openai.com/v1/images/generations',
          accountId: null,
          codexTurnId: null,
          body: { output_format: 'png' }
        });
      const generatedDirectory = join(
        agentHome,
        '.mar',
        'agent',
        'sessions',
        result.session.id,
        'generated_images'
      );
      const generatedFiles = await readdir(generatedDirectory);
      expect(generatedFiles).toHaveLength(1);
      const imagePath = join(generatedDirectory, generatedFiles[0]!);
      const pixels = await readFile(imagePath);
      expect(pixels.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      expect(pixels).toEqual(Buffer.from(PNG_BASE64, 'base64'));

      const edited = await app.inject({
        method: 'POST',
        url: `/api/agent-sessions/${result.session.id}/messages`,
        headers: admin.headers,
        payload: {
          nodeId,
          workspaceId,
          clientMessageId: 'image-edit-flow',
          modelId: modelId,
          content: `Load imagegen if needed. Use ${toolPrefix}_imagegen once with referenced_image_paths=[${JSON.stringify(imagePath)}] to change the blue square to a red square, preserve white background. Do not use view_image or other tools. Return saved path.`
        }
      });
      expect(edited.statusCode, edited.body).toBe(202);
      await expectRunReleased(app, admin.headers.cookie, nodeId, edited.json().run.id);
      const editedFiles = (await readdir(generatedDirectory)).filter(
        (file) => !generatedFiles.includes(file)
      );
      expect(editedFiles).toHaveLength(1);
      const editedPixels = await readFile(join(generatedDirectory, editedFiles[0]!));
      expect(editedPixels.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      expect(imageRequests).toHaveLength(2);
      expect(imageRequests[1]?.body['images']).toBeDefined();
      if (provider === 'API_KEY')
        expect(imageRequests[1]?.url).toBe('https://api.openai.com/v1/images/edits');
      const diagnosis = await app.inject({
        method: 'POST',
        url: `/api/agent-sessions/${result.session.id}/messages`,
        headers: admin.headers,
        payload: {
          nodeId,
          workspaceId,
          clientMessageId: 'diagnose-image-auth',
          modelId,
          content:
            'Diagnose the reported authentication failure using the imagegen connector details. Do not generate images.'
        }
      });
      expect(diagnosis.statusCode, diagnosis.body).toBe(202);
      await expectRunReleased(app, admin.headers.cookie, nodeId, diagnosis.json().run.id);
      expect(modelServer.toolResult()).toBe('details delivered');
      expect(imageRequests).toHaveLength(2);
      if (process.platform === 'linux') {
        voice = await startVoiceUpstream(workspacePath);
        const created = await app.inject({
          method: 'POST',
          url: '/api/connectors/instances',
          headers: admin.headers,
          payload: {
            packageId: 'media-tools',
            configVersion: 1,
            enabled: true,
            defaultEnabled: true,
            config:
              provider === 'CODEX_OAUTH'
                ? {}
                : { asrApiKey: 'test-asr', ttsApiKey: 'test-tts', socks5Url: voice.proxy.url }
          }
        });
        expect(created.statusCode, created.body).toBe(201);
        expect(created.body).not.toMatch(/test-asr|test-tts|socks5:/u);
        const item = created.json().instance;
        const connection = await app.inject({
          method: 'GET',
          url: `/api/connectors/instances/${item.id}/connection`,
          headers: admin.headers
        });
        expect(connection.headers['cache-control']).toContain('no-store');
        expect(connection.json()).toEqual({
          revision: item.revision,
          proxies: provider === 'CODEX_OAUTH' ? {} : { socks5Url: voice.proxy.url }
        });
        const runVoice = async (phase: 'synthesize' | 'list' | 'disabled') => {
          modelServer.voicePhase = phase;
          const message = await app.inject({
            method: 'POST',
            url: `/api/agent-sessions/${result.session.id}/messages`,
            headers: admin.headers,
            payload: {
              nodeId,
              workspaceId,
              clientMessageId: 'voice-' + phase,
              modelId,
              content:
                phase === 'synthesize'
                  ? 'Load all four Media Tools skills. Transcribe source.wav and synthesize the transcript.'
                  : phase === 'list'
                    ? 'List the available speech voices without generating audio.'
                    : 'Check that the voice connector is disabled.'
            }
          });
          expect(message.statusCode, message.body).toBe(202);
          await expectRunReleased(app, admin.headers.cookie, nodeId, message.json().run.id);
          expect(modelServer.toolResult()).toContain('voice-ok-' + phase);
          if (phase !== 'disabled') {
            expect(modelServer.toolResult()).toContain('defaultVoice');
            expect(modelServer.toolResult()).toContain('cedar');
          }
        };
        if (provider === 'CODEX_OAUTH') {
          // This session started with /plan. Listing voices reads settings without writing files.
          await runVoice('list');
          expect(voice.calls).toEqual([]);
          return;
        }
        await writeFile(join(workspacePath, 'source.wav'), 'audio-fixture');
        await runVoice('synthesize');
        expect(voice.calls).toEqual(['asr', 'tts:marin', 'tts:alloy']);
        expect(voice.proxy.destinations).toEqual([
          { host: 'api.openai.com', port: 443 },
          { host: 'api.openai.com', port: 443 },
          { host: 'api.openai.com', port: 443 }
        ]);
        expect(await readFile(join(workspacePath, 'transcript.txt'), 'utf8')).toBe('Hello fixture');
        const wav = await readFile(join(workspacePath, 'out.wav'));
        expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
        expect(wav.subarray(44)).toEqual(Buffer.from([1, 2, 3, 4]));
        const changed = await app.inject({
          method: 'PATCH',
          url: `/api/connectors/instances/${item.id}`,
          headers: admin.headers,
          payload: { expectedRevision: item.revision, configVersion: 1, enabled: false }
        });
        expect(changed.statusCode, changed.body).toBe(200);
        await runVoice('disabled');
        expect(voice.calls).toEqual(['asr', 'tts:marin', 'tts:alloy']);
      }
    } finally {
      await voice?.close();
      globalThis.fetch = originalFetch;
      await connector?.stop();
      for (const [key, value] of inherited) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      try {
        await serverApp?.close();
      } finally {
        await modelServer.close();
        await rm(directory, { recursive: true, force: true });
        await dropPlaywrightTestDatabase(testDatabase);
      }
    }
  });
}

interface CapturedImageRequest {
  readonly url: string;
  readonly authorization: string | null;
  readonly accountId: string | null;
  readonly codexTurnId: string | null;
  readonly body: Record<string, unknown>;
}

interface AnthropicRequest {
  readonly messages?: unknown;
  readonly tools?: unknown;
}

class ImageToolAnthropicServer {
  readonly #server = createServer((request, response) => void this.#handle(request, response));
  #sawImageTool = false;
  #sawImageSkillGuidance = false;
  #toolResult = '';
  #sequence = 0;
  voicePhase?: 'synthesize' | 'list' | 'disabled';
  constructor(private readonly prefix: string) {}

  async listen(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(0, '127.0.0.1', resolve);
    });
    const address = this.#server.address();
    if (address === null || typeof address === 'string')
      throw new Error('FAKE_MODEL_ADDRESS_INVALID');
    return `http://127.0.0.1:${address.port}`;
  }

  async close(): Promise<void> {
    if (!this.#server.listening) return;
    await new Promise<void>((resolve, reject) =>
      this.#server.close((error) => (error ? reject(error) : resolve()))
    );
  }

  sawImageTool(): boolean {
    return this.#sawImageTool;
  }

  sawImageSkillGuidance(): boolean {
    return this.#sawImageSkillGuidance;
  }

  toolResult(): string {
    return this.#toolResult;
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      if (request.method !== 'POST' || request.url !== '/v1/messages') {
        response.writeHead(404).end();
        return;
      }
      const body = JSON.parse(await readRequest(request)) as AnthropicRequest;
      if (this.voicePhase) {
        const phase = this.voicePhase;
        if (phase !== 'disabled' && toolResult(body.messages, 'load-asr') === undefined) {
          const catalog = JSON.stringify(body.messages);
          if (
            !catalog.includes('Skill cr-media-tools-asr:') ||
            /mar-voice-(asr|tts)/u.test(catalog)
          ) {
            this.#toolResult = 'Missing speech Skill or command exposed before Skill load';
            return sendText(response, this.#nextId(), this.#toolResult);
          }
        }
        if (phase !== 'disabled')
          for (const kind of ['asr', 'tts', 'audio-processing', 'video-processing']) {
            const id = 'load-' + kind;
            const result = toolResult(body.messages, id);
            if (result === undefined)
              return sendTools(response, this.#nextId(), [
                {
                  id,
                  name: 'skill_load',
                  input: { name: 'cr-media-tools-' + kind }
                }
              ]);
            if (result !== '{"success":true}') {
              this.#toolResult = 'skill failed: ' + kind;
              return sendText(response, this.#nextId(), 'Skill unavailable.');
            }
          }
        const id = 'voice-' + phase;
        const output = toolResult(body.messages, id);
        if (output === undefined) {
          // An outer workspace may already supply commands with these names. Neither
          // enabling nor disabling the Skill should change their resolution.
          const lookup = 'command -v mar-voice-asr || :; command -v mar-voice-tts || :';
          const inherited = (await executeFile('sh', ['-c', lookup])).stdout.trimEnd();
          const checks = [`test "$(${lookup})" = ${shellQuote(inherited)}`];
          if (phase === 'synthesize') {
            const asr = voiceScript(body.messages, 'asr');
            const tts = voiceScript(body.messages, 'tts');
            checks.push(
              'export NODE_EXTRA_CA_CERTS="$PWD/voice.crt" NODE_OPTIONS="--require=./loopback.cjs"',
              `${asr} --input source.wav --output transcript.txt`,
              `${tts} --input transcript.txt --output custom.wav --voice marin`,
              `${tts} --input transcript.txt --output out.wav`,
              `${tts} --list-voices`
            );
          } else if (phase === 'list') {
            checks.push(`${voiceScript(body.messages, 'tts')} --list-voices`);
          } else {
            checks.push(
              'test -z "$NODE_CONNECTOR_ENDPOINT" && test -z "$NODE_CONNECTOR_MAR_VOICE_ASR_HANDLE" && test -z "$NODE_CONNECTOR_MAR_VOICE_TTS_HANDLE"'
            );
          }
          const command = checks.join(' && ');
          return sendTools(response, this.#nextId(), [
            {
              id,
              name: 'run_command',
              input: {
                command: command + ' && echo voice-ok-' + phase,
                yieldMs: 10000,
                timeoutMs: 12000
              }
            }
          ]);
        }
        this.#toolResult = /test-asr|test-tts|socks5:/u.test(output) ? 'unexpected secret' : output;
        return sendText(response, this.#nextId(), 'Voice check finished.');
      }
      if (JSON.stringify(body.messages).includes('Diagnose the reported authentication failure')) {
        const guide = toolResult(body.messages, 'load-image-guide');
        if (guide === undefined)
          return sendTools(response, this.#nextId(), [
            { id: 'load-image-guide', name: 'connector_load', input: { name: 'imagegen' } }
          ]);
        this.#toolResult =
          guide === '{"success":true}' &&
          JSON.stringify(body.messages).includes('No local image CLI is required.')
            ? 'details delivered'
            : 'missing details';
        return sendText(response, this.#nextId(), 'Troubleshooting complete.');
      }
      const tools = Array.isArray(body.tools) ? body.tools : [];
      const hasImageTool = tools.some(
        (tool) =>
          isRecord(tool) &&
          (tool['name'] === `${this.prefix}_imagegen` ||
            (isRecord(tool['function']) && tool['function']['name'] === `${this.prefix}_imagegen`))
      );
      this.#sawImageTool ||= hasImageTool;
      const skillResult = toolResult(body.messages, 'load-image-skill');
      if (skillResult === undefined) {
        const catalog = JSON.stringify(body.messages);
        if (
          !hasImageTool ||
          !tools.some((tool) => isRecord(tool) && tool['name'] === 'connector_load') ||
          catalog.includes('No local image CLI is required.') ||
          catalog.includes('contact the Node administrator') ||
          !catalog.includes('Install dependencies only if the user explicitly requests it') ||
          !catalog.includes('Skill cr-imagegen-imagegen:') ||
          catalog.includes('Tool openai_imagegen:') ||
          catalog.includes("Identify each reference's role.")
        )
          return sendText(
            response,
            this.#nextId(),
            'Expected an immediately callable image tool and only Skill metadata.'
          );
        sendTools(response, this.#nextId(), [
          {
            id: 'load-image-skill',
            name: 'skill_load',
            input: { name: 'cr-imagegen-imagegen' }
          }
        ]);
        return;
      }
      const messages = JSON.stringify(body.messages);
      if (
        skillResult !== '{"success":true}' ||
        !messages.includes("Identify each reference's role.")
      ) {
        sendText(response, this.#nextId(), 'Image Skill was not loaded.');
        return;
      }
      if (messages.includes('No local image CLI is required.'))
        return sendText(response, this.#nextId(), 'Business Skill leaked connector details.');
      this.#sawImageSkillGuidance = true;
      const reference = messages.match(/referenced_image_paths=\[\\"(.*?)\\"\]/u)?.[1];
      const callId = reference ? 'edit-image' : 'generate-image';
      const imageResult = toolResult(body.messages, callId);
      if (imageResult === undefined) {
        sendTools(response, this.#nextId(), [
          {
            id: callId,
            name: `${this.prefix}_imagegen`,
            input: {
              prompt: 'A simple square.',
              ...(reference ? { referenced_image_paths: [reference] } : {})
            }
          }
        ]);
        return;
      }
      this.#toolResult = imageResult;
      sendText(response, this.#nextId(), 'Image generated.');
    } catch (error) {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({ error: error instanceof Error ? error.message : String(error) })
      );
    }
  }

  #nextId(): string {
    return `image-message-${++this.#sequence}`;
  }
}

function sendTools(
  response: ServerResponse,
  responseId: string,
  tools: readonly { id: string; name: string; input: Record<string, unknown> }[]
): void {
  sendEvents(response, [
    { type: 'message_start', message: { id: responseId, usage: { input_tokens: 10 } } },
    ...tools.flatMap((tool, index) => [
      {
        type: 'content_block_start',
        index,
        content_block: {
          type: 'tool_use',
          id: tool.id,
          name: tool.name,
          input: tool.input
        }
      },
      { type: 'content_block_stop', index }
    ]),
    {
      type: 'message_delta',
      delta: { stop_reason: 'tool_use' },
      usage: { input_tokens: 10, output_tokens: 10 }
    },
    { type: 'message_stop' }
  ]);
}

function sendText(response: ServerResponse, responseId: string, text: string): void {
  sendEvents(response, [
    { type: 'message_start', message: { id: responseId, usage: { input_tokens: 10 } } },
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text }
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn' },
      usage: { input_tokens: 10, output_tokens: 5 }
    },
    { type: 'message_stop' }
  ]);
}

function sendEvents(response: ServerResponse, events: readonly unknown[]): void {
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache'
  });
  for (const event of events) response.write(`data: ${JSON.stringify(event)}\n\n`);
  response.end();
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function voiceScript(messages: unknown, kind: 'asr' | 'tts'): string {
  const skill = `cr-media-tools-${kind}`;
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!isRecord(message)) continue;
    const content = message['content'];
    for (const block of Array.isArray(content) ? content : [content]) {
      const text = isRecord(block) ? block['text'] : block;
      if (typeof text !== 'string') continue;
      for (const match of text.matchAll(
        /<mar_skill name="([^"]+)"[^>]* baseDirectory="([^"]+)"/gu
      )) {
        if (match[1] === skill)
          return `node ${shellQuote(join(match[2]!, 'scripts', `mar-voice-${kind}.mjs`))}`;
      }
    }
  }
  throw new Error(`Missing baseDirectory for ${skill}`);
}

function toolResult(messages: unknown, toolUseId: string): string | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (const message of messages) {
    if (!isRecord(message) || !Array.isArray(message['content'])) continue;
    for (const block of message['content']) {
      if (
        isRecord(block) &&
        block['type'] === 'tool_result' &&
        block['tool_use_id'] === toolUseId &&
        typeof block['content'] === 'string'
      )
        return block['content'];
    }
  }
  return undefined;
}

async function readRequest(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

async function saveCredentialDocument(databaseUrl: string, credentialId: string): Promise<void> {
  const connection = await mysql.createConnection(databaseUrl);
  try {
    const [users] = await connection.query<mysql.RowDataPacket[]>(
      "SELECT id FROM users WHERE username='admin' LIMIT 1"
    );
    const userId = Number(users[0]?.['id']);
    if (!Number.isSafeInteger(userId)) throw new Error('ADMIN_USER_MISSING');
    const now = Date.now();
    await connection.execute(
      `INSERT INTO system_settings (setting_key,setting_value,updated_at)
       VALUES ('mar_agent_credentials',CAST(? AS JSON),?)`,
      [
        JSON.stringify({
          version: 3,
          credentials: [
            {
              id: credentialId,
              name: 'Image generation credential',
              type: 'CODEX_OAUTH',
              ownership: { ownerType: 'PERSONAL', ownerUserId: userId },
              status: 'ACTIVE',
              accessToken: 'image-access-token',
              refreshToken: 'image-refresh-token',
              accountId: 'image-account',
              accessTokenExpiresAt: now + 60 * 60 * 1000,
              lastRefreshAt: now,
              lastCheckedAt: now,
              proxy: null,
              revision: 1,
              createdAt: now,
              updatedAt: now
            }
          ]
        }),
        now
      ]
    );
  } finally {
    await connection.end();
  }
}

async function provisionStaticTextModel(databaseUrl: string, baseUrl: string): Promise<string> {
  const connection = await mysql.createConnection(databaseUrl);
  try {
    const [users] = await connection.query<mysql.RowDataPacket[]>(
      "SELECT id FROM users WHERE username='admin' LIMIT 1"
    );
    const userId = Number(users[0]?.['id']);
    if (!Number.isSafeInteger(userId)) throw new Error('ADMIN_USER_MISSING');
    const id = `image-flow-${randomUUID()}`;
    const now = Date.now();
    await connection.execute(
      "INSERT INTO mar_agent_models (id,name,normalized_name,protocol,base_url,credential,model_id,context_window_tokens,max_output_tokens,input_capabilities,output_capabilities,reasoning_efforts,default_reasoning_effort,enabled,sort_order,last_test_status,owner_type,owner_user_id,owner_organization_id,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'UNVERIFIED',?,?,?,?,?,?)",
      [
        id,
        `Image flow ${id}`,
        `image flow ${id}`,
        'ANTHROPIC_MESSAGES',
        baseUrl,
        JSON.stringify({ type: 'INLINE_API_KEY', value: 'static-text-key' }),
        'coding',
        200_000,
        4_096,
        JSON.stringify(['TEXT']),
        JSON.stringify(['TEXT']),
        JSON.stringify(['medium']),
        'medium',
        true,
        0,
        'PERSONAL',
        userId,
        null,
        userId,
        now,
        now
      ]
    );
    await new ModelSettingsStore().write(
      id,
      'ANTHROPIC_MESSAGES',
      { version: 1, contextGcMode: 'auto' },
      connection
    );
    return id;
  } finally {
    await connection.end();
  }
}

async function prepareAdminAuthentication(databaseUrl: string): Promise<void> {
  const connection = await mysql.createConnection(databaseUrl);
  try {
    await connection.execute(
      "UPDATE users SET must_change_password=FALSE WHERE username='admin' AND is_fixed_admin=TRUE"
    );
  } finally {
    await connection.end();
  }
}

async function adminHeaders(
  app: Awaited<ReturnType<typeof createServerApp>>['app'],
  initialPassword: string
) {
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'admin', password: initialPassword }
  });
  expect(login.statusCode, login.body).toBe(200);
  const body = login.json<{ csrfToken: string; mustChangePassword: boolean }>();
  expect(body.mustChangePassword).toBe(false);
  return {
    headers: {
      cookie: cookie(login.headers['set-cookie']),
      'x-csrf-token': body.csrfToken
    }
  };
}

async function createWorkspace(
  app: Awaited<ReturnType<typeof createServerApp>>['app'],
  headers: Record<string, string>,
  nodeId: string,
  workspacePath: string
): Promise<string> {
  const workspace = await app.inject({
    method: 'POST',
    url: '/api/workspaces',
    headers,
    payload: { nodeId, path: workspacePath }
  });
  expect(workspace.statusCode, workspace.body).toBe(201);
  return workspace.json<{ workspace: { id: string } }>().workspace.id;
}

async function waitForConnectedNode(
  app: Awaited<ReturnType<typeof createServerApp>>['app'],
  cookieHeader: string,
  displayName: string
): Promise<string> {
  await expect
    .poll(async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/nodes',
        headers: { cookie: cookieHeader }
      });
      return response
        .json<{ nodes: { id: string; displayName: string | null; connected: boolean }[] }>()
        .nodes.find((node) => node.displayName === displayName);
    })
    .toMatchObject({ connected: true });
  const response = await app.inject({
    method: 'GET',
    url: '/api/nodes',
    headers: { cookie: cookieHeader }
  });
  return (
    response
      .json<{ nodes: { id: string; displayName: string | null }[] }>()
      .nodes.find((node) => node.displayName === displayName)?.id ?? ''
  );
}

async function expectRunReleased(
  app: Awaited<ReturnType<typeof createServerApp>>['app'],
  cookieHeader: string,
  nodeId: string,
  runId: string
): Promise<void> {
  await expect
    .poll(
      async () => {
        const response = await app.inject({
          method: 'GET',
          url: `/api/agent-runs/${runId}?nodeId=${nodeId}`,
          headers: { cookie: cookieHeader }
        });
        return response.json<{ error?: { code?: string } }>().error?.code;
      },
      { timeout: 15_000 }
    )
    .toBe('RUN_NOT_FOUND');
}

async function prepareGitWorkspace(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
  await executeFile('git', ['init', path]);
  await executeFile('git', ['-C', path, 'config', 'user.email', 'test@example.invalid']);
  await executeFile('git', ['-C', path, 'config', 'user.name', 'MyAgentRoam Test']);
  await writeFile(join(path, 'README.md'), 'image generation workspace\n');
  await executeFile('git', ['-C', path, 'add', 'README.md']);
  await executeFile('git', ['-C', path, 'commit', '-m', 'test']);
}

function cookie(value: string | string[] | undefined): string {
  const header = Array.isArray(value) ? value[0] : value;
  if (header === undefined) throw new Error('SESSION_COOKIE_MISSING');
  return header.split(';', 1)[0]!;
}

function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name}_REQUIRED`);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Start on the immediately preceding product schema, then let the real app upgrade it.
async function seedPreviousImageInstallation(url: string, dataDirectory: string) {
  const pool = mysql.createPool(url);
  try {
    await runServerMysqlMigrations(pool, {
      edition: 'enterprise',
      core: CORE_MYSQL_MIGRATIONS.filter((m) => m.version < 52),
      enterprise: ENTERPRISE_MYSQL_MIGRATIONS.filter((m) => m.version < 10),
      validate: async () => {}
    });
    await mkdir(dataDirectory, { recursive: true });
    await new MysqlServerDatabase(pool).initialize((password) =>
      deliverInitialAdminPassword(dataDirectory, password)
    );
    await pool.execute(
      `INSERT INTO mar_agent_image_models (id,name,normalized_name,owner_type,owner_user_id,provider,config,sort_order,created_by,created_at,updated_at) VALUES ('legacy-api','Legacy','legacy','PERSONAL',1,'OPENAI',JSON_OBJECT('modelId','gpt-image-2','authType','API_KEY','apiKey','openai-test-key'),0,1,1,1)`
    );
  } finally {
    await pool.end();
  }
}

test('user API key connector CRUD preserves configuration and distributes compatible ZIP releases without another confirmation', async () => {
  test.setTimeout(240000);
  const db = resolvePlaywrightTestDatabase(`${requiredEnvironment('MAR_TEST_RUN_ID')}-zip`);
  const directory = await mkdtemp(join(tmpdir(), 'mar-upload-'));
  await createPlaywrightTestDatabase(db);
  let app: Awaited<ReturnType<typeof createServerApp>>['app'] | undefined;
  let node: NodeConnector | undefined;
  const pool = mysql.createPool(db.databaseUrl);
  const previousLicenseKey = process.env['MAR_LICENSE_PUBLIC_KEY'];
  try {
    process.env['MAR_LICENSE_PUBLIC_KEY'] = getPlaywrightTestLicensePublicKey();
    const server = await createServerApp({
      productUuid: PLAYWRIGHT_LICENSE_PRODUCT_UUID,
      databaseUrl: db.databaseUrl,
      dataDirectory: join(directory, 'server'),
      secureCookies: false
    });
    app = server.app;
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    await prepareAdminAuthentication(db.databaseUrl);
    const { headers } = await adminHeaders(
      app,
      readInitialAdminPassword(join(directory, 'server'))
    );
    const keys = '/api/user-api-keys',
      root = '/api/connectors',
      instances = root + '/instances',
      uploads = root + '/uploads';
    const issue = async (connectors: string[]) => {
      const res = await server.app.inject({
        method: 'POST',
        url: keys,
        headers,
        payload: { name: 'automation', metadata: { connectors }, expiresAt: null }
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toContain('no-store');
      return res.json<{ key: { id: string }; secret: string }>();
    };
    const inactive = await issue([]),
      active = await issue(['manage']);
    const bearer = { authorization: `Bearer ${active.secret}` };
    const inactiveHeaders = { ...headers, authorization: `Bearer ${inactive.secret}` };
    expect((await app.inject({ url: instances, headers: inactiveHeaders })).statusCode).toBe(403);
    expect((await app.inject({ url: keys, headers: bearer })).statusCode).toBe(403);
    const list = await app.inject({ url: keys, headers });
    expect(list.json().keys.length).toBe(2);
    expect(list.body.includes(active.secret)).toBe(false);
    const keyUrl = keys + '/' + active.key.id;
    const original = bearer.authorization;
    const rotate = await app.inject({ method: 'POST', url: keyUrl + '/rotate', headers });
    expect(rotate.statusCode).toBe(200);
    bearer.authorization = 'Bearer ' + rotate.json().secret;
    expect(
      (await app.inject({ url: instances, headers: { authorization: original } })).statusCode
    ).toBe(401);
    // Account state and expiry are checked on each request, not just at issuance.
    await pool.execute(`INSERT INTO users(id,username,role,organization_id,must_change_password,created_at,updated_at)
      VALUES (2,'zip-member','MEMBER',1,0,1,1)`);
    const keyService = new UserApiKeyService(pool);
    const member = await keyService.create(2, {
      name: 'member',
      metadata: { connectors: ['manage'] },
      expiresAt: null
    });
    const memberHeaders = { authorization: 'Bearer ' + member.secret };
    const memberStatus = async () =>
      (await server.app.inject({ url: instances, headers: memberHeaders })).statusCode;
    expect(await memberStatus()).toBe(401);
    const activation = await app.inject({
      method: 'POST',
      url: '/api/license/import',
      headers,
      payload: { document: createPlaywrightTestLicenseDocument() }
    });
    expect(activation.statusCode).toBe(200);
    expect(await memberStatus()).toBe(200);
    await pool.execute('UPDATE users SET enabled=0 WHERE id=2');
    expect(await memberStatus()).toBe(401);
    await pool.execute('UPDATE users SET enabled=1,must_change_password=1 WHERE id=2');
    expect(await memberStatus()).toBe(401);
    await pool.execute('UPDATE users SET must_change_password=0 WHERE id=2');
    expect(await memberStatus()).toBe(200);
    const credential = 'fixture-secret';
    const built = await app.inject({
      method: 'POST',
      url: instances,
      headers: bearer,
      payload: {
        packageId: 'media-tools',
        enabled: false,
        defaultEnabled: false,
        configVersion: 1,
        config: { asrApiKey: credential, ttsApiKey: credential }
      }
    });
    expect(built.statusCode).toBe(201);
    expect(built.body.includes(credential)).toBe(false);
    await mkdir(join(directory, 'scripts'));
    await mkdir(join(directory, 'skills/pdf/scripts'), { recursive: true });
    await writeFile(join(directory, 'SKILL.md'), 'Check environment');
    await writeFile(
      join(directory, 'skills/pdf/SKILL.md'),
      '---\ndescription: Edit PDF files\n---\nRead FORMS.md'
    );
    await writeFile(join(directory, 'skills/pdf/scripts/inspect.py'), 'print(42)');
    await writeFile(join(directory, 'skills/pdf/FORMS.md'), 'Fill forms');
    async function archive(id: string, version: string, configVersion = 1) {
      // An existing upload can move a command into its owning Skill without changing its identity.
      const script = version === '1.0.0' ? 'scripts/hello.sh' : 'skills/pdf/scripts/hello.sh';
      const manifest = {
        id,
        name: id,
        version,
        manifestVersion: 1,
        configVersion,
        runtimeApiVersion: 1,
        scenes: ['RUN'],
        description: 'Demo connector',
        scripts: [{ name: id, file: script, credentials: ['auth'] }],
        credentials: { auth: { type: 'API_KEY', field: 'apiKey' } },
        configSchema: {
          type: 'object',
          additionalProperties: false,
          required: id === 'world' ? [] : ['apiKey'],
          properties: {
            apiKey: { type: 'string', writeOnly: true, 'x-labelKey': 'connectors.fields.apiKey' },
            label: { type: 'string', 'x-labelKey': 'label' }
          }
        }
      };
      const uploadManifest =
        id === 'hosted-zip'
          ? {
              ...manifest,
              credentials: undefined,
              configSchema: undefined,
              scripts: [{ name: id, file: script, credentials: [] }]
            }
          : manifest;
      await writeFile(join(directory, 'connector.json'), JSON.stringify(uploadManifest));
      await writeFile(join(directory, script), `#!/bin/sh\necho hello-${version}\n`);
      const path = join(directory, `${id}-${version}.zip`);
      await executeFile(
        'python3',
        [
          '-c',
          `import zipfile,sys\nwith zipfile.ZipFile(sys.argv[1],'w',zipfile.ZIP_DEFLATED) as z:\n for f in ['connector.json',sys.argv[2],'SKILL.md','skills/pdf/SKILL.md','skills/pdf/scripts/inspect.py','skills/pdf/FORMS.md']: z.write(f)`,
          path,
          script
        ],
        { cwd: directory }
      );
      return readFile(path);
    }
    const zipHeaders = { ...bearer, 'content-type': 'application/zip' };
    const upload = async (id: string) => {
      const result = await server.app.inject({
        method: 'POST',
        url: uploads,
        headers: zipHeaders,
        payload: await archive(id, '1.0.0')
      });
      expect(result.statusCode, result.body).toBe(201);
      expect(result.json().upload).toMatchObject({
        sourceId: id,
        pendingConfiguration: true,
        enabled: false
      });
      return result.json().upload;
    };
    const first = await upload('hello');
    const second = await upload('world');
    expect((await app.inject({ url: uploads, headers: memberHeaders })).json().uploads).toEqual([]);
    expect(
      (await app.inject({ url: instances + '/' + first.instanceId, headers: memberHeaders }))
        .statusCode
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: uploads + '/' + first.instanceId,
          headers: { ...zipHeaders, ...memberHeaders },
          payload: await archive('hello', '1.1.0')
        })
      ).statusCode
    ).toBe(404);
    await pool.execute('UPDATE user_api_keys SET expires_at=1 WHERE id=?', [member.key.id]);
    expect(await memberStatus()).toBe(401);
    await expect(keyService.rotate(2, member.key.id)).rejects.toThrow('USER_API_KEY_NOT_FOUND');
    const publicOnly = instances + '/' + second.instanceId;
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: publicOnly,
          headers: bearer,
          payload: {
            expectedRevision: 1,
            expectedVersion: '1.0.0',
            configVersion: 1,
            config: { label: 'public' }
          }
        })
      ).statusCode
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: uploads + '/' + second.instanceId,
          headers: zipHeaders,
          payload: await archive('world', '1.1.0')
        })
      ).statusCode
    ).toBe(200);
    expect((await app.inject({ url: publicOnly, headers: bearer })).json().instance).toMatchObject({
      revision: 2,
      config: { label: 'public' }
    });
    expect((await app.inject({ url: uploads, headers: bearer })).json().uploads.length).toBe(2);
    const resource = instances + '/' + first.instanceId;
    const update = {
      expectedRevision: 1,
      expectedVersion: '1.0.0',
      configVersion: 1,
      enabled: true,
      config: { label: 'keep', apiKey: credential }
    };
    const saved = await app.inject({
      method: 'PATCH',
      url: resource,
      headers: bearer,
      payload: update
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.body.includes(credential)).toBe(false);
    for (const payload of [
      await archive('hello', '1.0.0'),
      await archive('hello', '1.1.0', 2),
      await archive('world', '1.1.0')
    ]) {
      const rejected = await app.inject({
        method: 'PUT',
        url: uploads + '/' + first.instanceId,
        headers: zipHeaders,
        payload
      });
      expect(rejected.statusCode).toBe(409);
      expect(rejected.body.includes(credential)).toBe(false);
    }
    const registration = await app.inject({
      method: 'POST',
      url: '/api/node-registration-tokens',
      headers,
      payload: { displayName: 'ZIP Node' }
    });
    node = new NodeConnector({
      configPath: join(directory, 'node.json'),
      config: {
        serverUrl: url,
        allowedRoots: [directory],
        dataDirectory: join(directory, 'data'),
        registrationToken: registration.json().token
      },
      capabilities: unavailableCapabilities()
    });
    await node.start();
    const nodeId = await waitForConnectedNode(app, headers.cookie, 'ZIP Node');
    const overrides = `${root}/nodes/${nodeId}/overrides`;
    expect((await app.inject({ url: overrides, headers: bearer })).statusCode).toBe(403);
    const before = await app.inject({ url: overrides, headers });
    expect(before.json().overrides).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'hello',
          sourceId: 'hello',
          syncStatus: 'NOT_DISTRIBUTED'
        }),
        expect.objectContaining({ name: 'world', sourceId: 'world', syncStatus: 'NOT_DISTRIBUTED' })
      ])
    );
    const on = await app.inject({
      method: 'PUT',
      url: overrides + '/' + first.instanceId,
      headers,
      payload: { mode: 'ON', expectedRevision: null, expectedVersion: '1.0.0' }
    });
    expect(on.statusCode, on.body).toBe(200);
    const publish = await app.inject({
      method: 'PUT',
      url: uploads + '/' + first.instanceId,
      headers: zipHeaders,
      payload: await archive('hello', '1.1.0')
    });
    expect(publish.statusCode, publish.body).toBe(200);
    const detail = await app.inject({ url: resource, headers: bearer });
    expect(detail.body.includes(credential)).toBe(false);
    expect(detail.json().instance).toMatchObject({
      enabled: true,
      revision: 2,
      config: { label: 'keep' },
      configured: { auth: true }
    });
    expect(detail.json().instance).not.toHaveProperty('requiresTrust');
    const stale = await app.inject({
      method: 'PATCH',
      url: resource,
      headers: bearer,
      payload: { ...update, expectedRevision: 2 }
    });
    expect(stale.statusCode).toBe(409);
    // A pending flag left by an older server must not block the installed release.
    await pool.execute('UPDATE connector_uploads SET trusted=0 WHERE instance_id=?', [
      first.instanceId
    ]);
    const sync = (
      node as unknown as {
        connectorSync: import('../../mar-node/src/connectors/sync.js').ConnectorSyncService;
      }
    ).connectorSync;
    await sync.syncNow();
    await expect
      .poll(
        async () => {
          const response = await server.app.inject({ url: overrides, headers });
          return response
            .json()
            .overrides.find((row: { instanceId: string }) => row.instanceId === first.instanceId);
        },
        { timeout: 15000 }
      )
      .toMatchObject({ mode: 'ON', installedVersion: '1.1.0', syncStatus: 'READY' });
    const pin = await sync.acquire(first.packageId, '1.1.0');
    try {
      expect(pin.manifest).toMatchObject({
        setup: true,
        description: 'Demo connector',
        scripts: [{ name: 'hello', file: 'skills/pdf/scripts/hello.sh', credentials: ['auth'] }],
        skills: [{ name: 'pdf', requiredTools: [] }]
      });
      expect(await readFile(join(pin.directory, 'skills/pdf/FORMS.md'), 'utf8')).toBe('Fill forms');
      expect(await readFile(join(pin.directory, 'skills/pdf/scripts/inspect.py'), 'utf8')).toBe(
        'print(42)'
      );
      await expect(readFile(join(pin.directory, 'scripts/hello.sh'))).rejects.toMatchObject({
        code: 'ENOENT'
      });
      const command = pin.manifest.scripts![0]!;
      expect((await executeFile('sh', [join(pin.directory, command.file)])).stdout.trim()).toBe(
        'hello-1.1.0'
      );
    } finally {
      await pin.release();
    }
    // A Node-level selection and 63 Workspace selections must coexist across batches.
    const workspacePath = join(directory, 'workspace');
    await mkdir(workspacePath);
    const workspace = await createWorkspace(app, headers, nodeId, workspacePath);
    const workspaceOverrides = `${root}/nodes/${nodeId}/workspaces/${workspace}/overrides`;
    for (let i = 0; i < 63; i++) {
      const next = await upload('batch-' + i);
      const configured = await server.app.inject({
        method: 'PATCH',
        url: instances + '/' + next.instanceId,
        headers: bearer,
        payload: update
      });
      expect(configured.statusCode).toBe(200);
      const enabled = await server.app.inject({
        method: 'PUT',
        url: workspaceOverrides + '/' + next.instanceId,
        headers,
        payload: { mode: 'ON', expectedVersion: '1.0.0', expectedRevision: null }
      });
      expect(enabled.statusCode).toBe(200);
    }
    await sync.syncNow();
    expect(sync.capability().packages).toHaveLength(66);
    await expect
      .poll(
        async () => {
          const res = await server.app.inject({ url: workspaceOverrides, headers });
          return res
            .json()
            .overrides.filter(
              (row: { custom: boolean; syncStatus: string }) =>
                row.custom && row.syncStatus === 'READY'
            ).length;
        },
        { timeout: 15000 }
      )
      .toBe(64);
    await (await sync.acquire(first.packageId, '1.1.0')).release();
    // Exercise EE grant transactions independently of the HTTP management projection.
    const database = new MysqlServerDatabase(pool);
    const authorization = new AuthorizationService(database);
    const resources = new ResourceAccessService(database, authorization);
    const credentials = new CodexCredentialService(database, { authorization });
    const access = connectorAccess(database, resources, credentials);
    const grants = new ResourceGrantService(database, authorization, credentials);
    const publisher = new ConnectorUploadService(pool, access);
    const community = new ConnectorUploadService(
      pool,
      connectorAccess(database, resources, credentials, async () => true)
    );
    const configuration = new ConnectorConfigurationService(database, { catalog: [], access });
    const otherNode = 'zip-member-node';
    await pool.execute(`INSERT INTO nodes(id,owner_type,owner_user_id,registered_address,metadata,created_at,updated_at)
      VALUES ('zip-member-node','PERSONAL',2,'test','{}',1,1)`);
    const distributed = async (
      target: string,
      packageId: string,
      version: string,
      expected: boolean,
      distribution = publisher
    ) => {
      const listed = (await distribution.packages(target)).some(
        (p) => p.id === packageId && p.version === version
      );
      const downloadable = (await distribution.archive(target, packageId, version)) !== undefined;
      expect({ listed, downloadable }).toEqual({ listed: expected, downloadable: expected });
    };
    // This package has neither saved credentials nor target overrides. Only its default activates it.
    const activate = await app.inject({
      method: 'PATCH',
      url: publicOnly,
      headers: bearer,
      payload: {
        expectedRevision: 2,
        expectedVersion: '1.1.0',
        configVersion: 1,
        enabled: true,
        defaultEnabled: true
      }
    });
    expect(activate.statusCode, activate.body).toBe(200);
    expect(activate.json().instance).toMatchObject({ defaultEnabled: true, enabled: true });
    await distributed(nodeId, second.packageId, '1.1.0', true);
    await distributed(nodeId, second.packageId, '1.1.0', true, community);
    await distributed(otherNode, second.packageId, '1.1.0', false);
    await sync.syncNow();
    await (await sync.acquire(second.packageId, '1.1.0')).release();
    await publisher.publish(1, await archive('world', '1.2.0'), second.instanceId);
    expect(await configuration.getInstance(1, second.instanceId)).toMatchObject({
      defaultEnabled: true,
      revision: 3
    });
    await distributed(nodeId, second.packageId, '1.2.0', true);
    const off = await configuration.putOverride(
      1,
      second.instanceId,
      { nodeId },
      { mode: 'OFF', expectedVersion: '1.2.0', expectedRevision: null }
    );
    await distributed(nodeId, second.packageId, '1.2.0', false);
    const target = { nodeId, workspaceId: workspace };
    const local = await configuration.putOverride(1, second.instanceId, target, {
      mode: 'ON',
      expectedVersion: '1.2.0',
      expectedRevision: null
    });
    await distributed(nodeId, second.packageId, '1.2.0', true);
    await configuration.putOverride(1, second.instanceId, target, {
      mode: 'OFF',
      expectedVersion: '1.2.0',
      expectedRevision: local.revision
    });
    await distributed(nodeId, second.packageId, '1.2.0', false);
    await configuration.putOverride(
      1,
      second.instanceId,
      { nodeId },
      { mode: 'INHERIT', expectedVersion: '1.2.0', expectedRevision: off.revision }
    );
    await distributed(nodeId, second.packageId, '1.2.0', true);
    expect(
      (await configuration.getOverrides(1, target)).find(
        (item) => item.instanceId === second.instanceId
      )
    ).toMatchObject({
      source: 'WORKSPACE',
      effectiveEnabled: false,
      syncStatus: 'NOT_DISTRIBUTED'
    });
    await configuration.update(1, second.instanceId, {
      expectedRevision: 3,
      expectedVersion: '1.2.0',
      configVersion: 1,
      enabled: false
    });
    await distributed(nodeId, second.packageId, '1.2.0', false);
    const owner = { ownerType: 'ORGANIZATION' as const, ownerOrganizationId: 1 };
    const v1 = await archive('hello', '1.0.0');
    await expect(publisher.publish(2, v1, owner)).rejects.toThrow(/RBAC_/u);
    const team = await publisher.publish(1, v1, owner);
    expect(team.packageId).not.toBe(first.packageId);
    const teamId = team.instanceId;
    await configuration.update(1, teamId, { ...update, defaultEnabled: true });
    await distributed(otherNode, team.packageId, '1.0.0', false);
    const grant = await grants.createGrant(1, 'CONNECTOR', teamId, null, {
      targetType: 'USER',
      targetUserId: 2
    });
    expect(await resources.canUseConnector(2, teamId, owner)).toBe(true);
    await distributed(otherNode, team.packageId, '1.0.0', true);
    await distributed(otherNode, team.packageId, '1.0.0', false, community);
    await pool.execute('UPDATE users SET enabled=0 WHERE id=2');
    await distributed(otherNode, team.packageId, '1.0.0', false);
    await pool.execute('UPDATE users SET enabled=1 WHERE id=2');
    await distributed(nodeId, team.packageId, '1.0.0', false);
    // A connector grant alone does not entitle an unrelated shared Node. A workspace-only
    // grant can inherit the default, but must respect that workspace's explicit OFF.
    await pool.execute(
      "INSERT INTO nodes(id,owner_type,owner_organization_id,registered_address,metadata,created_at,updated_at) VALUES ('shared-zip','ORGANIZATION',1,'test','{}',1,1)"
    );
    await pool.execute(
      "INSERT INTO workspaces(workspace_id,display_name,node_id,owner_type,owner_organization_id,registered_at) VALUES ('shared-ws','Shared','shared-zip','ORGANIZATION',1,1)"
    );
    await distributed('shared-zip', team.packageId, '1.0.0', false);
    const workspaceGrant = await grants.createGrant(1, 'WORKSPACE', 'shared-zip', 'shared-ws', {
      targetType: 'ORGANIZATION',
      targetOrganizationId: 1
    });
    await distributed('shared-zip', team.packageId, '1.0.0', true);
    await pool.execute(
      "INSERT INTO connector_workspace_overrides(instance_id,node_id,workspace_id,mode,revision,updated_at) VALUES (?,'shared-zip','shared-ws','OFF','r1',1)",
      [teamId]
    );
    await distributed('shared-zip', team.packageId, '1.0.0', false);
    await grants.removeGrant(1, workspaceGrant);
    // A hosted user can use a published connector without access to the source workspace.
    const hosted = await publisher.publish(1, await archive('hosted-zip', '1.0.0'), owner);
    await configuration.update(1, hosted.instanceId, {
      expectedRevision: 1,
      expectedVersion: '1.0.0',
      configVersion: 1,
      enabled: true,
      defaultEnabled: true
    });
    await grants.createGrant(1, 'CONNECTOR', hosted.instanceId, null, {
      targetType: 'USER',
      targetUserId: 2
    });
    await pool.execute(`INSERT INTO conversation_templates
      (id,source_node_id,source_workspace_id,name,normalized_name,description,draft_revision,draft_config,created_by_user_id,updated_by_user_id,created_at,updated_at)
      VALUES ('zip-template','shared-zip','shared-ws','ZIP','zip','Fixture',1,JSON_OBJECT(),1,1,1,1)`);
    const templateGrant = await grants.createGrant(1, 'TEMPLATE', 'zip-template', null, {
      targetType: 'ORGANIZATION',
      targetOrganizationId: 1
    });
    expect(await resources.canUseWorkspace(2, 'shared-zip', 'shared-ws')).toBe(false);
    expect(await resources.canUseTemplate(2, 'zip-template')).toBe(true);
    await distributed('shared-zip', hosted.packageId, '1.0.0', false);
    await pool.execute(`INSERT INTO conversation_template_versions
      (id,template_id,version_number,draft_revision,status,content_hash,manifest_hash,file_count,total_bytes,host_policy_version,published_by_user_id,published_at)
      VALUES ('zip-version','zip-template',1,1,'AVAILABLE',REPEAT('a',64),REPEAT('b',64),1,1,1,1,1)`);
    await pool.execute(
      `INSERT INTO conversation_template_publish_jobs
      (id,template_id,source_node_id,source_workspace_id,draft_revision,stage,status,version_id,requested_by_user_id,created_at,updated_at,connector_ids)
      VALUES ('zip-job','zip-template','shared-zip','shared-ws',1,'REGISTERED','SUCCEEDED','zip-version',1,1,1,JSON_ARRAY(?))`,
      [hosted.instanceId]
    );
    await distributed('shared-zip', hosted.packageId, '1.0.0', false);
    await pool.execute(
      "UPDATE conversation_templates SET current_version_id='zip-version' WHERE id='zip-template'"
    );
    await distributed('shared-zip', hosted.packageId, '1.0.0', true);
    await pool.execute(
      "INSERT INTO connector_workspace_overrides(instance_id,node_id,workspace_id,mode,revision,updated_at) VALUES (?,'shared-zip','shared-ws','OFF','r2',1)",
      [hosted.instanceId]
    );
    await distributed('shared-zip', hosted.packageId, '1.0.0', false);
    await pool.execute(
      "DELETE FROM connector_workspace_overrides WHERE instance_id=? AND workspace_id='shared-ws'",
      [hosted.instanceId]
    );
    await grants.removeGrant(1, templateGrant);
    await distributed('shared-zip', hosted.packageId, '1.0.0', false);
    const teamV2 = await archive('hello', '1.1.0');
    await expect(publisher.publish(2, teamV2, teamId)).rejects.toThrow(
      'CONNECTOR_INSTANCE_NOT_FOUND'
    );
    expect((await publisher.publish(1, teamV2, teamId)).instanceId).toBe(teamId);
    expect(await resources.canUseConnector(2, teamId, owner)).toBe(true);
    await distributed(otherNode, team.packageId, '1.1.0', true);
    await grants.removeGrant(1, grant);
    expect(await resources.canUseConnector(2, teamId, owner)).toBe(false);
    await distributed(otherNode, team.packageId, '1.1.0', false);
    const migration = CORE_MYSQL_MIGRATIONS.find((m) => m.version === 53)!;
    const connection = await pool.getConnection();
    try {
      await migration.up(connection);
    } finally {
      connection.release();
    }
    const [rows] = await pool.execute<mysql.RowDataPacket[]>(
      'SELECT config FROM mar_agent_image_models WHERE id=?',
      [first.instanceId]
    );
    expect(rows[0]?.['config'].apiKey === credential).toBe(true);
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: resource,
          headers: bearer,
          payload: { expectedRevision: 2 }
        })
      ).statusCode
    ).toBe(200);
    expect((await app.inject({ url: resource, headers: bearer })).statusCode).toBe(404);
    const [leftovers] = await pool.execute<mysql.RowDataPacket[]>(
      `SELECT instance_id FROM connector_uploads WHERE instance_id=? UNION ALL SELECT instance_id FROM connector_node_overrides WHERE instance_id=?`,
      [first.instanceId, first.instanceId]
    );
    expect(leftovers).toEqual([]);
    expect((await app.inject({ method: 'DELETE', url: keyUrl, headers })).statusCode).toBe(200);
    expect((await app.inject({ url: uploads, headers: bearer })).statusCode).toBe(401);
  } finally {
    if (previousLicenseKey === undefined) delete process.env['MAR_LICENSE_PUBLIC_KEY'];
    else process.env['MAR_LICENSE_PUBLIC_KEY'] = previousLicenseKey;
    await node?.stop();
    await app?.close();
    await pool.end();
    await dropPlaywrightTestDatabase(db);
    await rm(directory, { recursive: true, force: true });
  }
});
