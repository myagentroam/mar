import { describe, expect, it } from 'vitest';
import {
  ComputerUseError,
  type ComputerScriptResult,
  type ComputerScriptCall
} from '../../src/computer-use/contracts.js';
import {
  ComputerUseDesktopLeaseService,
  ComputerUseSessionResources,
  type ComputerAdapter
} from '../../src/computer-use/session.js';
import type { ScriptRunResult } from '../../src/computer-use/contracts.js';

const runtimeDirectory = '/nonexistent/runtime';

const call = (name: string, ok = true, detail?: string): ComputerScriptCall => ({
  call: name,
  ok,
  ...(detail === undefined ? {} : { detail })
});

function report(overrides: Partial<ComputerScriptResult> = {}): ComputerScriptResult {
  return {
    ok: true,
    value: null,
    calls: [],
    console: [],
    consoleTruncated: false,
    driverCalls: 0,
    maxCalls: 100,
    elapsedMs: 1,
    ...overrides
  };
}

class FakeAdapter implements ComputerAdapter {
  readonly scripts: { code: string; timeoutMs: number }[] = [];
  run: ScriptRunResult | Error = { report: report(), images: [], uncertain: false };
  gate: (() => Promise<void>) | undefined;
  readonly started = deferred();
  closed = false;

  async runScript(input: {
    readonly code: string;
    readonly timeoutMs: number;
    readonly signal: AbortSignal;
  }): Promise<ScriptRunResult> {
    this.scripts.push({ code: input.code, timeoutMs: input.timeoutMs });
    this.started.resolve();
    await this.gate?.();
    if (this.run instanceof Error) throw this.run;
    return this.run;
  }
  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
}

