import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { NodeOperationAdmission } from '../../src/application/node-operation-admission.js';
import {
  NodeUpgradeCoordinator,
  upgradeMetadata
} from '../../src/service/node-upgrade-coordinator.js';

const attemptId = '00000000-0000-4000-8000-000000000001';

async function coordinator(options: {
  readonly idle: () => boolean;
  readonly noHandshake?: boolean;
  readonly activeRunCount?: () => number;
}) {
  const directory = await mkdtemp(join(tmpdir(), 'mar-idle-upgrade-'));
  const onReady = vi.fn();
  const upgrade = new NodeUpgradeCoordinator(
    () => join(directory, 'upgrade-request.json'),
    options.activeRunCount ?? (() => 0),
    vi.fn(),
    onReady,
    Date.now,
    options.noHandshake ? undefined : async () => undefined,
    options.idle
  );
  onTestFinished(async () => {
    upgrade.stop();
    try {
      if (upgrade.snapshot().state === 'READY_TO_RESTART')
        await vi.waitFor(() => expect(onReady).toHaveBeenCalledOnce());
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  return upgrade;
}

describe('idle auto-upgrade ordering', () => {
  it('does not wait on its own recycled PID after a host restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mar-pid-reuse-'));
    const upgrade = await coordinator({ idle: () => true });
    const path = join(dir, 'upgrade-result.json');
    try {
      await writeFile(path, JSON.stringify({ state: 'INSTALLING', attemptId, pid: process.pid }));
      await upgrade.loadResult(path);
      expect(upgrade.installationResult()).toMatchObject({ state: 'FAILED', attemptId });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([true, false])(
    'recovers a missing result only from the selected version directory (versioned=%s)',
    async (versioned) => {
      const dir = await mkdtemp(join(tmpdir(), 'mar-active-install-'));
      const upgrade = await coordinator({ idle: () => true });
      vi.stubEnv('MAR_NODE_SUPERVISED', '1');
      vi.stubEnv('MAR_NODE_SUPERVISOR_VERSION', versioned ? '1.2.3' : undefined);
      vi.stubEnv('MAR_NODE_UPGRADE_ATTEMPT_ID', attemptId);
      try {
        await upgrade.loadResult(join(dir, 'upgrade-result.json'));
        expect(upgrade.installationResult()).toEqual(
          versioned ? { attemptId, state: 'SUCCEEDED' } : undefined
        );
      } finally {
        vi.unstubAllEnvs();
        await rm(dir, { recursive: true, force: true });
      }
    }
  );

  it('matches a legacy candidate to the actual running entry after a lost terminal write', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mar-legacy-active-'));
    const request = join(dir, 'upgrade-request.json');
    const result = join(dir, 'upgrade-result.json');
    const upgrade = new NodeUpgradeCoordinator(
      () => request,
      () => 0,
      vi.fn(),
      vi.fn()
    );
    const targetVersion = '1.2.3';
    try {
      await writeFile(
        join(dir, 'upgrade-legacy-attempt.json'),
        JSON.stringify({ attemptId, targetVersion })
      );
      const journal = { state: 'INSTALLING', targetVersion, pid: process.pid };
      await writeFile(result, JSON.stringify({ ...journal, entrypoint: join(dir, 'other.js') }));
      await upgrade.loadResult();
      expect(upgrade.legacyResult()).toMatchObject({ state: 'FAILED', attemptId });
      await writeFile(result, JSON.stringify({ ...journal, entrypoint: process.argv[1] }));
      const active = new NodeUpgradeCoordinator(
        () => request,
        () => 0,
        vi.fn(),
        vi.fn()
      );
      await active.loadResult();
      expect(active.legacyResult()).toEqual({ state: 'SUCCEEDED', attemptId });
      expect(active.snapshot().state).toBe('IDLE');
      expect(active.installationResult()).toBeUndefined();
    } finally {
      upgrade.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('does not assert installer exit from a damaged journal or an invalid PID', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mar-corrupt-'));
    const path = join(dir, 'upgrade-request.json');
    const upgrade = new NodeUpgradeCoordinator(
      () => path,
      () => 0,
      vi.fn(),
      vi.fn(),
      Date.now,
      async () => {}
    );
    try {
      await writeFile(
        path,
        JSON.stringify({ schemaVersion: 1, targetVersion: '1.2.3', attemptId })
      );
      for (const data of [
        '{',
        '{}',
        JSON.stringify({ state: 'BROKEN', pid: 12345, attemptId }),
        JSON.stringify({ state: 'FAILED', attemptId: 'damaged' }),
        JSON.stringify({ state: 'SUCCEEDED', pid: 12345, attemptId }),
        ...[-2, 0, 1.2, null, '42', 2 ** 32].map((pid) =>
          JSON.stringify({ attemptId, state: 'INSTALLING', pid })
        ),
        JSON.stringify({ state: 'FAILED', pid: -1 }),
        JSON.stringify({ state: 'INSTALLING', attemptId }),
        JSON.stringify({ state: 'INSTALLING', targetVersion: '1.2.3' }),
        JSON.stringify({
          state: 'INSTALLING',
          attemptId,
          pid: 'corrupt',
          entrypoint: process.argv[1]
        })
      ]) {
        await writeFile(join(dir, 'upgrade-result.json'), data);
        await upgrade.loadResult();
        expect(upgrade.installationResult()).toBeUndefined();
        expect(upgrade.installerIdle()).toBe(false);
        expect(upgrade.legacyStartupEvidence()).toBeUndefined();
        expect(upgrade.blocks('session.start')).toBe(false);
        for (const idleOnly of [false, true])
          expect(() => upgrade.request({ targetVersion: '1.2.4', attemptId, idleOnly })).toThrow(
            'NODE_UPGRADE_BUSY'
          );
        expect(await readFile(join(dir, 'upgrade-result.json'), 'utf8')).toBe(data);
      }
      await writeFile(
        join(dir, 'upgrade-result.json'),
        JSON.stringify({ state: 'FAILED', attemptId, pid: process.pid })
      );
      await upgrade.loadResult();
      expect(upgrade.installationResult()).toMatchObject({ state: 'FAILED', attemptId });
      expect(upgrade.installerIdle()).toBe(true);
      expect(upgrade.legacyStartupEvidence()).toBeDefined();
    } finally {
      upgrade.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('retires the previous PID journal before staging the next live attempt', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mar-retry-'));
    const path = join(dir, 'upgrade-request.json');
    const ready = vi.fn();
    const upgrade = new NodeUpgradeCoordinator(
      () => path,
      () => 0,
      vi.fn(),
      ready,
      Date.now,
      async () => {}
    );
    try {
      const journal = join(dir, 'upgrade-result.json');
      await writeFile(
        journal,
        JSON.stringify({
          state: 'FAILED',
          attemptId: '00000000-0000-4000-8000-000000000002',
          pid: 123
        })
      );
      upgrade.request({ targetVersion: '1.2.3', attemptId });
      await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
      await expect(readFile(journal)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ attemptId });
    } finally {
      upgrade.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('reconciles a staged handoff if the service stops before spawning npm', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mar-crash-'));
    const path = join(dir, 'upgrade-request.json');
    const upgrade = new NodeUpgradeCoordinator(
      () => path,
      () => 0,
      vi.fn(),
      vi.fn(),
      Date.now,
      async () => {}
    );
    try {
      await writeFile(
        path,
        JSON.stringify({ schemaVersion: 1, targetVersion: '1.2.3', attemptId })
      );
      await writeFile(
        join(dir, 'upgrade-result.json'),
        JSON.stringify({ state: 'SUCCEEDED', attemptId: '00000000-0000-4000-8000-000000000002' })
      );
      await upgrade.loadResult();
      expect(upgrade.installationResult()).toMatchObject({
        state: 'FAILED',
        attemptId,
        errorCode: 'NODE_UPGRADE_INSTALL_INTERRUPTED'
      });
    } finally {
      upgrade.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
  it.each([
    [true, true],
    [false, true],
    [true, false]
  ])(
    'serves work but holds upgrades until the isolated installer exits (tracked=%s, live=%s)',
    async (tracked, live) => {
      const dir = await mkdtemp(join(tmpdir(), 'mar-restore-install-'));
      const path = join(dir, 'upgrade-result.json');
      const upgrade = await coordinator({ idle: () => true, noHandshake: !live });
      const errorCode = 'NODE_UPGRADE_INSTALL_RECLAIM_FAILED';
      await writeFile(
        path,
        JSON.stringify({
          state: 'FAILED',
          attemptId: tracked ? attemptId : undefined,
          pid: 12345,
          errorCode
        })
      );
      const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
      vi.useFakeTimers();
      try {
        await upgrade.loadResult(path);
        expect(upgrade.blocks('session.start')).toBe(false);
        expect(upgrade.installationResult()).toBeUndefined();
        expect(() => upgrade.request({ targetVersion: '1.2.3' })).toThrow('NODE_UPGRADE_BUSY');
        expect(kill).toHaveBeenCalledWith(12345, 0);
        kill.mockImplementation(() => {
          throw Object.assign(new Error('gone'), { code: 'ESRCH' });
        });
        await vi.advanceTimersByTimeAsync(2000);
        expect(
          upgradeMetadata(
            {},
            upgrade.snapshot(),
            live,
            live,
            undefined,
            undefined,
            upgrade.installationResult()
          ).upgradeRecovery
        ).toEqual(tracked && live ? { attemptId, state: 'FAILED', errorCode } : undefined);
        expect(upgrade.request({ targetVersion: '1.2.3' }).status).toBe('ACCEPTED');
        expect(upgrade.installationResult()).toBeUndefined();
      } finally {
        kill.mockRestore();
        vi.useRealTimers();
        await rm(dir, { recursive: true, force: true });
      }
    }
  );

  it.each([true, false])(
    'uses the active attempt after a crash between switch and result write (switched=%s)',
    async (switched) => {
      const dir = await mkdtemp(join(tmpdir(), 'mar-switch-'));
      const upgrade = await coordinator({ idle: () => true });
      const path = join(dir, 'upgrade-result.json');
      vi.stubEnv('MAR_NODE_UPGRADE_ATTEMPT_ID', switched ? attemptId : undefined);
      try {
        await writeFile(path, JSON.stringify({ state: 'INSTALLING', attemptId, pid: process.pid }));
        await upgrade.loadResult(path);
        expect(upgrade.installationResult()).toMatchObject({
          state: switched ? 'SUCCEEDED' : 'FAILED',
          attemptId
        });
      } finally {
        vi.unstubAllEnvs();
        await rm(dir, { recursive: true, force: true });
      }
    }
  );

  it('advertises idle-only without progress and uses the unchanged legacy install request', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-idle-legacy-'));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const requestPath = join(directory, 'upgrade-request.json');
    const resultPath = join(directory, 'upgrade-result.json');
    const onReady = vi.fn();
    const authorize = vi.fn(async () => {});
    let idle = false;
    const upgrade = new NodeUpgradeCoordinator(
      () => requestPath,
      () => 0,
      vi.fn(),
      onReady,
      () => 100,
      undefined,
      () => idle,
      authorize
    );
    onTestFinished(() => upgrade.stop());
    expect(upgradeMetadata({}, upgrade.snapshot(), false, true)).toMatchObject({
      idleOnlyUpgrade: true
    });
    expect(upgradeMetadata({}, upgrade.snapshot(), false, true).upgradeProgress).toBeUndefined();
    const input = { idleOnly: true, attemptId, targetVersion: '0.11.0' };
    expect(() => upgrade.request(input)).toThrow('NODE_UPGRADE_BUSY');
    expect(authorize).not.toHaveBeenCalled();
    await expect(readFile(requestPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await writeFile(
      resultPath,
      JSON.stringify({ state: 'SUCCEEDED', targetVersion: input.targetVersion, updatedAt: 200 })
    );
    idle = true;
    expect(upgrade.request(input).status).toBe('ACCEPTED');
    expect(upgrade.blocks('terminal.open')).toBe(true);
    await vi.waitFor(() => expect(onReady).toHaveBeenCalledOnce());
    expect(authorize).toHaveBeenCalledExactlyOnceWith(attemptId);
    expect(JSON.parse(await readFile(requestPath, 'utf8'))).toEqual({
      schemaVersion: 1,
      targetVersion: input.targetVersion,
      createdAt: 100
    });
    const restarted = new NodeUpgradeCoordinator(
      () => requestPath,
      () => 0,
      vi.fn(),
      vi.fn()
    );
    await expect(readFile(resultPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await restarted.loadResult(resultPath);
    expect(restarted.legacyResult()).toBeUndefined();
    await writeFile(
      resultPath,
      JSON.stringify({ state: 'SUCCEEDED', targetVersion: input.targetVersion, updatedAt: 99 })
    );
    await restarted.loadResult(resultPath);
    expect(restarted.legacyResult()).toEqual({ attemptId, state: 'SUCCEEDED' });
    await writeFile(
      resultPath,
      JSON.stringify({ state: 'FAILED', errorCode: 'NODE_UPGRADE_INSTALL_FAILED', updatedAt: 102 })
    );
    await restarted.loadResult(resultPath);
    expect(restarted.legacyResult()).toEqual({
      attemptId,
      state: 'FAILED',
      errorCode: 'NODE_UPGRADE_INSTALL_FAILED'
    });
  });

  it('skips an automatic check while an untracked manual upgrade is draining', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-idle-manual-'));
    const requestPath = join(directory, 'upgrade-request.json');
    const authorize = vi.fn(async () => {});
    const upgrade = new NodeUpgradeCoordinator(
      () => requestPath,
      () => 1,
      vi.fn(),
      vi.fn(),
      Date.now,
      undefined,
      () => false,
      authorize
    );
    onTestFinished(async () => {
      upgrade.stop();
      await rm(directory, { recursive: true, force: true });
    });
    const targetVersion = '0.11.0';
    expect(upgrade.request({ targetVersion }).status).toBe('ACCEPTED');
    expect(() => upgrade.request({ targetVersion, attemptId, idleOnly: true })).toThrow(
      'NODE_UPGRADE_BUSY'
    );
    expect(upgrade.snapshot()).toMatchObject({ state: 'WAITING_FOR_RUNS', activeRunCount: 1 });
    expect(upgrade.snapshot().attemptId).toBeUndefined();
    expect(authorize).not.toHaveBeenCalled();
    await expect(readFile(requestPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects an idle-only request while user work already holds the native admission gate', async () => {
    const upgrade = await coordinator({ idle: () => false });
    expect(() => upgrade.request({ targetVersion: '0.11.0', idleOnly: true, attemptId })).toThrow(
      'NODE_UPGRADE_BUSY'
    );
    // A busy answer changes nothing: no maintenance lock and no drain of user work.
    expect(upgrade.snapshot().state).toBe('IDLE');
    expect(upgrade.blocks('session.message')).toBe(false);
  });

  it('blocks new guarded work once the upgrade is accepted first', async () => {
    const upgrade = await coordinator({ idle: () => true });
    expect(upgrade.request({ targetVersion: '0.11.0', idleOnly: true, attemptId }).status).toBe(
      'ACCEPTED'
    );
    // The same tick flips the admission gate, so a user start cannot slip in behind it.
    expect(upgrade.pending()).toBe(true);
    expect(upgrade.blocks('session.message')).toBe(true);
    expect(upgrade.blocks('terminal.command.open')).toBe(true);
    expect(upgrade.blocks('computer.use.open')).toBe(true);
    expect(upgrade.blocks('conversation.runtime.message')).toBe(true);
    // Read-only and administrative operations keep working during the wait.
    expect(upgrade.blocks('workspace.list')).toBe(false);
    expect(upgrade.blocks('session.history')).toBe(false);
  });

  it('skips an active execution even when no other work owner is busy', async () => {
    const upgrade = await coordinator({ idle: () => true, activeRunCount: () => 1 });
    expect(() => upgrade.request({ targetVersion: '0.11.0', idleOnly: true, attemptId })).toThrow(
      'NODE_UPGRADE_BUSY'
    );
    expect(upgrade.pending()).toBe(false);
  });

  it('reports ALREADY_PENDING for the same attempt and rejects a different one', async () => {
    const upgrade = await coordinator({ idle: () => true });
    upgrade.request({ targetVersion: '0.11.0', idleOnly: true, attemptId });
    expect(upgrade.request({ targetVersion: '0.11.0', idleOnly: true, attemptId }).status).toBe(
      'ALREADY_PENDING'
    );
    expect(() =>
      upgrade.request({
        targetVersion: '0.11.0',
        idleOnly: true,
        attemptId: '00000000-0000-4000-8000-000000000002'
      })
    ).toThrow('NODE_UPGRADE_ALREADY_PENDING');
  });

  it('re-checks the upgrade gate after Git preparation, not only at admission', async () => {
    let pending = false;
    const upgrade = { guardsWork: () => true, pending: () => pending };
    let release!: () => void;
    const prepared = new Promise<void>((resolve) => {
      release = resolve;
    });
    const router = { execute: vi.fn(async () => 'ran') };
    const git = {
      execute: vi.fn(async (_operation: string, _data: unknown, next: () => Promise<unknown>) => {
        // Mimics GitOperationService awaiting workspace/credential leases before routing.
        await prepared;
        return next();
      })
    };
    const owner = new NodeOperationAdmission(
      () => false,
      () => true,
      () => 'node',
      { blocksOperation: () => false } as never,
      upgrade as never,
      git as never,
      router as never
    );
    const result = owner.execute('session.message', { sessionId: 'session' });
    await Promise.resolve();
    expect(owner.hasInFlightUpgradeGuardedWork()).toBe(true);
    // The upgrade is accepted while Git preparation is still awaiting.
    pending = true;
    release();
    await expect(result).rejects.toThrow('NODE_UPGRADE_PENDING');
    expect(router.execute).not.toHaveBeenCalled();
    expect(owner.hasInFlightUpgradeGuardedWork()).toBe(false);
  });
});
