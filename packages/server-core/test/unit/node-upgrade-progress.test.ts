import { describe, expect, it, vi } from 'vitest';
import {
  confirmUpgradeConnection,
  mergeUpgradeReport,
  NodeUpgradeProgress,
  type NodeUpgradeProgressStore,
  type NodeUpgradeAttemptRecord,
  type StoredNodeUpgrade,
  type NodeUpgradeSnapshot
} from '../../src/node-upgrade-progress.js';

const initial: NodeUpgradeSnapshot = {
  attemptId: 'attempt-1',
  targetVersion: '0.2.0',
  state: 'WAITING_FOR_RUNS',
  installed: false,
  targetOnline: false,
  createdAt: 1,
  updatedAt: 1
};
const installed = {
  attemptId: 'attempt-1',
  step: 'WAITING_FOR_ONLINE',
  result: 'INSTALLED'
} as const;

describe('node upgrade progress facts', () => {
  it('requires both installation and authenticated matching connection, in either order', () => {
    const awaiting = mergeUpgradeReport(initial, installed, 2);
    expect(awaiting.state).toBe('UPGRADING');
    expect(confirmUpgradeConnection(awaiting, 'attempt-1', '0.2.0', 3).state).toBe('SUCCEEDED');
    const connected = confirmUpgradeConnection(initial, 'attempt-1', '0.2.0', 2);
    expect(connected.state).toBe('WAITING_FOR_RUNS');
    expect(mergeUpgradeReport(connected, installed, 3).state).toBe('SUCCEEDED');
    expect(confirmUpgradeConnection(awaiting, 'wrong', '0.2.0', 3)).toBe(awaiting);
    expect(confirmUpgradeConnection(awaiting, 'attempt-1', '0.1.0', 3)).toBe(awaiting);
  });

  it('retains startup failure diagnostics if the same installed attempt later connects', () => {
    const failure = {
      code: 'START_FAILED',
      message: 'Process exited.',
      step: 'WAITING_FOR_ONLINE',
      kind: 'START'
    } as const;
    const failed = mergeUpgradeReport(
      initial,
      { attemptId: 'attempt-1', step: 'WAITING_FOR_ONLINE', result: 'FAILED', failure },
      2
    );
    expect(failed.state).toBe('FAILED');
    const recovered = confirmUpgradeConnection(failed, 'attempt-1', '0.2.0', 3);
    expect(recovered.state).toBe('SUCCEEDED');
    expect(recovered.failure).toEqual(failure);
    expect(
      mergeUpgradeReport(
        recovered,
        { attemptId: 'attempt-1', step: 'WAITING_FOR_ONLINE', result: 'FAILED', failure },
        4
      )
    ).toBe(recovered);
  });

  it('never rewrites an installation failure or moves progress backwards', () => {
    const failure = {
      code: 'INSTALL_FAILED',
      message: 'Install failed.',
      step: 'INSTALLING',
      kind: 'INSTALL'
    } as const;
    const failed = mergeUpgradeReport(
      initial,
      { attemptId: 'attempt-1', step: 'INSTALLING', result: 'FAILED', failure },
      2
    );
    expect(confirmUpgradeConnection(failed, 'attempt-1', '0.2.0', 3)).toBe(failed);
    expect(mergeUpgradeReport(failed, installed, 3)).toBe(failed);
    const active = mergeUpgradeReport(initial, { attemptId: 'attempt-1', step: 'INSTALLING' }, 2);
    expect(mergeUpgradeReport(active, { attemptId: 'attempt-1', step: 'CLOSING_NODE' }, 3)).toBe(
      active
    );
    expect(mergeUpgradeReport(active, { attemptId: 'other', step: 'INSTALLING' }, 3)).toBe(active);
    expect(mergeUpgradeReport(active, { attemptId: 'attempt-1', step: 'INSTALLING' }, 3)).toBe(
      active
    );
    expect(
      mergeUpgradeReport(active, { attemptId: 'attempt-1', step: 'INSTALLING', failure }, 3)
    ).toBe(active);
  });
});

