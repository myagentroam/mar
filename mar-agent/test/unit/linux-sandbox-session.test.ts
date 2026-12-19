import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { describe, it, expect, vi } from 'vitest';
import {
  BubblewrapSandboxExecutor,
  probeBubblewrapSandbox,
  LINUX_BUBBLEWRAP_SANDBOX_POLICY_VERSION
} from '../../src/sandbox/linux/index.js';
import { signalProcessTree } from '../../src/host/process-control.js';

const executor = () =>
  new BubblewrapSandboxExecutor({
    profile: { policyVersion: LINUX_BUBBLEWRAP_SANDBOX_POLICY_VERSION }
  });
const command = (command: string) => ({
  command,
  shell: true,
  cwd: '/',
  environment: {},
  detached: true
});

// Establish the host capability independently: a missing SDK limit must never
// be interpreted as evidence that the host cannot enforce one.
function supportsMemoryScope(bytes: number) {
  const result = spawnSync(
    '/usr/bin/systemd-run',
    [
      '--user',
      '--scope',
      '--quiet',
      '--collect',
      '--expand-environment=no',
      `--property=MemoryMax=${bytes}`,
      '--',
      '/bin/sh',
      '-ec',
      'group=$(cut -d: -f3 /proc/self/cgroup); cat "/sys/fs/cgroup$group/memory.max"'
    ],
    {
      env: { PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR: `/run/user/${process.getuid!()}` },
      encoding: 'utf8',
      timeout: 3000,
      killSignal: 'SIGKILL'
    }
  );
  if (result.error) {
    expect(result.error).toMatchObject({ code: expect.stringMatching(/^(ENOENT|EACCES|EPERM)$/u) });
    return false;
  }
  expect(result.signal).toBeNull();
  if (result.status !== 0 || result.stdout.trim() === 'max') return false;
  expect(result.stdout.trim()).toBe(String(bytes));
  return true;
}

