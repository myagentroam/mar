import { EventEmitter } from 'node:events';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExecTool } from '../../src/host/local-exec-tool.js';
import { TOOL_EXECUTION_LIMITS } from '../../src/tools/execution-limits.js';
import { WorkspacePathResolver } from '../../src/tools/shared/path-resolver.js';
import { createToolWaitInterrupt } from '../../src/tools/wait.js';

const stopWaiting = createToolWaitInterrupt(() => true);

const fixtures: Array<{ tool: ExecTool; root: string; close: () => void }> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const { tool, root, close } of fixtures.splice(0)) {
    close();
    await tool.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

async function fixture(maxProcesses = 2) {
  const root = await mkdtemp(join(tmpdir(), 'mar-exec-retention-'));
  const children: Array<ReturnType<typeof child>> = [];
  let onSpawn: ((child: ReturnType<typeof child>) => void) | undefined;
  function child() {
    const state = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null
    });
    const exit = (code = 0) => {
      state.exitCode = code;
      state.emit('exit', code, null);
    };
    let closed = false;
    const close = (code = 0) => {
      if (closed) return;
      closed = true;
      state.exitCode = code;
      state.emit('close', code, null);
    };
    return { state, exit, close };
  }
  const tool = new ExecTool(new WorkspacePathResolver(root), 16, maxProcesses, {}, undefined, {
    async spawn() {
      const next = child();
      children.push(next);
      const notify = onSpawn;
      onSpawn = undefined;
      notify?.(next);
      return next.state as unknown as ChildProcessWithoutNullStreams;
    }
  });
  fixtures.push({
    tool,
    root,
    close: () => {
      for (const current of children) {
        current.close(current.state.exitCode ?? 0);
        current.state.stdin.destroy();
        current.state.stdout.destroy();
        current.state.stderr.destroy();
      }
    }
  });
  const owner = { sessionId: 'parent', executionId: 'first' };
  const start = async (sessionId = owner.sessionId, timeoutMs?: number) => {
    const result = await tool.execute(
      { command: 'fixture', ...(timeoutMs === undefined ? {} : { timeoutMs }) },
      undefined,
      {
        ...owner,
        sessionId
      },
      stopWaiting
    );
    return { result, ...children.at(-1)! };
  };
  return {
    tool,
    owner,
    start,
    onNextSpawn: (notify: NonNullable<typeof onSpawn>) => {
      onSpawn = notify;
    }
  };
}

