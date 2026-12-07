import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startComputerUseIndicator } from '../../src/computer-use/indicator.js';

describe.skipIf(process.platform !== 'linux')('Computer Use indicator helper lifetime', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'mar-indicator-test-'));
    // Select X11 but run a fixture helper rather than touching a real desktop.
    vi.stubEnv('DISPLAY', ':fixture');
    vi.stubEnv('WAYLAND_DISPLAY', undefined);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  async function start(source: string) {
    const fixture = join(directory, 'helper.cjs');
    await writeFile(fixture, source);
    // Use the active Node binary, even when the test runner's PATH is different.
    await writeFile(
      join(directory, 'mar-computer-use-indicator'),
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)}\n`,
      { mode: 0o700 }
    );
    const indicator = await startComputerUseIndicator(directory);
    if (indicator === undefined) throw new Error('Expected the X11 helper.');
    return indicator;
  }

  it.each([
    [0, 'closed'],
    [1, 'cleanup-failed']
  ])('reports exit %i after owner EOF as %s and closes only once', async (exitCode, outcome) => {
    const indicator = await start(`
      process.stdin.on('end', () => process.exit(${exitCode}));
      process.stdin.resume();
      console.log('MAR_INDICATOR_READY');
    `);
    const close = indicator.close();
    expect(indicator.close()).toBe(close);
    await expect(close).resolves.toBe(outcome);
  });

  it('reports a helper gone before owner EOF as lost, even after a clean exit', async () => {
    const pidFile = join(directory, 'pid');
    const indicator = await start(`
      process.on('SIGTERM', () => process.exit(0));
      require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      console.log('MAR_INDICATOR_READY');
      process.stdin.resume();
    `);
    try {
      const pid = Number(await readFile(pidFile, 'utf8'));
      process.kill(pid, 'SIGTERM');
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
      await expect(indicator.close()).resolves.toBe('lost');
    } finally {
      await indicator.close();
    }
  });

  it('reaps a helper that ignores EOF and SIGTERM', async () => {
    const indicator = await start(`
      process.on('SIGTERM', () => {});
      process.stdin.on('end', () => setTimeout(() => process.exit(0), 3000));
      process.stdin.resume();
      console.log('MAR_INDICATOR_READY');
    `);
    await expect(indicator.close()).resolves.toBe('cleanup-failed');
  });
});

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
