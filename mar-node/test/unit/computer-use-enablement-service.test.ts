import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NodeConfig } from '../../src/config.js';
import { ComputerUseRuntimeError } from '../../src/computer-use-runtime.js';
import { ComputerUseError, type ComputerSupport } from '../../src/computer-use/contracts.js';
import { ComputerUseEnablementService } from '../../src/service/computer-use-enablement-service.js';
import { ConversationHostingEnablementService } from '../../src/service/conversation-hosting-enablement-service.js';
import { NodeConfigMutations } from '../../src/service/node-config-mutations.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(enabled = false) {
  const root = await mkdtemp(join(tmpdir(), 'mar-computer-use-enablement-'));
  roots.push(root);
  const path = join(root, 'node.json');
  let config: NodeConfig = {
    serverUrl: 'https://server.example',
    allowedRoots: [root],
    computerUse: { enabled }
  };
  await writeFile(path, JSON.stringify(config));
  const publish = vi.fn();
  const provider = {
    support: vi.fn<() => Promise<ComputerSupport>>(async () => ({
      available: true,
      reasonCode: null,
      platform: 'linux' as const,
      backend: 'CUA' as const,
      runtimeVersion: '0.73.3',
      supportsScreenshot: true,
      supportsInput: true,
      supportsPrimaryDisplay: true
    })),
    bind: vi.fn(),
    releaseSession: vi.fn(),
    reset: vi.fn<() => Promise<void>>(async () => undefined),
    dispose: vi.fn()
  };
  const mutations = new NodeConfigMutations();
  const setConfig = (next: NodeConfig) => {
    config = next;
  };
  const verifyRuntime = vi.fn<() => Promise<string>>(async () => join(root, 'runtime'));
  const service = new ComputerUseEnablementService({
    mutations,
    config: () => config,
    setConfig,
    configPath: path,
    provider,
    verifyRuntime,
    publish,
    now: () => 42
  });
  const hosting = new ConversationHostingEnablementService({
    mutations,
    config: () => config,
    setConfig,
    configPath: path,
    platform: () => 'linux',
    capability: () => ({
      apiVersion: 1,
      state: 'AVAILABLE',
      sandboxBackend: 'BUBBLEWRAP',
      sandboxPolicyVersion: 1,
      acceptsNewConversations: true,
      supportsExistingConversations: true,
      capacity: 'AVAILABLE'
    }),
    initialize: async () => undefined,
    prepareForDisable: () => () => undefined,
    publishCapabilities: () => undefined
  });
  return { path, provider, verifyRuntime, publish, service, hosting, config: () => config };
}