describe('uncollected exec terminal results', () => {
  it('preserves replay when a process closes during an attached input write', async () => {
    const { tool, owner, start } = await fixture();
    const {
      state,
      close,
      result: { processId }
    } = await start();
    state.stdin.cork();
    const write = tool.execute({ action: 'write', processId, data: 'input' }, undefined, owner);
    state.stdout.write('last output');
    close();
    state.stdin.uncork();
    expect(await write).toMatchObject({ status: 'completed', stdout: 'last output' });
    expect(await tool.execute({ action: 'poll', processId }, undefined, owner)).toMatchObject({
      cached: true,
      stdout: 'last output'
    });
  });

  it('streams decoded exec chunks independently of progress and retained output limits', async () => {
    const { tool, owner, onNextSpawn } = await fixture();
    const chunks: unknown[] = [];
    const text = 'x'.repeat(9000);
    onNextSpawn(({ state, close }) =>
      setImmediate(() => {
        const bytes = Buffer.from('🌏');
        state.stdout.write(bytes.subarray(0, 2));
        state.stderr.write('warning');
        state.stdout.write(bytes.subarray(2));
        state.stdout.write(text);
        close();
      })
    );
    const result = await tool.execute(
      { command: 'fixture' },
      undefined,
      owner,
      undefined,
      async () => {},
      undefined,
      (chunk) => chunks.push(chunk)
    );
    expect(chunks).toEqual([
      { channel: 'stderr', text: 'warning' },
      { channel: 'stdout', text: '🌏' },
      { channel: 'stdout', text }
    ]);
    expect(result).toMatchObject({
      status: 'completed',
      truncated: true,
      stderr: 'warning',
      stdoutBytes: 9004
    });
  });

  it('detaches the data tap when the initial wait ends without draining a retained process', async () => {
    const { tool, owner, onNextSpawn } = await fixture();
    const child = Promise.withResolvers<Parameters<Parameters<typeof onNextSpawn>[0]>[0]>();
    onNextSpawn(child.resolve);
    const emit = vi.fn();
    const started = await tool.execute(
      { command: 'fixture' },
      undefined,
      owner,
      stopWaiting,
      undefined,
      undefined,
      emit
    );
    const { state, close } = await child.promise;
    state.stdout.write('later');
    close();
    expect(emit).not.toHaveBeenCalled();
    expect(
      await tool.execute({ action: 'poll', processId: started.processId }, undefined, owner)
    ).toMatchObject({ status: 'completed', stdout: 'later' });
  });

  it('keeps the first terminal result beyond replay TTL, then expires replay without renewal', async () => {
    const { tool, owner, start } = await fixture();
    const running = await start();
    running.state.stdout.write('early');
    expect(
      await tool.execute(
        { action: 'poll', processId: running.result.processId },
        undefined,
        owner,
        stopWaiting
      )
    ).toMatchObject({ status: 'running', stdout: 'early' });
    vi.useFakeTimers();
    running.state.stdout.write('late');
    running.state.stderr.write('failure');
    running.close(3);
    await vi.advanceTimersByTimeAsync(TOOL_EXECUTION_LIMITS.execCompletedRetentionMs + 1);
    expect(tool.listSessionResources(owner.sessionId)).toEqual([
      expect.objectContaining({ processId: running.result.processId, status: 'completed' })
    ]);
    const poll = (sessionId = owner.sessionId) =>
      tool.execute({ action: 'poll', processId: running.result.processId }, undefined, {
        sessionId,
        executionId: 'later'
      });
    await expect(poll('other')).rejects.toMatchObject({ code: 'MAR_AGENT_PROCESS_NOT_FOUND' });
    await expect(
      tool.execute(
        { action: 'write', processId: running.result.processId, data: 'not accepted' },
        undefined,
        owner
      )
    ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' });
    expect(await poll()).toMatchObject({
      status: 'completed',
      stdout: 'late',
      stderr: 'failure',
      exitCode: 3
    });
    await vi.advanceTimersByTimeAsync(TOOL_EXECUTION_LIMITS.execCompletedRetentionMs - 1);
    expect(await poll()).toMatchObject({ stdout: 'earlylate', exitCode: 3, cached: true });
    await vi.advanceTimersByTimeAsync(1);
    await expect(poll()).rejects.toMatchObject({ code: 'MAR_AGENT_PROCESS_NOT_FOUND' });
  });

  it('does not evict an uncollected result for already-returned results from shared child sessions', async () => {
    const { tool, owner, start } = await fixture();
    const pending = await start();
    pending.state.stdout.write('must survive');
    pending.close();
    for (let i = 0; i <= TOOL_EXECUTION_LIMITS.execMaxCompletedResults; i++) {
      const other = await start('child');
      other.close();
      await tool.execute({ action: 'poll', processId: other.result.processId }, undefined, {
        sessionId: 'child',
        executionId: 'child-execution'
      });
    }
    expect(
      await tool.execute({ action: 'poll', processId: pending.result.processId }, undefined, owner)
    ).toMatchObject({ status: 'completed', stdout: 'must survive', exitCode: 0 });
  });

  it('releases the live slot after output closes without waiting for terminal collection', async () => {
    const { tool, owner, start } = await fixture(1);
    const pending = await start();
    expect(pending.result).toMatchObject({ status: 'running', reason: 'steer' });
    pending.exit(3);
    await expect(start('child')).rejects.toMatchObject({ code: 'MAR_AGENT_PROCESS_LIMIT' });
    pending.state.stdout.write('after exit');
    pending.close(3);

    const next = await start('child');
    expect(next.result.status).toBe('running');
    await expect(start()).rejects.toMatchObject({ code: 'MAR_AGENT_PROCESS_LIMIT' });
    const handle = { action: 'poll', processId: pending.result.processId };
    await expect(
      tool.execute(handle, undefined, { ...owner, sessionId: 'child' })
    ).rejects.toMatchObject({
      code: 'MAR_AGENT_PROCESS_NOT_FOUND'
    });
    await expect(tool.execute(handle, undefined, owner)).resolves.toMatchObject({
      status: 'completed',
      stdout: 'after exit',
      exitCode: 3
    });
    await expect(tool.execute(handle, undefined, owner)).resolves.toMatchObject({ cached: true });
  });

  it('releases the live slot after the bounded output grace when no close arrives', async () => {
    const { tool, owner, start } = await fixture(1);
    const pending = await start();
    vi.useFakeTimers();
    pending.exit();
    pending.state.stderr.write('tail');
    await vi.advanceTimersByTimeAsync(TOOL_EXECUTION_LIMITS.execTerminationGraceMs);
    expect((await start()).result.status).toBe('running');
    await expect(
      tool.execute({ action: 'poll', processId: pending.result.processId }, undefined, owner)
    ).resolves.toMatchObject({ status: 'completed', stderr: 'tail', exitCode: 0 });
  });

  it('does not report a terminal result during timeout teardown', async () => {
    const { tool, owner, start } = await fixture(1);
    vi.useFakeTimers();
    const pending = await start(owner.sessionId, 1);
    pending.state.stdout.write('early');
    await vi.advanceTimersByTimeAsync(1);
    const handle = { action: 'poll', processId: pending.result.processId };
    await expect(tool.execute(handle, undefined, owner, stopWaiting)).resolves.toMatchObject({
      status: 'running',
      waitOutcome: 'interrupted',
      reason: 'steer',
      stdout: 'early'
    });
    expect(tool.listSessionResources(owner.sessionId)).toMatchObject([{ status: 'running' }]);
    await expect(start()).rejects.toMatchObject({ code: 'MAR_AGENT_PROCESS_LIMIT' });
    pending.state.stdout.write('late');
    pending.close(3);

    expect((await start()).result.status).toBe('running');
    const terminal = await tool.execute(handle, undefined, owner);
    expect(terminal).toMatchObject({ status: 'cancelled', stdout: 'late', exitCode: 3 });
    expect(terminal.cached).toBeUndefined();
  });

  it('starts the output grace for a shell that exited before the executor returned it', async () => {
    const { tool, owner, start, onNextSpawn } = await fixture(1);
    vi.useFakeTimers();
    onNextSpawn((process) => process.exit(7));
    const pending = await start();
    await expect(start()).rejects.toMatchObject({ code: 'MAR_AGENT_PROCESS_LIMIT' });
    await vi.advanceTimersByTimeAsync(TOOL_EXECUTION_LIMITS.execTerminationGraceMs);
    expect((await start()).result.status).toBe('running');
    await expect(
      tool.execute({ action: 'poll', processId: pending.result.processId }, undefined, owner)
    ).resolves.toMatchObject({ status: 'completed', exitCode: 7 });
  });

  it('evicts the oldest uncollected terminal independently of live slots and collected replays', async () => {
    const { tool, owner, start, onNextSpawn } = await fixture(1);
    const poll = (processId: string) =>
      tool.execute({ action: 'poll', processId }, undefined, owner);
    const replay = await start();
    replay.close();
    await poll(replay.result.processId);

    const oldest = await start();
    oldest.close();
    const retained = await start();
    retained.state.stdout.write('keep');
    retained.close();
    for (let i = 1; i < TOOL_EXECUTION_LIMITS.execMaxUncollectedResults; i++) {
      const process = await start('child');
      process.close();
    }
    // A short foreground command returns its terminal output directly without evicting another result.
    onNextSpawn((process) => setImmediate(() => process.close()));
    await expect(tool.execute({ command: 'foreground' }, undefined, owner)).resolves.toMatchObject({
      status: 'completed',
      exitCode: 0
    });
    const active = await start();
    expect(active.result.status).toBe('running');
    const cancel = tool.execute(
      { action: 'cancel', processId: active.result.processId },
      undefined,
      owner
    );
    active.close();
    await expect(cancel).resolves.toMatchObject({ status: 'cancelled' });
    expect(tool.listSessionResources('child')).toHaveLength(
      TOOL_EXECUTION_LIMITS.execMaxUncollectedResults - 1
    );
    await expect(poll(oldest.result.processId)).rejects.toMatchObject({
      code: 'MAR_AGENT_PROCESS_NOT_FOUND'
    });
    await expect(poll(retained.result.processId)).resolves.toMatchObject({
      stdout: 'keep',
      exitCode: 0
    });
    await expect(poll(replay.result.processId)).resolves.toMatchObject({ cached: true });
  });

  it.each(['collects', 'aborts'] as const)(
    'enforces uncollected capacity after an active poll %s',
    async (outcome) => {
      const { tool, owner, start } = await fixture(1);
      const poll = (processId: string, signal?: AbortSignal) =>
        tool.execute({ action: 'poll', processId }, signal, owner);
      const oldest = await start();
      oldest.state.stdout.write('oldest');
      oldest.close();
      for (let i = 1; i < TOOL_EXECUTION_LIMITS.execMaxUncollectedResults; i++) {
        const process = await start();
        process.close();
      }

      const foreground = await start();
      const { processId } = foreground.result;
      foreground.state.stdout.write('newest');
      const controller = new AbortController();
      const collecting = poll(processId, controller.signal);
      if (outcome === 'aborts') controller.abort(new Error('stop polling'));
      foreground.close();
      if (outcome === 'collects') {
        await expect(collecting).resolves.toMatchObject({ stdout: 'newest', exitCode: 0 });
        await expect(poll(oldest.result.processId)).resolves.toMatchObject({ stdout: 'oldest' });
      } else {
        await expect(collecting).rejects.toThrow('stop polling');
        await expect(poll(oldest.result.processId)).rejects.toMatchObject({
          code: 'MAR_AGENT_PROCESS_NOT_FOUND'
        });
        await expect(poll(processId)).resolves.toMatchObject({ stdout: 'newest', exitCode: 0 });
      }
    }
  );

  it('drops uncollected handles on explicit cancel and Session cleanup', async () => {
    const { tool, owner, start } = await fixture(1);
    const cancelled = await start();
    cancelled.close();
    await tool.execute(
      { action: 'cancel', processId: cancelled.result.processId },
      undefined,
      owner
    );
    await expect(
      tool.execute({ action: 'poll', processId: cancelled.result.processId }, undefined, owner)
    ).rejects.toMatchObject({ code: 'MAR_AGENT_PROCESS_NOT_FOUND' });
    const disposed = await start();
    disposed.close();
    await tool.disposeSession(owner.sessionId);
    expect(tool.listSessionResources(owner.sessionId)).toEqual([]);
    await expect(
      tool.execute({ action: 'poll', processId: disposed.result.processId }, undefined, owner)
    ).rejects.toMatchObject({ code: 'MAR_AGENT_PROCESS_NOT_FOUND' });
  });
});

describe('exec terminal replay capacity', () => {
  it('does not return an empty terminal when replay fills between two polls', async () => {
    const { tool, owner, start } = await fixture(1);
    const terminal = async (stdout: string) => {
      const process = await start();
      process.state.stdout.write(stdout);
      process.close();
      return process.result.processId;
    };
    const poll = (processId: string) =>
      tool.execute({ action: 'poll', processId }, undefined, owner);
    const target = await terminal('target');
    const others = [];
    for (let i = 0; i < TOOL_EXECUTION_LIMITS.execMaxCompletedResults; i++) {
      others.push(await terminal(`other ${i}`));
    }

    // These polls all obtain a terminal reference before any of them consumes a result.
    const first = poll(target);
    const fillReplay = others.map(poll);
    const later = poll(target);
    const unavailable = expect(later).rejects.toMatchObject({
      code: 'MAR_AGENT_PROCESS_NOT_FOUND'
    });
    await expect(first).resolves.toMatchObject({ stdout: 'target', status: 'completed' });
    await Promise.all(fillReplay);
    await unavailable;
  });

  it.each(['running', 'completed', 'running with a pending poll'] as const)(
    'discards only the target replay on explicit cancel when the process is %s',
    async (state) => {
      const { tool, owner, start } = await fixture(1);
      const poll = (processId: string) =>
        tool.execute({ action: 'poll', processId }, undefined, owner);
      const collect = async (stdout: string) => {
        const process = await start();
        expect(process.result.status).toBe('running');
        process.state.stdout.write(stdout);
        process.close();
        const { processId } = process.result;
        expect(await poll(processId)).toMatchObject({ status: 'completed', stdout, exitCode: 0 });
        return processId;
      };
      const replays: string[] = [];
      for (let i = 0; i < TOOL_EXECUTION_LIMITS.execMaxCompletedResults; i++) {
        replays.push(await collect(`kept ${i}`));
      }

      const target = await start();
      expect(target.result.status).toBe('running');
      const { processId } = target.result;
      target.state.stdout.write('target output');
      if (state === 'completed') target.close(3);
      const pendingPoll = state === 'running with a pending poll' ? poll(processId) : undefined;
      const cancel = tool.execute({ action: 'cancel', processId }, undefined, owner);
      if (state !== 'completed') target.close();
      const [cancelled, polled] = await Promise.all([cancel, pendingPoll]);
      expect(cancelled.status).toBe(state === 'completed' ? 'completed' : 'cancelled');
      if (state === 'completed') expect(cancelled.exitCode).toBe(3);
      if (pendingPoll) expect(polled).toMatchObject({ status: 'cancelled' });
      expect(cancelled.stdout + (polled?.stdout ?? '')).toBe('target output');
      await expect(poll(processId)).rejects.toMatchObject({ code: 'MAR_AGENT_PROCESS_NOT_FOUND' });
      for (const [i, replay] of replays.entries()) {
        expect(await poll(replay)).toMatchObject({ cached: true, stdout: `kept ${i}` });
      }

      // A genuine collection evicts exactly the oldest replay.
      const newest = await collect('new replay');
      await expect(poll(replays[0]!)).rejects.toMatchObject({
        code: 'MAR_AGENT_PROCESS_NOT_FOUND'
      });
      expect(await poll(replays[1]!)).toMatchObject({ cached: true, stdout: 'kept 1' });
      expect(await poll(newest)).toMatchObject({ cached: true, stdout: 'new replay' });
    }
  );
});
