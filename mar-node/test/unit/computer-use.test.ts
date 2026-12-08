import { afterEach, describe, expect, it, vi } from 'vitest';
import { ComputerUseError, type ComputerScriptResult } from '../../src/computer-use/contracts.js';
import { ComputerUseProvider } from '../../src/computer-use/provider.js';
import {
  ComputerUseDesktopLeaseService,
  type ComputerAdapter
} from '../../src/computer-use/session.js';
import type { ScriptRunResult } from '../../src/computer-use/contracts.js';

const enabled = () => true;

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
  const provider = new ComputerUseProvider(enabled, {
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

  it('binds without preparing the runtime and returns preparation failures on execution', async () => {
    const adapter = new FakeAdapter();
    const createAdapter = vi
      .fn<() => Promise<ComputerAdapter>>()
      .mockRejectedValueOnce(new ComputerUseError('COMPUTER_RUNTIME_MISSING', 'Runtime missing.'))
      .mockResolvedValue(adapter);
    const provider = new ComputerUseProvider(enabled, { createAdapter });
    providers.push(provider);
    const binding = await bind(provider);
    expect(createAdapter).not.toHaveBeenCalled();
    const input = { code: 'return 1;', timeoutMs: 100 };
    await expect(binding.call(input, signal())).rejects.toMatchObject({
      code: 'COMPUTER_RUNTIME_MISSING'
    });
    expect(adapter.scripts).toHaveLength(0);
    await expect(binding.call(input, signal())).resolves.toMatchObject({ status: 'COMPLETED' });
    await expect(binding.call(input, signal())).resolves.toMatchObject({ status: 'COMPLETED' });
    expect(createAdapter).toHaveBeenCalledTimes(2);
    expect(adapter.scripts).toEqual([input, input]);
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

  it('lets another Run use the desktop after the task settles without closing the first Run', async () => {
    const lease = new ComputerUseDesktopLeaseService();
    const adapter = new FakeAdapter();
    const provider = new ComputerUseProvider(enabled, {
      lease,
      createAdapter: () => adapter
    });
    providers.push(provider);
    const binding = await bind(provider);
    await binding.call({ code: 'return 1;', timeoutMs: 5_000 }, signal());
    const second = await bind(provider, 'run-2');
    await expect(
      second.call({ code: 'return 2;', timeoutMs: 5_000 }, signal())
    ).resolves.toMatchObject({
      status: 'COMPLETED'
    });
    await binding.call({ code: 'return 3;', timeoutMs: 5_000 }, signal());
    expect(adapter.scripts.map(({ code }) => code)).toEqual([
      'return 1;',
      'return 2;',
      'return 3;'
    ]);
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

  it('waits for adapter preparation on disable but does not dispatch the script', async () => {
    const adapter = new FakeAdapter();
    const preparing = Promise.withResolvers<ComputerAdapter>();
    const createAdapter = vi.fn(() => preparing.promise);
    let nodeEnabled = true;
    const provider = new ComputerUseProvider(() => nodeEnabled, { createAdapter });
    providers.push(provider);
    const binding = await bind(provider);
    const run = binding.call({ code: 'return 1;', timeoutMs: 100 }, signal());
    await vi.waitFor(() => expect(createAdapter).toHaveBeenCalledOnce());
    nodeEnabled = false;
    const reset = provider.reset();
    await expect(
      provider.bind({
        runId: 'run-2',
        sessionId: 'session-2',
        mode: 'run',
        enabled: true,
        modelSupportsImages: true
      })
    ).resolves.toBeUndefined();
    preparing.resolve(adapter);
    await expect(run).resolves.toMatchObject({ status: 'COMPLETED', stopReason: 'CANCELLED' });
    await reset;
    expect(adapter.scripts).toHaveLength(0);
    expect(adapter.closed).toBe(1);
  });

  it('invalidates bindings on disable and admits only fresh bindings after re-enable', async () => {
    const adapter = new FakeAdapter();
    let nodeEnabled = false;
    const provider = new ComputerUseProvider(() => nodeEnabled, { createAdapter: () => adapter });
    providers.push(provider);
    const input = {
      runId: 'run-1',
      sessionId: 'session-1',
      mode: 'run',
      enabled: true,
      modelSupportsImages: true
    } as const;
    await expect(provider.bind(input)).resolves.toBeUndefined();
    nodeEnabled = true;
    const binding = await bind(provider, input.runId, input.sessionId);
    nodeEnabled = false;
    await provider.reset();
    nodeEnabled = true;
    const fresh = await bind(provider, 'run-2', input.sessionId);
    const call = { code: 'return 1;', timeoutMs: 100 };
    await expect(binding.call(call, signal())).rejects.toMatchObject({
      code: 'COMPUTER_UNAVAILABLE'
    });
    await expect(fresh.call(call, signal())).resolves.toMatchObject({ status: 'COMPLETED' });
  });
});
