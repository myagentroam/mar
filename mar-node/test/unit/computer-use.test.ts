import { afterEach, describe, expect, it, vi } from 'vitest';
import { ComputerUseError, type ComputerScriptResult } from '../../src/computer-use/contracts.js';
import { ComputerUseProvider } from '../../src/computer-use/provider.js';
import {
  ComputerUseDesktopLeaseService,
  type ComputerAdapter
} from '../../src/computer-use/session.js';
import type { ScriptRunResult } from '../../src/computer-use/contracts.js';

const runtimeDirectory = '/managed/runtime';
const configuration = {
  enabled: true,
  runtimeDirectory,
  runtimeVersion: '0.73.3'
};

function report(overrides: Partial<ComputerScriptResult> = {}): ComputerScriptResult {
  return {
    ok: true,
    value: null,
    calls: [],
    console: [],
    consoleTruncated: false,
    elapsedMs: 1,
    driverCalls: 0,
    maxCalls: 100,
    ...overrides
  };
}

class FakeAdapter implements ComputerAdapter {
  scripts: { code: string; timeoutMs: number }[] = [];
  closed = 0;
  run: ScriptRunResult | Error = { report: report(), images: [], uncertain: false };
  gate: Promise<void> | undefined;
  validateDesktop = vi.fn(async () => {});

  async runScript(input: {
    readonly code: string;
    readonly timeoutMs: number;
    readonly signal: AbortSignal;
  }): Promise<ScriptRunResult> {
    this.scripts.push({ code: input.code, timeoutMs: input.timeoutMs });
    await this.gate;
    if (this.run instanceof Error) throw this.run;
    return this.run;
  }

  async close(): Promise<void> {
    this.closed += 1;
  }
}

function signal(): AbortSignal {
  return new AbortController().signal;
}

const providers: ComputerUseProvider[] = [];
afterEach(async () => {
  await Promise.all(providers.splice(0).map((provider) => provider.dispose()));
});

function providerFor(adapter: FakeAdapter, createAdapter = () => adapter) {
  const provider = new ComputerUseProvider(configuration, {
    probe: async () => ({
      available: true,
      reasonCode: null,
      platform: 'linux',
      backend: 'CUA',
      runtimeVersion: '0.73.3',
      supportsScreenshot: true,
      supportsInput: true,
      supportsPrimaryDisplay: true
    }),
    createAdapter
  });
  providers.push(provider);
  return provider;
}

async function bind(
  provider: ComputerUseProvider,
  runId = 'run-1',
  sessionId = `session-${runId}`
) {
  const binding = await provider.bind({
    runId,
    sessionId,
    mode: 'run',
    enabled: true,
    modelSupportsImages: true
  });
  if (binding === undefined) throw new Error('binding unavailable');
  return binding;
}

