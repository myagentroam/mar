import { AsyncLocalStorage, createHook } from 'node:async_hooks';
import { setImmediate } from 'node:timers/promises';
import { queryObjects } from 'node:v8';
import { describe, expect, it, vi } from 'vitest';
import { ExtensionResourceScope } from '../../src/extensions/resources.js';
import { ExecutionToolPermissions, withToolPermissions } from '../../src/tools/permissions.js';
import { LocalWorkspaceTools } from '../support/local-workspace-tools.js';
import { ExecTool } from '../../src/host/local-exec-tool.js';
import { WorkspacePathResolver } from '../../src/tools/shared/path-resolver.js';
import { createToolWaitInterrupt } from '../../src/tools/wait.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodeCells } from '../../src/tools/code-mode/cells.js';
import { createSessionToolScheduler } from '../../src/tools/scheduler.js';

describe('async context growth guardrails', () => {
  it('releases exited command scopes before the first terminal poll', async () => {
    class Policy extends ExecutionToolPermissions {}
    const root = await mkdtemp(join(tmpdir(), 'mar-unclaimed-'));
    const tool = new ExecTool(new WorkspacePathResolver(root));
    const owner = { sessionId: 'session' };
    const launch = (executionId: string, timeout: boolean) =>
      withToolPermissions(new Policy('full-access', { ...owner, executionId }), () =>
        tool.execute(
          { command: 'echo delayed', login: false, ...(timeout ? { timeoutMs: 60000 } : {}) },
          undefined,
          owner,
          createToolWaitInterrupt(() => true)
        )
      );
    try {
      const ids: string[] = [];
      for (let i = 0; i < 4; i++) {
        const start = await launch(`launch-${i}`, i % 2 === 0);
        expect(start.status).toBe('running');
        ids.push(start.processId);
      }
      await vi.waitFor(
        () => {
          const items = tool.listSessionResources(owner.sessionId);
          expect(items).toHaveLength(ids.length);
          expect(items.every((item) => item.status === 'completed')).toBe(true);
          expect(queryObjects(Policy)).toBe(0);
        },
        { timeout: 3000 }
      );
      for (const processId of ids) {
        const poll = () => tool.execute({ action: 'poll', processId }, undefined, owner);
        const first = await poll();
        expect(first.cached).toBeUndefined();
        expect(first.stdout).toContain('delayed');
        expect(await poll()).toMatchObject({ cached: true, stdout: first.stdout });
      }
    } finally {
      await tool.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('replays completed commands without retaining the caller permission scope', async () => {
    class Policy extends ExecutionToolPermissions {}
    const root = await mkdtemp(join(tmpdir(), 'mar-exec-context-'));
    const tools = new LocalWorkspaceTools(root);
    const launch = (executionId: string) =>
      withToolPermissions(new Policy('full-access', { sessionId: 'session', executionId }), () =>
        tools.exec({ command: 'echo receipt', login: false })
      );
    try {
      let processId = '';
      for (let i = 0; i < 4; i++) processId = (await launch(`exec-${i}`)).processId;
      // OS process handles can survive the close event for another loop iteration.
      await vi.waitFor(() => expect(queryObjects(Policy)).toBe(0), { timeout: 3000 });
      expect(await tools.exec({ action: 'poll', processId })).toMatchObject({
        cached: true,
        stdout: expect.stringContaining('receipt')
      });
    } finally {
      await tools.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(['completed', 'failed', 'background'] as const)(
    'retains %s cell receipts without retaining the launching execution',
    async (mode) => {
      class LaunchOwner {}
      class Policy extends ExecutionToolPermissions {}
      const cells = new CodeCells();
      // Tracing causes settled promises to carry the tool's asynchronous context too.
      const current = new AsyncLocalStorage<LaunchOwner>();
      const spans = new WeakMap<object, LaunchOwner>();
      const tracing = createHook({
        init(_id, type, _parent, resource) {
          const owner = current.getStore();
          if (type === 'PROMISE' && owner) spans.set(resource, owner);
        }
      });
      const launch = async (index: number) => {
        const context = {
          sessionId: 'session',
          executionId: `launch-${index}`,
          mode: 'run' as const,
          signal: new AbortController().signal,
          owner: new LaunchOwner()
        };
        const failure = new Error('launch failed', { cause: context.owner });
        const source = mode === 'background' ? '// @options: {"yieldMs":0}\n1' : '1';
        const start = withToolPermissions(
          new Policy('full-access', {
            sessionId: context.sessionId,
            executionId: context.executionId
          }),
          () =>
            cells.start(source, context, async () => {
              if (mode !== 'completed') throw failure;
              return { content: '' };
            })
        );
        if (mode === 'failed') {
          try {
            await start;
          } catch (error) {
            if (error instanceof Error && error.cause === failure) return;
            throw error;
          }
          throw new Error('Expected the original failure');
        }
        await start;
      };
      try {
        tracing.enable();
        for (let i = 0; i < 8; i++) await current.run(new LaunchOwner(), () => launch(i));
        await setImmediate();
        const receipts = cells.snapshot('session');
        expect(receipts).toHaveLength(8);
        expect(queryObjects(LaunchOwner)).toBe(0);
        expect(queryObjects(Policy)).toBe(0);
        const result = await cells.wait(
          { cellId: receipts[0]!.cellId },
          {
            sessionId: 'session',
            executionId: 'next',
            mode: 'run',
            signal: new AbortController().signal
          }
        );
        expect(result.data).toMatchObject({
          cached: mode !== 'background',
          status: mode === 'completed' ? 'completed' : 'failed',
          ...(mode === 'completed' ? {} : { error: { message: 'launch failed' } })
        });
      } finally {
        tracing.disable();
        current.disable();
        await cells.dispose();
      }
    }
  );

  it('does not retain completed resource contexts across repeated scope lifetimes', async () => {
    const cycle = async () => {
      const scope = new ExtensionResourceScope();
      for (let index = 0; index < 100; index++)
        scope.effect(() => async () => {
          await Promise.resolve();
        });
      await scope.ready();
      await scope.dispose();
    };
    await cycle();
    await setImmediate();
    const baseline = queryObjects(AsyncLocalStorage);
    for (let round = 0; round < 5; round++) {
      await cycle();
      await setImmediate();
      expect(queryObjects(AsyncLocalStorage)).toBe(baseline);
    }
  });

  it('does not retain idle scheduler contexts after their Session owners are released', async () => {
    const cycle = async () => {
      for (let index = 0; index < 20; index++) {
        const schedule = createSessionToolScheduler();
        await schedule(undefined, async () => 'done');
      }
    };
    await cycle();
    await setImmediate();
    const baseline = queryObjects(AsyncLocalStorage);
    for (let round = 0; round < 5; round++) {
      await cycle();
      await setImmediate();
      expect(queryObjects(AsyncLocalStorage)).toBe(baseline);
    }
  });
});
