import { NODE_IDLE_UPGRADE_REQUESTER } from '@myagentroam/protocol';
import { describe, expect, it, vi } from 'vitest';
import { NodeRequestAdmissionError, NodeRequestError } from '../../src/node-request-error.js';
import {
  NodeIdleUpgradeScheduler,
  type NodeIdleUpgradePolicyNode
} from '../../src/node-idle-upgrade-scheduler.js';
import {
  NodeUpgradeProgress,
  type NodeUpgradeAttemptRecord,
  type NodeUpgradeProgressStore,
  type StoredNodeUpgrade
} from '../../src/node-upgrade-progress.js';

interface Call {
  readonly step: string;
  readonly attemptId?: string;
  readonly code?: string;
}

function candidateNode(): NodeIdleUpgradePolicyNode<{ readonly socket: number }> {
  return {
    id: 'node',
    connected: true,
    disabled: false,
    idleUpgradeEnabled: true,
    nodeAppVersion: '0.10.1',
    supervisedUpgrade: true,
    idleOnlySupported: true,
    progressSupported: true,
    connection: { socket: 1 }
  };
}

function harness(
  overrides: {
    readonly connected?: () => readonly string[];
    readonly nodes?: () => ReturnType<typeof candidateNode> | undefined;
    readonly policy?: () => Promise<boolean>;
    readonly progress?: NodeUpgradeProgress;
    readonly dispatch?: (
      nodeId: string,
      data: { targetVersion: string; attemptId: string }
    ) => Promise<unknown>;
  } = {}
) {
  const calls: Call[] = [];
  let attempt = 0;
  const candidates = candidateNode();
  const scheduler = new NodeIdleUpgradeScheduler({
    sleep: async () => {},
    policyEnabled: overrides.policy ?? (async () => true),
    connectedNodeIds: overrides.connected ?? (() => ['node']),
    lookupNode: async () => (overrides.nodes === undefined ? candidates : overrides.nodes()),
    dispatch:
      overrides.dispatch ??
      (async (_nodeId, data) => {
        calls.push({ step: 'dispatch', attemptId: data.attemptId });
        return { status: 'ACCEPTED' };
      }),
    upgrades: { availability: async () => ({ state: 'AVAILABLE', targetVersion: '0.11.0' }) },
    progress: overrides.progress ?? {
      begin: async (_nodeId, _version, requester, options) => {
        expect(requester).toEqual(NODE_IDLE_UPGRADE_REQUESTER);
        expect(options?.origin).toBe('AUTO');
        attempt += 1;
        const attemptId = `attempt-${attempt}`;
        calls.push({ step: 'begin', attemptId });
        return { attemptId, existing: false };
      },
      markAccepted: async (_nodeId, attemptId) => {
        calls.push({ step: 'markAccepted', attemptId });
      },
      markDispatched: async (_nodeId, attemptId) => {
        calls.push({ step: 'markDispatched', attemptId });
      },
      releaseUndispatched: async (_nodeId, attemptId) => {
        calls.push({ step: 'releaseUndispatched', attemptId });
      },
      discardBusy: async (_nodeId, attemptId) => {
        calls.push({ step: 'discardBusy', attemptId });
      },
      failBeforeHandoff: async (_nodeId, attemptId, code) => {
        calls.push({ step: 'failBeforeHandoff', attemptId, code });
      }
    }
  });
  return { scheduler, calls };
}