describe('Computer Use core', () => {
  it('does not bind without enablement, images, or a Run', async () => {
    const adapter = new FakeAdapter();
    const provider = providerFor(adapter);
    await expect(
      provider.bind({
        runId: 'run-1',
        sessionId: 's',
        mode: 'run',
        enabled: false,
        modelSupportsImages: true
      })
    ).resolves.toBeUndefined();
    await expect(
      provider.bind({
        runId: 'run-1',
        sessionId: 's',
        mode: 'run',
        enabled: true,
        modelSupportsImages: false
      })
    ).resolves.toBeUndefined();
    expect(adapter.scripts).toHaveLength(0);
  });

  it('does not bind when the probe reports unavailable', async () => {
    const adapter = new FakeAdapter();
    const provider = new ComputerUseProvider(configuration as never, {
      probe: async () => ({
        available: false,
        reasonCode: 'X11_UNAVAILABLE',
        platform: 'linux',
        backend: 'CUA',
        runtimeVersion: '0.73.3',
        supportsScreenshot: false,
        supportsInput: false,
        supportsPrimaryDisplay: false
      }),
      createAdapter: () => adapter
    });
    providers.push(provider);
    await expect(
      provider.bind({
        runId: 'run-1',
        sessionId: 'session-1',
        mode: 'run',
        enabled: true,
        modelSupportsImages: true
      })
    ).resolves.toBeUndefined();
    expect(adapter.closed).toBe(0);
  });

  it('rechecks on one Session adapter before each dispatch, without a new support probe', async () => {
    const adapter = new FakeAdapter();
    const probe = vi.fn(async () => ({
      available: true,
      reasonCode: null,
      platform: 'windows' as const,
      backend: 'CUA' as const,
      runtimeVersion: configuration.runtimeVersion,
      supportsScreenshot: true,
      supportsInput: true,
      supportsPrimaryDisplay: true
    }));
    const createAdapter = vi.fn(() => adapter);
    const provider = new ComputerUseProvider(configuration, {
      probe,
      createAdapter
    });
    providers.push(provider);
    const binding = await bind(provider);
    expect(createAdapter).not.toHaveBeenCalled();
    await binding.call({ code: 'return 1;', timeoutMs: 100 }, signal());
    adapter.validateDesktop.mockRejectedValueOnce(
      new ComputerUseError(
        'COMPUTER_UNAVAILABLE',
        'The interactive desktop is no longer available.'
      )
    );
    await expect(
      binding.call({ code: 'return 2;', timeoutMs: 100 }, signal())
    ).rejects.toMatchObject({
      code: 'COMPUTER_UNAVAILABLE'
    });
    await binding.call({ code: 'return 3;', timeoutMs: 100 }, signal());
    expect(probe).toHaveBeenCalledOnce();
    expect(createAdapter).toHaveBeenCalledOnce();
    expect(adapter.validateDesktop).toHaveBeenCalledTimes(3);
    expect(adapter.scripts.map(({ code }) => code)).toEqual(['return 1;', 'return 3;']);
  });

  it('runs one code request and returns the native report plus images', async () => {
    const adapter = new FakeAdapter();
    adapter.run = {
      report: report({
        value: { ok: true },
        calls: [{ call: 1, op: 'move_cursor', line: 2, ok: true, ms: 0, detail: 'moved' }],
        console: ['log'],
        driverCalls: 1
      }),
      images: [{ mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=', width: 350, height: 140 }],
      uncertain: false
    };
    const binding = await bind(providerFor(adapter));
    const ran = await binding.call({ code: 'return {ok:true};', timeoutMs: 5_000 }, signal());
    if (ran.status !== 'COMPLETED') throw new Error('unreachable');
    expect(ran.script?.value).toEqual({ ok: true });
    expect(ran.script?.console).toEqual(['log']);
    // Native receipt rows survive unchanged: `call` is the sequence number.
    expect(ran.script?.calls).toEqual([
      { call: 1, op: 'move_cursor', line: 2, ok: true, ms: 0, detail: 'moved' }
    ]);
    expect(ran.completed).toBe(true);
    expect(ran.images).toHaveLength(1);
    // The code is forwarded unchanged; there is no second entry format.
    expect(adapter.scripts).toEqual([{ code: 'return {ok:true};', timeoutMs: 5_000 }]);
  });

  it('holds one desktop lease across calls and releases it when the Run closes', async () => {
    const lease = new ComputerUseDesktopLeaseService();
    const adapter = new FakeAdapter();
    const provider = new ComputerUseProvider(configuration as never, {
      lease,
      probe: async () => ({
        available: true,
        reasonCode: null,
        platform: 'linux',
        backend: 'CUA',
        runtimeVersion: '0.73.3',
        supportsScreenshot: true,
        supportsInput: true,
        supportsPrimaryDisplay: true
      }),
      createAdapter: () => adapter
    });
    providers.push(provider);
    const binding = await bind(provider);
    await binding.call({ code: 'return 1;', timeoutMs: 5_000 }, signal());
    await binding.call({ code: 'return 2;', timeoutMs: 5_000 }, signal());
    await expect(
      bind(provider, 'run-2').then((second) =>
        second.call({ code: 'return 3;', timeoutMs: 5_000 }, signal())
      )
    ).rejects.toMatchObject({ code: 'DESKTOP_BUSY' });
    await binding.close();
    const second = await bind(provider, 'run-3');
    await expect(
      second.call({ code: 'return 4;', timeoutMs: 5_000 }, signal())
    ).resolves.toMatchObject({
      status: 'COMPLETED'
    });
  });

  it('keeps the warm Session across Runs and closes it on release', async () => {
    const adapter = new FakeAdapter();
    const createAdapter = vi.fn(() => adapter);
    const provider = providerFor(adapter, createAdapter);
    const sessionId = 'session-1';
    const first = await bind(provider, 'run-1', sessionId);
    await first.call({ code: 'return 1;', timeoutMs: 5_000 }, signal());
    await first.close();
    const second = await bind(provider, 'run-2', sessionId);
    await second.call({ code: 'return 2;', timeoutMs: 5_000 }, signal());
    expect(createAdapter).toHaveBeenCalledOnce();
    expect(adapter.closed).toBe(0);
    await provider.releaseSession(sessionId);
    expect(adapter.closed).toBe(1);
  });

  it('does not recreate a released Session after an asynchronous support probe', async () => {
    const adapter = new FakeAdapter();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const provider = new ComputerUseProvider(configuration as never, {
      probe: async () => {
        await gate;
        return {
          available: true,
          reasonCode: null,
          platform: 'linux',
          backend: 'CUA',
          runtimeVersion: '0.73.3',
          supportsScreenshot: true,
          supportsInput: true,
          supportsPrimaryDisplay: true
        };
      },
      createAdapter: () => adapter
    });
    providers.push(provider);
    const pending = provider.bind({
      runId: 'run-1',
      sessionId: 'session-1',
      mode: 'run',
      enabled: true,
      modelSupportsImages: true
    });
    await provider.releaseSession('session-1');
    release();
    await expect(pending).rejects.toMatchObject({ code: 'COMPUTER_UNAVAILABLE' });
    expect(adapter.closed).toBe(0);
  });
});
