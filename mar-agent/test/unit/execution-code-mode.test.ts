import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalAgentHost } from '../../src/host.js';
import { JsonlSessionStore } from '../../src/session/store/index.js';
import { describe, expect, it, vi } from 'vitest';
import { createExecutionCodeModeContext } from '../../src/sdk/execution-code-mode.js';

describe('execution code mode retention', () => {
  it('retains reads and failed writes across turns without writing read-only records', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mar-cell-recency-'));
    const host = new LocalAgentHost({ homeDirectory: home, workspace: home });
    const store = await JsonlSessionStore.open(home);
    try {
      const { id: sessionId } = await store.createSession({ workspace: home });
      const owner = {};
      let seq = 0;
      const run = async (code: string) => {
        const release = await store.acquireSessionLease(sessionId, owner);
        const executionId = 'step-' + ++seq;
        try {
          const call = { name: 'code_exec', callId: executionId, arguments: code };
          const create = createExecutionCodeModeContext({
            store,
            sessionId,
            executionId,
            turnId: executionId,
            writerOwner: owner,
            supportsImages: false,
            tools: [],
            permissionStop: () => undefined,
            assertLive: () => {},
            pin: () => () => {},
            cleanupFailed: () => {}
          });
          return await host.executeTool(call, {
            mode: 'run',
            sessionId,
            executionId,
            signal: new AbortController().signal,
            codeMode: {
              ...(await create(call)),
              invoke: async () => {
                throw Error('Unexpected tool');
              }
            }
          });
        } finally {
          await release();
        }
      };
      await run("for(let i=0;i<128;i++) state.set('k'+i,i)");
      await run("for(let i=0;i<1000;i++) state.get('k0'); state.has('k1'); state.keys()");
      await expect(
        run("state.get('k1'); state.set('discard',1); throw Error('fail')")
      ).rejects.toThrow();
      await run(
        "if (state.keys()[0] !== 'k3') throw Error('Wrong eviction order'); state.set('new',1)"
      );
      const entries = await store.readCodeModeState(sessionId);
      expect(entries).toHaveLength(128);
      expect(entries.slice(0, 2).map((e) => e.key)).toEqual(['k0', 'k1']);
      expect(entries.at(-1)?.key).toBe('new');
      const updates = (await store.read(sessionId)).filter((r) => r.type === 'code.state.updated');
      expect(updates).toHaveLength(3);
      expect(updates[1]?.payload).toMatchObject({
        mutations: [{ operation: 'set', key: 'discard', evictedKey: 'k2' }]
      });
      expect(updates[2]?.payload).toMatchObject({
        mutations: [{ operation: 'set', key: 'new', evictedKey: 'k3' }]
      });
    } finally {
      await host.dispose();
      await store.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('releases the retained lease if extension pinning fails', async () => {
    const release = vi.fn(async () => {});
    const failure = new Error('pin failed');
    const create = createExecutionCodeModeContext({
      store: {
        readCodeModeStateSnapshot: async () => ({ entries: [] }),
        retainSessionLease: async () => release
      } as never,
      sessionId: 'session',
      executionId: 'execution',
      turnId: 'turn',
      writerOwner: {},
      supportsImages: false,
      tools: [],
      permissionStop: () => undefined,
      assertLive: () => {},
      pin: () => {
        throw failure;
      },
      cleanupFailed: () => {}
    });
    const context = await create({ name: 'code_exec', callId: 'call' } as never);
    await expect(context.retainSession()).rejects.toBe(failure);
    expect(release).toHaveBeenCalledOnce();
  });
});
