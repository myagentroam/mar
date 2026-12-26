import {
  roots,
  processHosts,
  fixture,
  readdirWithoutTemporaryFiles,
  deferred
} from './support/local-tools-fixture.js';
import { chmod, mkdtemp, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { LocalAgentHost, type LocalProcessSpawnRequest } from '../../src/host.js';
import { AgentError } from '../../src/index.js';
import { directLocalProcessExecutor } from '../../src/host/local-process-executor.js';
import { TOOL_EXECUTION_LIMITS } from '../../src/tools/execution-limits.js';
import { ExecTool } from '../../src/host/local-exec-tool.js';
import { ApplyPatchTool, applyPatchToolInput } from '../../src/tools/local/apply-patch.js';
import { WorkspacePathResolver } from '../../src/tools/shared/path-resolver.js';
import { createToolWaitInterrupt } from '../../src/tools/wait.js';
const stopWaiting = createToolWaitInterrupt(() => true);
function fakeChild() {
  const state = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null
  });
  return { state, child: state as unknown as ChildProcessWithoutNullStreams };
}

describe('local workspace tools', () => {
  it('keeps earlier file units and rolls back only the failing commit unit', async () => {
    const { root } = await fixture();
    await writeFile(join(root, 'a.txt'), 'a-before\n');
    await writeFile(join(root, 'b.txt'), 'b-before\n');
    let renameCount = 0;
    const patch = new ApplyPatchTool(new WorkspacePathResolver(root), {
      rename: async (source, target) => {
        renameCount++;
        if (renameCount === 4) throw new Error('injected commit failure');
        await rename(source, target);
      }
    });
    await expect(
      patch.execute(
        '*** Begin Patch\n*** Update File: a.txt\n@@\n-a-before\n+a-after\n*** Update File: b.txt\n@@\n-b-before\n+b-after\n*** End Patch'
      )
    ).rejects.toMatchObject({
      code: 'MAR_AGENT_PATCH_PARTIAL',
      details: {
        appliedFiles: ['a.txt'],
        failedFile: 'b.txt',
        pendingFiles: []
      }
    });
    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe('a-after\n');
    expect(await readFile(join(root, 'b.txt'), 'utf8')).toBe('b-before\n');
    expect((await readdirWithoutTemporaryFiles(root)).sort()).toEqual(['a.txt', 'b.txt']);
  });
  it('rolls back both paths when a Move unit fails', async () => {
    const { root } = await fixture();
    await writeFile(join(root, 'source.txt'), 'source-before\n');
    await writeFile(join(root, 'target.txt'), 'target-before\n');
    let renameCount = 0;
    const patch = new ApplyPatchTool(new WorkspacePathResolver(root), {
      rename: async (source, target) => {
        renameCount++;
        if (renameCount === 3) throw new Error('injected move failure');
        await rename(source, target);
      }
    });
    await expect(
      patch.execute(
        '*** Begin Patch\n*** Update File: source.txt\n*** Move to: target.txt\n@@\n-source-before\n+source-after\n*** End Patch'
      )
    ).rejects.toThrow('injected move failure');
    expect(await readFile(join(root, 'source.txt'), 'utf8')).toBe('source-before\n');
    expect(await readFile(join(root, 'target.txt'), 'utf8')).toBe('target-before\n');
    expect((await readdirWithoutTemporaryFiles(root)).sort()).toEqual(['source.txt', 'target.txt']);
  });
  it('removes newly created empty directories when a staged add cannot commit', async () => {
    const { root } = await fixture();
    const patch = new ApplyPatchTool(new WorkspacePathResolver(root), {
      rename: async () => {
        throw new Error('injected add failure');
      }
    });
    await expect(
      patch.execute('*** Begin Patch\n*** Add File: nested/deep/file.txt\n+value\n*** End Patch')
    ).rejects.toThrow('injected add failure');
    await expect(stat(join(root, 'nested'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('moves and updates CRLF files while preserving mode and final-newline state', async () => {
    const { root, tools } = await fixture();
    const source = join(root, 'script.sh');
    await writeFile(source, 'one\r\ntwo');
    await chmod(source, 0o755);
    const result = await tools.applyPatch(
      '*** Begin Patch\n*** Update File: script.sh\n*** Move to: bin/moved.sh\n@@\n-one\n+ONE\n two\n*** End Patch'
    );
    await expect(readFile(source)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(root, 'bin', 'moved.sh'), 'utf8')).toBe('ONE\r\ntwo');
    expect((await stat(join(root, 'bin', 'moved.sh'))).mode & 0o777).toBe(0o755);
    expect(result).toMatchObject({
      files: [
        {
          operation: 'moved',
          path: 'script.sh',
          targetPath: 'bin/moved.sh',
          addedLines: 1,
          deletedLines: 1
        }
      ],
      totals: { files: 1, addedLines: 1, deletedLines: 1 }
    });
  });
  it('overwrites an existing move destination like Codex', async () => {
    const { root, tools } = await fixture();
    const source = join(root, 'source.txt');
    const target = join(root, 'target.txt');
    await writeFile(source, 'from\n');
    await chmod(source, 0o755);
    await writeFile(target, 'existing\n');
    await chmod(target, 0o640);

    const result = await tools.applyPatch(
      [
        '*** Begin Patch',
        '*** Update File: source.txt',
        '*** Move to: target.txt',
        '@@',
        '-from',
        '+moved',
        '*** End Patch'
      ].join('\n')
    );

    await expect(readFile(source)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(target, 'utf8')).toBe('moved\n');
    expect((await stat(target)).mode & 0o777).toBe(0o640);
    expect(result).toEqual({
      files: [
        {
          path: 'source.txt',
          targetPath: 'target.txt',
          operation: 'moved',
          addedLines: 1,
          deletedLines: 1
        }
      ],
      totals: { files: 1, addedLines: 1, deletedLines: 1 }
    });
  });
  it('moves an unmodified binary file byte-for-byte', async () => {
    const { root, tools } = await fixture();
    const content = Buffer.from([0, 13, 10, 255, 1, 2, 3]);
    await writeFile(join(root, 'asset.bin'), content);
    await tools.applyPatch(
      '*** Begin Patch\n*** Update File: asset.bin\n*** Move to: moved/asset.bin\n*** End Patch'
    );
    expect(await readFile(join(root, 'moved', 'asset.bin'))).toEqual(content);
  });
  it('strictly rejects malformed, unchanged, duplicate-target and oversized patches', async () => {
    const { root, tools } = await fixture();
    await writeFile(join(root, 'a.txt'), 'before\n');
    for (const patch of [
      '*** Begin Patch\n*** Update File: a.txt\n@@\n?invalid\n*** End Patch',
      '*** Begin Patch\n*** Update File: a.txt\n@@\n before\n*** End Patch',
      '*** Begin Patch\n*** Update File: a.txt\n@@\n before\n*** Update File: missing.txt\n@@\n missing\n*** End Patch',
      '*** Begin Patch\n*** Add File: new.txt\n+new\n*** Update File: a.txt\n*** End Patch',
      '*** Begin Patch\n*** Add File: same.txt\n+one\n*** Add File: same.txt\n+two\n*** End Patch',
      `*** Begin Patch\n*** Add File: huge.txt\n+${'x'.repeat(TOOL_EXECUTION_LIMITS.patchMaxBytes)}\n*** End Patch`
    ])
      await expect(tools.applyPatch(patch)).rejects.toMatchObject({
        code: expect.stringMatching(/^MAR_AGENT_(?:TOOL_INPUT_INVALID|TOOL_OUTPUT_LIMIT)$/u)
      });
    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe('before\n');
    await expect(readFile(join(root, 'same.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('enforces file-count and existing-file byte limits before writing', async () => {
    const { root, tools } = await fixture();
    const tooMany = Array.from(
      { length: TOOL_EXECUTION_LIMITS.patchMaxFiles + 1 },
      (_, index) => `*** Add File: generated-${index}.txt\n+value`
    ).join('\n');
    await expect(
      tools.applyPatch(`*** Begin Patch\n${tooMany}\n*** End Patch`)
    ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_OUTPUT_LIMIT' });
    expect(await readdirWithoutTemporaryFiles(root)).toEqual([]);

    await writeFile(
      join(root, 'oversized.bin'),
      Buffer.alloc(TOOL_EXECUTION_LIMITS.patchMaxFileBytes + 1)
    );
    await expect(
      tools.applyPatch('*** Begin Patch\n*** Delete File: oversized.bin\n*** End Patch')
    ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_OUTPUT_LIMIT' });
    expect((await stat(join(root, 'oversized.bin'))).size).toBe(
      TOOL_EXECUTION_LIMITS.patchMaxFileBytes + 1
    );
  });
  it('accepts the conventional trailing newline after the patch envelope', async () => {
    const { root, tools } = await fixture();
    await writeFile(join(root, 'note.txt'), 'before\n');
    await tools.applyPatch(
      '*** Begin Patch\r\n*** Update File: note.txt\r\n@@\r\n-before\r\n+after\r\n*** End Patch\r\n'
    );
    expect(await readFile(join(root, 'note.txt'), 'utf8')).toBe('after\n');
  });
  it('starts, polls and cancels cross-platform managed processes', async () => {
    const { tools } = await fixture();
    const done = await tools.exec({
      command: `${process.execPath} -e "process.stdout.write('ok')"`,
      yieldMs: 5000
    });
    expect(done).toMatchObject({ status: 'completed', stdout: 'ok', exitCode: 0 });
    await expect(tools.exec({ action: 'poll', processId: 'missing' })).rejects.toBeInstanceOf(
      AgentError
    );
    await tools.dispose();
  });
  it('retains a completed command result for later Session polls without occupying a running slot', async () => {
    const { root } = await fixture();
    const tool = new ExecTool(new WorkspacePathResolver(root), undefined, 1);
    const owner = { sessionId: 'session', executionId: 'first' };
    const completed = await tool.execute(
      {
        command: `${process.execPath} -e "process.stdout.write('finished'); process.stderr.write('warning')"`,
        yieldMs: 5_000
      },
      undefined,
      owner
    );
    expect(completed).toMatchObject({
      status: 'completed',
      processId: expect.any(String),
      stdout: 'finished',
      stderr: 'warning',
      exitCode: 0
    });
    expect(tool.listSessionResources('session')).toEqual([
      expect.objectContaining({ processId: completed.processId, status: 'completed' })
    ]);
    await expect(
      tool.execute({ action: 'poll', processId: completed.processId! }, undefined, {
        sessionId: 'other',
        executionId: 'second'
      })
    ).rejects.toMatchObject({ code: 'MAR_AGENT_PROCESS_NOT_FOUND' });
    const running = await tool.execute(
      {
        command: `${process.execPath} -e "setTimeout(() => {}, 30000)"`
      },
      undefined,
      undefined,
      stopWaiting
    );
    expect(running.status).toBe('running');
    const recalled = await tool.execute(
      { action: 'poll', processId: completed.processId! },
      undefined,
      { sessionId: 'session', executionId: 'second' }
    );
    expect(recalled).toMatchObject({ ...completed, cached: true });
    expect(
      await tool.execute({ action: 'poll', processId: completed.processId! }, undefined, {
        sessionId: 'session',
        executionId: 'third'
      })
    ).toMatchObject({ ...completed, cached: true });
    await expect(
      tool.execute(
        { action: 'write', processId: completed.processId!, data: 'x' },
        undefined,
        owner
      )
    ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' });
    await tool.execute({ action: 'cancel', processId: running.processId! });
    const cancelled = await tool.execute(
      { command: `${process.execPath} -e "process.stdout.write('remove')"`, yieldMs: 5_000 },
      undefined,
      owner
    );
    await tool.execute({ action: 'cancel', processId: cancelled.processId! }, undefined, owner);
    await expect(
      tool.execute({ action: 'poll', processId: cancelled.processId! }, undefined, owner)
    ).rejects.toMatchObject({ code: 'MAR_AGENT_PROCESS_NOT_FOUND' });
    await tool.disposeSession('session');
    await expect(
      tool.execute({ action: 'poll', processId: completed.processId! }, undefined, owner)
    ).rejects.toMatchObject({ code: 'MAR_AGENT_PROCESS_NOT_FOUND' });
    await tool.dispose();
  });
  it('recalls output consumed while a process was running after it finishes', async () => {
    const { root } = await fixture();
    const tool = new ExecTool(new WorkspacePathResolver(root));
    try {
      let pending = false;
      const interrupt = createToolWaitInterrupt(() => pending);
      const started = await tool.execute(
        {
          command: `${process.execPath} -e "process.stdin.once('data', () => process.stderr.write('late', () => process.exit(3))); process.stdout.write('early');"`
        },
        undefined,
        undefined,
        interrupt,
        async (output) => {
          if (output.stdout.includes('early')) {
            pending = true;
            interrupt.notify();
          }
        }
      );
      expect(started).toMatchObject({ status: 'running', stdout: 'early' });
      await tool.execute({ action: 'write', processId: started.processId!, data: 'finish\n' });
      let terminal = started;
      await expect
        .poll(
          async () => {
            terminal = await tool.execute({
              action: 'poll',
              processId: started.processId!,
              yieldMs: 1_000
            });
            return terminal.status;
          },
          { timeout: 5_000 }
        )
        .toBe('completed');
      expect(terminal).toMatchObject({ status: 'completed', exitCode: 3 });
      expect(await tool.execute({ action: 'poll', processId: started.processId! })).toMatchObject({
        status: 'completed',
        processId: started.processId,
        stdout: 'early',
        stderr: 'late',
        exitCode: 3,
        cached: true
      });
    } finally {
      await tool.dispose();
    }
  });
  it('bounds completed command history and evicts the oldest result', async () => {
    const { root } = await fixture();
    const tool = new ExecTool(new WorkspacePathResolver(root), 8, 1);
    const ids: string[] = [];
    for (let index = 0; index <= TOOL_EXECUTION_LIMITS.execMaxCompletedResults; index++) {
      const result = await tool.execute({
        command: `${process.execPath} -e "process.stdout.write('head-${index}-tail')"`,
        yieldMs: 5_000
      });
      expect(result.status).toBe('completed');
      ids.push(result.processId!);
    }
    expect(tool.listSessionResources('session')).toEqual([]);
    await expect(tool.execute({ action: 'poll', processId: ids[0]! })).rejects.toMatchObject({
      code: 'MAR_AGENT_PROCESS_NOT_FOUND'
    });
    expect(await tool.execute({ action: 'poll', processId: ids.at(-1)! })).toMatchObject({
      status: 'completed',
      cached: true,
      stdout: 'headtail',
      truncated: true,
      stdoutDroppedBytes: expect.any(Number)
    });
    await tool.dispose();
  });
  it.each([
    { options: {}, expected: 30_000 },
    { options: { yieldMs: null }, expected: 30_000 },
    { options: { yieldMs: 0 }, expected: 10_000 },
    { options: { yieldMs: 10_000 }, expected: 10_000 },
    { options: { yieldMs: 30_000 }, expected: 30_000 },
    { options: { yieldMs: 60_000 }, expected: 60_000 },
    { options: { yieldMs: 600_000 }, expected: 600_000 }
  ])('uses the poll wait window $expected for $options', async ({ options, expected }) => {
    const { root } = await fixture();
    const { state, child } = fakeChild();
    const tool = new ExecTool(
      new WorkspacePathResolver(root),
      undefined,
      undefined,
      process.env,
      undefined,
      {
        async spawn() {
          return child;
        }
      }
    );
    const started = await tool.execute({ command: 'ignored' }, undefined, undefined, stopWaiting);
    vi.useFakeTimers();
    try {
      let settled = false;
      const poll = tool
        .execute({ action: 'poll', processId: started.processId, ...options })
        .then((result) => {
          settled = true;
          return result;
        });
      await vi.advanceTimersByTimeAsync(expected - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await poll).toMatchObject({ status: 'running' });
      const next = tool.execute({ action: 'poll', processId: started.processId });
      state.stdout.write('ready');
      await vi.advanceTimersByTimeAsync(29_999);
      const nextSettled = vi.fn();
      void next.then(nextSettled);
      await vi.advanceTimersByTimeAsync(0);
      expect(nextSettled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await next).toMatchObject({
        status: 'running',
        stdout: 'ready',
        waitOutcome: 'timeout'
      });
    } finally {
      state.exitCode = 0;
      state.emit('close', 0, null);
      await tool.dispose();
      vi.useRealTimers();
    }
  });
  it('expires completed command results five minutes after first terminal return without extending on poll', async () => {
    const { root } = await fixture();
    const { state, child } = fakeChild();
    const tool = new ExecTool(
      new WorkspacePathResolver(root),
      undefined,
      undefined,
      process.env,
      undefined,
      {
        async spawn() {
          return child;
        }
      }
    );
    const started = await tool.execute(
      { command: 'ignored' },
      undefined,
      {
        sessionId: 'session',
        executionId: 'start'
      },
      stopWaiting
    );
    vi.useFakeTimers();
    try {
      state.exitCode = 0;
      state.emit('close', 0, null);
      await tool.execute({ action: 'poll', processId: started.processId! }, undefined, {
        sessionId: 'session',
        executionId: 'start'
      });
      await vi.advanceTimersByTimeAsync(TOOL_EXECUTION_LIMITS.execCompletedRetentionMs - 1);
      expect(
        await tool.execute({ action: 'poll', processId: started.processId! }, undefined, {
          sessionId: 'session',
          executionId: 'later'
        })
      ).toMatchObject({ status: 'completed', cached: true });
      await vi.advanceTimersByTimeAsync(1);
      expect(tool.listSessionResources('session')).toEqual([]);
      await expect(
        tool.execute({ action: 'poll', processId: started.processId! }, undefined, {
          sessionId: 'session',
          executionId: 'later'
        })
      ).rejects.toMatchObject({ code: 'MAR_AGENT_PROCESS_NOT_FOUND' });
    } finally {
      vi.useRealTimers();
      await tool.dispose();
    }
  });
  it('enforces tool control parameters at runtime without relying on model schema validation', async () => {
    const { tools } = await fixture();
    await expect(
      tools.exec({ action: 'start', command: 'ignored', timeoutMs: -1 })
    ).rejects.toMatchObject({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' });
    await expect(
      tools.exec({ action: 'poll', processId: 'missing', yieldMs: 30_001 })
    ).rejects.toMatchObject({ code: 'MAR_AGENT_PROCESS_NOT_FOUND' });
    await expect(tools.read({ reads: [{ path: 'ignored', limit: 0 }] })).rejects.toMatchObject({
      code: 'MAR_AGENT_TOOL_INPUT_INVALID'
    });
    await tools.dispose();
  });
  it('normalizes nullable optional controls and clamps requests to Host limits', async () => {
    const { tools } = await fixture();
    await expect(
      tools.exec({
        action: null,
        command: `${process.execPath} -e "process.stdout.write('bounded')"`,
        cwd: null,
        timeoutMs: null,
        yieldMs: 600_001
      } as never)
    ).resolves.toMatchObject({ status: 'completed', stdout: 'bounded' });
    await tools.dispose();
  });
  it('rejects an omitted action unless a non-empty command unambiguously implies start', async () => {
    const { tools } = await fixture();
    await expect(tools.exec({} as never)).rejects.toMatchObject({
      code: 'MAR_AGENT_TOOL_INPUT_INVALID'
    });
    await expect(tools.exec({ command: '   ' } as never)).rejects.toMatchObject({
      code: 'MAR_AGENT_TOOL_INPUT_INVALID'
    });
    await tools.dispose();
  });
  it('waits for process output through bounded poll instead of busy polling', async () => {
    const { root } = await fixture();
    const tool = new ExecTool(new WorkspacePathResolver(root));
    const started = await tool.execute(
      {
        command: `${process.execPath} -e "process.stdin.once('data', () => process.stdout.write('ready', () => process.exit(0))); process.stdin.resume();"`
      },
      undefined,
      undefined,
      stopWaiting
    );
    expect(started.status).toBe('running');
    const polling = tool.execute({
      action: 'poll',
      processId: started.processId!
    });
    try {
      await tool.execute({ action: 'write', processId: started.processId!, data: 'finish' });
      expect(await polling).toMatchObject({ status: 'completed', stdout: 'ready' });
    } finally {
      await tool.dispose();
    }
  });
  it('returns only new process output on poll while retaining cumulative byte counters', async () => {
    const { root } = await fixture();
    const tool = new ExecTool(new WorkspacePathResolver(root));
    try {
      const waitForChunk = (input: Parameters<ExecTool['execute']>[0], chunk: string) => {
        let pending = false;
        const interrupt = createToolWaitInterrupt(() => pending);
        return tool.execute(input, undefined, undefined, interrupt, async (output) => {
          if (!output.stdout.endsWith(chunk)) return;
          pending = true;
          interrupt.notify();
        });
      };
      const started = await waitForChunk(
        {
          command: `${process.execPath} -e "let stage = 0; process.stdin.on('data', () => { if (stage++ === 0) process.stdout.write('second'); else process.exit(0); }); process.stdout.write('first');"`
        },
        'first'
      );
      expect(started).toMatchObject({ status: 'running', stdout: 'first', stdoutBytes: 5 });
      const polling = waitForChunk(
        {
          action: 'poll',
          processId: started.processId!
        },
        'second'
      );
      await tool.execute({ action: 'write', processId: started.processId!, data: 'next\n' });
      expect(await polling).toMatchObject({
        status: 'running',
        stdout: 'second',
        stdoutBytes: 11,
        stdoutDroppedBytes: 0
      });
      await tool.execute({ action: 'write', processId: started.processId!, data: 'exit\n' });
      const completed = await tool.execute({
        action: 'poll',
        processId: started.processId!,
        yieldMs: 1_000
      });
      expect(completed).toMatchObject({
        status: 'completed',
        stdout: '',
        stdoutBytes: 11,
        stdoutDroppedBytes: 0
      });
    } finally {
      await tool.dispose();
    }
  });
  it('aborts the initial exec wait without terminating the retained Session process', async () => {
    const { root } = await fixture();
    const host = new LocalAgentHost({ homeDirectory: join(root, 'home'), workspace: root });
    processHosts.push(host);
    const controller = new AbortController();
    const interruption = new Error('interrupted');
    const execution = host.executeTool(
      {
        name: 'run_command',
        arguments: {
          command: `${process.execPath} -e "setTimeout(() => {}, 30000)"`,
          yieldMs: 10_000,
          timeoutMs: 30_000
        }
      },
      {
        mode: 'run',
        signal: controller.signal,
        sessionId: 'direct-session',
        executionId: 'direct-execution'
      }
    );
    await expect
      .poll(async () => (await host.listSessionResources('direct-session')).processes[0]?.status)
      .toBe('running');
    controller.abort(interruption);
    await expect(execution).rejects.toBe(interruption);
    const resources = await host.listSessionResources('direct-session');
    expect(resources).toMatchObject({
      processes: [expect.objectContaining({ status: 'running' })]
    });
    await host.executeTool(
      {
        name: 'run_command_wait',
        arguments: {
          action: 'cancel',
          processId: resources.processes[0]!.processId
        }
      },
      {
        mode: 'run',
        signal: new AbortController().signal,
        sessionId: 'direct-session',
        executionId: 'cleanup'
      }
    );
  });
  it('does not expose a replacement Execution MCP binding to an older execution', async () => {
    const { root } = await fixture();
    const host = new LocalAgentHost({ homeDirectory: join(root, 'home'), workspace: root });
    const tool = {
      name: 'mcp__mission__status',
      description: 'Read mission status.',
      inputSchema: { type: 'object' }
    };
    const first = host.bindExecutionMcp({
      tools: [tool],
      call: async () => ({ content: 'first' })
    });
    await expect(
      host.listMcpTools({
        sessionId: 'session',
        executionId: 'execution-1',
        claimExecutionScope: true
      })
    ).resolves.toEqual([tool]);
    host.unbindExecutionMcp(first);
    const second = host.bindExecutionMcp({
      tools: [tool],
      call: async () => ({ content: 'second' })
    });
    await expect(
      host.listMcpTools({
        sessionId: 'session',
        executionId: 'execution-2',
        claimExecutionScope: true
      })
    ).resolves.toEqual([tool]);
    await expect(
      host.listMcpTools({
        sessionId: 'child-session',
        executionId: 'delayed-child',
        executionScopeId: 'execution-1'
      })
    ).resolves.toEqual([]);

    await expect(
      host.callMcpTool({ name: tool.name, arguments: {} }, new AbortController().signal, {
        sessionId: 'session',
        executionId: 'execution-1'
      })
    ).rejects.toMatchObject({ code: 'MAR_AGENT_MCP_FAILED' });
    await expect(
      host.callMcpTool({ name: tool.name, arguments: {} }, new AbortController().signal, {
        sessionId: 'session',
        executionId: 'execution-2'
      })
    ).resolves.toEqual({ content: 'second' });

    host.unbindExecutionMcp(second);
    await host.dispose();
  });
  it('aborts a poll wait without terminating a retained Session process', async () => {
    const { root } = await fixture();
    const host = new LocalAgentHost({ homeDirectory: join(root, 'home'), workspace: root });
    processHosts.push(host);
    const started = await host.executeTool(
      {
        name: 'run_command',
        arguments: {
          command: `${process.execPath} -e "setTimeout(() => {}, 30000)"`,
          yieldMs: 10,
          timeoutMs: 30_000
        }
      },
      {
        mode: 'run',
        signal: new AbortController().signal,
        sessionId: 'session',
        executionId: 'start',
        waitInterrupt: stopWaiting
      }
    );
    const processId = (started.data as { processId?: string }).processId!;
    const controller = new AbortController();
    const interruption = new Error('interrupted');
    const polling = host.executeTool(
      { name: 'run_command_wait', arguments: { action: 'poll', processId, yieldMs: 1_000 } },
      {
        mode: 'run',
        signal: controller.signal,
        sessionId: 'session',
        executionId: 'poll'
      }
    );
    await setImmediate();
    controller.abort(interruption);
    await expect(polling).rejects.toBe(interruption);
    await expect(host.listSessionResources('session')).resolves.toMatchObject({
      processes: [expect.objectContaining({ processId, status: 'running' })]
    });
    await expect(host.listSessionResources('other-session')).resolves.toEqual({
      processes: [],
      codeCells: []
    });
    await expect(
      host.executeTool(
        { name: 'run_command_wait', arguments: { action: 'poll', processId } },
        {
          mode: 'run',
          signal: new AbortController().signal,
          sessionId: 'other-session',
          executionId: 'foreign'
        }
      )
    ).rejects.toMatchObject({ code: 'MAR_AGENT_PROCESS_NOT_FOUND' });
    await host.executeTool(
      { name: 'run_command_wait', arguments: { action: 'cancel', processId } },
      {
        mode: 'run',
        signal: new AbortController().signal,
        sessionId: 'session',
        executionId: 'cancel'
      }
    );
  });
  it('releases a Session process after exit even when child close never arrives', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'mar-tools-exit-without-close-'));
    roots.push(workspace);
    const childState = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null
    });
    const child = childState as unknown as ChildProcessWithoutNullStreams;
    const tool = new ExecTool(
      new WorkspacePathResolver(workspace),
      undefined,
      undefined,
      process.env,
      undefined,
      {
        async spawn() {
          return child;
        }
      }
    );
    const started = await tool.execute(
      { action: 'start', command: 'ignored', yieldMs: 0, timeoutMs: 30_000 },
      undefined,
      { sessionId: 'session', executionId: 'execution' },
      stopWaiting
    );
    expect(started).toMatchObject({ status: 'running', processId: expect.any(String) });

    childState.emit('exit', null, 'SIGTERM');
    const disposing = tool.disposeSession('session');
    try {
      const result = await Promise.race([
        disposing.then(() => 'disposed' as const),
        new Promise<'timed-out'>((resolve) => setTimeout(() => resolve('timed-out'), 500))
      ]);
      expect(result).toBe('disposed');
      expect(tool.listSessionResources('session')).toEqual([]);
    } finally {
      childState.emit('close', 0, null);
      await disposing;
      await tool.dispose();
    }
  });
  it('forwards the Execution context to the tool policy hook and question callback', async () => {
    const { root } = await fixture();
    const controller = new AbortController();
    const seen: AbortSignal[] = [];
    const host = new LocalAgentHost({
      homeDirectory: join(root, 'home'),
      workspace: root,
      beforeToolExecute: async (_call, context) => {
        seen.push(context.signal);
        throw new AgentError('TEST_TOOL_POLICY_DENIED', 'Tool policy denied execution.');
      },
      question: async (_input, signal) => {
        seen.push(signal);
        return {};
      }
    });

    await expect(
      host.executeTool(
        { name: 'run_command', arguments: { command: 'ignored' } },
        {
          mode: 'run',
          signal: controller.signal,
          sessionId: 'direct-session',
          executionId: 'direct-execution'
        }
      )
    ).rejects.toMatchObject({ code: 'TEST_TOOL_POLICY_DENIED' });
    await host.requestUserInput({ requestId: 'request', questions: [] }, controller.signal);

    expect(seen).toEqual([controller.signal, controller.signal]);
    await host.dispose();
  });
  it('delegates process starts to an injected executor without direct-execution fallback', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'mar-tools-executor-'));
    roots.push(workspace);
    const requests: LocalProcessSpawnRequest[] = [];
    const host = new LocalAgentHost({
      homeDirectory: join(workspace, 'home'),
      workspace,
      environment: { HOME: workspace, PATH: process.env.PATH, MAR_EXECUTOR_TEST: 'visible' },
      processExecutor: {
        async spawn(request) {
          requests.push(request);
          return directLocalProcessExecutor.spawn(request);
        }
      }
    });

    await expect(
      host.executeTool(
        {
          name: 'run_command',
          arguments: {
            command: `${JSON.stringify(process.execPath)} -e "process.stdout.write(process.env.MAR_EXECUTOR_TEST ?? '')"`,
            yieldMs: 1_000
          }
        },
        {
          mode: 'run',
          signal: AbortSignal.timeout(2_000),
          sessionId: 'executor-session',
          executionId: 'executor-execution'
        }
      )
    ).resolves.toMatchObject({ data: { status: 'completed', stdout: 'visible', exitCode: 0 } });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      cwd: workspace,
      shell: expect.any(String),
      detached: process.platform !== 'win32',
      owner: { sessionId: 'executor-session', executionId: 'executor-execution' }
    });

    const marker = join(workspace, 'must-not-exist');
    const rejecting = new LocalAgentHost({
      homeDirectory: join(workspace, 'rejecting-home'),
      workspace,
      processExecutor: {
        async spawn() {
          throw new AgentError('SANDBOX_UNAVAILABLE', 'Sandbox is unavailable.');
        }
      }
    });
    await expect(
      rejecting.executeTool(
        {
          name: 'run_command',
          arguments: { command: `echo fallback > ${JSON.stringify(marker)}` }
        },
        {
          mode: 'run',
          signal: AbortSignal.timeout(2_000),
          sessionId: 'rejecting-session',
          executionId: 'rejecting-execution'
        }
      )
    ).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' });
    await expect(stat(marker)).rejects.toThrow();
    await Promise.all([host.dispose(), rejecting.dispose()]);
  });
  it('starts independent exec processes concurrently and preserves capacity reservations', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'mar-tools-concurrent-exec-'));
    roots.push(workspace);
    const entered = deferred<void>();
    const releases = [
      deferred<ChildProcessWithoutNullStreams>(),
      deferred<ChildProcessWithoutNullStreams>()
    ] as const;
    const children = [fakeChild(), fakeChild()] as const;
    const commands: string[] = [];
    const tool = new ExecTool(
      new WorkspacePathResolver(workspace),
      undefined,
      2,
      process.env,
      undefined,
      {
        async spawn(request) {
          commands.push(request.command);
          if (commands.length === 2) entered.resolve();
          return releases[request.command === 'first' ? 0 : 1].promise;
        }
      }
    );

    const first = tool.execute({ command: 'first' }, undefined, undefined, stopWaiting);
    const second = tool.execute({ command: 'second' }, undefined, undefined, stopWaiting);
    await entered.promise;
    expect(commands.toSorted()).toEqual(['first', 'second']);

    releases[1].resolve(children[1].child);
    releases[0].resolve(children[0].child);
    const results = await Promise.all([first, second]);
    expect(results.map((result) => result.status)).toEqual(['running', 'running']);

    for (const { state } of children) {
      state.exitCode = 0;
      state.emit('close', 0, null);
    }
    await tool.dispose();
  });
  it('enforces maxProcesses during concurrent starts and releases failed reservations', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'mar-tools-exec-capacity-'));
    roots.push(workspace);
    const firstSpawnEntered = deferred<void>();
    const firstSpawn = deferred<ChildProcessWithoutNullStreams>();
    const child = fakeChild();
    let spawnCount = 0;
    const tool = new ExecTool(
      new WorkspacePathResolver(workspace),
      undefined,
      1,
      process.env,
      undefined,
      {
        async spawn() {
          spawnCount++;
          firstSpawnEntered.resolve();
          return firstSpawn.promise;
        }
      }
    );

    const first = tool.execute({ command: 'first' }, undefined, undefined, stopWaiting);
    await firstSpawnEntered.promise;
    await expect(tool.execute({ command: 'blocked', yieldMs: 0 })).rejects.toMatchObject({
      code: 'MAR_AGENT_PROCESS_LIMIT'
    });
    expect(spawnCount).toBe(1);
    firstSpawn.resolve(child.child);
    await expect(first).resolves.toMatchObject({ status: 'running' });
    child.state.exitCode = 0;
    child.state.emit('close', 0, null);
    await tool.dispose();

    const recoveredChild = fakeChild();
    let attempts = 0;
    const recovering = new ExecTool(
      new WorkspacePathResolver(workspace),
      undefined,
      1,
      process.env,
      undefined,
      {
        async spawn() {
          attempts++;
          if (attempts === 1) throw new Error('expected spawn failure');
          return recoveredChild.child;
        }
      }
    );
    await expect(recovering.execute({ command: 'fails', yieldMs: 0 })).rejects.toThrow(
      'expected spawn failure'
    );
    await expect(
      recovering.execute({ command: 'recovers' }, undefined, undefined, stopWaiting)
    ).resolves.toMatchObject({
      status: 'running'
    });
    recoveredChild.state.exitCode = 0;
    recoveredChild.state.emit('close', 0, null);
    await recovering.dispose();
  });
  it('shares 64 live slots across sessions and frees a slot before the terminal result is collected', async () => {
    const { root } = await fixture();
    const children = Array.from({ length: 65 }, () => fakeChild());
    const releases = Array.from({ length: 64 }, () => deferred<ChildProcessWithoutNullStreams>());
    let spawnCount = 0;
    const tool = new ExecTool(
      new WorkspacePathResolver(root),
      undefined,
      undefined,
      process.env,
      undefined,
      {
        async spawn(request) {
          spawnCount++;
          if (request.command === 'replacement') return children[64]!.child;
          return releases[Number(request.command)]!.promise;
        }
      }
    );
    expect(tool.maxProcesses).toBe(64);
    const starts = releases.map((_release, index) =>
      tool.execute(
        { command: String(index) },
        undefined,
        {
          sessionId: `child-${index % 4}`,
          executionId: 'execution'
        },
        stopWaiting
      )
    );
    try {
      await expect.poll(() => spawnCount).toBe(64);
      await expect(
        tool.execute({ command: 'blocked', yieldMs: 0 }, undefined, {
          sessionId: 'parent',
          executionId: 'execution'
        })
      ).rejects.toMatchObject({
        code: 'MAR_AGENT_PROCESS_LIMIT',
        message: expect.stringContaining('shared managed-process limit (64)')
      });
      expect(spawnCount).toBe(64);
      releases.forEach((release, index) => release.resolve(children[index]!.child));
      const running = await Promise.all(starts);
      expect(running.every((result) => result.status === 'running')).toBe(true);
      children[0]!.state.exitCode = 0;
      children[0]!.state.emit('close', 0, null);
      await expect(
        tool.execute(
          { command: 'replacement' },
          undefined,
          {
            sessionId: 'parent',
            executionId: 'execution'
          },
          stopWaiting
        )
      ).resolves.toMatchObject({ status: 'running' });
      await expect(
        tool.execute({ action: 'poll', processId: running[0]!.processId }, undefined, {
          sessionId: 'child-0',
          executionId: 'execution'
        })
      ).resolves.toMatchObject({ status: 'completed', exitCode: 0 });
      await expect(tool.execute({ command: 'blocked', yieldMs: 0 })).rejects.toMatchObject({
        code: 'MAR_AGENT_PROCESS_LIMIT'
      });
    } finally {
      releases.forEach((release, index) => release.resolve(children[index]!.child));
      await Promise.allSettled(starts);
      for (const { state } of children) {
        state.exitCode = 0;
        state.emit('close', 0, null);
      }
      await tool.dispose();
    }
  });
  it('waits for an in-flight process start before disposing its Session', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'mar-tools-exec-start-disposal-'));
    roots.push(workspace);
    const spawnEntered = deferred<void>();
    const spawnResult = deferred<ChildProcessWithoutNullStreams>();
    const child = fakeChild();
    const tool = new ExecTool(
      new WorkspacePathResolver(workspace),
      undefined,
      1,
      process.env,
      undefined,
      {
        async spawn() {
          spawnEntered.resolve();
          return spawnResult.promise;
        }
      }
    );
    const execution = tool.execute({ command: 'delayed', yieldMs: 10_000 }, undefined, {
      sessionId: 'session',
      executionId: 'execution'
    });
    await spawnEntered.promise;

    let disposed = false;
    const disposal = tool.disposeSession('session').then(() => {
      disposed = true;
    });
    await Promise.resolve();
    expect(disposed).toBe(false);

    spawnResult.resolve(child.child);
    setTimeout(() => {
      child.state.exitCode = 0;
      child.state.emit('close', 0, null);
    }, 0);
    await expect(execution).resolves.toMatchObject({
      status: 'cancelled',
      waitOutcome: 'completion'
    });
    await disposal;
    expect(tool.listSessionResources('session')).toEqual([]);
    await tool.dispose();
  });
  it('enforces the exec output limit in UTF-8 bytes without false truncation', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'mar-tools-output-'));
    roots.push(workspace);
    const paths = new WorkspacePathResolver(workspace);
    const exact = new ExecTool(paths, 4);
    const exactResult = await exact.execute({
      action: 'start',
      command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('test')"`,
      yieldMs: 1_000
    });
    expect(Buffer.byteLength(exactResult.stdout)).toBe(4);
    expect(exactResult.truncated).toBe(false);
    await exact.dispose();

    const multibyte = new ExecTool(paths, 5);
    const multibyteResult = await multibyte.execute({
      action: 'start',
      command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('\\u4f60\\u597d\\u4e16\\u754c')"`,
      yieldMs: 1_000
    });
    expect(Buffer.byteLength(multibyteResult.stdout)).toBeLessThanOrEqual(5);
    expect(multibyteResult.truncated).toBe(true);
    expect(multibyteResult.stdout).not.toContain('\ufffd');
    expect(multibyteResult.stdoutDroppedBytes).toBe(12 - Buffer.byteLength(multibyteResult.stdout));
    await multibyte.dispose();
  });
  it('retains the head and tail halves of overflowing exec output', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'mar-tools-head-tail-'));
    roots.push(workspace);
    const paths = new WorkspacePathResolver(workspace);
    const tool = new ExecTool(paths, 8);
    const result = await tool.execute({
      action: 'start',
      command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('head01234567tail')"`,
      yieldMs: 1_000
    });
    expect(result.stdout).toBe('headtail');
    expect(result.stdoutDroppedBytes).toBe(8);
    expect(result.truncated).toBe(true);
    await tool.dispose();
  });
  it('preserves patch string and object inputs with tool-owned validation', () => {
    const patch = '*** Begin Patch\n*** End Patch';
    expect(applyPatchToolInput(patch)).toBe(patch);
    expect(applyPatchToolInput({ input: patch })).toBe(patch);
    for (const input of [undefined, null, {}, { input: 12 }]) {
      expect(() => applyPatchToolInput(input)).toThrowError(
        expect.objectContaining({ code: 'MAR_AGENT_TOOL_INPUT_INVALID' })
      );
    }
  });
});