function deferred(): { readonly promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function session(adapter: FakeAdapter): ComputerUseSessionResources {
  return new ComputerUseSessionResources(
    runtimeDirectory,
    new ComputerUseDesktopLeaseService(),
    () => Promise.resolve(),
    () => adapter
  );
}

const signal = () => new AbortController().signal;

describe('Computer Use Session task flow', () => {
  it('passes the code through unchanged and returns the Driver report', async () => {
    const adapter = new FakeAdapter();
    adapter.run = {
      report: report({
        value: { moved: true },
        calls: [call('move_cursor')],
        console: ['hello'],
        driverCalls: 1
      }),
      images: [],
      uncertain: false
    };
    const current = session(adapter);
    current.attach('run-1');
    const code = 'await cua.call("move_cursor", { x: 10, y: 20 }); return { moved: true };';
    const result = await current.call({ code, timeoutMs: 2_000 }, signal());
    expect(result.status).toBe('COMPLETED');
    if (result.status !== 'COMPLETED') throw new Error('unreachable');
    // The script is forwarded verbatim: MAR adds no wrapper or allowlist.
    expect(adapter.scripts).toEqual([{ code, timeoutMs: 2_000 }]);
    expect(result.script).toMatchObject({
      ok: true,
      value: { moved: true },
      driverCalls: 1,
      console: ['hello']
    });
    expect(result.completed).toBe(true);
    expect(result.outcome).toBe('SUCCEEDED');
  });

  it('keeps native PNG attachments and their dimensions', async () => {
    const adapter = new FakeAdapter();
    adapter.run = {
      report: report({ calls: [call('get_window_state')], driverCalls: 1 }),
      images: [{ mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=', width: 350, height: 140 }],
      uncertain: false
    };
    const current = session(adapter);
    current.attach('run-1');
    const result = await current.call(
      { code: 'await cua.getApp("X").getState();', timeoutMs: 1_000 },
      signal()
    );
    if (result.status !== 'COMPLETED') throw new Error('unreachable');
    expect(result.images).toEqual([
      { mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=', width: 350, height: 140 }
    ]);
  });

  it('reports a plain script failure as a completed known failure, not as unknown', async () => {
    const adapter = new FakeAdapter();
    adapter.run = {
      report: report({
        ok: false,
        value: undefined,
        error: {
          kind: 'exception',
          message: 'get_desktop_state is not allowed in scripts',
          code: 'not_allowed',
          op: 'get_desktop_state',
          line: 2,
          driver: { kind: 'exception', code: 'not_allowed' }
        },
        calls: [call('click'), call('get_desktop_state', false)],
        driverCalls: 2
      }),
      images: [],
      uncertain: false
    };
    const current = session(adapter);
    current.attach('run-1');
    const result = await current.call(
      { code: 'await cua.call("get_desktop_state", {});', timeoutMs: 1_000 },
      signal()
    );
    if (result.status !== 'COMPLETED') throw new Error('unreachable');
    // A refusal or a syntax error is known: it must not be labelled unknown.
    expect(result.outcome).toBe('SUCCEEDED');
    expect(result.script?.ok).toBe(false);
    expect(result.script?.calls.map((entry) => `${entry.call}:${entry.ok}`)).toEqual([
      'click:true',
      'get_desktop_state:false'
    ]);
    expect(result.script?.error).toMatchObject({ code: 'not_allowed', line: 2 });
    expect(result.message).toContain('not allowed');
  });

  it('labels only a genuinely unverifiable effect as OUTCOME_UNKNOWN', async () => {
    const adapter = new FakeAdapter();
    adapter.run = {
      report: report({
        ok: false,
        error: {
          kind: 'interrupted',
          message: 'receipt lost',
          code: null,
          op: null,
          line: null,
          driver: null
        }
      }),
      images: [],
      uncertain: true
    };
    const current = session(adapter);
    current.attach('run-1');
    const result = await current.call({ code: 'await cua.sleep(10);', timeoutMs: 1_000 }, signal());
    if (result.status !== 'COMPLETED') throw new Error('unreachable');
    expect(result.outcome).toBe('OUTCOME_UNKNOWN');
    expect(result.completed).toBe(true);
  });

  it('surfaces an adapter-level unknown without inventing a receipt', async () => {
    const adapter = new FakeAdapter();
    adapter.run = new ComputerUseError('COMPUTER_ACTION_UNKNOWN', 'transport lost');
    const current = session(adapter);
    current.attach('run-1');
    await expect(
      current.call({ code: 'await cua.sleep(1);', timeoutMs: 1_000 }, signal())
    ).resolves.toMatchObject({
      status: 'COMPLETED',
      outcome: 'OUTCOME_UNKNOWN',
      message: 'transport lost'
    });
  });

  it('stops dispatching after cancel, awaits the in-flight script, and releases the lease', async () => {
    const adapter = new FakeAdapter();
    let release!: () => void;
    adapter.gate = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    adapter.run = {
      report: report({ calls: [call('click'), call('click')], driverCalls: 2 }),
      images: [],
      uncertain: false
    };
    const lease = new ComputerUseDesktopLeaseService();
    const current = new ComputerUseSessionResources(
      runtimeDirectory,
      lease,
      () => Promise.resolve(),
      () => adapter
    );
    current.attach('run-1');
    const running = await current.call(
      {
        code: 'await cua.call("click", {}); await cua.call("click", {});',
        timeoutMs: 5_000,
        yieldMs: 0
      },
      signal()
    );
    expect(running.status).toBe('RUNNING');
    if (running.status !== 'RUNNING') throw new Error('unreachable');
    await adapter.started.promise;
    await current.wait({ taskId: running.taskId, action: 'cancel', yieldMs: 0 }, signal());
    // The Driver still owns the script; its receipt is awaited, not discarded.
    expect(adapter.scripts).toHaveLength(1);
    release();
    const settled = await current.wait(
      { taskId: running.taskId, action: 'poll', yieldMs: 1_000 },
      signal()
    );
    if (settled.status !== 'COMPLETED') throw new Error('unreachable');
    // The Driver ran the whole script and its receipt keeps both call rows, but
    // `completed` reports the stop: MAR did not dispatch this task to its end.
    expect(settled.completed).toBe(false);
    expect(settled.stopReason).toBe('CANCELLED');
    expect(settled.script?.calls).toHaveLength(2);
    // The next request is accepted again once the previous task settled.
    await current.close();
    expect(adapter.closed).toBe(true);
  });

  it('does not dispatch at all when the stop already arrived during preparation', async () => {
    const adapter = new FakeAdapter();
    const validating = deferred();
    const checked = deferred();
    const current = new ComputerUseSessionResources(
      runtimeDirectory,
      new ComputerUseDesktopLeaseService(),
      () => {
        validating.resolve();
        return checked.promise;
      },
      () => adapter
    );
    current.attach('run-1');
    const running = await current.call(
      { code: 'await cua.sleep(1);', timeoutMs: 1_000, yieldMs: 0 },
      signal()
    );
    await validating.promise;
    await current.wait({ taskId: running.taskId, action: 'cancel', yieldMs: 0 }, signal());
    checked.resolve();
    const result = await current.wait(
      { taskId: running.taskId, action: 'poll', yieldMs: 1_000 },
      signal()
    );
    // Nothing was dispatched, so this is a normal termination rather than an
    // error and not an unknown desktop effect.
    expect(result).toMatchObject({
      status: 'COMPLETED',
      outcome: 'SUCCEEDED',
      completed: false,
      stopReason: 'CANCELLED'
    });
    expect(adapter.scripts).toHaveLength(0);
  });

  it('maps a stop that landed while the Driver was loading to the same result', async () => {
    const adapter = new FakeAdapter();
    const current = session(adapter);
    current.attach('run-1');
    // The adapter proves it stopped before dispatch; the Session reports that as
    // a cancel, not as an unknown desktop effect.
    const loading = deferred();
    adapter.gate = () => loading.promise;
    adapter.run = new ComputerUseError('COMPUTER_STOPPED_BEFORE_DISPATCH', 'stopped');
    const execution = current.call(
      { code: 'await cua.sleep(1);', timeoutMs: 1_000, yieldMs: 0 },
      signal()
    );
    await adapter.started.promise;
    const running = await execution;
    if (running.status !== 'RUNNING') throw new Error('unreachable');
    await current.wait({ taskId: running.taskId, action: 'cancel', yieldMs: 0 }, signal());
    loading.resolve();
    const settled = await current.wait(
      { taskId: running.taskId, action: 'poll', yieldMs: 1_000 },
      signal()
    );
    expect(settled).toMatchObject({
      status: 'COMPLETED',
      outcome: 'SUCCEEDED',
      completed: false,
      stopReason: 'CANCELLED'
    });
  });
});
