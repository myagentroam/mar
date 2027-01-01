import { describe, expect, it, vi } from 'vitest';
import { detectDesktopSession } from '../../src/desktop-session.js';

describe('Node desktop session', () => {
  it('does not run a probe for Linux without a display context', async () => {
    const command = vi.fn();
    await expect(detectDesktopSession('linux', {}, command)).resolves.toBe('UNAVAILABLE');
    expect(command).not.toHaveBeenCalled();
  });

  it('does not treat an inherited display name as proof of access', async () => {
    const env = { DISPLAY: ':123' };
    const command = vi
      .fn()
      .mockRejectedValueOnce({ code: 1 })
      .mockRejectedValueOnce({ code: 'ENOENT' });
    await expect(detectDesktopSession('linux', env, command)).resolves.toBe('UNAVAILABLE');
    await expect(detectDesktopSession('linux', env, command)).resolves.toBe('UNKNOWN');
    expect(command).toHaveBeenCalledWith('xdpyinfo', ['-display', ':123'], env);
  });

  it('accepts either reachable Linux display without requiring Computer Use', async () => {
    const command = vi.fn((executable: string) =>
      executable === 'xdpyinfo'
        ? Promise.reject({ code: 1 })
        : Promise.resolve({ stdout: '', stderr: '' })
    );
    await expect(
      detectDesktopSession('linux', { DISPLAY: ':123', WAYLAND_DISPLAY: 'wayland-1' }, command)
    ).resolves.toBe('AVAILABLE');
  });

  it('does not infer access from an inherited Wayland socket or probe it by name', async () => {
    const command = vi
      .fn()
      .mockRejectedValueOnce({ code: 1 })
      .mockResolvedValueOnce({ stdout: '' });
    const env = { WAYLAND_SOCKET: '3', WAYLAND_DISPLAY: 'wayland-1' };
    await expect(detectDesktopSession('linux', env, command)).resolves.toBe('UNKNOWN');
    expect(command).not.toHaveBeenCalled();
    const mixed = { ...env, DISPLAY: ':1' };
    await expect(detectDesktopSession('linux', mixed, command)).resolves.toBe('UNKNOWN');
    await expect(detectDesktopSession('linux', mixed, command)).resolves.toBe('AVAILABLE');
    expect(command.mock.calls.map(([file]) => file)).toEqual(['xdpyinfo', 'xdpyinfo']);
  });

  it('preserves an inconclusive X11 result when Wayland is unavailable', async () => {
    const command = vi
      .fn()
      .mockRejectedValueOnce({ code: 'ENOENT' })
      .mockRejectedValueOnce({ code: 1 });
    await expect(
      detectDesktopSession('linux', { DISPLAY: ':1', WAYLAND_DISPLAY: 'wayland-1' }, command)
    ).resolves.toBe('UNKNOWN');
    expect(command).toHaveBeenCalledTimes(2);
  });

  it('does not launch Wayland after cancellation during X11 discovery', async () => {
    const cancel = new AbortController();
    const command = vi.fn().mockRejectedValue({ code: 1 });
    const pending = detectDesktopSession(
      'linux',
      { DISPLAY: ':1', WAYLAND_DISPLAY: 'wayland-1' },
      command,
      cancel.signal
    );
    cancel.abort();
    await pending;
    expect(command).toHaveBeenCalledOnce();
  });

  it.each([
    ['win32', 'True', 'AVAILABLE'],
    ['win32', 'False', 'UNAVAILABLE'],
    ['win32', '', 'UNKNOWN'],
    ['darwin', 'Aqua', 'AVAILABLE'],
    ['darwin', 'System', 'UNAVAILABLE'],
    ['darwin', 'Other', 'UNKNOWN']
  ] as const)('reports %s session output %j as %s', async (platform, stdout, expected) => {
    await expect(
      detectDesktopSession(platform, {}, async () => ({ stdout, stderr: '' }))
    ).resolves.toBe(expected);
  });
});