describe('ComputerUseEnablementService', () => {
  it('ignores a verified directory from a superseded enablement attempt', async () => {
    const { service, provider, verifyRuntime } = await fixture(true);
    const obsolete = Promise.withResolvers<string>();
    verifyRuntime.mockReturnValueOnce(obsolete.promise);
    service.initialize();
    await vi.waitFor(() => expect(verifyRuntime).toHaveBeenCalledTimes(1));
    await service.operations()['computer.use.disable']!({});
    verifyRuntime.mockRejectedValueOnce(new ComputerUseRuntimeError('COMPUTER_RUNTIME_MISSING'));
    await service.operations()['computer.use.enable']!({ enabled: true });
    await vi.waitFor(() => expect(service.capability().state).toBe('UNAVAILABLE'));
    obsolete.resolve('/obsolete-runtime');
    await obsolete.promise;
    expect(service.runtimeDirectory()).toBeUndefined();
    expect(provider.support).not.toHaveBeenCalled();
  });

  it('does not verify or probe after an obsolete reset completes', async () => {
    const { service, provider, verifyRuntime } = await fixture(true);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    provider.reset.mockImplementationOnce(() => gate);
    service.initialize();
    await service.operations()['computer.use.disable']!({});
    release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(verifyRuntime).not.toHaveBeenCalled();
    expect(provider.support).not.toHaveBeenCalled();
    expect(service.capability().state).toBe('DISABLED');
  });

  it('restores authorization after a failed save and permits the next feature write', async () => {
    const { service, hosting, provider, path, config } = await fixture(true);
    const original = await readFile(path, 'utf8');
    provider.reset.mockImplementationOnce(async () => {
      await rm(path);
      await mkdir(path);
    });
    await expect(service.operations()['computer.use.disable']!({})).rejects.toThrow();
    expect(config().computerUse?.enabled).toBe(true);
    await rm(path, { recursive: true });
    await writeFile(path, original);
    await hosting.operations()['conversation.hosting.enable']!({ enabled: true });
    const persisted = JSON.parse(await readFile(path, 'utf8'));
    expect(persisted.computerUse.enabled).toBe(true);
    expect(persisted.conversationHosting.enabled).toBe(true);
  });

  it('preserves both feature updates when enable requests overlap', async () => {
    const { service, hosting, path, config } = await fixture();
    await Promise.all([
      service.operations()['computer.use.enable']!({ enabled: true }),
      hosting.operations()['conversation.hosting.enable']!({ enabled: true })
    ]);
    const persisted = JSON.parse(await readFile(path, 'utf8'));
    expect(config().computerUse?.enabled).toBe(true);
    expect(config().conversationHosting?.enabled).toBe(true);
    expect(persisted.computerUse.enabled).toBe(true);
    expect(persisted.conversationHosting.enabled).toBe(true);
  });

  it.each([false, true])(
    'does not persist a pending disable through another feature (reset failure: %s)',
    async (resetFails) => {
      const { service, hosting, provider, path, config } = await fixture(true);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      provider.reset.mockImplementationOnce(async () => {
        await gate;
        if (resetFails) throw new Error('reset failed');
      });
      const disable = service.operations()['computer.use.disable']!({});
      const disableResult = Promise.resolve(disable).then(
        () => null,
        (error: unknown) => error
      );
      expect(config().computerUse?.enabled).toBe(false);
      const enableHosting = hosting.operations()['conversation.hosting.enable']!({ enabled: true });
      void Promise.resolve(enableHosting).catch(() => undefined);
      try {
        expect(config().conversationHosting?.enabled).not.toBe(true);
        const persisted = JSON.parse(await readFile(path, 'utf8'));
        expect(persisted.computerUse.enabled).toBe(true);
        expect(persisted.conversationHosting?.enabled).not.toBe(true);
      } finally {
        release();
        await Promise.allSettled([disableResult, enableHosting]);
      }
      expect(await disableResult).toEqual(resetFails ? new Error('reset failed') : null);
      await enableHosting;
      expect(config().computerUse?.enabled).toBe(resetFails);
      expect(config().conversationHosting?.enabled).toBe(true);
      const persisted = JSON.parse(await readFile(path, 'utf8'));
      expect(persisted.computerUse.enabled).toBe(resetFails);
      expect(persisted.conversationHosting.enabled).toBe(true);
    }
  );

  it('projects partial and complete Cua desktop support without inventing clipboard data', async () => {
    for (const support of [
      {
        available: true,
        reasonCode: null,
        supportsScreenshot: true,
        supportsInput: true,
        supportsPrimaryDisplay: true
      },
      {
        available: true,
        reasonCode: null,
        supportsScreenshot: true,
        supportsInput: false,
        supportsPrimaryDisplay: true
      },
      {
        available: true,
        reasonCode: null,
        supportsScreenshot: true,
        supportsInput: true,
        supportsPrimaryDisplay: true
      },
      {
        available: false,
        reasonCode: 'COMPUTER_INPUT_PERMISSION_DENIED',
        supportsScreenshot: true,
        supportsInput: false,
        supportsPrimaryDisplay: true
      }
    ] as const) {
      const { provider, publish, service } = await fixture(true);
      provider.support.mockResolvedValueOnce({
        ...support,
        platform: 'linux' as const,
        backend: 'CUA' as const,
        runtimeVersion: '0.73.3'
      });
      service.initialize();
      await vi.waitFor(() => expect(service.capability().state).not.toBe('INITIALIZING'));
      const capability = service.capability();
      const complete =
        support.available &&
        support.supportsScreenshot &&
        support.supportsInput &&
        support.supportsPrimaryDisplay;
      expect(capability).toMatchObject({
        apiVersion: 2,
        enabled: true,
        backend: 'CUA',
        // A partial probe is reported as unavailable, never as AVAILABLE with
        // missing surface; the protocol rejects the latter.
        state: complete ? 'AVAILABLE' : 'UNAVAILABLE',
        supportsScreenshot: support.supportsScreenshot,
        supportsInput: support.supportsInput,
        supportsPrimaryDisplay: support.supportsPrimaryDisplay,
        measuredAt: 42
      });
      // v2 has no clipboard prerequisite; the projection must not carry one.
      expect('supportsUnicodePaste' in capability).toBe(false);
      expect(publish).toHaveBeenLastCalledWith(service.capability());
    }
  });

  it('defaults to disabled and persists enable before probing asynchronously', async () => {
    const { path, provider, publish, service, config } = await fixture();
    expect(service.capability().state).toBe('DISABLED');
    const result = await service.operations()['computer.use.enable']!({ enabled: true });
    expect((result as { capability: { state: string } }).capability.state).toBe('INITIALIZING');
    expect(config().computerUse?.enabled).toBe(true);
    expect(JSON.parse(await readFile(path, 'utf8')).computerUse.enabled).toBe(true);
    await vi.waitFor(() => expect(provider.support).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'AVAILABLE' }))
    );
  });

  it('publishes failure reason and disables by resetting resources', async () => {
    const { provider, publish, service, config } = await fixture(true);
    provider.support.mockRejectedValueOnce(
      new ComputerUseError('COMPUTER_INPUT_PERMISSION_DENIED', 'Input permission denied.')
    );
    service.initialize();
    await vi.waitFor(() =>
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({
          state: 'UNAVAILABLE',
          reasonCode: 'COMPUTER_INPUT_PERMISSION_DENIED'
        })
      )
    );
    const result = await service.operations()['computer.use.disable']!({});
    expect((result as { capability: { state: string } }).capability.state).toBe('DISABLED');
    expect(config().computerUse?.enabled).toBe(false);
    expect(provider.reset).toHaveBeenCalled();
  });

  it('does not interpret an unknown error message as a stable code', async () => {
    const { provider, service } = await fixture(true);
    provider.support.mockRejectedValueOnce(new Error('COMPUTER_INPUT_PERMISSION_DENIED'));
    service.initialize();
    await vi.waitFor(() => expect(service.capability().state).toBe('UNAVAILABLE'));
    expect(service.capability().reasonCode).toBe('COMPUTER_PROBE_FAILED');
  });

  it('preserves the structured runtime error code', async () => {
    const { provider, service } = await fixture(true);
    provider.reset.mockRejectedValueOnce(new ComputerUseRuntimeError('COMPUTER_RUNTIME_MISSING'));
    service.initialize();
    await vi.waitFor(() => expect(service.capability().state).toBe('UNAVAILABLE'));
    expect(service.capability().reasonCode).toBe('COMPUTER_RUNTIME_MISSING');
  });
});
