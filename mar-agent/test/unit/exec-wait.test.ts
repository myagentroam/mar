import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalAgentHost } from '../../src/host/local-agent-host.js';
import type { LocalProcessExecutor } from '../../src/host/local-process-executor.js';
import type { ToolExecutionContext } from '../../src/sdk/types.js';
import {
  execToolInput,
  execToolDefinition,
  execWaitToolDefinition,
  formatExecResult,
  type ExecResult
} from '../../src/tools/local/exec.js';
import { parseContextGcExecResult } from '../../src/session/context-gc-replacements.js';
import { TOOL_EXECUTION_LIMITS } from '../../src/tools/execution-limits.js';
import { createToolWaitInterrupt } from '../../src/tools/wait.js';

const hosts: LocalAgentHost[] = [];
const children: ChildProcessWithoutNullStreams[] = [];
const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const child of children.splice(0)) child.emit('close', 0, null);
  await Promise.all(hosts.splice(0).map((host) => host.dispose()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const context = (): ToolExecutionContext => ({
  sessionId: 'session',
  executionId: 'first',
  mode: 'run',
  signal: new AbortController().signal
});
const pendingSteer = () => ({ ...context(), waitInterrupt: createToolWaitInterrupt(() => true) });
async function fixture(processExecutor?: LocalProcessExecutor) {
  const root = await mkdtemp(join(tmpdir(), 'mar-exec-wait-'));
  roots.push(root);
  const host = new LocalAgentHost({
    homeDirectory: root,
    workspace: root,
    ...(processExecutor === undefined
      ? {}
      : {
          processExecutor: {
            async spawn(request) {
              const child = await processExecutor.spawn(request);
              children.push(child);
              return child;
            }
          }
        })
  });
  hosts.push(host);
  const call = async (name: string, args: unknown, ctx = context()) =>
    (await host.executeTool({ name, arguments: args }, ctx)).data as ExecResult;
  const startRunning = (command: string) => call('run_command', { command }, pendingSteer());
  return { call, host, startRunning };
}
const command = (script: string) => `"${process.execPath}" -e ${JSON.stringify(script)}`;

describe('run_command_wait', () => {
  it('publishes retained sources before waiting without exposing another session or consuming output', async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null
    });
    const { call, host, startRunning } = await fixture({
      async spawn() {
        return child as unknown as ChildProcessWithoutNullStreams;
      }
    });
    const { processId } = await startRunning('original command');
    const onExecutionSource = vi.fn();
    await expect(
      call(
        'run_command_wait',
        { processId, yieldMs: 0 },
        {
          ...context(),
          sessionId: 'other',
          onExecutionSource
        }
      )
    ).rejects.toMatchObject({ code: 'MAR_AGENT_PROCESS_NOT_FOUND' });
    expect(onExecutionSource).not.toHaveBeenCalled();
    const controller = new AbortController();
    const waiting = call(
      'run_command_wait',
      { processId, yieldMs: 300000 },
      {
        ...context(),
        executionId: 'later',
        signal: controller.signal,
        onExecutionSource
      }
    );
    await vi.waitFor(() =>
      expect(onExecutionSource).toHaveBeenCalledWith({
        kind: 'SHELL',
        inputPresentation: { language: 'bash' },
        text: 'original command',
        cwd: expect.any(String),
        truncated: false
      })
    );
    controller.abort(new Error('stop wait'));
    await expect(waiting).rejects.toThrow('stop wait');
    child.stdout.write('unconsumed');
    child.exitCode = 0;
    child.emit('close', 0, null);
    const completed = await host.executeTool(
      { name: 'run_command_wait', arguments: { processId } },
      context()
    );
    expect(completed.data).toMatchObject({ stdout: 'unconsumed' });
    onExecutionSource.mockClear();
    const cached = await call(
      'run_command_wait',
      { processId, yieldMs: 0 },
      { ...context(), onExecutionSource }
    );
    expect(cached.cached).toBe(true);
    expect(onExecutionSource).toHaveBeenCalledWith(completed.eventData!.executionSource);
  });

  it.each(['before cache', 'during publication', 'evicted during publication'] as const)(
    'resolves a poll arriving at terminal collection: %s',
    async (timing) => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null as number | null
      });
      const { call, startRunning } = await fixture({
        async spawn() {
          return child as unknown as ChildProcessWithoutNullStreams;
        }
      });
      const { processId } = await startRunning('fixture');
      const older = call('run_command_wait', { processId });
      const close = () => {
        child.stdout.write('terminal');
        child.exitCode = 0;
        child.emit('close', 0, null);
      };
      if (timing === 'before cache') {
        close();
        const newer = call('run_command_wait', { processId });
        const results = await Promise.all([older, newer]);
        for (const result of results)
          expect(result).toMatchObject({
            status: 'completed',
            waitOutcome: 'completion',
            stdout: 'terminal'
          });
        expect(results.filter((result) => result.cached)).toHaveLength(1);
        return;
      }
      let resume!: () => void;
      const sourceGate = new Promise<void>((resolve) => (resume = resolve));
      const onExecutionSource = vi.fn(() => sourceGate);
      const newer = call('run_command_wait', { processId }, { ...context(), onExecutionSource });
      void newer.catch(() => {});
      try {
        await vi.waitFor(() => expect(onExecutionSource).toHaveBeenCalledOnce());
        close();
        await expect(older).resolves.toMatchObject({
          status: 'completed',
          waitOutcome: 'completion',
          stdout: 'terminal'
        });
        if (timing === 'evicted during publication')
          await call('run_command_wait', { action: 'cancel', processId });
      } finally {
        resume();
      }
      if (timing === 'evicted during publication')
        await expect(newer).rejects.toMatchObject({ code: 'MAR_AGENT_PROCESS_NOT_FOUND' });
      else
        await expect(newer).resolves.toMatchObject({
          status: 'completed',
          waitOutcome: 'completion',
          cached: true,
          stdout: 'terminal',
          exitCode: 0
        });
    }
  );

  it('reports cumulative display snapshots across successive polls', async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null
    });
    const { host } = await fixture({
      async spawn() {
        return child as unknown as ChildProcessWithoutNullStreams;
      }
    });
    const first = await host.executeTool(
      { name: 'run_command', arguments: { command: 'fixture', yieldMs: 0 } },
      pendingSteer()
    );
    const processId = (first.data as ExecResult).processId;
    child.stdout.write('first');
    const poll1 = await host.executeTool(
      { name: 'run_command_wait', arguments: { processId, yieldMs: 0 } },
      pendingSteer()
    );
    child.stdout.write(' second');
    const poll2 = await host.executeTool(
      { name: 'run_command_wait', arguments: { processId, yieldMs: 0 } },
      pendingSteer()
    );
    expect(poll1.eventData).toMatchObject({ displayOutput: { stdout: 'first' } });
    expect(poll2.eventData).toMatchObject({ displayOutput: { stdout: 'first second' } });
    expect(poll2.data).toMatchObject({ stdout: ' second' });
    expect(poll2.eventData).toMatchObject({
      executionSource: { kind: 'SHELL', text: 'fixture', truncated: false }
    });
    expect(poll2.data).not.toHaveProperty('executionSource');
    child.exitCode = 0;
    child.emit('close', 0, null);
  });

  it('includes process start errors in the public display tail', async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null
    });
    const { host } = await fixture({
      async spawn() {
        return child as unknown as ChildProcessWithoutNullStreams;
      }
    });
    const first = await host.executeTool(
      { name: 'run_command', arguments: { command: 'fixture', yieldMs: 0 } },
      pendingSteer()
    );
    child.emit('error', new Error('Unable to start fixture'));
    child.exitCode = 1;
    child.emit('close', 1, null);
    const result = await host.executeTool(
      {
        name: 'run_command_wait',
        arguments: { processId: (first.data as ExecResult).processId, yieldMs: 1000 }
      },
      context()
    );
    expect(result.eventData).toMatchObject({
      displayOutput: { stderr: 'Unable to start fixture' }
    });
  });

  it('replays display tails in cached events without adding them to model or guest data', async () => {
    const { host } = await fixture();
    const started = await host.executeTool(
      {
        name: 'run_command',
        arguments: {
          command: command("process.stdout.write('中'.repeat(4000) + 'END')"),
          yieldMs: 10000
        }
      },
      context()
    );
    const result = started.data as ExecResult;
    expect(result).not.toHaveProperty('displayOutput');
    expect(started.content).not.toContain('displayOutput');
    const display = started.eventData?.displayOutput as {
      stdout: string;
      stdoutDroppedBytes: number;
    };
    expect(display.stdout.endsWith('END')).toBe(true);
    expect(display.stdout).not.toContain('\ufffd');
    expect(display.stdoutDroppedBytes).toBeGreaterThan(0);
    const cached = await host.executeTool(
      {
        name: 'run_command_wait',
        arguments: { processId: result.processId, yieldMs: 0 }
      },
      context()
    );
    expect(cached.data).toMatchObject({ cached: true });
    expect(cached.eventData?.displayOutput).toEqual(display);
    expect(cached.data).not.toHaveProperty('displayOutput');
  });

  it.each(['stdout', 'stderr'] as const)(
    'returns buffered %s with a pending steer, without treating output as completion or replaying it',
    async (stream) => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null as number | null
      });
      const { call, startRunning } = await fixture({
        async spawn() {
          return child as unknown as ChildProcessWithoutNullStreams;
        }
      });
      try {
        const started = await startRunning('ignored');
        child[stream].write('ready');
        const ctx = { ...context(), waitInterrupt: createToolWaitInterrupt(() => true) };
        expect(
          await call('run_command_wait', { processId: started.processId, yieldMs: 300000 }, ctx)
        ).toMatchObject({
          status: 'running',
          waitOutcome: 'interrupted',
          reason: 'steer',
          [stream]: 'ready'
        });
        expect(
          await call('run_command_wait', { processId: started.processId, yieldMs: 300000 }, ctx)
        ).toMatchObject({
          status: 'running',
          waitOutcome: 'interrupted',
          reason: 'steer',
          [stream]: ''
        });
      } finally {
        child.exitCode = 0;
        child.emit('close', 0, null);
      }
    }
  );

  it.each(['run_command', 'run_command_wait'])(
    'aggregates output throughout the %s wait while publishing live snapshots without consuming it',
    async (name) => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null as number | null
      });
      const { call, startRunning } = await fixture({
        async spawn() {
          return child as unknown as ChildProcessWithoutNullStreams;
        }
      });
      const started = name === 'run_command_wait' ? await startRunning('fixture') : undefined;
      vi.useFakeTimers();
      const snapshots: unknown[] = [];
      const ctx = {
        ...context(),
        onOutput: async (output: unknown) => {
          snapshots.push(output);
        }
      };
      let settled = false;
      const waiting = call(
        name,
        name === 'run_command'
          ? { command: 'fixture', yieldMs: 1000 }
          : { processId: started!.processId, yieldMs: 1000 },
        ctx
      ).then((result) => {
        settled = true;
        return result;
      });
      await vi.waitFor(() => expect(child.stdout.listenerCount('data')).toBe(1));
      await vi.advanceTimersByTimeAsync(0);
      child.stdout.write('first');
      await vi.advanceTimersByTimeAsync(100);
      expect(settled).toBe(false);
      expect(snapshots).toContainEqual(expect.objectContaining({ stdout: 'first', stderr: '' }));
      child.stderr.write('warning');
      child.stdout.write('-second');
      await vi.advanceTimersByTimeAsync(100);
      expect(settled).toBe(false);
      expect(snapshots.at(-1)).toMatchObject({
        mode: 'delta',
        stdout: '-second',
        stderr: 'warning',
        displayOutput: { stdout: 'first-second', stderr: 'warning' }
      });
      child.exitCode = 0;
      child.emit('exit', 0, null);
      child.stdout.write('-tail');
      await vi.advanceTimersByTimeAsync(20);
      expect(settled).toBe(false);
      child.emit('close', 0, null);
      expect(await waiting).toMatchObject({
        status: 'completed',
        waitOutcome: 'completion',
        stdout: 'first-second-tail',
        stderr: 'warning',
        exitCode: 0
      });
      const count = snapshots.length;
      await vi.advanceTimersByTimeAsync(5000);
      expect(snapshots).toHaveLength(count);
    }
  );

  it('keeps a fixed poll deadline despite output, then returns only new bounded output on the next poll', async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null
    });
    const { call, startRunning } = await fixture({
      async spawn() {
        return child as unknown as ChildProcessWithoutNullStreams;
      }
    });
    const started = await startRunning('fixture');
    vi.useFakeTimers();
    const onOutput = vi.fn(async () => {});
    const waiting = call(
      'run_command_wait',
      { processId: started.processId, yieldMs: 1000 },
      { ...context(), onOutput }
    );
    for (let i = 0; i < 10; i++) {
      child.stdout.write('🙂'.repeat(5000));
      await vi.advanceTimersByTimeAsync(100);
    }
    await vi.advanceTimersByTimeAsync(9000);
    const result = await waiting;
    expect(result).toMatchObject({
      status: 'running',
      waitOutcome: 'timeout',
      stdoutBytes: 200000,
      truncated: false
    });
    expect(result.stdout).toBe('🙂'.repeat(50000));
    expect(onOutput.mock.calls.length).toBeLessThanOrEqual(10);
    expect(onOutput.mock.calls.length).toBeGreaterThan(0);
    for (const [snapshot] of onOutput.mock.calls as unknown as [ExecResult][]) {
      expect(Buffer.byteLength(snapshot.stdout)).toBeLessThanOrEqual(
        TOOL_EXECUTION_LIMITS.execProgressMaxOutputBytes
      );
      expect(snapshot.stdout).not.toContain('�');
      expect(snapshot.truncated).toBe(true);
      expect(snapshot).toMatchObject({
        mode: 'snapshot',
        displayOutput: { stdoutDroppedBytes: expect.any(Number) }
      });
    }
    child.stdout.write('next');
    child.exitCode = 0;
    child.emit('close', 0, null);
    expect(
      await call('run_command_wait', { processId: started.processId, yieldMs: 0 })
    ).toMatchObject({
      stdout: 'next',
      waitOutcome: 'completion'
    });
  });

  it.each([true, false])(
    'supersedes an older poll without consuming output (new poll streams: %s)',
    async (streams) => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null as number | null
      });
      const { call, startRunning } = await fixture({
        async spawn() {
          return child as unknown as ChildProcessWithoutNullStreams;
        }
      });
      const { processId } = await startRunning('fixture');
      vi.useFakeTimers();
      const interval = TOOL_EXECUTION_LIMITS.execProgressIntervalMs;
      const olderOutput = vi.fn(async () => {});
      const olderResult = vi.fn();
      const older = call(
        'run_command_wait',
        { processId },
        { ...context(), onOutput: olderOutput }
      );
      void older.then(olderResult, olderResult);
      await vi.advanceTimersByTimeAsync(0);
      child.stdout.write('before');
      const skippedOutput = vi.fn(async () => {});
      await expect(
        call('run_command_wait', { processId }, { ...pendingSteer(), onOutput: skippedOutput })
      ).resolves.toMatchObject({
        status: 'running',
        waitOutcome: 'interrupted',
        reason: 'steer',
        stdout: ''
      });
      await vi.advanceTimersByTimeAsync(interval);
      expect(skippedOutput).not.toHaveBeenCalled();
      expect(olderOutput).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ mode: 'delta', stdout: 'before' })
      );
      child.stdout.write('-queued');
      const newestOutput = vi.fn(async () => {});
      const newest = call(
        'run_command_wait',
        { processId },
        { ...context(), ...(streams ? { onOutput: newestOutput } : {}) }
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(olderResult).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          processId,
          status: 'running',
          waitOutcome: 'interrupted',
          reason: 'superseded',
          stdout: '',
          stderr: ''
        })
      );
      child.stdout.write('-new');
      await vi.advanceTimersByTimeAsync(interval);
      expect(olderOutput).toHaveBeenCalledTimes(1);
      if (streams)
        expect(newestOutput).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ mode: 'snapshot', stdout: 'before-queued-new' })
        );

      child.exitCode = 0;
      child.emit('close', 0, null);
      await expect(newest).resolves.toMatchObject({
        status: 'completed',
        waitOutcome: 'completion',
        stdout: 'before-queued-new',
        exitCode: 0
      });
    }
  );

  it('resynchronizes after slow-consumer frame overflow with the contiguous display tail', async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null
    });
    const { call, startRunning } = await fixture({
      async spawn() {
        return child as unknown as ChildProcessWithoutNullStreams;
      }
    });
    const started = await startRunning('fixture');
    vi.useFakeTimers();
    let release!: () => void;
    const onOutput = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          })
      )
      .mockImplementation(async () => {});
    const waiting = call(
      'run_command_wait',
      { processId: started.processId, yieldMs: 5000 },
      { ...context(), onOutput }
    );
    await vi.advanceTimersByTimeAsync(0);
    child.stdout.write('old');
    await vi.advanceTimersByTimeAsync(100);
    expect(onOutput).toHaveBeenCalledTimes(1);
    child.stdout.write('x'.repeat(50_000) + 'TAIL');
    child.stderr.write('warning');
    release();
    await vi.advanceTimersByTimeAsync(200);
    expect(onOutput).toHaveBeenCalledTimes(2);
    expect(onOutput.mock.calls[1]?.[0]).toMatchObject({
      mode: 'snapshot',
      truncated: true,
      stdout: expect.stringMatching(/TAIL$/u),
      stderr: 'warning',
      displayOutput: { stdout: expect.stringMatching(/TAIL$/u), stderr: 'warning' }
    });
    expect(onOutput.mock.calls[1]?.[0].stdout).not.toContain('old');
    child.exitCode = 0;
    child.emit('close', 0, null);
    await waiting;
  });

  it.each(['cancel', 'steer'] as const)(
    'coalesces slow display observers and releases a %s wait without losing output',
    async (reason) => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null as number | null
      });
      const { call, startRunning } = await fixture({
        async spawn() {
          return child as unknown as ChildProcessWithoutNullStreams;
        }
      });
      const started = await startRunning('fixture');
      vi.useFakeTimers();
      let release!: () => void;
      const onOutput = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          })
      );
      const abort = new AbortController();
      let pending = false;
      const waitInterrupt = createToolWaitInterrupt(() => pending);
      const waiting = call(
        'run_command_wait',
        { processId: started.processId, yieldMs: 10000 },
        { ...context(), signal: abort.signal, waitInterrupt, onOutput }
      );
      const result =
        reason === 'cancel' ? expect(waiting).rejects.toThrow('stop waiting') : waiting;
      child.stdout.write('first');
      await vi.advanceTimersByTimeAsync(100);
      for (let i = 0; i < 10; i++) {
        child.stdout.write('.');
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(onOutput).toHaveBeenCalledTimes(1);
      if (reason === 'cancel') abort.abort(new Error('stop waiting'));
      else {
        pending = true;
        waitInterrupt.notify();
      }
      const output = await result;
      if (reason === 'steer')
        expect(output).toMatchObject({
          waitOutcome: 'interrupted',
          reason: 'steer',
          stdout: 'first..........'
        });
      release();
      await vi.advanceTimersByTimeAsync(1000);
      expect(onOutput).toHaveBeenCalledTimes(1);
      expect(
        await call('run_command_wait', { processId: started.processId }, pendingSteer())
      ).toMatchObject({
        stdout: reason === 'cancel' ? 'first..........' : '',
        status: 'running'
      });
      child.exitCode = 0;
      child.emit('close', 0, null);
    }
  );

  it.each(['slow', 'rejected'] as const)(
    'does not extend a wait deadline or fail a process for a %s display observer',
    async (delivery) => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null as number | null
      });
      const { call, startRunning } = await fixture({
        async spawn() {
          return child as unknown as ChildProcessWithoutNullStreams;
        }
      });
      const started = await startRunning('fixture');
      vi.useFakeTimers();
      let release = () => {};
      const onOutput = vi.fn(() =>
        delivery === 'rejected'
          ? Promise.reject(new Error('display unavailable'))
          : new Promise<void>((resolve) => {
              release = resolve;
            })
      );
      const waiting = call(
        'run_command_wait',
        { processId: started.processId, yieldMs: 1000 },
        { ...context(), onOutput }
      );
      child.stdout.write('progress');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await waiting).toMatchObject({
        status: 'running',
        waitOutcome: 'timeout',
        stdout: 'progress'
      });
      release();
      child.stdout.write('tail');
      child.exitCode = 7;
      child.emit('close', 7, null);
      expect(
        await call('run_command_wait', { processId: started.processId, yieldMs: 1000 })
      ).toMatchObject({
        status: 'completed',
        waitOutcome: 'completion',
        stdout: 'tail',
        exitCode: 7
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(onOutput).toHaveBeenCalledTimes(1);
    }
  );

  it('floors zero waits and distinguishes timeout, steer, and terminal replay', async () => {
    const { call } = await fixture();
    let pending = false;
    const waitInterrupt = createToolWaitInterrupt(vi.fn(() => pending));
    const ctx = { ...context(), waitInterrupt };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const starting = call(
      'run_command',
      {
        command: command(
          "process.stdin.once('data', () => process.exit(0)); process.stdin.resume();"
        ),
        yieldMs: 0
      },
      ctx
    );
    await vi.waitFor(() => expect(waitInterrupt.pending).toHaveBeenCalled());
    await vi.advanceTimersToNextTimerAsync();
    const initial = await starting;
    expect(initial).toMatchObject({ status: 'running', waitOutcome: 'timeout' });
    const processId = initial.processId;
    const polled = vi.fn();
    const polling = call('run_command_wait', { processId, yieldMs: 0 }, ctx).then(polled);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(polled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await polling;
    expect(polled).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'running',
        waitOutcome: 'timeout'
      })
    );
    pending = true;
    waitInterrupt.notify();
    const interrupted = await call('run_command_wait', { processId, yieldMs: 300000 }, ctx);
    expect(interrupted).toMatchObject({
      processId,
      status: 'running',
      waitOutcome: 'interrupted',
      reason: 'steer'
    });
    expect(ctx.signal.aborted).toBe(false);
    const written = await call(
      'run_command_wait',
      { processId, action: 'write', data: 'finish' },
      ctx
    );
    expect(written).not.toHaveProperty('waitOutcome');
    pending = false;
    vi.useRealTimers();
    const final = await call('run_command_wait', { processId, yieldMs: 10000 }, ctx);
    expect(final).toMatchObject({ status: 'completed', waitOutcome: 'completion', exitCode: 0 });
    expect(final).not.toHaveProperty('reason');
    pending = true;
    expect(await call('run_command_wait', { processId, yieldMs: 10000 }, ctx)).toMatchObject({
      status: 'completed',
      waitOutcome: 'completion',
      cached: true
    });
    expect(await call('run_command_wait', { processId, yieldMs: 0 }, ctx)).toMatchObject({
      status: 'completed',
      waitOutcome: 'completion',
      cached: true
    });
  });

  it.each([
    {},
    { status: 'running' as const, stdoutBytes: 100, stderrBytes: 50 },
    { status: 'cancelled' as const, cached: true },
    { stderr: 'warning', stderrBytes: 7 },
    { stdout: '中文🙂', stdoutBytes: 10 },
    { truncated: true, stdoutBytes: 100, stdoutDroppedBytes: 93 }
  ])('shares compact model output without changing process or GC facts: %j', (overrides) => {
    const original: ExecResult = {
      status: 'completed',
      processId: 'process',
      stdout: 'example',
      stderr: '',
      exitCode: 0,
      truncated: false,
      stdoutBytes: 7,
      stderrBytes: 0,
      stdoutDroppedBytes: 0,
      stderrDroppedBytes: 0,
      cached: false,
      ...overrides
    };
    const snapshot = structuredClone(original);
    const formatted = formatExecResult(original);
    const visible = JSON.parse(formatted.content);
    expect(formatted.data).toBe(original);
    expect(original).toEqual(snapshot);
    expect(visible).toMatchObject({
      status: original.status,
      processId: 'process',
      stdout: original.stdout
    });
    expect(visible).not.toHaveProperty('stderrDroppedBytes');
    expect(visible.stderr).toBe(original.stderr || undefined);
    expect(visible.cached).toBe(original.cached || undefined);
    if (!original.truncated) expect(visible).not.toHaveProperty('truncated');
    if (original.truncated || original.stdoutBytes !== Buffer.byteLength(original.stdout))
      expect(visible.stdoutBytes).toBe(original.stdoutBytes);
    else expect(visible).not.toHaveProperty('stdoutBytes');
    const { cached: _cached, ...facts } = original;
    expect(parseContextGcExecResult(formatted.content)).toMatchObject(facts);
  });

  it.each(['stderr', 'truncated', 'stdoutBytes', 'stdoutDroppedBytes'])(
    'does not replace an invalid declared %s with a compact-output default',
    (field) => {
      expect(
        parseContextGcExecResult(
          JSON.stringify({ status: 'completed', stdout: 'example', [field]: null })
        )
      ).toBeUndefined();
    }
  );

  it('requires exact cumulative byte counts for truncated exec output', () => {
    expect(
      parseContextGcExecResult(
        JSON.stringify({ status: 'completed', stdout: 'example', truncated: true })
      )
    ).toBeUndefined();
  });

  it.each([undefined, null])(
    'keeps a direct process running past the former default timeout when timeoutMs is %s',
    async (timeoutMs) => {
      const { call } = await fixture();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        let started: ExecResult | undefined;
        const starting = call(
          'run_command',
          {
            command: command('process.stdin.resume()'),
            ...(timeoutMs === undefined ? {} : { timeoutMs })
          },
          pendingSteer()
        ).then((result) => {
          started = result;
        });
        await vi.waitFor(() => expect(started).toBeDefined(), { timeout: 5000 });
        await starting;
        expect(started!.status).toBe('running');
        await vi.advanceTimersByTimeAsync(120_001);
        expect(
          await call(
            'run_command_wait',
            { processId: started!.processId, yieldMs: 0 },
            { ...pendingSteer(), executionId: 'second' }
          )
        ).toMatchObject({ status: 'running' });
        vi.useRealTimers();
        expect(
          await call('run_command_wait', { processId: started!.processId, action: 'cancel' })
        ).toMatchObject({ status: 'cancelled' });
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('terminates only at an explicit process timeout even when the poll window is longer', async () => {
    const { call } = await fixture();
    const started = await call(
      'run_command',
      {
        command: command('process.stdin.resume()'),
        yieldMs: 0,
        timeoutMs: 250
      },
      pendingSteer()
    );
    expect(started.status).toBe('running');
    const result = await call('run_command_wait', {
      processId: started.processId,
      yieldMs: 10_000
    });
    expect(result.status).toBe('cancelled');
    expect(
      await call('run_command_wait', { processId: started.processId, yieldMs: 0 })
    ).toMatchObject({
      status: 'cancelled',
      cached: true
    });
  });

  it.each([
    { label: '30-second default', options: {}, expected: 30_000 },
    { label: '10-second floor', options: { yieldMs: 0 }, expected: 10_000 }
  ])('honors the $label for the initial exec wait', async ({ options, expected }) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null
    });
    const { call } = await fixture({
      spawn: async () => child as unknown as ChildProcessWithoutNullStreams
    });
    vi.useFakeTimers();
    const settled = vi.fn();
    const waiting = Promise.withResolvers<void>();
    const start = call(
      'run_command',
      { command: 'fixture', ...options },
      {
        ...context(),
        waitInterrupt: {
          pending: () => false,
          subscribe: () => {
            waiting.resolve();
            return () => {};
          }
        }
      }
    );
    void start.then(settled, settled);
    await Promise.race([waiting.promise, start]);
    await vi.advanceTimersByTimeAsync(expected - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith(
      expect.objectContaining({
        processId: expect.any(String),
        status: 'running',
        waitOutcome: 'timeout'
      })
    );
  });

  it('uses the same default and range for start and poll', () => {
    expect(execToolDefinition.inputSchema.properties.timeoutMs).toMatchObject({
      maximum: TOOL_EXECUTION_LIMITS.execMaxTimeoutMs,
      description: expect.stringContaining('Omitted means no process timeout')
    });
    expect(execToolDefinition.inputSchema.properties.timeoutMs).not.toHaveProperty('default');
    expect(execToolDefinition.inputSchema.properties.yieldMs).toMatchObject({
      default: 30_000,
      minimum: 0,
      maximum: 600_000,
      description: expect.stringContaining('floor: 10000')
    });
    expect(execWaitToolDefinition.allowedCallers).toEqual(['direct', 'programmatic']);
    expect(execWaitToolDefinition.inputSchema).toMatchObject({
      required: ['processId'],
      properties: {
        yieldMs: {
          default: 30_000,
          minimum: 0,
          maximum: 600_000,
          description: expect.stringContaining('Values below 10000 are treated as 10000.')
        }
      }
    });
    expect(execToolInput('run_command_wait', { processId: 'p' })).toEqual({
      action: 'poll',
      processId: 'p',
      yieldMs: 30_000
    });
    expect(execToolInput('run_command_wait', { processId: 'p', yieldMs: null })).toEqual({
      action: 'poll',
      processId: 'p',
      yieldMs: 30_000
    });
    for (const yieldMs of [10_000, 60_000])
      expect(execToolInput('run_command_wait', { processId: 'p', yieldMs })).toEqual({
        action: 'poll',
        processId: 'p',
        yieldMs
      });
    expect(execToolInput('run_command_wait', { processId: 'p', yieldMs: 600_000 })).toEqual({
      action: 'poll',
      processId: 'p',
      yieldMs: 600_000
    });
  });

  it('waits by default, writes stdin and shares terminal snapshots across executions', async () => {
    const { call, startRunning } = await fixture();
    const started = await startRunning(
      command('process.stdin.once("data", d => { process.stdout.write(d); process.exit(0); });')
    );
    const processId = started.processId;
    expect(started.status).toBe('running');
    await call('run_command_wait', { action: 'write', processId, data: 'hello\n' });
    let result: ExecResult;
    let output = '';
    do {
      result = await call('run_command_wait', { processId });
      output += result.stdout;
    } while (result.status === 'running');
    expect(output).toBe('hello\n');
    expect(result.exitCode).toBe(0);
    expect(
      await call('run_command_wait', { processId }, { ...context(), executionId: 'second' })
    ).toMatchObject({ cached: true, stdout: 'hello\n' });
    await expect(
      call('run_command_wait', { processId }, { ...context(), sessionId: 'other' })
    ).rejects.toMatchObject({ code: 'MAR_AGENT_PROCESS_NOT_FOUND' });
    await call('run_command_wait', { processId, action: 'cancel' });
    await expect(call('run_command_wait', { processId })).rejects.toMatchObject({
      code: 'MAR_AGENT_PROCESS_NOT_FOUND'
    });
  });

  it('returns a stdin write error without terminating a running process', async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new Writable({
        write(_chunk, _encoding, done) {
          done(Object.assign(new Error('Fixture input pipe failed.'), { code: 'EPIPE' }));
        }
      }),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null
    });
    const { call, startRunning } = await fixture({
      async spawn() {
        return child as unknown as ChildProcessWithoutNullStreams;
      }
    });
    const { processId } = await startRunning('fixture');
    const input = { processId, action: 'write', data: 'fixture input' };
    await expect(call('run_command_wait', input)).rejects.toMatchObject({
      code: 'MAR_AGENT_PROCESS_IO_FAILED',
      details: { reasonCode: 'EPIPE' }
    });
    await expect(call('run_command_wait', input)).rejects.toMatchObject({
      code: 'MAR_AGENT_PROCESS_IO_FAILED'
    });
    child.stdout.write('still running');
    await expect(call('run_command_wait', { processId }, pendingSteer())).resolves.toMatchObject({
      status: 'running',
      stdout: 'still running'
    });
  });

  it('cancels the stdin write wait without resubmitting input or stopping the process', async () => {
    const dispatched = Promise.withResolvers<(error?: Error) => void>();
    const write = vi.fn((_chunk, _encoding, done) => dispatched.resolve(done));
    const child = Object.assign(new EventEmitter(), {
      stdin: new Writable({ write }),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null
    });
    const { call, startRunning } = await fixture({
      async spawn() {
        return child as unknown as ChildProcessWithoutNullStreams;
      }
    });
    const { processId } = await startRunning('fixture');
    const controller = new AbortController();
    const waiting = call(
      'run_command_wait',
      { processId, action: 'write', data: 'fixture input' },
      { ...context(), signal: controller.signal }
    );
    const done = await dispatched.promise;
    const rejection = expect(waiting).rejects.toThrow('cancel write wait');
    controller.abort(new Error('cancel write wait'));
    try {
      await rejection;
    } finally {
      done(new Error('Late fixture input failure.'));
    }
    expect(write).toHaveBeenCalledTimes(1);
    await expect(call('run_command_wait', { processId }, pendingSteer())).resolves.toMatchObject({
      status: 'running'
    });
  });

  it('aborting a wait keeps the process alive; explicit cancel terminates it', async () => {
    const { call, startRunning } = await fixture();
    const { processId } = await startRunning(command('setInterval(() => {}, 1000)'));
    const abort = new AbortController();
    const waiting = call('run_command_wait', { processId }, { ...context(), signal: abort.signal });
    abort.abort(new Error('stop waiting'));
    await expect(waiting).rejects.toThrow('stop waiting');
    expect(await call('run_command_wait', { processId }, pendingSteer())).toMatchObject({
      status: 'running'
    });
    expect(await call('run_command_wait', { processId, action: 'cancel' })).toMatchObject({
      status: 'cancelled'
    });
  });

  it('ignores an undeclared legacy start action while executing the declared command', async () => {
    const { call } = await fixture();
    let result = await call('run_command', {
      action: 'start',
      command: command('process.stdout.write("compatible start")'),
      yieldMs: 0
    });
    let output = result.stdout ?? '';
    while (result.status === 'running') {
      result = await call('run_command_wait', { processId: result.processId });
      output += result.stdout ?? '';
    }
    expect(result).toMatchObject({ status: 'completed', exitCode: 0 });
    expect(output).toBe('compatible start');
  });

  it.each([{ command: 'echo no' }, { cwd: '.' }, { timeoutMs: 1000 }])(
    'ignores undeclared wait fields %j without bypassing process lookup',
    async (extra) => {
      const { call } = await fixture();
      await expect(
        call('run_command_wait', { processId: 'missing', ...extra })
      ).rejects.toMatchObject({
        code: 'MAR_AGENT_PROCESS_NOT_FOUND'
      });
    }
  );

  it.each([
    ['run_command', { action: 'poll', processId: 'missing' }],
    ['run_command_wait', { processId: 'missing', action: 'start' }],
    ['run_command_wait', { processId: 'missing', action: 'write' }],
    ['run_command_wait', {}]
  ])('rejects invalid %s input %j', async (name, args) => {
    const { call } = await fixture();
    await expect(call(name as string, args)).rejects.toMatchObject({
      code: 'MAR_AGENT_TOOL_INPUT_INVALID'
    });
  });
});
