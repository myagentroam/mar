import { describe, expect, it } from 'vitest';
import {
  NodeUpgradeCoordinator,
  upgradeMetadata
} from '../../mar-node/src/service/node-upgrade-coordinator.js';
import { NodeControl } from '../../ee/server/src/node-control.js';
import {
  NodeUpgradeProgress,
  type StoredNodeUpgrade
} from '../../packages/server-core/src/node-upgrade-progress.js';

describe('cancelled upgrade reconciliation', () => {
  it('does not project ordinary idle state as an upgrade cancellation', () => {
    expect(upgradeMetadata({}, { state: 'IDLE', updatedAt: 1 }, true).upgrade).toBeUndefined();
  });
  it('clears only the matching waiting attempt when cancellation succeeds but its reply is lost', async () => {
    const progress = createProgress();
    const attempt = await progress.begin('node', '1.2.3', { userId: 1, sessionHash: 'session' });
    const coordinator = new NodeUpgradeCoordinator(
      () => '/unused',
      () => 1,
      () => {},
      () => {},
      Date.now,
      async () => {}
    );
    coordinator.request({ targetVersion: '1.2.3', attemptId: attempt.attemptId });
    coordinator.cancel(); // The request's response is lost after this point.
    const handler = (
      NodeControl.prototype as unknown as {
        onNodeCapabilities(this: unknown, nodeId: string, capabilities: unknown): Promise<void>;
      }
    ).onNodeCapabilities;
    // Minimal controlled `this`: the production method reads these connection/job owners.
    const context = {
      consumers: { nodeUpgradeProgress: progress },
      nodeCapabilities: () => undefined,
      dataRelay: { disconnectNode: () => {} },
      desktopDirect: { retireOtherGenerations: () => {} },
      desktopRelay: { retireOtherGenerations: () => {} }
    };
    await handler.call(context, 'node', {
      metadata: upgradeMetadata({}, coordinator.snapshot(), true)
    });
    expect(await progress.snapshot('node')).toBeNull();
    const next = await progress.begin('node', '1.2.3', { userId: 1, sessionHash: 'session' });
    await handler.call(context, 'node', {
      metadata: upgradeMetadata({}, coordinator.snapshot(), true)
    });
    expect((await progress.snapshot('node'))?.attemptId).toBe(next.attemptId);
  });
});

function createProgress(now: () => number = Date.now) {
  let record: StoredNodeUpgrade | null = null;
  const progress = new NodeUpgradeProgress(
    {
      async updateNodeUpgrade<T>(
        _id: string,
        update: (current: StoredNodeUpgrade | null) => {
          next: StoredNodeUpgrade | null;
          result: T;
        }
      ) {
        const result = update(record);
        record = result.next;
        return result.result;
      },
      async listNodeUpgradeAttempts() {
        return { attempts: [], total: 0 };
      }
    },
    now,
    async () => true
  );
  return progress;
}

