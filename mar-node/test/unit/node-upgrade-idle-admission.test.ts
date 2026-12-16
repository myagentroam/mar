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
    async () => undefined,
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
