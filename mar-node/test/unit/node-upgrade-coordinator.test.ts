import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeUpgradeCoordinator } from '../../src/service/node-upgrade-coordinator.js';

const temporaryDirectories: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  );
});

describe('Node upgrade drain coordinator', () => {
  it('clears the intent and releases admission when the host cannot hand off', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-node-upgrade-'));
    temporaryDirectories.push(directory);
    const requestPath = join(directory, 'upgrade-request.json');
    const coordinator = new NodeUpgradeCoordinator(
      () => requestPath,
      () => 0,
      () => undefined,
      () => {
        throw new Error('NODE_UPGRADE_HANDOFF_UNAVAILABLE');
      }
    );
    coordinator.request({ targetVersion: '0.1.7' });
    await vi.waitFor(() => expect(coordinator.snapshot().state).toBe('FAILED'));
    expect(coordinator.snapshot().errorCode).toBe('NODE_UPGRADE_HANDOFF_UNAVAILABLE');
    expect(coordinator.blocks('terminal.open')).toBe(false);
    await expect(readFile(requestPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('After active Runs drain, writes upgrade intent atomically and notifies Supervisor', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-node-upgrade-'));
    temporaryDirectories.push(directory);
    const requestPath = join(directory, 'upgrade-request.json');
    let activeRuns = 1;
    const statuses: string[] = [];
    const ready = vi.fn();
    const coordinator = new NodeUpgradeCoordinator(
      () => requestPath,
      () => activeRuns,
      (status) => statuses.push(status.state),
      ready,
      () => 123
    );
    const npmRegistry = 'https://mirror.example/npm/';
    vi.stubEnv('MAR_NODE_UPGRADE_REGISTRY_SUPPORTED', '1');
    expect(() =>
      coordinator.request({ targetVersion: '0.1.7', npmRegistry: 'http://mirror.example' })
    ).toThrow('NODE_UPGRADE_REQUEST_INVALID');
    expect(coordinator.request({ targetVersion: '0.1.7', npmRegistry })).toEqual({
      status: 'ACCEPTED',
      targetVersion: '0.1.7',
      activeRunCount: 1
    });
    expect(coordinator.blocks('session.message')).toBe(true);
    expect(coordinator.blocks('runner.command.execute')).toBe(true);
    expect(coordinator.blocks('terminal.open')).toBe(true);
    expect(coordinator.pending()).toBe(true);
    activeRuns = 0;
    await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce(), { timeout: 1_000 });
    expect(coordinator.snapshot().state).toBe('READY_TO_RESTART');
    expect(coordinator.blocks('session.message')).toBe(true);
    expect(coordinator.blocks('terminal.open')).toBe(true);
    expect(JSON.parse(await readFile(requestPath, 'utf8'))).toEqual({
      schemaVersion: 1,
      targetVersion: '0.1.7',
      npmRegistry,
      createdAt: 123
    });
    expect(statuses).toEqual(['WAITING_FOR_RUNS', 'READY_TO_RESTART']);
    expect(ready).toHaveBeenCalledOnce();
  });

  it.each([
    ['NODE_UPGRADE_HANDOFF_REJECTED', 'FAILED', false],
    ['NODE_UPGRADE_HANDOFF_UNCERTAIN', 'READY_TO_RESTART', true]
  ] as const)('handles %s without unsafe exit or retry', async (code, state, retained) => {
    const directory = await mkdtemp(join(tmpdir(), 'mar-upgrade-handoff-'));
    temporaryDirectories.push(directory);
    const path = join(directory, 'upgrade-request.json');
    const ready = vi.fn();
    const attemptId = '8e601182-89f2-48e2-a885-3327df58c22f';
    const prepare = vi.fn(async () => {
      throw new Error(code);
    });
    const coordinator = new NodeUpgradeCoordinator(
      () => path,
      () => 0,
      () => undefined,
      ready,
      Date.now,
      prepare
    );
    vi.stubEnv('MAR_NODE_UPGRADE_REGISTRY_SUPPORTED', '1');
    const npmRegistry = 'https://mirror.example/';
    coordinator.request({ targetVersion: '0.1.7', attemptId, npmRegistry });
    await vi.waitFor(() => expect(coordinator.snapshot().errorCode).toBe(code));
    expect(coordinator.snapshot().state).toBe(state);
    expect(coordinator.blocks('terminal.open')).toBe(retained);
    expect(ready).not.toHaveBeenCalled();
    expect(prepare).toHaveBeenCalledExactlyOnceWith(attemptId, '0.1.7', npmRegistry);
    if (retained) expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ attemptId });
    else await expect(readFile(path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('Only the waiting phase permits cancellation and same-target requests remain idempotent', () => {
    const coordinator = new NodeUpgradeCoordinator(
      () => '/unused',
      () => 1,
      () => undefined,
      () => undefined
    );
    coordinator.request({ targetVersion: '0.1.7' });
    expect(coordinator.request({ targetVersion: '0.1.7' }).status).toBe('ALREADY_PENDING');
    expect(() => coordinator.request({ targetVersion: '0.1.8' })).toThrow(
      'NODE_UPGRADE_ALREADY_PENDING'
    );
    expect(coordinator.cancel()).toEqual({ cancelled: true });
    expect(coordinator.snapshot().state).toBe('IDLE');
  });

  it('retains the cancelled attempt in IDLE capability until another request', () => {
    const statuses: unknown[] = [];
    const coordinator = new NodeUpgradeCoordinator(
      () => '/unused',
      () => 1,
      (status) => statuses.push(status),
      () => undefined,
      Date.now,
      async () => undefined
    );
    const attemptId = '8e601182-89f2-48e2-a885-3327df58c22f';
    coordinator.request({ targetVersion: '0.1.7', attemptId });
    coordinator.cancel();
    expect(statuses.at(-1)).toMatchObject({ state: 'IDLE', attemptId });
    expect(coordinator.snapshot()).toMatchObject({ state: 'IDLE', attemptId });
    coordinator.request({ targetVersion: '0.1.8' });
    expect(coordinator.snapshot()).not.toHaveProperty('attemptId');
    coordinator.cancel();
  });

  it('Failed upgrade-intent writes keep the process online and report failure', async () => {
    const coordinator = new NodeUpgradeCoordinator(
      () => '/missing-parent/forbidden/upgrade-request.json',
      () => 0,
      () => undefined,
      () => undefined
    );
    coordinator.request({ targetVersion: '0.1.7' });
    await vi.waitFor(() => expect(coordinator.snapshot().state).toBe('FAILED'));
    expect(coordinator.snapshot().errorCode).toBe('NODE_UPGRADE_REQUEST_WRITE_FAILED');
  });
});