describe('authenticated install reconciliation', () => {
  const requester = { userId: 1, sessionHash: 'session' };
  it('requires attempt evidence for older management requests with no saved source version', async () => {
    const progress = createProgress();
    const { attemptId } = await progress.begin('node', '0.17.9', requester);
    const token = await progress.issueReportCredential('node', attemptId);
    await progress.report('node', token, { attemptId, step: 'INSTALLING' });
    const failure = { state: 'FAILED', errorCode: 'NODE_UPGRADE_INSTALL_RECLAIM_FAILED' } as const;
    const recover = (version: string, id: string) =>
      progress.reconcileInstallation(
        'node',
        version,
        { supervisedUpgrade: true, upgradeRecovery: { ...failure, attemptId: id } },
        true
      );
    await progress.reconcileInstallation(
      'node',
      '0.17.8',
      { supervisedUpgrade: true, upgrade: { ...failure, updatedAt: 1 } },
      true
    );
    await recover('0.17.8', 'other');
    await recover('0.17.9', attemptId);
    await recover('0.17.10', attemptId);
    await recover('unknown', attemptId);
    expect((await progress.snapshot('node'))?.state).toBe('UPGRADING');
    await recover('0.17.8', attemptId);
    expect(await progress.snapshot('node')).toMatchObject({
      state: 'FAILED',
      operationEnded: true
    });
    await expect(progress.begin('node', '0.17.11', requester)).resolves.toMatchObject({
      existing: false
    });
  });
  it('fences a staged request interrupted before credential issuance, without accepting success', async () => {
    const progress = createProgress();
    const { attemptId } = await progress.begin('node', '0.17.11', requester, {
      sourceVersion: '0.17.8'
    });
    await progress.markAccepted('node', attemptId);
    await progress.reconcileInstallation(
      'node',
      '0.17.11',
      { supervisedUpgrade: true, upgradeRecovery: { attemptId, state: 'SUCCEEDED' } },
      true
    );
    expect((await progress.snapshot('node'))?.state).toBe('WAITING_FOR_RUNS');
    const metadata = {
      supervisedUpgrade: true,
      upgradeRecovery: { attemptId, state: 'FAILED', errorCode: 'NODE_UPGRADE_INSTALL_INTERRUPTED' }
    } as const;
    await progress.reconcileInstallation('node', '0.17.8', metadata, false);
    expect((await progress.snapshot('node'))?.state).toBe('WAITING_FOR_RUNS');
    await progress.reconcileInstallation('node', '0.17.8', metadata, true);
    expect(await progress.snapshot('node')).toMatchObject({
      state: 'FAILED',
      operationEnded: true,
      step: 'CLOSING_NODE'
    });
    await expect(progress.issueReportCredential('node', attemptId)).rejects.toThrow(
      'NODE_UPGRADE_ATTEMPT_INVALID'
    );
  });
  it('does not attach an older unbound failure to a newer installation on the same source', async () => {
    const progress = createProgress();
    const { attemptId } = await progress.begin('node', '0.17.11', requester, {
      sourceVersion: '0.17.8'
    });
    const token = await progress.issueReportCredential('node', attemptId, {
      state: 'READY_TO_RESTART',
      attemptId,
      updatedAt: 200
    });
    await progress.report('node', token, { attemptId, step: 'INSTALLING' });
    const recover = (updatedAt: number) =>
      progress.reconcileInstallation(
        'node',
        '0.17.8',
        {
          supervisedUpgrade: true,
          upgrade: { state: 'FAILED', errorCode: 'NODE_UPGRADE_INSTALL_RECLAIM_FAILED', updatedAt }
        },
        true
      );
    await recover(100);
    expect((await progress.snapshot('node'))?.state).toBe('UPGRADING');
    await recover(300);
    expect((await progress.snapshot('node'))?.operationEnded).toBe(true);
  });
  it('preserves the actual installation error when only the pending PID record survives restart', async () => {
    const progress = createProgress();
    const { attemptId } = await progress.begin('node', '0.17.11', requester, {
      sourceVersion: '0.17.8'
    });
    const token = await progress.issueReportCredential('node', attemptId);
    const failure = {
      code: 'NODE_UPGRADE_INSTALL_RECLAIM_FAILED',
      kind: 'INSTALL',
      step: 'INSTALLING',
      message: 'Reclamation failed.'
    } as const;
    await progress.report('node', token, {
      attemptId,
      step: 'INSTALLING',
      result: 'FAILED',
      failure
    });
    await progress.reconcileInstallation(
      'node',
      '0.17.8',
      {
        supervisedUpgrade: true,
        upgradeRecovery: {
          state: 'FAILED',
          attemptId,
          errorCode: 'NODE_UPGRADE_INSTALL_INTERRUPTED'
        }
      },
      true
    );
    expect(await progress.snapshot('node')).toMatchObject({ failure, operationEnded: true });
  });
  it.each(['old', 'new', 'unconfirmed', 'installed'] as const)(
    'settles %s installation evidence without an HTTP terminal report',
    async (mode) => {
      let now = 100;
      const progress = createProgress(() => now);
      const { attemptId } = await progress.begin('node', '0.17.9', requester, {
        sourceVersion: '0.17.8'
      });
      const token = await progress.issueReportCredential('node', attemptId);
      const code = 'NODE_UPGRADE_INSTALL_RECLAIM_FAILED';
      await progress.report('node', token, {
        attemptId,
        step: 'INSTALLING',
        ...(mode === 'unconfirmed'
          ? {
              result: 'FAILED',
              failure: {
                code,
                kind: 'INSTALL',
                message: 'Installer exit unknown.',
                step: 'INSTALLING'
              }
            }
          : {})
      });
      now += 4 * 60 * 60_000;
      await expect(
        progress.report('node', token, { attemptId, step: 'INSTALLING' })
      ).rejects.toThrow('NODE_UPGRADE_REPORT_UNAUTHORIZED');
      const handler = (
        NodeControl.prototype as unknown as {
          onNodeCapabilities(
            this: unknown,
            id: string,
            caps: unknown,
            first: boolean
          ): Promise<void>;
        }
      ).onNodeCapabilities;
      const report = (facts: object, first = true, version = '0.17.8') =>
        handler.call(
          { consumers: { nodeUpgradeProgress: progress }, nodeCapabilities: () => undefined },
          'node',
          {
            nodeAppVersion: version,
            metadata: {
              supervisedUpgrade: true,
              idleOnlyUpgrade: true,
              upgradeProgress: { apiVersion: 1 },
              ...facts
            }
          },
          first
        );
      const failure = { state: 'FAILED', errorCode: code, updatedAt: 1 };
      await report({ upgrade: failure }, false);
      await report({ upgrade: failure, supervisorVersion: '0.17.12' });
      await report({ upgrade: failure }, true, '0.17.7');
      await report({ upgradeRecovery: { ...failure, attemptId: 'different' } });
      await report({});
      await expect(progress.begin('node', '0.17.11', requester)).rejects.toThrow(
        'NODE_UPGRADE_ALREADY_IN_PROGRESS'
      );
      if (mode === 'installed') {
        await report({ upgradeRecovery: { attemptId, state: 'SUCCEEDED' } }, true, '0.17.9');
        expect((await progress.snapshot('node'))?.state).toBe('SUCCEEDED');
      } else {
        await report(
          mode === 'old' ? { upgrade: failure } : { upgradeRecovery: { ...failure, attemptId } },
          mode !== 'unconfirmed'
        );
        expect(await progress.snapshot('node')).toMatchObject({
          state: 'FAILED',
          operationEnded: true,
          failure: { code }
        });
      }
      const next = await progress.begin('node', '0.17.11', requester);
      await report({ upgradeRecovery: { ...failure, attemptId } });
      expect(await progress.snapshot('node')).toMatchObject({
        attemptId: next.attemptId,
        state: 'WAITING_FOR_RUNS'
      });
    }
  );
});
