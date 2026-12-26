import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { CuaDriverAdapter } from '../../src/computer-use/cua-adapter.js';
import { ComputerUseProvider } from '../../src/computer-use/provider.js';
import { createTransientDriverFixture } from './support/computer-use-driver-fixture.js';

vi.mock('../../src/computer-use/indicator.js', () => ({
  startComputerUseIndicator: async () => ({ close: async () => undefined })
}));

describe('Computer Use Driver dispatch', () => {
  it('preserves window JPEG bytes and reads their actual dimensions after a PNG', async () => {
    const pixels = sharp({ create: { width: 13, height: 7, channels: 3, background: 'red' } });
    const images = [
      { mimeType: 'image/png', dataBase64: (await pixels.png().toBuffer()).toString('base64') },
      {
        mimeType: 'image/jpeg',
        dataBase64: (await pixels.resize(8, 4).jpeg().toBuffer()).toString('base64')
      }
    ];
    const fixture = await createTransientDriverFixture({ failFirst: false, images });
    const adapter = new CuaDriverAdapter({ runtimeDirectory: fixture.directory });
    try {
      const result = await adapter.runScript({
        code: 'return 1;',
        timeoutMs: 1000,
        signal: new AbortController().signal,
        createCaptureDirectory: async () => fixture.directory
      });
      expect(result.images).toEqual([
        { ...images[0], width: 13, height: 7 },
        { ...images[1], width: 8, height: 4 }
      ]);
    } finally {
      try {
        await adapter.close();
      } finally {
        await fixture.remove();
      }
    }
  });

  it.each(['win32', 'linux', 'darwin'] as const)(
    'dispatches repeated scripts on %s without probing and returns native failures',
    async (platformName) => {
      const fixture = await createTransientDriverFixture({ failFirst: false });
      const provider = new ComputerUseProvider(() => true, {
        createAdapter: () => new CuaDriverAdapter({ runtimeDirectory: fixture.directory })
      });
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      try {
        Object.defineProperty(process, 'platform', { ...platform, value: platformName });
        const binding = await provider.bind({
          runId: 'run',
          sessionId: 'session',
          mode: 'run',
          enabled: true,
          modelSupportsImages: true
        });
        if (binding === undefined) throw new Error('Computer Use did not bind');
        expect(fixture.attempts()).toBe(0);
        expect(fixture.calls).toEqual([]);
        const signal = new AbortController().signal;
        await expect(
          binding.call({ code: 'return 1;', timeoutMs: 1000 }, signal)
        ).resolves.toMatchObject({
          status: 'COMPLETED',
          script: { ok: true, value: 1 }
        });
        await expect(
          binding.call({ code: 'await cua.listWindows();', timeoutMs: 1000 }, signal)
        ).resolves.toMatchObject({
          status: 'COMPLETED',
          outcome: 'SUCCEEDED',
          completed: true,
          script: {
            ok: false,
            error: { kind: 'exception', op: 'list_windows', message: 'The desktop is unavailable.' }
          }
        });
        expect(fixture.calls.map(([tool]) => tool)).toEqual(['run_script', 'run_script']);
        expect(fixture.attempts()).toBe(1);
      } finally {
        Object.defineProperty(process, 'platform', platform);
        try {
          await provider.dispose();
        } finally {
          await fixture.remove();
        }
      }
    }
  );

  it('can dispatch again after a transient Driver creation failure', async () => {
    const fixture = await createTransientDriverFixture();
    const adapter = new CuaDriverAdapter({ runtimeDirectory: fixture.directory });
    try {
      const run = () =>
        adapter.runScript({
          code: 'return 1;',
          timeoutMs: 100,
          signal: new AbortController().signal,
          createCaptureDirectory: async () => fixture.directory
        });
      await expect(run()).rejects.toMatchObject({
        code: 'COMPUTER_RUNTIME_UNAVAILABLE'
      });
      expect(fixture.attempts()).toBe(1);
      await expect(run()).resolves.toMatchObject({ report: { ok: true } });
      await expect(run()).resolves.toMatchObject({ report: { ok: false } });
      expect(fixture.calls.map(([tool]) => tool)).toEqual(['run_script', 'run_script']);
      expect(fixture.attempts()).toBe(2);
    } finally {
      try {
        await adapter.close();
      } finally {
        await fixture.remove();
      }
    }
  });

  it.each([false, true])(
    'does not dispatch if cancelled while preparing script resources (preparation fails: %s)',
    async (failPreparation) => {
      const fixture = await createTransientDriverFixture({ failFirst: false });
      const adapter = new CuaDriverAdapter({ runtimeDirectory: fixture.directory });
      const stop = new AbortController();
      try {
        await expect(
          adapter.runScript({
            code: 'return 1;',
            timeoutMs: 100,
            signal: stop.signal,
            createCaptureDirectory: async () => {
              stop.abort();
              if (failPreparation) throw new Error('Could not prepare the capture directory.');
              return fixture.directory;
            }
          })
        ).rejects.toMatchObject({ code: 'COMPUTER_STOPPED_BEFORE_DISPATCH' });
        expect(fixture.calls).toEqual([]);
      } finally {
        try {
          await adapter.close();
        } finally {
          await fixture.remove();
        }
      }
    }
  );
});