describe.runIf(process.platform === 'linux' && existsSync('/usr/bin/bwrap'))(
  'Resident Linux sandbox',
  () => {
    it('keeps the sandbox for probes and sessions without a user manager only when opted in', async () => {
      // Point the launcher at an absent runtime directory without changing the real UID.
      const uid = vi.spyOn(process, 'getuid').mockReturnValue(4294967295);
      const profile = {
        policyVersion: LINUX_BUBBLEWRAP_SANDBOX_POLICY_VERSION,
        maxMemoryBytes: 384 * 1024 ** 2
      };
      const optional = { ...profile, memoryLimitMode: 'BEST_EFFORT' as const };
      try {
        await expect(probeBubblewrapSandbox({ profile })).rejects.toMatchObject({
          code: 'SANDBOX_UNAVAILABLE'
        });
        await expect(probeBubblewrapSandbox({ profile: optional })).resolves.toMatchObject({
          version: expect.any(String)
        });
        const session = await new BubblewrapSandboxExecutor({ profile: optional }).openSession('/');
        try {
          const child = await session.spawn(
            command('test "$HOME" = /home/mar && test ! -e /proc/1/root/etc/shadow && exit 23')
          );
          expect((await once(child, 'close'))[0]).toBe(23);
        } finally {
          await session.dispose();
        }
      } finally {
        uid.mockRestore();
      }
    });
    it.each(['REQUIRED', 'BEST_EFFORT'] as const)(
      'honors host support for the cgroup memory ceiling before running workloads (%s)',
      async (memoryLimitMode) => {
        const maxMemoryBytes = 384 * 1024 ** 2;
        const profile = {
          policyVersion: LINUX_BUBBLEWRAP_SANDBOX_POLICY_VERSION,
          maxMemoryBytes,
          memoryLimitMode
        };
        const supported = supportsMemoryScope(maxMemoryBytes);
        if (!supported && memoryLimitMode === 'REQUIRED') {
          await expect(probeBubblewrapSandbox({ profile })).rejects.toMatchObject({
            code: 'SANDBOX_UNAVAILABLE'
          });
          return;
        }
        const limited = new BubblewrapSandboxExecutor({ profile });
        const child = await limited.spawn(
          command('test "$HOME" = /home/mar && test ! -e /etc/shadow && echo ready && read input')
        );
        try {
          const ready = once(child.stdout, 'data').then(([data]) =>
            expect(data.toString()).toBe('ready\n')
          );
          await Promise.race([
            ready,
            once(child, 'close').then(() => {
              throw new Error('limited sandbox exited before readiness');
            })
          ]);
          if (!supported) return;
          const scope = (await readFile('/proc/' + child.pid + '/cgroup', 'utf8')).trim().slice(3);
          expect(scope).not.toBe((await readFile('/proc/self/cgroup', 'utf8')).trim().slice(3));
          expect((await readFile('/sys/fs/cgroup' + scope + '/memory.max', 'utf8')).trim()).toBe(
            String(maxMemoryBytes)
          );
        } finally {
          if (child.exitCode === null && child.signalCode === null) {
            const closed = once(child, 'close');
            child.stdin.end('done\n');
            await closed;
          }
        }
      }
    );
    it('sets process and file limits but inherits CPU time for commands and the launcher', async () => {
      const sandbox = await executor().openSession('/');
      try {
        const child = await sandbox.spawn(
          command(
            'grep -hE "Max (cpu time|processes|open files) " /proc/$$/limits; grep "Max cpu time" /proc/$PPID/limits'
          )
        );
        let output = '';
        child.stdout.on('data', (chunk) => (output += chunk));
        expect((await once(child, 'close'))[0]).toBe(0);

        expect(output).toMatch(/Max processes\s+1024\s+1024/);
        expect(output).toMatch(/Max open files\s+1024\s+1024/);
        const hostCpu = (await readFile('/proc/self/limits', 'utf8'))
          .split('\n')
          .find((line) => line.startsWith('Max cpu time'))
          ?.trimEnd();
        expect(
          output
            .split('\n')
            .filter((line) => line.startsWith('Max cpu time'))
            .map((line) => line.trimEnd())
        ).toEqual([hostCpu, hostCpu]);
      } finally {
        await sandbox.dispose();
      }
    });
    it('terminates remaining group members when a cancelled shell exits before them', async () => {
      const sandbox = await executor().openSession('/');
      try {
        const child = await sandbox.spawn(
          command(`sh -c 'trap "" TERM; echo ready; exec sleep 60' & wait`)
        );
        await once(child.stdout, 'data');
        const closed = once(child, 'close');
        await signalProcessTree(child, 'SIGTERM');
        await closed;
      } finally {
        await sandbox.dispose();
      }
    }, 3000);
    it('releases output backpressure when a consumer discards an unread pipe', async () => {
      const sandbox = await executor().openSession('/');
      try {
        const child = await sandbox.spawn(command('head -c 4194304 /dev/zero; echo finished >&2'));
        const closed = once(child, 'close');
        const done = once(child.stderr, 'data');
        await once(child.stdout, 'readable');
        child.stdout.destroy();
        expect(String((await done)[0])).toBe('finished\n');
        expect((await closed)[0]).toBe(0);
      } finally {
        await sandbox.dispose();
      }
    }, 3000);
    it('shares live processes, HOME and IPC only inside one sandbox and closes the entire namespace', async () => {
      const sandbox = await executor().openSession('/');
      try {
        const child = await sandbox.spawn(
          command('echo $$ > "$HOME/pid"; echo ready; read value; echo "$value"; sleep 60')
        );
        expect(String((await once(child.stdout, 'data'))[0])).toContain('ready');
        const check = await sandbox.spawn(
          command('kill -0 $(cat "$HOME/pid") && echo visible; readlink /proc/self/ns/pid')
        );
        let output = '';
        check.stdout.on('data', (data) => (output += data));
        expect((await once(check, 'close'))[0]).toBe(0);
        expect(output).toMatch(/^visible\npid:/);
        const other = await executor().openSession('/');
        try {
          const isolated = await other.spawn(
            command('test ! -e "$HOME/pid" && readlink /proc/self/ns/pid')
          );
          let result = '';
          isolated.stdout.on('data', (d) => (result += d));
          expect((await once(isolated, 'close'))[0]).toBe(0);
          expect(result).toMatch(/^pid:/);
          expect(output).not.toContain(result);
        } finally {
          await other.dispose();
        }
        child.stdin.write('hello\n');
        expect(String((await once(child.stdout, 'data'))[0])).toBe('hello\n');
        const closed = once(child, 'close');
        await signalProcessTree(child, 'SIGKILL');
        await closed;
        const live = await sandbox.spawn(command('sleep 60'));
        await once(live, 'spawn');
        const gone = once(live, 'close');
        await sandbox.dispose();
        await gone;
        await expect(sandbox.spawn(command('true'))).rejects.toMatchObject({
          code: 'SANDBOX_UNAVAILABLE'
        });
      } finally {
        await sandbox.dispose();
      }
    });
  }
);
