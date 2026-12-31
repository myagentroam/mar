import { lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { describe, expect, it, vi } from 'vitest';
import {
  createEnvelope,
  marAgentStoredModelConfigurationSchema
} from '../../packages/protocol/src/index.js';
import { ServerDatabase } from '../../ee/server/src/database.js';
import { createTestNodeControl } from '../support/create-test-node-control.js';
import {
  loadOrCreateRuntimeCredentialHmacKey,
  RuntimeCredentialService
} from '../../packages/server-core/src/runtime-credential-service.js';

const NOW = 1_800_000_000_000;
const KEY_FILE = 'runtime-credential-hmac.key';

function storedModel(credentialId = 'credential-1') {
  return marAgentStoredModelConfigurationSchema.parse({
    id: 'model-codex',
    name: 'Codex',
    protocol: 'OPENAI_RESPONSES',
    baseUrl: 'https://chatgpt.com/backend-api/codex',
    credential: { type: 'CREDENTIAL_REF', credentialId },
    modelId: 'gpt-5.6-codex',
    contextWindowTokens: 200_000,
    maxOutputTokens: 32_000,
    inputCapabilities: ['TEXT', 'IMAGE'],
    outputCapabilities: ['TEXT'],
    reasoningEfforts: ['high'],
    hostedWebSearch: true,
    responsesTransport: { transport: 'WEBSOCKET' },
    responsesPreviousResponseId: true,
    enabled: true
  });
}

function service(
  options: {
    readonly key?: Buffer;
    readonly now?: () => number;
    readonly credentialId?: string;
    readonly connectors?: ConstructorParameters<typeof RuntimeCredentialService>[0]['connectors'];
  } = {}
) {
  const resolveCredential = vi.fn(async () => ({
    bearer: 'access-secret',
    headers: {
      'ChatGPT-Account-ID': 'account-secret',
      originator: 'myagentroam'
    },
    expiresAt: NOW + 60 * 60 * 1000,
    revision: 7
  }));
  const readModel = vi.fn(async () => storedModel(options.credentialId));
  const canUseModel = vi.fn(async () => true);
  const canUseImageCredential = vi.fn(async () => undefined);
  const runtimeCredentials = new RuntimeCredentialService({
    resolveCredential,
    readModel,
    canUseModel,
    canUseImageCredential,
    ...(options.connectors === undefined ? {} : { connectors: options.connectors }),
    now: options.now ?? (() => NOW),
    nonce: (() => {
      let next = 0;
      return () => `nonce-${++next}`;
    })(),
    hmacKey: options.key ?? Buffer.alloc(32, 1)
  });
  return {
    runtimeCredentials,
    resolveCredential,
    readModel,
    canUseModel,
    canUseImageCredential
  };
}

describe('Server MAR Agent runtime credential service', () => {
  it('persists one private runtime credential HMAC key in the Server data directory', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-runtime-credential-key-'));
    try {
      const dataDirectory = join(directory, 'server');
      const first = loadOrCreateRuntimeCredentialHmacKey(dataDirectory);
      const path = join(dataDirectory, KEY_FILE);
      const metadata = await lstat(path);

      expect(metadata.isFile()).toBe(true);
      expect(metadata.size).toBe(32);
      if (process.platform !== 'win32') {
        expect(metadata.mode & 0o777).toBe(0o600);
        expect((await lstat(dataDirectory)).mode & 0o777).toBe(0o700);
      }
      expect(first.equals(await readFile(path))).toBe(true);
      expect(first.equals(loadOrCreateRuntimeCredentialHmacKey(dataDirectory))).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'rejects a symbolic link in place of the key',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'mar-runtime-credential-link-'));
      try {
        const target = join(directory, 'other-file');
        const path = join(directory, KEY_FILE);
        await writeFile(target, Buffer.alloc(32), { mode: 0o600 });
        await symlink(target, path);
        expect(() => loadOrCreateRuntimeCredentialHmacKey(directory)).toThrow(
          'MAR_AGENT_RUNTIME_CREDENTIAL_HMAC_KEY_INVALID'
        );
        expect((await lstat(path)).isSymbolicLink()).toBe(true);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it('converges on the persisted key when two initializers publish concurrently', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-runtime-credential-race-'));
    const workers: Worker[] = [];
    try {
      const arrivals = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
      const moduleUrl = pathToFileURL(
        resolve('packages/server-core/src/runtime-credential-service.ts')
      ).href;
      // Synchronize at publication so both contenders have actually prepared a temporary file.
      const code = `
        const fs = require('node:fs');
        const { syncBuiltinESMExports } = require('node:module');
        const { parentPort, workerData } = require('node:worker_threads');
        const arrivals = new Int32Array(workerData.arrivals);
        const publish = fs.linkSync;
        fs.linkSync = (source, destination) => {
          if (Atomics.add(arrivals, 0, 1) === 0) {
            if (Atomics.wait(arrivals, 0, 1, 3000) === 'timed-out') throw new Error('Publication barrier timed out');
          } else {
            Atomics.notify(arrivals, 0);
          }
          publish(source, destination);
        };
        syncBuiltinESMExports();
        import(workerData.moduleUrl).then(({ loadOrCreateRuntimeCredentialHmacKey }) => {
          const key = loadOrCreateRuntimeCredentialHmacKey(workerData.directory);
          parentPort.postMessage(key.equals(fs.readFileSync(workerData.path)));
        });
      `;
      const results = Array.from({ length: 2 }, () => {
        const worker = new Worker(code, {
          eval: true,
          execArgv: ['--import', 'tsx', '--conditions=development'],
          workerData: {
            directory,
            moduleUrl,
            arrivals,
            path: join(directory, KEY_FILE)
          }
        });
        workers.push(worker);
        return new Promise<boolean>((resolve, reject) => {
          let matched = false;
          worker.once('message', (message) => {
            matched = message === true;
          });
          worker.once('error', reject);
          worker.once('exit', (code) => resolve(code === 0 && matched));
        });
      });
      expect(await Promise.all(results)).toEqual([true, true]);
      expect(await readdir(directory)).toEqual([KEY_FILE]);
    } finally {
      await Promise.all(workers.map((worker) => worker.terminate()));
      await rm(directory, { recursive: true, force: true });
    }
  }, 10_000);

  it('extends an active task across multiple ticket lifetimes while rechecking authorization', async () => {
    let now = NOW;
    const fixture = service({ now: () => now });
    fixture.runtimeCredentials.activateNodeConnection('node-1');
    let ticket = await fixture.runtimeCredentials.issue({
      userId: 7,
      credentialId: 'credential-1',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      sessionId: 'session-1',
      runtimeScopeId: 'scope-1',
      allowedModelIds: ['model-codex']
    });
    const initialExpiry = ticket.expiresAt;

    for (let revision = 1; revision <= 3; revision++) {
      now += 23 * 60 * 60 * 1000;
      fixture.resolveCredential.mockResolvedValue({
        bearer: `access-${revision}`,
        headers: { 'ChatGPT-Account-ID': 'account-secret', originator: 'myagentroam' },
        expiresAt: now + 60 * 60 * 1000,
        revision
      });
      const result = await fixture.runtimeCredentials.resolve('node-1', {
        ticket,
        modelId: 'model-codex',
        runtimeScopeId: 'scope-1',
        executionId: 'execution-1',
        reason: 'REQUEST'
      });
      expect(result).not.toHaveProperty('error');
      if ('error' in result) throw new Error(result.error.code);
      expect(result.credential.revision).toBe(revision);
      expect(result.nextTicket).toMatchObject({
        userId: 7,
        credentialId: 'credential-1',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        sessionId: 'session-1',
        runtimeScopeId: 'scope-1',
        allowedModelIds: ['model-codex']
      });
      ticket = result.nextTicket;
      expect(ticket.expiresAt).toBe(now + 24 * 60 * 60 * 1000);
    }
    expect(now).toBeGreaterThan(initialExpiry);
    expect(fixture.canUseModel).toHaveBeenCalledTimes(4);
    expect(fixture.canUseModel).toHaveBeenLastCalledWith(7, 'model-codex', 'credential-1');
    expect(fixture.canUseImageCredential).not.toHaveBeenCalled();
  });

  it('signs a 24-hour ticket and validates Node, Workspace, Session, scope and model bindings', async () => {
    const fixture = service();
    fixture.runtimeCredentials.activateNodeConnection('node-1');
    const ticket = await fixture.runtimeCredentials.issue({
      userId: 7,
      credentialId: 'credential-1',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      sessionId: 'session-1',
      runtimeScopeId: 'scope-1',
      allowedModelIds: ['model-codex']
    });

    expect(ticket.expiresAt - ticket.issuedAt).toBe(24 * 60 * 60 * 1000);
    expect(fixture.resolveCredential).not.toHaveBeenCalled();
    await expect(
      fixture.runtimeCredentials.resolve('node-1', {
        ticket,
        modelId: 'model-codex',
        runtimeScopeId: 'scope-1',
        executionId: 'execution-1',
        reason: 'REQUEST'
      })
    ).resolves.toMatchObject({
      credential: {
        bearer: 'access-secret',
        headers: { 'ChatGPT-Account-ID': 'account-secret' },
        revision: 7
      },
      nextTicket: {
        credentialId: 'credential-1',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        sessionId: 'session-1',
        runtimeScopeId: 'scope-1',
        allowedModelIds: ['model-codex']
      }
    });

    for (const changed of [
      { ...ticket, nodeId: 'node-2' },
      { ...ticket, userId: 8 },
      { ...ticket, workspaceId: 'workspace-2' },
      { ...ticket, sessionId: 'session-2' },
      { ...ticket, runtimeScopeId: 'scope-2' },
      { ...ticket, allowedModelIds: ['model-other'] }
    ])
      await expect(
        fixture.runtimeCredentials.resolve('node-1', {
          ticket: changed,
          modelId: changed.allowedModelIds[0]!,
          runtimeScopeId: changed.runtimeScopeId,
          executionId: 'execution-1',
          reason: 'REQUEST'
        })
      ).resolves.toMatchObject({
        error: {
          code: 'MAR_AGENT_RUNTIME_CREDENTIAL_TICKET_INVALID',
          recoverable: false
        }
      });

    for (const request of [
      {
        ticket,
        modelId: 'model-codex',
        runtimeScopeId: 'scope-other',
        executionId: 'execution-1',
        reason: 'REQUEST' as const
      },
      {
        ticket,
        modelId: 'model-other',
        runtimeScopeId: 'scope-1',
        executionId: 'execution-1',
        reason: 'REQUEST' as const
      }
    ])
      await expect(fixture.runtimeCredentials.resolve('node-1', request)).resolves.toMatchObject({
        error: {
          code: 'MAR_AGENT_RUNTIME_CREDENTIAL_REQUEST_INVALID',
          recoverable: false
        }
      });
    expect(fixture.resolveCredential).toHaveBeenCalledOnce();
  });

  it('uses an independent credential-scope check for image generation tickets', async () => {
    const fixture = service();
    fixture.runtimeCredentials.activateNodeConnection('node-1');
    const ticket = await fixture.runtimeCredentials.issue({
      userId: 7,
      credentialId: 'credential-image',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      runtimeScopeId: 'scope-image',
      allowedModelIds: ['image-generation'],
      purpose: 'IMAGE_GENERATION'
    });

    expect(fixture.readModel).not.toHaveBeenCalled();
    expect(fixture.canUseModel).not.toHaveBeenCalled();
    expect(fixture.canUseImageCredential).toHaveBeenCalledWith(7, 'credential-image');
    await expect(
      fixture.runtimeCredentials.resolve('node-1', {
        ticket,
        modelId: 'image-generation',
        runtimeScopeId: 'scope-image',
        executionId: 'execution-image',
        reason: 'REQUEST'
      })
    ).resolves.toMatchObject({ credential: { bearer: 'access-secret' } });
    expect(fixture.canUseImageCredential).toHaveBeenCalledTimes(2);
  });

  it('signs one static connector binding and rechecks it when resolving by name', async () => {
    const resolveCredentialBinding = vi.fn(async (input: { type: 'API_KEY' | 'SOCKS5_URL' }) => ({
      type: input.type,
      value: 'static-key-secret'
    }));
    const assertCredentialBindingCurrent = vi.fn(async () => undefined);
    const fixture = service({
      connectors: { resolveCredentialBinding, assertCredentialBindingCurrent }
    });
    fixture.runtimeCredentials.activateNodeConnection('node-1');
    const ticket = await fixture.runtimeCredentials.issueConnectorStaticCredential({
      userId: 7,
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      runtimeScopeId: 'scope-connector',
      packageId: 'voice-asr',
      instanceId: 'instance-1',
      bindingRevision: 3,
      name: 'apiKey',
      type: 'API_KEY',
      scene: 'RUN'
    });
    expect(assertCredentialBindingCurrent).not.toHaveBeenCalled();
    await expect(
      fixture.runtimeCredentials.resolveConnectorStaticCredential('node-1', {
        name: 'apiKey',
        ticket,
        runtimeScopeId: 'scope-connector',
        executionId: 'execution-1'
      })
    ).resolves.toEqual({ type: 'API_KEY', value: 'static-key-secret' });
    expect(resolveCredentialBinding).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 7,
        nodeId: 'node-1',
        instanceId: 'instance-1',
        bindingRevision: 3,
        name: 'apiKey',
        type: 'API_KEY',
        scene: 'RUN'
      })
    );
    await expect(
      fixture.runtimeCredentials.resolveConnectorStaticCredential('node-1', {
        name: 'proxy',
        ticket,
        runtimeScopeId: 'scope-connector',
        executionId: 'execution-1'
      })
    ).rejects.toThrow('MAR_AGENT_RUNTIME_CREDENTIAL_TICKET_INVALID');
  });

  it('binds Codex connector tickets into the signature and rechecks binding before credential resolution', async () => {
    const assertCredentialBindingCurrent = vi.fn(async () => undefined);
    const fixture = service({
      connectors: {
        resolveCredentialBinding: vi.fn(),
        assertCredentialBindingCurrent
      }
    });
    fixture.runtimeCredentials.activateNodeConnection('node-1');
    const ticket = await fixture.runtimeCredentials.issue({
      userId: 7,
      credentialId: 'credential-1',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      runtimeScopeId: 'scope-codex-connector',
      allowedModelIds: ['image-generation'],
      purpose: 'IMAGE_GENERATION',
      connector: {
        instanceId: 'instance-1',
        bindingRevision: 5,
        scene: 'HOSTED',
        conversationId: 'conversation-1',
        templateId: 'template-1'
      }
    });
    expect(ticket.connector).toEqual({
      instanceId: 'instance-1',
      bindingRevision: 5,
      scene: 'HOSTED',
      conversationId: 'conversation-1',
      templateId: 'template-1'
    });
    expect(assertCredentialBindingCurrent).not.toHaveBeenCalled();
    const result = await fixture.runtimeCredentials.resolve('node-1', {
      ticket,
      modelId: 'image-generation',
      runtimeScopeId: 'scope-codex-connector',
      executionId: 'execution-1',
      reason: 'REQUEST'
    });
    expect(result).toHaveProperty('nextTicket.connector', ticket.connector);
    expect(assertCredentialBindingCurrent).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 7,
        instanceId: 'instance-1',
        bindingRevision: 5,
        name: 'codex',
        type: 'CODEX_OAUTH',
        credentialId: 'credential-1',
        scene: 'HOSTED',
        conversationId: 'conversation-1',
        templateId: 'template-1'
      })
    );
    expect(assertCredentialBindingCurrent).toHaveBeenCalledTimes(2);
    assertCredentialBindingCurrent.mockRejectedValueOnce(
      new Error('CONNECTOR_CREDENTIAL_UNAVAILABLE')
    );
    await expect(
      fixture.runtimeCredentials.resolve('node-1', {
        ticket,
        modelId: 'image-generation',
        runtimeScopeId: 'scope-codex-connector',
        executionId: 'execution-1',
        reason: 'REQUEST'
      })
    ).resolves.toMatchObject({ error: { code: 'CONNECTOR_CREDENTIAL_UNAVAILABLE' } });
    await expect(
      fixture.runtimeCredentials.resolve('node-1', {
        ticket: { ...ticket, connector: { ...ticket.connector!, bindingRevision: 6 } },
        modelId: 'image-generation',
        runtimeScopeId: 'scope-codex-connector',
        executionId: 'execution-1',
        reason: 'REQUEST'
      })
    ).resolves.toMatchObject({ error: { code: 'MAR_AGENT_RUNTIME_CREDENTIAL_TICKET_INVALID' } });
  });

  it('keeps an unexpired 24-hour ticket across Server restart and Node reconnection, then rejects it after expiry', async () => {
    let now = NOW;
    const first = service({ now: () => now, key: Buffer.alloc(32, 1) });
    first.runtimeCredentials.activateNodeConnection('node-1');
    const ticket = await first.runtimeCredentials.issue({
      userId: 7,
      credentialId: 'credential-1',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      runtimeScopeId: 'scope-1',
      allowedModelIds: ['model-codex']
    });
    const request = {
      ticket,
      modelId: 'model-codex',
      runtimeScopeId: 'scope-1',
      executionId: 'execution-1',
      reason: 'REQUEST' as const
    };

    const restarted = service({ now: () => now, key: Buffer.alloc(32, 1) });
    restarted.runtimeCredentials.activateNodeConnection('node-1');
    await expect(restarted.runtimeCredentials.resolve('node-1', request)).resolves.toMatchObject({
      credential: { revision: 7 }
    });

    now = ticket.expiresAt + 60_001;
    await expect(first.runtimeCredentials.resolve('node-1', request)).resolves.toMatchObject({
      error: { code: 'MAR_AGENT_RUNTIME_CREDENTIAL_TICKET_EXPIRED', recoverable: false }
    });

    const wrongKey = service({ key: Buffer.alloc(32, 2) });
    wrongKey.runtimeCredentials.activateNodeConnection('node-1');
    await expect(wrongKey.runtimeCredentials.resolve('node-1', request)).resolves.toMatchObject({
      error: { code: 'MAR_AGENT_RUNTIME_CREDENTIAL_TICKET_INVALID', recoverable: false }
    });

    now = NOW;
    first.runtimeCredentials.activateNodeConnection('node-1');
    await expect(first.runtimeCredentials.resolve('node-1', request)).resolves.toMatchObject({
      credential: { revision: 7 }
    });

    const changedModel = service({ credentialId: 'credential-2' });
    changedModel.runtimeCredentials.activateNodeConnection('node-1');
    const changedTicket = await changedModel.runtimeCredentials.issue({
      userId: 7,
      credentialId: 'credential-2',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      runtimeScopeId: 'scope-1',
      allowedModelIds: ['model-codex']
    });
    changedModel.readModel.mockResolvedValueOnce(storedModel('credential-1'));
    await expect(
      changedModel.runtimeCredentials.resolve('node-1', {
        ...request,
        ticket: changedTicket
      })
    ).resolves.toMatchObject({
      error: {
        code: 'MAR_AGENT_RUNTIME_MODEL_CREDENTIAL_CHANGED',
        recoverable: false
      }
    });
  });

  it('rechecks the ticket user model authorization and credential scope on every resolve', async () => {
    const fixture = service();
    fixture.runtimeCredentials.activateNodeConnection('node-1');
    const ticket = await fixture.runtimeCredentials.issue({
      userId: 7,
      credentialId: 'credential-1',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      runtimeScopeId: 'scope-1',
      allowedModelIds: ['model-codex']
    });
    fixture.canUseModel.mockResolvedValue(false);

    await expect(
      fixture.runtimeCredentials.resolve('node-1', {
        ticket,
        modelId: 'model-codex',
        runtimeScopeId: 'scope-1',
        executionId: 'execution-1',
        reason: 'REQUEST'
      })
    ).resolves.toEqual({
      error: {
        code: 'MAR_AGENT_RUNTIME_MODEL_FORBIDDEN',
        message: 'The model is no longer authorized for this user.',
        recoverable: false
      }
    });
    expect(fixture.canUseModel).toHaveBeenLastCalledWith(7, 'model-codex', 'credential-1');
    expect(fixture.resolveCredential).not.toHaveBeenCalled();
  });

  it('does not return credentials to a Node connection replaced during resolution', async () => {
    const resolution = deferred<{
      bearer: string;
      headers: Record<string, string>;
      expiresAt: number;
      revision: number;
    }>();
    const runtimeCredentials = new RuntimeCredentialService({
      resolveCredential: vi.fn(() => resolution.promise),
      readModel: vi.fn(async () => storedModel()),
      canUseModel: vi.fn(async () => true),
      now: () => NOW,
      nonce: (() => {
        let next = 0;
        return () => `nonce-${++next}`;
      })(),
      hmacKey: Buffer.alloc(32, 1)
    });
    runtimeCredentials.activateNodeConnection('node-1');
    const ticket = await runtimeCredentials.issue({
      userId: 7,
      credentialId: 'credential-1',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      runtimeScopeId: 'scope-1',
      allowedModelIds: ['model-codex']
    });

    const result = runtimeCredentials.resolve('node-1', {
      ticket,
      modelId: 'model-codex',
      runtimeScopeId: 'scope-1',
      executionId: 'execution-1',
      reason: 'REQUEST'
    });
    await vi.waitFor(() => expect(resolution.pending()).toBe(true));
    runtimeCredentials.activateNodeConnection('node-1');
    resolution.resolve({
      bearer: 'access-secret',
      headers: { 'ChatGPT-Account-ID': 'account-secret' },
      expiresAt: NOW + 60_000,
      revision: 1
    });

    await expect(result).resolves.toEqual({
      error: {
        code: 'MAR_AGENT_RUNTIME_CREDENTIAL_CONNECTION_INVALID',
        message: 'The Node control connection is no longer valid.',
        recoverable: false
      }
    });
    expect(JSON.stringify(await result)).not.toContain('access-secret');
  });

  it('maps credential failures to a safe stable response without leaking upstream details', async () => {
    const fixture = service();
    fixture.runtimeCredentials.activateNodeConnection('node-1');
    const ticket = await fixture.runtimeCredentials.issue({
      userId: 7,
      credentialId: 'credential-1',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      runtimeScopeId: 'scope-1',
      allowedModelIds: ['model-codex']
    });
    fixture.resolveCredential.mockRejectedValueOnce(
      new Error('CODEX_CREDENTIAL_REFRESH_TRANSIENT: upstream-secret')
    );

    const result = await fixture.runtimeCredentials.resolve('node-1', {
      ticket,
      modelId: 'model-codex',
      runtimeScopeId: 'scope-1',
      executionId: 'execution-1',
      reason: 'RECONNECT'
    });

    expect(result).toEqual({
      error: {
        code: 'CODEX_CREDENTIAL_REFRESH_TRANSIENT',
        message: 'The runtime credential is temporarily unavailable.',
        recoverable: true,
        retryAfterMs: 60_000
      }
    });
    expect(JSON.stringify(result)).not.toContain('upstream-secret');
  });

  it('accepts credential.resolve only from the current authenticated capable Node connection', async () => {
    const database = new ServerDatabase(':memory:');
    const runtimeCredentials = {
      activateNodeConnection: vi.fn(),
      deactivateNodeConnection: vi.fn(),
      resolve: vi.fn(async () => ({
        credential: {
          bearer: 'access-secret',
          headers: {},
          expiresAt: NOW + 60_000,
          revision: 1
        },
        nextTicket: {
          userId: 1,
          credentialId: 'credential-1',
          nodeId: 'node-1',
          workspaceId: 'workspace-1',
          runtimeScopeId: 'scope-1',
          allowedModelIds: ['model-codex'],
          issuedAt: NOW,
          expiresAt: NOW + 3_600_000,
          nonce: 'nonce-2',
          signature: 'a'.repeat(64)
        }
      }))
    };
    const control = createTestNodeControl(
      database,
      (userId, nodeId) => database.userOwnsNode(userId, nodeId),
      undefined,
      undefined,
      runtimeCredentials as never
    );
    const registration = database.createNodeRegistrationToken(database.getAdmin().id);
    const sent: Array<Record<string, unknown>> = [];
    type TestSocket = {
      readyState: number;
      OPEN: number;
      send(raw: string): void;
      close: ReturnType<typeof vi.fn>;
    };
    const socket: TestSocket = {
      readyState: 1,
      OPEN: 1,
      send(raw: string) {
        sent.push(JSON.parse(raw) as Record<string, unknown>);
      },
      close: vi.fn()
    };
    let nodeId: string | undefined;
    const handle = (target: TestSocket, envelope: ReturnType<typeof createEnvelope>) =>
      (
        control as unknown as {
          handleMessage(
            socket: TestSocket,
            raw: string,
            setNodeId: (value: string) => void,
            getNodeId: () => string | undefined
          ): Promise<void>;
        }
      ).handleMessage(
        target,
        JSON.stringify(envelope),
        (value) => {
          nodeId = value;
        },
        () => nodeId
      );
    const request = createEnvelope('credential.resolve', {
      ticket: {
        userId: 1,
        credentialId: 'credential-1',
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        runtimeScopeId: 'scope-1',
        allowedModelIds: ['model-codex'],
        issuedAt: NOW,
        expiresAt: NOW + 3_600_000,
        nonce: 'nonce-1',
        signature: 'b'.repeat(64)
      },
      modelId: 'model-codex',
      runtimeScopeId: 'scope-1',
      executionId: 'execution-1',
      reason: 'REQUEST'
    });

    await handle(socket, request);
    expect(sent.at(-1)).toMatchObject({
      type: 'error',
      payload: { code: 'NODE_UNAUTHENTICATED' }
    });

    sent.length = 0;
    await handle(
      socket,
      createEnvelope('register', {
        registrationToken: registration.token,
        capabilities: {
          platform: 'linux',
          architecture: 'x64',
          nodeAppVersion: '0.11.39',
          nodeVersion: 'v24.15.0',
          codex: { available: true },
          claudeCode: { available: true },
          marAgent: { available: true, version: '0.9.27' }
        }
      })
    );
    await handle(socket, request);
    expect(sent.at(-1)).toMatchObject({
      type: 'credential.response',
      payload: {
        error: {
          code: 'MAR_AGENT_RUNTIME_CREDENTIALS_UNSUPPORTED',
          recoverable: false
        }
      }
    });
    expect(runtimeCredentials.resolve).not.toHaveBeenCalled();

    sent.length = 0;
    await handle(
      socket,
      createEnvelope('capabilities', {
        platform: 'linux',
        architecture: 'x64',
        nodeAppVersion: '0.11.39',
        nodeVersion: 'v24.15.0',
        codex: { available: true },
        claudeCode: { available: true },
        marAgent: { available: true, version: '0.9.27' },
        marAgentRuntimeCredentials: {
          apiVersion: 1,
          websocket: true,
          httpVersions: ['1.1', '2']
        }
      })
    );
    await handle(socket, request);
    expect(runtimeCredentials.resolve).toHaveBeenCalledWith(nodeId, request.payload);
    expect(sent.at(-1)).toMatchObject({
      type: 'credential.response',
      replyTo: request.id,
      payload: { credential: { bearer: 'access-secret' } }
    });

    const staleSocket = { ...socket, send: vi.fn() };
    await (
      control as unknown as {
        handleMessage(
          socket: typeof staleSocket,
          raw: string,
          setNodeId: (value: string) => void,
          getNodeId: () => string | undefined
        ): Promise<void>;
      }
    ).handleMessage(
      staleSocket,
      JSON.stringify(request),
      () => undefined,
      () => nodeId
    );
    expect(staleSocket.send).toHaveBeenCalledOnce();
    expect(JSON.parse(staleSocket.send.mock.calls[0]![0])).toMatchObject({
      type: 'credential.response',
      replyTo: request.id,
      payload: {
        error: {
          code: 'MAR_AGENT_RUNTIME_CREDENTIAL_CONNECTION_INVALID',
          recoverable: false
        }
      }
    });
    expect(runtimeCredentials.resolve).toHaveBeenCalledOnce();
    control.close();
    database.close();
  });
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  let pending = true;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = (value) => {
      pending = false;
      resolvePromise(value);
    };
    reject = (reason) => {
      pending = false;
      rejectPromise(reason);
    };
  });
  return { promise, resolve, reject, pending: () => pending };
}
