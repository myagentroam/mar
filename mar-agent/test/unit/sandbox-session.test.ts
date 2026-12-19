import { ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { expect, it } from 'vitest';
import { SandboxSession } from '../../src/sandbox/linux/sandbox-session.js';
import { LINUX_BUBBLEWRAP_SANDBOX_POLICY_VERSION } from '../../src/sandbox/linux/profile.js';
import { WorkerPool } from '../../src/tools/code-mode/worker-pool.js';
import { SessionWorker } from '../../src/tools/code-mode/session-worker.js';

const request = { command: '/bin/true', cwd: '/', environment: {}, detached: true };

// Drive the private stdio protocol without relying on the OS timing of exit and close.
function fixture() {
  const worker = Object.assign(new ChildProcess(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough()
  });
  const session = new SandboxSession(worker as ChildProcessWithoutNullStreams, {
    profile: { policyVersion: LINUX_BUBBLEWRAP_SANDBOX_POLICY_VERSION },
    mounts: [],
    runtimeMounts: [],
    executable: '/usr/bin/bwrap',
    arguments: [],
    command: [],
    seccomp: Buffer.alloc(0),
    detached: true
  });
  const frame = (...values: unknown[]) => worker.stdout.write(JSON.stringify(values) + '\n');
  frame(0, 'ready');
  return { worker, session, frame };
}

it('stops admitting commands on launcher exit but drains final frames before release', async () => {
  const { worker, session, frame } = fixture();
  await session.ready();
  const child = await session.spawn(request);
  frame(1, 'spawn');
  const pending = new Promise<Error | null | undefined>((resolve) => {
    child.stdin.write('unacknowledged', resolve);
  });
  worker.emit('exit', 1, null);
  expect(session.closed).toBe(true);
  expect(child.stdin.writable).toBe(false);
  await expect(session.spawn(request)).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' });
  let disposed = false;
  const drain = session.dispose().then(() => {
    disposed = true;
  });
  frame(1, 'stdout', Buffer.from('last output').toString('base64'));
  frame(1, 'exit', 7, null);
  frame(1, 'close', 7, null);
  await Promise.resolve();
  expect(disposed).toBe(false);
  worker.emit('close', 1, null);
  await drain;
  await expect(pending).resolves.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' });
  expect(child.stdout.read()?.toString()).toBe('last output');
  expect(child.exitCode).toBe(7);
});

it.each([true, false])(
  'finishes Code Mode cleanup when launch fails without exit (close first: %s)',
  async (closeFirst) => {
    const { worker, session, frame } = fixture();
    await session.ready();
    const child = await session.spawn(request);
    const code = new SessionWorker(child, request, false, undefined, undefined);
    let failure: unknown;
    code.attach('cell', {
      receive() {},
      fail(error) {
        failure = error;
      }
    });
    frame(1, 'failed');
    expect(failure).toMatchObject({ code: 'SANDBOX_UNAVAILABLE' });
    if (closeFirst) frame(1, 'close', 1, null);
    expect(code.detach()).toBe(false);
    const finished = code.waitForExit();
    if (!closeFirst) frame(1, 'close', 1, null);
    worker.emit('close', 0, null);
    expect(
      await Promise.race([
        finished.then(() => true),
        new Promise((resolve) => setImmediate(() => resolve(false)))
      ])
    ).toBe(true);
  }
);

it('does not lend a cached Code Mode process after its namespace exits', async () => {
  const { worker, session, frame } = fixture();
  const pool = new WorkerPool();
  await session.ready();
  const child = await session.spawn(request);
  frame(1, 'spawn');
  expect(pool.release(request, child)).toBe(true);
  worker.emit('exit', 1, null);
  const cached = pool.take(request);
  worker.emit('close', 1, null);
  await pool.dispose();
  expect(cached).toBeUndefined();
});