describe('upgrade report authorization', () => {
  it('does not rewrite a completed attempt on a late acceptance or waiting-count update', async () => {
    let record: StoredNodeUpgrade | null = null;
    const history: NodeUpgradeAttemptRecord[] = [];
    let now = 10;
    const store: NodeUpgradeProgressStore = {
      async updateNodeUpgrade<T>(
        _nodeId: string,
        update: (current: StoredNodeUpgrade | null) => {
          next: StoredNodeUpgrade | null;
          result: T;
          history?: NodeUpgradeAttemptRecord;
        }
      ): Promise<T> {
        const change = update(record);
        record = change.next;
        if (change.history !== undefined) history.push(change.history);
        return change.result;
      },
      async listNodeUpgradeAttempts() {
        return { attempts: history, total: history.length };
      }
    };
    const onChange = vi.fn();
    const progress = new NodeUpgradeProgress(
      store,
      () => now,
      async () => true,
      onChange
    );
    const requester = { userId: 0, sessionHash: 'node-idle-upgrade' };
    const { attemptId } = await progress.begin('node', '0.2.0', requester, { origin: 'AUTO' });
    now = 20;
    await progress.failBeforeHandoff('node', attemptId, 'NODE_UPGRADE_HANDOFF_UNAVAILABLE');
    const failed = await progress.snapshot('node');
    now = 30;
    await progress.markAccepted('node', attemptId);
    await progress.markAccepted('node', attemptId, 0);
    expect(await progress.snapshot('node')).toEqual(failed);
    expect(history).toMatchObject([{ attemptId, state: 'FAILED', completedAt: 20 }]);
    expect(onChange).toHaveBeenCalledExactlyOnceWith('node', failed);
  });

  it('binds short-lived credentials to the current attempt and never projects their digest', async () => {
    let record: StoredNodeUpgrade | null = null;
    let now = 10;
    const store: NodeUpgradeProgressStore = {
      async updateNodeUpgrade<T>(
        _nodeId: string,
        update: (current: StoredNodeUpgrade | null) => { next: StoredNodeUpgrade | null; result: T }
      ): Promise<T> {
        const change = update(record);
        record = change.next;
        return change.result;
      },
      async listNodeUpgradeAttempts() {
        return { attempts: [], total: 0 };
      }
    };
    const progress = new NodeUpgradeProgress(
      store,
      () => now,
      async () => true
    );
    const attempt = await progress.begin('node', '0.2.0', {
      userId: 1,
      sessionHash: 'session-hash'
    });
    expect(
      (await progress.begin('node', '0.2.0', { userId: 1, sessionHash: 'session-hash' })).attemptId
    ).toBe(attempt.attemptId);
    await expect(
      progress.begin('node', '0.3.0', { userId: 1, sessionHash: 'session-hash' })
    ).rejects.toThrow('NODE_UPGRADE_ALREADY_IN_PROGRESS');
    const token = await progress.issueReportCredential('node', attempt.attemptId);
    const report = { attemptId: attempt.attemptId, step: 'INSTALLING' } as const;
    await expect(progress.report('node', 'wrong', report)).rejects.toThrow(
      'NODE_UPGRADE_REPORT_UNAUTHORIZED'
    );
    const result = await progress.report('node', token, report);
    expect(result.state).toBe('UPGRADING');
    expect(result).not.toHaveProperty('reportCredentialHash');
    expect(result).not.toHaveProperty('reportCredentialExpiresAt');
    expect(progress.reportReceivedAt('node', attempt.attemptId)).toBe(now);
    now += 30 * 60_000;
    await expect(progress.report('node', token, report)).rejects.toThrow(
      'NODE_UPGRADE_REPORT_UNAUTHORIZED'
    );
  });

  it('does not admit a new attempt until a failed operation has ended', async () => {
    let record: StoredNodeUpgrade | null = null;
    const store: NodeUpgradeProgressStore = {
      async updateNodeUpgrade<T>(
        _nodeId: string,
        update: (current: StoredNodeUpgrade | null) => { next: StoredNodeUpgrade | null; result: T }
      ): Promise<T> {
        const change = update(record);
        record = change.next;
        return change.result;
      },
      async listNodeUpgradeAttempts() {
        return { attempts: [], total: 0 };
      }
    };
    const progress = new NodeUpgradeProgress(
      store,
      () => 10,
      async () => true
    );
    const { attemptId } = await progress.begin('node', '0.2.0', {
      userId: 1,
      sessionHash: 'session-hash'
    });
    const token = await progress.issueReportCredential('node', attemptId);
    const failure = {
      code: 'INSTALL_FAILED',
      message: 'Install failed.',
      step: 'INSTALLING',
      kind: 'INSTALL'
    } as const;
    const report = { attemptId, step: 'INSTALLING', result: 'FAILED', failure } as const;
    await progress.report('node', token, report);
    await expect(
      progress.begin('node', '0.2.0', { userId: 1, sessionHash: 'session-hash' })
    ).rejects.toThrow('NODE_UPGRADE_ALREADY_IN_PROGRESS');
    await progress.report('node', token, { ...report, operationEnded: true });
    expect(
      (await progress.begin('node', '0.2.0', { userId: 1, sessionHash: 'session-hash' })).attemptId
    ).not.toBe(attemptId);
    await expect(progress.report('node', token, report)).rejects.toThrow(
      'NODE_UPGRADE_REPORT_UNAUTHORIZED'
    );
  });

  it('pauses automatic retries after a real handoff failure but leaves manual upgrade available', async () => {
    let record: StoredNodeUpgrade | null = null;
    const store: NodeUpgradeProgressStore = {
      async updateNodeUpgrade<T>(
        _nodeId: string,
        update: (current: StoredNodeUpgrade | null) => { next: StoredNodeUpgrade | null; result: T }
      ): Promise<T> {
        const change = update(record);
        record = change.next;
        return change.result;
      },
      async listNodeUpgradeAttempts() {
        return { attempts: [], total: 0 };
      }
    };
    const automatic = { userId: 0, sessionHash: 'node-idle-upgrade' };
    const progress = new NodeUpgradeProgress(
      store,
      () => 10,
      async () => true
    );
    const attempt = await progress.begin('node', '0.2.0', automatic, { origin: 'AUTO' });
    await progress.failBeforeHandoff('node', attempt.attemptId, 'NODE_UPGRADE_HANDOFF_UNAVAILABLE');
    // A definite outcome is visible even if the Node rejected before accepting.
    expect(await progress.snapshot('node')).toMatchObject({
      attemptId: attempt.attemptId,
      state: 'FAILED',
      failure: { code: 'NODE_UPGRADE_HANDOFF_UNAVAILABLE' }
    });
    await expect(progress.begin('node', '0.2.0', automatic, { origin: 'AUTO' })).rejects.toThrow(
      'NODE_UPGRADE_AUTO_PAUSED'
    );
    // Manual stays available for the same target after an automatic pause.
    const manual = await progress.begin('node', '0.2.0', {
      userId: 1,
      sessionHash: 'session-hash'
    });
    expect(manual.existing).toBe(false);
  });

  it('issues auto credentials once without manual authorization and keeps manual authorization', async () => {
    let record: StoredNodeUpgrade | null = null;
    const store: NodeUpgradeProgressStore = {
      async updateNodeUpgrade(_nodeId, update) {
        const change = update(record);
        record = change.next;
        return change.result;
      },
      async listNodeUpgradeAttempts() {
        return { attempts: [], total: 0 };
      }
    };
    const authorizeManual = vi.fn(async () => false);
    const progress = new NodeUpgradeProgress(store, () => 10, authorizeManual);
    const automatic = { userId: 0, sessionHash: 'node-idle-upgrade' };
    const { attemptId } = await progress.begin('node', '0.2.0', automatic, { origin: 'AUTO' });
    await expect(progress.issueReportCredential('node', 'other-attempt')).rejects.toThrow(
      'NODE_UPGRADE_ATTEMPT_INVALID'
    );
    await expect(progress.issueReportCredential('node', attemptId)).resolves.toMatch(
      /^[A-Za-z0-9_-]{43}$/u
    );
    await expect(progress.issueReportCredential('node', attemptId)).rejects.toThrow(
      'NODE_UPGRADE_CREDENTIAL_ALREADY_ISSUED'
    );
    expect(authorizeManual).not.toHaveBeenCalled();

    await progress.cancel('node', attemptId);
    const manual = await progress.begin('node', '0.2.0', {
      userId: 1,
      sessionHash: 'session-hash'
    });
    await expect(progress.issueReportCredential('node', manual.attemptId)).rejects.toThrow(
      'NODE_UPGRADE_AUTHORIZATION_EXPIRED'
    );
    expect(authorizeManual).toHaveBeenCalledExactlyOnceWith('node', 1, 'session-hash');
  });

  it('does not finish issuing a credential if recovery replaces the reservation after the requester read', async () => {
    let record: StoredNodeUpgrade | null = null;
    const requesterRead = Promise.withResolvers<void>();
    const continueIssuance = Promise.withResolvers<void>();
    let pauseNextRead = false;
    const store: NodeUpgradeProgressStore = {
      async updateNodeUpgrade(_nodeId, update) {
        const change = update(record);
        record = change.next;
        if (pauseNextRead) {
          pauseNextRead = false;
          requesterRead.resolve();
          await continueIssuance.promise;
        }
        return change.result;
      },
      async listNodeUpgradeAttempts() {
        return { attempts: [], total: 0 };
      }
    };
    const progress = new NodeUpgradeProgress(store);
    const automatic = { userId: 0, sessionHash: 'node-idle-upgrade' };
    const options = { origin: 'AUTO' } as const;
    const old = await progress.begin('node', '0.2.0', automatic, options);
    pauseNextRead = true;
    const issuance = progress.issueReportCredential('node', old.attemptId);

    await requesterRead.promise;
    let next: Awaited<ReturnType<NodeUpgradeProgress['begin']>>;
    try {
      await progress.releaseOrphanedAutoReservation('node');
      next = await progress.begin('node', '0.2.0', automatic, options);
    } finally {
      continueIssuance.resolve();
    }

    await expect(issuance).rejects.toThrow('NODE_UPGRADE_ATTEMPT_INVALID');
    expect(next.existing).toBe(false);
    expect(record).toMatchObject({ attemptId: next.attemptId });
    expect(record).not.toHaveProperty('reportCredentialHash');
  });
});
