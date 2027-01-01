import { expect, it, vi } from 'vitest';
import { detectCapabilitiesAsync } from '../../src/capabilities.js';
import { capabilityRefreshInterval } from '../../src/service/node-connection-lifecycle-service.js';

const calls = vi.hoisted(() => {
  let active = 0;
  let peak = 0;
  const commands: string[] = [];
  return {
    commands,
    peak: () => peak,
    async run(file: string, args: string[]) {
      const command = [file, ...args].join(' ');
      commands.push(command);
      peak = Math.max(peak, ++active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      --active;
      if (command.endsWith('python3 --version')) throw new Error('missing');
      return { status: 0, stdout: file === 'powershell.exe' ? 'True' : '2.1.283', stderr: '' };
    }
  };
});
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFile(
    file: string,
    args: string[],
    _options: unknown,
    done: (error: unknown, result?: unknown) => void
  ) {
    calls.run(file, args).then(
      (result) => done(null, result),
      (error) => done(error)
    );
  }
}));
vi.mock('../../src/operational.js', async (original) => ({
  ...(await original<typeof import('../../src/operational.js')>()),
  runRunnerProbe: calls.run
}));

it('bounds Windows process fan-out while preserving runner, desktop and fallback discovery', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
  try {
    const result = await detectCapabilitiesAsync();
    expect(result.claudeCode).toEqual({ available: true, version: '2.1.283' });
    expect(result.codex.available && result.openCode?.available).toBe(true);
    expect(result.metadata?.desktopSession).toBe('AVAILABLE');
    expect(result.metadata?.runtimeCommands?.map((c) => c.command)).toEqual([
      'npx',
      'git',
      'python',
      'pip3'
    ]);
    expect(calls.peak()).toBe(2);
    expect(calls.commands.some((cmd) => cmd.includes('auth status'))).toBe(false);
    expect(calls.commands).not.toContain('where.exe python3');
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
});

it('does not start queued Windows commands after stopping during the first probes', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
  try {
    const cancel = new AbortController();
    const first = calls.commands.length;
    const probe = detectCapabilitiesAsync({}, cancel.signal);
    cancel.abort();
    await expect(probe).rejects.toBe(cancel.signal.reason);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(calls.commands.slice(first)).toHaveLength(2);
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
});

it('staggers Windows nodes without changing Unix polling', () => {
  const random = vi.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValueOnce(0.5);
  try {
    expect(capabilityRefreshInterval('win32')).toBe(240_000);
    expect(capabilityRefreshInterval('win32')).toBe(270_000);
    expect(capabilityRefreshInterval('linux')).toBe(60_000);
    expect(capabilityRefreshInterval('darwin')).toBe(60_000);
  } finally {
    random.mockRestore();
  }
});