describe('idle auto-upgrade scheduling', () => {
  it('only dispatches to a fresh negotiated idle-only connection and records acceptance', async () => {
    const { scheduler, calls } = harness();
    scheduler.consider('node');
    await scheduler.drain();
    expect(calls.map((call) => call.step)).toEqual(['begin', 'dispatch', 'markAccepted']);
  });

  it('skips Nodes without the fresh idle-only capability', async () => {
    const { scheduler, calls } = harness({
      nodes: () => ({
        id: 'node',
        connected: true,
        disabled: false,
        idleUpgradeEnabled: true,
        nodeAppVersion: '0.10.1',
        supervisedUpgrade: true,
        idleOnlySupported: false,
        progressSupported: true,
        connection: { socket: 1 }
      })
    });
    scheduler.consider('node');
    await scheduler.drain();
    expect(calls).toEqual([]);
  });

  it('dispatches on a later trigger after a periodic cycle found no online Node', async () => {
    // The empty periodic cycle must not park a resolved drain promise in `draining`.
    const stable = candidateNode();
    let online = false;
    const { scheduler, calls } = harness({
      connected: () => (online ? ['node'] : []),
      nodes: () => (online ? stable : undefined)
    });
    const clock = vi.useFakeTimers();
    try {
      scheduler.start();
      await clock.advanceTimersByTimeAsync(15 * 60_000);
      await scheduler.drain();
      expect(calls).toEqual([]);
      online = true;
      await clock.advanceTimersByTimeAsync(15 * 60_000);
      await scheduler.drain();
      expect(calls.map((call) => call.step)).toEqual(['begin', 'dispatch', 'markAccepted']);
    } finally {
      scheduler.stop();
      vi.useRealTimers();
    }
  });

  it('treats a busy reply as a check result: no history, no lock, no failure', async () => {
    const { scheduler, calls } = harness({
      dispatch: async () => {
        // A structured Node reply is the only definite rejection evidence.
        throw new NodeRequestError(
          { error: 'NODE_UPGRADE_BUSY', message: 'busy' } as never,
          'request-busy',
          'node'
        );
      }
    });
    scheduler.consider('node');
    await scheduler.drain();
    expect(calls.map((call) => call.step)).toEqual(['begin', 'discardBusy']);
  });

  it('keeps an unknown receipt pending instead of resending or inferring failure', async () => {
    let record: StoredNodeUpgrade | null = null;
    const attempts = new Map<string, NodeUpgradeAttemptRecord>();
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
        if (change.history) attempts.set(change.history.attemptId, change.history);
        return change.result;
      },
      async listNodeUpgradeAttempts() {
        return { attempts: [...attempts.values()], total: attempts.size };
      }
    };
    const progress = new NodeUpgradeProgress(store);
    let current = candidateNode();
    const dispatch = vi.fn(async () => {
      current = { ...current, connection: { socket: 2 } };
      scheduler.consider('node');
      throw new Error('socket closed mid-request');
    });
    const { scheduler } = harness({ nodes: () => current, progress, dispatch });
    scheduler.consider('node');
    await scheduler.drain();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(await progress.snapshot('node')).toMatchObject({ state: 'WAITING_FOR_RUNS' });
    expect(await progress.history('node', { offset: 0, limit: 10 })).toEqual({
      attempts: [],
      total: 0
    });
  });

  it('evaluates a replacement reported while the prior connection is in flight', async () => {
    const first = candidateNode();
    const replacement = { ...first, connection: { socket: 2 } };
    let current = first;
    const dispatch = vi.fn(async () => {
      if (current === first) {
        current = replacement;
        scheduler.consider('node');
        scheduler.consider('node'); // Multiple reconnect triggers coalesce.
        throw new NodeRequestAdmissionError('NODE_CONNECTION_CHANGED');
      }
      return { status: 'ACCEPTED' };
    });
    const { scheduler, calls } = harness({
      nodes: () => current,
      dispatch
    });
    scheduler.consider('node');
    await scheduler.drain();
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(calls.map((call) => call.step)).toEqual([
      'begin',
      'releaseUndispatched',
      'begin',
      'markAccepted'
    ]);
  });

  it('reads policy and node preference once per check and applies changes on the next check', async () => {
    const node = candidateNode();
    const policy = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    const nodes = vi.fn(() => node);
    const { scheduler, calls } = harness({ policy, nodes });
    scheduler.consider('node');
    await scheduler.drain();
    expect(policy).toHaveBeenCalledTimes(1);
    expect(nodes).toHaveBeenCalledTimes(1);
    expect(calls.map((call) => call.step)).toEqual(['begin', 'dispatch', 'markAccepted']);
    scheduler.consider('node');
    await scheduler.drain();
    expect(policy).toHaveBeenCalledTimes(2);
    expect(nodes).toHaveBeenCalledTimes(1);
    expect(calls.map((call) => call.step)).toEqual(['begin', 'dispatch', 'markAccepted']);
  });

  it('does not reserve or send when the Node preference is off', async () => {
    const { scheduler, calls } = harness({
      nodes: () => ({ ...candidateNode(), idleUpgradeEnabled: false })
    });
    scheduler.consider('node');
    await scheduler.drain();
    expect(calls).toEqual([]);
  });

  it('stops admission when shutdown interrupts the policy check', async () => {
    const policyEntered = Promise.withResolvers<void>();
    const resumePolicy = Promise.withResolvers<void>();
    const { scheduler, calls } = harness({
      policy: async () => {
        policyEntered.resolve();
        await resumePolicy.promise;
        return true;
      }
    });
    scheduler.consider('node');
    await policyEntered.promise;
    scheduler.consider('node');
    scheduler.stop();
    resumePolicy.resolve();
    await scheduler.drain();
    expect(calls).toEqual([]);
  });

  it('joins an already dispatched request at shutdown without releasing an unknown receipt', async () => {
    const sent = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<unknown>();
    const { scheduler, calls } = harness({
      dispatch: () => {
        sent.resolve();
        return reply.promise;
      }
    });
    scheduler.consider('node');
    await sent.promise;
    scheduler.consider('node');
    scheduler.stop();
    let drained = false;
    const drain = scheduler.drain().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    reply.reject(new Error('connection closed before reply'));
    await drain;
    expect(calls.map((call) => call.step)).toEqual(['begin', 'markDispatched']);
  });

  it('can retry a failed candidate lookup on the next check without reserving an attempt', async () => {
    const node = candidateNode();
    let lookup = 0;
    const { scheduler, calls } = harness({
      nodes: () => {
        if (++lookup === 1) throw new Error('transient registry read error');
        return node;
      }
    });
    scheduler.consider('node');
    await scheduler.drain();
    expect(calls).toEqual([]);
    scheduler.consider('node');
    await scheduler.drain();
    expect(calls.map((call) => call.step)).toEqual(['begin', 'dispatch', 'markAccepted']);
  });

  it('releases the reservation when local admission proves nothing was sent', async () => {
    const { scheduler, calls } = harness({
      dispatch: async () => {
        throw new NodeRequestAdmissionError('NODE_CONNECTION_CHANGED');
      }
    });
    scheduler.consider('node');
    await scheduler.drain();
    expect(calls.map((call) => call.step)).toEqual(['begin', 'releaseUndispatched']);
  });
});
