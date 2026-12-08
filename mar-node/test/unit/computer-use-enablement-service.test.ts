import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NodeConfig } from '../../src/config.js';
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
  const provider = { reset: vi.fn<() => Promise<void>>(async () => undefined) };
  const mutations = new NodeConfigMutations();
  const setConfig = (next: NodeConfig) => {
    config = next;
  };
  const service = new ComputerUseEnablementService({
    mutations,
    config: () => config,
    setConfig,
    configPath: path,
    provider,
    publish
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
  return { path, provider, publish, service, hosting, config: () => config };
}

describe('ComputerUseEnablementService', () => {
  it('reports the saved switch on startup without initializing runtime resources', async () => {
    const { service, provider, publish } = await fixture(true);
    expect(service.capability()).toEqual({ apiVersion: 3, enabled: true });
    expect(provider.reset).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('persists enable and only publishes the switch, including on repeated enable', async () => {
    const { service, provider, path, publish } = await fixture();
    expect(service.capability()).toEqual({ apiVersion: 3, enabled: false });
    const enable = service.operations()['computer.use.enable']!;
    const result = await enable({ enabled: true });
    expect(result).toEqual({ capability: { apiVersion: 3, enabled: true } });
    expect(JSON.parse(await readFile(path, 'utf8')).computerUse.enabled).toBe(true);
    expect(await enable({ enabled: true })).toEqual(result);
    expect(provider.reset).not.toHaveBeenCalled();
    expect(publish).toHaveBeenLastCalledWith({ apiVersion: 3, enabled: true });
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
    expect(service.capability()).toEqual({ apiVersion: 3, enabled: true });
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

  it('releases Computer Use resources before publishing the disabled switch', async () => {
    const { service, provider, publish, config, path } = await fixture(true);
    const cleanup = Promise.withResolvers<void>();
    provider.reset.mockReturnValueOnce(cleanup.promise);
    const disable = service.operations()['computer.use.disable']!({});
    try {
      expect(config().computerUse?.enabled).toBe(false);
      expect(service.capability()).toEqual({ apiVersion: 3, enabled: true });
      expect(publish).not.toHaveBeenCalled();
      expect(JSON.parse(await readFile(path, 'utf8')).computerUse.enabled).toBe(true);
    } finally {
      cleanup.resolve();
      await disable;
    }
    await expect(disable).resolves.toEqual({ capability: { apiVersion: 3, enabled: false } });
    expect(provider.reset).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledExactlyOnceWith({ apiVersion: 3, enabled: false });
    expect(JSON.parse(await readFile(path, 'utf8')).computerUse.enabled).toBe(false);
  });
});
