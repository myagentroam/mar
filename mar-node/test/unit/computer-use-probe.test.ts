import { describe, expect, it, vi } from 'vitest';
import {
  captureAvailable,
  CuaDriverAdapter,
  inputAvailable
} from '../../src/computer-use/cua-adapter.js';
import { ComputerUseProvider } from '../../src/computer-use/provider.js';
import { createTransientDriverFixture } from './support/computer-use-driver-fixture.js';

vi.mock('../../src/computer-use/indicator.js', () => ({
  startComputerUseIndicator: async () => ({ close: async () => undefined })
}));

describe('Computer Use support mapping', () => {
  it('maps Windows permissions to input, not capture', () => {
    const report = {
      elevated: false,
      integrity_level: 'medium',
      integrity_level_rid: 'S-1-16-8192',
      uia: true,
      post_message: true
    };
    expect(inputAvailable('windows', report)).toBe(true);
    expect(captureAvailable('windows', report)).toBe(false);
    // Without post_message the desktop answers but cannot receive input.
    expect(inputAvailable('windows', { ...report, post_message: false })).toBe(false);
    expect(inputAvailable('windows', undefined)).toBe(false);
  });

  it('requires an actual Linux display instead of trusting the call', () => {
    expect(inputAvailable('linux', { atspi: true, x11: false, xsend_event: false })).toBe(false);
    expect(captureAvailable('linux', { atspi: true, x11: false })).toBe(false);
    expect(inputAvailable('linux', { x11: true })).toBe(true);
    expect(captureAvailable('linux', { x11: true })).toBe(true);
    // A Wayland display that exists but was not opted into is not usable.
    expect(inputAvailable('linux', { wayland: true })).toBe(false);
    expect(captureAvailable('linux', { wayland: true })).toBe(false);
    expect(inputAvailable('linux', { wayland: true, wayland_enabled: false })).toBe(false);
    expect(inputAvailable('linux', { wayland: true, wayland_enabled: true })).toBe(true);
    expect(captureAvailable('linux', { wayland: true, wayland_enabled: true })).toBe(true);
  });

  it('separates macOS screen recording from Accessibility input', () => {
    expect(captureAvailable('macos', { accessibility: false, screen_recording: true })).toBe(true);
    expect(inputAvailable('macos', { accessibility: false, screen_recording: true })).toBe(false);
    expect(captureAvailable('macos', { accessibility: true, screen_recording: false })).toBe(false);
    expect(inputAvailable('macos', { accessibility: true, screen_recording: false })).toBe(true);
  });
});

describe('Computer Use Driver probing and dispatch', () => {
  it.each([
    {
      name: 'PNG',
      desktopResult: { isError: false, images: [{ mimeType: 'image/png', dataBase64: 'fixture' }] },
      reasonCode: null
    },
    {
      name: 'native capture failure',
      desktopResult: { isError: true, images: [] },
      reasonCode: 'COMPUTER_UNAVAILABLE'
    },
    {
      name: 'reply without an image',
      desktopResult: { isError: false, images: [] },
      reasonCode: 'COMPUTER_UNAVAILABLE'
    },
    {
      name: 'native capture exception',
      desktopResult: 'throw' as const,
      reasonCode: 'COMPUTER_PROBE_FAILED'
    }
  ])(
    'checks Windows primary display with a $name response',
    async ({ desktopResult, reasonCode }) => {
      const capture = reasonCode === null;
      const fixture = await createTransientDriverFixture({
        failFirst: false,
        desktopResult
      });
      const adapter = new CuaDriverAdapter({ runtimeDirectory: fixture.directory });
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      try {
        Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
        await expect(adapter.probe()).resolves.toMatchObject({
          supportsInput: true,
          supportsScreenshot: capture,
          supportsPrimaryDisplay: capture,
          reasonCode
        });
        expect(fixture.calls).toEqual([
          ['check_permissions', {}],
          ['get_desktop_state', { session: 'mar-desktop-probe' }]
        ]);
        expect(fixture.attempts()).toBe(1);
      } finally {
        Object.defineProperty(process, 'platform', platform);
        try {
          await adapter.close();
        } finally {
          await fixture.remove();
        }
      }
    }
  );

  it.each(['win32', 'linux', 'darwin'] as const)(
    'dispatches repeated scripts on %s without probing again and returns native failures',
    async (platformName) => {
      const fixture = await createTransientDriverFixture({ failFirst: false });
      const provider = new ComputerUseProvider({
        enabled: true,
        runtimeDirectory: fixture.directory,
        runtimeVersion: 'fixture'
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
        expect(fixture.calls.map(([tool]) => tool)).toEqual([
          'check_permissions',
          ...(platformName === 'win32' ? ['get_desktop_state'] : []),
          'run_script',
          'run_script'
        ]);
        expect(fixture.attempts()).toBe(2); // One support Driver and one warm Session Driver.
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
