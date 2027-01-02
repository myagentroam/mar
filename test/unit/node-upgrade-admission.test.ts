import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  NODE_IDLE_UPGRADE_REQUESTER,
  type NodeEnvelope
} from '../../packages/protocol/src/index.js';
import { NodeIdleUpgradeScheduler } from '../../packages/server-core/src/node-idle-upgrade-scheduler.js';
import {
  NodeUpgradeProgress,
  type NodeUpgradeAttemptRecord,
  type NodeUpgradeProgressStore,
  type StoredNodeUpgrade
} from '../../packages/server-core/src/node-upgrade-progress.js';
import { NodeRequestService } from '../../mar-node/src/service/node-request-service.js';
import {
  NodeUpgradeCoordinator,
  upgradeMetadata
} from '../../mar-node/src/service/node-upgrade-coordinator.js';
import { NodeUpgradeCredentialControl } from '../../mar-node/src/service/node-upgrade-credential-control.js';
import { ServerDatabase } from '../../ee/server/src/database.js';
import { createTestNodeControl, testNodeConsumers } from '../support/create-test-node-control.js';

describe('Node connection capability and upgrade admission', () => {
  const legacyHandoffOutcomes = [
    'installed',
    'installer-draining',
    'installer-interrupted',
    'interrupted',
    'before-authorization',
    'unknown-receipt',
    'restarted-after-staging',
    'different-intent',
    'still-pending',
    'missing-process-id',
    'reconnected'
  ] as const;

  it.each(legacyHandoffOutcomes)(
    'reconciles the %s legacy handoff state on connection entry',
    async (outcome) => {
      const directory = await mkdtemp(join(tmpdir(), 'mar-legacy-idle-upgrade-'));
      const database = new ServerDatabase(':memory:');
      const identity = database.registerNode(
        database.createNodeRegistrationToken(database.getAdmin().id).token,
        { metadata: '{}' }
      )!;
      const control = createTestNodeControl(database, async () => false);
      let record: StoredNodeUpgrade | null = null;
      const history = new Map<string, NodeUpgradeAttemptRecord>();
      const progress = new NodeUpgradeProgress({
        async updateNodeUpgrade(_id, update, options) {
          const latest =
            options?.autoPauseTarget === undefined
              ? undefined
              : [...history.values()]
                  .reverse()
                  .find((attempt) => attempt.targetVersion === options.autoPauseTarget);
          const change = update(record, latest);
          record = change.next;
          if (change.history) history.set(change.history.attemptId, change.history);
          return change.result;
        },
        async listNodeUpgradeAttempts() {
          return { attempts: [...history.values()], total: history.size };
        }
      });
      const consumers = testNodeConsumers(control);
      consumers.nodeUpgradeProgress = progress;
      const socket = new AdmissionSocket();
      const frames = (s: AdmissionSocket): NodeEnvelope[] =>
        s.send.mock.calls.map(([text]) => JSON.parse(text as string));
      socket.send.mockImplementation((text) => {
        credentials.handle(JSON.parse(text as string));
      });
      const credentials = new NodeUpgradeCredentialControl((envelope) =>
        socket.receive(envelope.type, envelope.payload, undefined, envelope.id)
      );
      const onReady = vi.fn();
      const requestPath = join(directory, 'upgrade-request.json');
      const resultPath = join(directory, 'upgrade-result.json');
      const beforeAuthorization =
        outcome === 'before-authorization' || outcome === 'unknown-receipt';
      const coordinator = new NodeUpgradeCoordinator(
        () => requestPath,
        () => 0,
        () => {},
        onReady,
        () => 100,
        undefined,
        () => true,
        async (id) => {
          if (beforeAuthorization) await new Promise<never>(() => {});
          await credentials.authorizeLegacy(id);
          if (outcome === 'interrupted' || outcome === 'reconnected')
            await new Promise<never>(() => {});
        }
      );
      await coordinator.loadResult();
      const targetVersion = '0.16.20';
      const scheduler = new NodeIdleUpgradeScheduler({
        progress,
        policyEnabled: async () => true,
        connectedNodeIds: () => control.connectedNodeIds(),
        lookupNode: (id) => control.idleUpgradeCandidate(id),
        upgrades: {
          availability: async (version) =>
            version === targetVersion
              ? { state: 'CURRENT', targetVersion }
              : { state: 'AVAILABLE', targetVersion }
        },
        dispatch: (id, data, connection) => control.requestNodeIdleUpgrade(id, data, connection)
      });
      consumers.nodeIdleUpgradeConsider = (id) => scheduler.consider(id);
      onTestFinished(async () => {
        coordinator.stop();
        credentials.disconnect();
        scheduler.stop();
        control.close();
        await scheduler.drain();
        await control.drainProjections();
        database.close();
        await rm(directory, { recursive: true, force: true });
      });
      const authenticate = (connection: AdmissionSocket) => {
        control.attach(connection.websocket);
        connection.receive('authenticate', {
          nodeId: identity.nodeId,
          credential: identity.credential
        });
      };
      const capabilities = {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: 'v24',
        nodeAppVersion: '0.16.19',
        codex: { available: false },
        claudeCode: { available: false },
        metadata: {
          ...upgradeMetadata(
            {},
            coordinator.snapshot(),
            false,
            true,
            undefined,
            coordinator.legacyStartupEvidence()
          ),
          supervisedUpgrade: true
        }
      };
      authenticate(socket);
      await vi.waitFor(() =>
        expect(frames(socket).some((frame) => frame.type === 'authenticated')).toBe(true)
      );
      credentials.setFeatures(
        frames(socket).find((frame) => frame.type === 'authenticated')?.payload
      );
      socket.receive('capabilities', capabilities);
      const findUpgrade = () => frames(socket).find((frame) => frame.type === 'node.request');
      await vi.waitFor(() => expect(findUpgrade()).toBeDefined());
      const node = new NodeRequestService({
        nodeId: () => identity.nodeId,
        databaseAvailable: () => true,
        execute: async (_operation, data) => {
          const receipt = coordinator.request(data);
          return outcome === 'unknown-receipt' ? {} : receipt;
        },
        send: (type, payload, replyTo) => socket.receive(type, payload, replyTo)
      });
      await node.handle(findUpgrade()!);
      if (beforeAuthorization) {
        await vi.waitFor(async () =>
          expect(await progress.snapshot(identity.nodeId)).toMatchObject(
            outcome === 'unknown-receipt'
              ? { dispatchedAt: expect.any(Number) }
              : { requestAccepted: true }
          )
        );
        const current = (await progress.snapshot(identity.nodeId))!;
        await expect(
          progress.authorizeLegacyHandoff(identity.nodeId, current.attemptId, randomUUID())
        ).rejects.toThrow('NODE_UPGRADE_ATTEMPT_INVALID');
      } else {
        await vi.waitFor(() =>
          expect(
            frames(socket).find((frame) => frame.type === 'node.upgrade.credential.response')
              ?.payload
          ).toEqual({ authorized: true })
        );
      }
      const interrupted = outcome === 'interrupted' || beforeAuthorization;
      if (interrupted || outcome === 'reconnected') {
        expect(onReady).not.toHaveBeenCalled();
        await expect(readFile(requestPath)).rejects.toMatchObject({ code: 'ENOENT' });
      } else {
        await vi.waitFor(() => expect(onReady).toHaveBeenCalledOnce());
        const intent = JSON.parse(await readFile(requestPath, 'utf8'));
        expect(intent).toEqual({
          schemaVersion: 1,
          targetVersion,
          createdAt: 100
        });
        if (outcome === 'installed') {
          // The old installer has no attempt-aware result or live progress.
          await writeFile(
            resultPath,
            JSON.stringify({ state: 'SUCCEEDED', targetVersion, updatedAt: 101 })
          );
        }
        if (outcome === 'different-intent')
          await writeFile(requestPath, JSON.stringify({ ...intent, createdAt: 101 }));
      }
      const draining = outcome === 'installer-draining' || outcome === 'installer-interrupted';
      let running = true;
      if (draining) {
        const kill = process.kill.bind(process);
        const probe = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
          if (pid !== 123456 || signal !== 0) return kill(pid, signal);
          if (running) return true;
          throw Object.assign(new Error('exited'), { code: 'ESRCH' });
        });
        onTestFinished(() => {
          probe.mockRestore();
        });
        await rm(requestPath);
        await writeFile(
          resultPath,
          JSON.stringify({
            targetVersion,
            pid: 123456,
            ...(outcome === 'installer-draining'
              ? { state: 'FAILED', errorCode: 'NODE_UPGRADE_INSTALL_RECLAIM_FAILED' }
              : { state: 'INSTALLING' })
          })
        );
      }
      const restarted = new NodeUpgradeCoordinator(
        () => requestPath,
        () => 0,
        vi.fn(),
        vi.fn()
      );
      onTestFinished(() => restarted.stop());
      await restarted.loadResult(resultPath);
      const restartedWithStaleIntent =
        outcome === 'restarted-after-staging' || outcome === 'different-intent';
      if (restartedWithStaleIntent) {
        // 0.16.19 reports only the new process ID when its old install intent remains.
        expect(restarted.legacyStartupEvidence()).not.toHaveProperty('lastAttemptId');
        expect(restarted.legacyResult()).toBeUndefined();
        expect(restarted.snapshot()).toMatchObject({ state: 'IDLE' });
        expect(restarted.blocks('session.start')).toBe(false);
      }
      // Observe reconciliation before any new scheduled check replaces the snapshot.
      consumers.nodeIdleUpgradeConsider = () => {};
      const replacement = new AdmissionSocket();
      authenticate(replacement);
      await vi.waitFor(() =>
        expect(frames(replacement).some((frame) => frame.type === 'authenticated')).toBe(true)
      );
      replacement.receive('capabilities', {
        ...capabilities,
        nodeAppVersion: outcome === 'installed' ? targetVersion : capabilities.nodeAppVersion,
        metadata: {
          supervisedUpgrade: true,
          ...upgradeMetadata(
            {},
            outcome === 'still-pending' ? coordinator.snapshot() : restarted.snapshot(),
            false,
            true,
            restarted.legacyResult(),
            outcome === 'reconnected'
              ? coordinator.legacyStartupEvidence()
              : outcome === 'missing-process-id'
                ? undefined
                : restarted.legacyStartupEvidence()
          )
        }
      });
      await vi.waitFor(() =>
        expect(frames(replacement).some((frame) => frame.type === 'ack')).toBe(true)
      );
      if (draining) {
        expect(await progress.snapshot(identity.nodeId)).toMatchObject({
          state: 'WAITING_FOR_RUNS'
        });
        expect(() => restarted.request({ targetVersion })).toThrow('NODE_UPGRADE_BUSY');
        running = false;
        await vi.waitFor(() => expect(restarted.legacyResult()).toBeDefined(), { timeout: 3500 });
        replacement.receive('capabilities', {
          ...capabilities,
          metadata: upgradeMetadata(
            {},
            restarted.snapshot(),
            false,
            true,
            restarted.legacyResult(),
            restarted.legacyStartupEvidence()
          )
        });
        await vi.waitFor(async () =>
          expect(await progress.snapshot(identity.nodeId)).toMatchObject({
            state: 'FAILED',
            operationEnded: true,
            failure: {
              code:
                outcome === 'installer-draining'
                  ? 'NODE_UPGRADE_INSTALL_RECLAIM_FAILED'
                  : 'NODE_UPGRADE_INSTALL_INTERRUPTED'
            }
          })
        );
        return;
      }
      if (restartedWithStaleIntent) {
        const failure = { code: 'NODE_UPGRADE_LEGACY_RESTARTED', step: 'CLOSING_NODE' };
        expect(await progress.snapshot(identity.nodeId)).toMatchObject({
          state: 'FAILED',
          installed: false,
          operationEnded: true,
          failure
        });
        expect(await progress.history(identity.nodeId, { offset: 0, limit: 10 })).toMatchObject({
          attempts: [{ origin: 'AUTO', state: 'FAILED', failure }]
        });
        await expect(
          progress.begin(identity.nodeId, targetVersion, NODE_IDLE_UPGRADE_REQUESTER, {
            origin: 'AUTO'
          })
        ).rejects.toThrow('NODE_UPGRADE_AUTO_PAUSED');
        if (outcome === 'different-intent')
          await expect(
            progress.begin(identity.nodeId, '0.16.24', NODE_IDLE_UPGRADE_REQUESTER, {
              origin: 'AUTO'
            })
          ).resolves.toMatchObject({ existing: false });
        else
          await expect(
            progress.begin(identity.nodeId, targetVersion, { userId: 1, sessionHash: 'admin' })
          ).resolves.toMatchObject({ existing: false });
        // Server reconciliation doesn't touch the Node's installation files.
        await expect(readFile(resultPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
        expect(JSON.parse(await readFile(requestPath, 'utf8')).createdAt).toBe(
          outcome === 'different-intent' ? 101 : 100
        );
        return;
      }
      if (outcome !== 'installed') {
        expect(await progress.snapshot(identity.nodeId)).toMatchObject(
          !interrupted
            ? { state: 'WAITING_FOR_RUNS' }
            : {
                state: 'FAILED',
                operationEnded: true,
                failure: { code: 'NODE_UPGRADE_LEGACY_HANDOFF_INTERRUPTED' }
              }
        );
        expect(
          await progress.begin(identity.nodeId, targetVersion, NODE_IDLE_UPGRADE_REQUESTER, {
            origin: 'AUTO',
            legacy: true
          })
        ).toMatchObject({ existing: !interrupted });
        return;
      }
      await vi.waitFor(async () =>
        expect(await progress.snapshot(identity.nodeId)).toMatchObject({
          state: 'SUCCEEDED',
          installed: true,
          targetOnline: true
        })
      );
      expect(await progress.history(identity.nodeId, { offset: 0, limit: 10 })).toMatchObject({
        attempts: [{ origin: 'AUTO', state: 'SUCCEEDED' }],
        total: 1
      });
    }
  );

  it('does not trigger idle upgrade until a newly registered Node reports capabilities after initialization', async () => {
    const database = new ServerDatabase(':memory:');
    const token = database.createNodeRegistrationToken(database.getAdmin().id).token;
    const control = createTestNodeControl(database, async () => false);
    const socket = new AdmissionSocket();
    const consider = vi.fn();
    testNodeConsumers(control).nodeIdleUpgradeConsider = consider;
    const capabilities = {
      platform: 'linux',
      architecture: 'x64',
      nodeVersion: 'v24',
      nodeAppVersion: '0.11.39',
      codex: { available: false },
      claudeCode: { available: false },
      metadata: {
        idleOnlyUpgrade: true,
        supervisedUpgrade: true,
        upgradeProgress: { apiVersion: 1 }
      }
    };
    try {
      control.attach(socket.websocket);
      socket.receive('register', { registrationToken: token, capabilities });
      const reply = () => JSON.parse(String(socket.send.mock.calls[0]?.[0] ?? 'null'));
      await vi.waitFor(() => expect(reply()?.type).toBe('registered'));
      const { nodeId } = reply().payload;
      expect(consider).not.toHaveBeenCalled();
      expect(control.nodeCapabilities(nodeId)?.metadata?.upgradeProgress).toEqual({
        apiVersion: 1
      });
      expect(await control.idleUpgradeCandidate(nodeId)).toMatchObject({
        idleOnlySupported: false
      });

      socket.receive('capabilities', capabilities);
      await vi.waitFor(() => expect(consider).toHaveBeenCalledExactlyOnceWith(nodeId));
      socket.receive('capabilities', capabilities);
      await vi.waitFor(() => expect(socket.send).toHaveBeenCalledTimes(3));
      expect(consider).toHaveBeenCalledTimes(1);
    } finally {
      control.close();
      database.close();
    }
  });

  it.each([
    'orphaned',
    'waiting',
    'accepted',
    'dispatched',
    'credential',
    'startup',
    'manual',
    'legacy'
  ] as const)(
    'reconciles a persisted %s attempt before the first check after Server restart',
    async (kind) => {
      const database = new ServerDatabase(':memory:');
      const token = database.createNodeRegistrationToken(database.getAdmin().id).token;
      const identity = database.registerNode(token, { metadata: '{}' })!;
      const nodeId = identity.nodeId;
      let record: StoredNodeUpgrade | null = null;
      const writeHistory = vi.fn();
      const store: NodeUpgradeProgressStore = {
        async updateNodeUpgrade(_id, update) {
          const change = update(record);
          record = change.next;
          if (change.history !== undefined) writeHistory(change.history);
          return change.result;
        },
        async listNodeUpgradeAttempts() {
          return { attempts: [], total: 0 };
        }
      };
      const manual = { userId: 1, sessionHash: 'test-session' };
      const beforeRestart = new NodeUpgradeProgress(store);
      const targetVersion = '0.11.40';
      const { attemptId } = await beforeRestart.begin(
        nodeId,
        targetVersion,
        kind === 'manual' ? manual : NODE_IDLE_UPGRADE_REQUESTER,
        { origin: kind === 'manual' ? 'MANUAL' : 'AUTO' }
      );
      if (kind === 'credential') await beforeRestart.issueReportCredential(nodeId, attemptId);
      if (kind === 'dispatched') await beforeRestart.markDispatched(nodeId, attemptId);
      if (kind === 'accepted') await beforeRestart.markAccepted(nodeId, attemptId);
      const progress = new NodeUpgradeProgress(store);
      const control = createTestNodeControl(database, async () => false);
      const socket = new AdmissionSocket();
      const consumers = testNodeConsumers(control);
      consumers.nodeUpgradeProgress = progress;
      const consider = vi.fn(() => record);
      consumers.nodeIdleUpgradeConsider = consider;
      const capabilities = {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: 'v24',
        nodeAppVersion: kind === 'startup' ? targetVersion : '0.11.39',
        codex: { available: false },
        claudeCode: { available: false },
        metadata: {
          ...(kind === 'legacy' ? {} : { idleOnlyUpgrade: true }),
          upgradeProgress: { apiVersion: 1 },
          ...(kind === 'waiting'
            ? { upgrade: { state: 'READY_TO_RESTART', attemptId, targetVersion, updatedAt: 10 } }
            : {}),
          ...(kind === 'startup' ? { upgradeAttemptId: attemptId } : {})
        }
      };
      try {
        control.attach(socket.websocket);
        socket.receive('authenticate', { nodeId, credential: identity.credential });
        await vi.waitFor(() => expect(control.isNodeConnected(nodeId)).toBe(true));
        socket.receive('capabilities', capabilities);
        await control.drainProjections();
        if (kind === 'legacy') {
          expect(socket.send).toHaveBeenCalledTimes(2);
          expect(consider).not.toHaveBeenCalled();
          expect(record).toMatchObject({ attemptId });
          return;
        }
        await vi.waitFor(() => expect(consider).toHaveBeenCalledExactlyOnceWith(nodeId));
        if (kind !== 'orphaned') {
          expect(consider.mock.results[0]?.value).toMatchObject({ attemptId });
          if (kind === 'credential')
            expect(await progress.snapshot(nodeId)).toMatchObject({ attemptId });
          return;
        }
        expect(consider.mock.results[0]?.value).toBeNull();
        expect(writeHistory).not.toHaveBeenCalled();
        await expect(progress.issueReportCredential(nodeId, attemptId)).rejects.toThrow(
          'NODE_UPGRADE_ATTEMPT_INVALID'
        );
        const next = await progress.begin(nodeId, targetVersion, NODE_IDLE_UPGRADE_REQUESTER, {
          origin: 'AUTO'
        });
        expect(next.existing).toBe(false);
        expect(next.attemptId).not.toBe(attemptId);
        socket.receive('capabilities', capabilities);
        await control.drainProjections();
        expect(record).toMatchObject({ attemptId: next.attemptId });
        expect(await progress.begin(nodeId, targetVersion, manual)).toEqual({
          existing: true,
          attemptId: next.attemptId
        });
        await progress.releaseUndispatched(nodeId, next.attemptId);
        const manualAttempt = await progress.begin(nodeId, targetVersion, manual);
        expect(manualAttempt.existing).toBe(false);
        expect(manualAttempt.attemptId).not.toBe(attemptId);
      } finally {
        control.close();
        await control.drainProjections();
        database.close();
      }
    }
  );

  it.each(['success', 'failure', 'disconnect'] as const)(
    'reconciles the previous attempt before checking idle upgrade on reconnect (%s)',
    async (outcome) => {
      const database = new ServerDatabase(':memory:');
      const token = database.createNodeRegistrationToken(database.getAdmin().id).token;
      const identity = database.registerNode(token, { metadata: '{}' })!;
      const control = createTestNodeControl(database, async () => false);
      const socket = new AdmissionSocket();
      const reconcile = Promise.withResolvers<void>();
      const attemptId = randomUUID();
      const failBeforeHandoff = vi.fn(() => reconcile.promise);
      const consider = vi.fn();
      const consumers = testNodeConsumers(control);
      consumers.nodeUpgradeProgress = {
        issueReportCredential: vi.fn(),
        authorizeLegacyHandoff: vi.fn(),
        confirmLegacyResult: vi.fn(),
        reconcileInstallation: vi.fn(),
        failBeforeHandoff,
        markAccepted: vi.fn(),
        cancel: vi.fn(),
        releaseOrphanedAutoReservation: vi.fn()
      };
      consumers.nodeIdleUpgradeConsider = consider;
      try {
        control.attach(socket.websocket);
        socket.receive('authenticate', {
          nodeId: identity.nodeId,
          credential: identity.credential
        });
        await vi.waitFor(() => expect(control.isNodeConnected(identity.nodeId)).toBe(true));
        socket.receive('capabilities', {
          platform: 'linux',
          architecture: 'x64',
          nodeVersion: 'v24',
          nodeAppVersion: '0.11.37',
          codex: { available: false },
          claudeCode: { available: false },
          metadata: {
            idleOnlyUpgrade: true,
            supervisedUpgrade: true,
            upgradeProgress: { apiVersion: 1 },
            upgrade: {
              state: 'FAILED',
              attemptId,
              targetVersion: '0.11.39',
              errorCode: 'NODE_UPGRADE_HANDOFF_UNAVAILABLE',
              updatedAt: 10
            }
          }
        });
        await vi.waitFor(() =>
          expect(failBeforeHandoff).toHaveBeenCalledExactlyOnceWith(
            identity.nodeId,
            attemptId,
            'NODE_UPGRADE_HANDOFF_UNAVAILABLE'
          )
        );
        expect(consider).not.toHaveBeenCalled();
        expect(await control.idleUpgradeCandidate(identity.nodeId)).toMatchObject({
          idleOnlySupported: false
        });
        // Reconciliation gates auto-upgrade only, not the existing manual capability path.
        expect(control.nodeCapabilities(identity.nodeId)?.metadata?.upgradeProgress).toEqual({
          apiVersion: 1
        });
        if (outcome === 'failure') {
          reconcile.reject(new Error('RECONCILIATION_FAILED'));
          await control.drainProjections();
          expect(consider).not.toHaveBeenCalled();
          expect(await control.idleUpgradeCandidate(identity.nodeId)).toMatchObject({
            idleOnlySupported: false
          });
          return;
        }
        if (outcome === 'disconnect') {
          control.closeNode(identity.nodeId, 4000, 'NODE_CONNECTION_REPLACED');
          reconcile.resolve();
          await control.drainProjections();
          expect(consider).not.toHaveBeenCalled();
          return;
        }
        reconcile.resolve();
        await vi.waitFor(() => expect(consider).toHaveBeenCalledExactlyOnceWith(identity.nodeId));
        expect(await control.idleUpgradeCandidate(identity.nodeId)).toMatchObject({
          idleOnlySupported: true
        });
      } finally {
        reconcile.resolve();
        control.close();
        await control.drainProjections();
        database.close();
      }
    }
  );

  it.each([false, true])(
    'sends a scheduled idle upgrade only on the current negotiated connection (replaced: %s)',
    async (replace) => {
      const database = new ServerDatabase(':memory:');
      const token = database.createNodeRegistrationToken(database.getAdmin().id).token;
      const identity = database.registerNode(token, {
        metadata: JSON.stringify({ idleOnlyUpgrade: true })
      })!;
      const control = createTestNodeControl(database, async () => false);
      const socket = new AdmissionSocket();
      const current = replace ? new AdmissionSocket() : socket;
      const retiredAttemptId = randomUUID();
      const attemptId = randomUUID();
      const targetVersion = '0.11.39';
      const begin = vi.fn(async () => ({ attemptId, existing: false }));
      if (replace) begin.mockResolvedValueOnce({ attemptId: retiredAttemptId, existing: false });
      const releaseUndispatched = vi.fn();
      const markAccepted = vi.fn(async () => {});
      const availabilityGate = Promise.withResolvers<void>();
      const npmRegistry = 'https://mirror.example/npm/';
      const availability = vi.fn(
        async (_version: string, _supervised?: boolean, registrySupported?: boolean) => {
          await availabilityGate.promise;
          return {
            state: 'AVAILABLE' as const,
            targetVersion,
            ...(registrySupported ? { npmRegistry } : {})
          };
        }
      );
      const scheduler = new NodeIdleUpgradeScheduler({
        sleep: async () => {},
        policyEnabled: async () => true,
        connectedNodeIds: () => control.connectedNodeIds(),
        lookupNode: (nodeId) => control.idleUpgradeCandidate(nodeId),
        dispatch: (nodeId, data, connection) =>
          control.requestNodeIdleUpgrade(nodeId, data, connection),
        upgrades: { availability },
        progress: {
          begin,
          markAccepted,
          markDispatched: vi.fn(),
          releaseUndispatched,
          discardBusy: vi.fn(),
          failBeforeHandoff: vi.fn()
        }
      });
      const consider = vi.fn((nodeId: string) => scheduler.consider(nodeId));
      testNodeConsumers(control).nodeIdleUpgradeConsider = consider;
      try {
        control.attach(socket.websocket);
        socket.receive('authenticate', {
          nodeId: identity.nodeId,
          credential: identity.credential
        });
        await vi.waitFor(() => expect(control.isNodeConnected(identity.nodeId)).toBe(true));
        scheduler.consider(identity.nodeId);
        await scheduler.drain();
        expect(begin).not.toHaveBeenCalled(); // Persisted support is not negotiation.

        const capabilities = {
          platform: 'linux',
          architecture: 'x64',
          nodeVersion: 'v24',
          nodeAppVersion: '0.11.37',
          codex: { available: false },
          claudeCode: { available: false },
          metadata: {
            idleOnlyUpgrade: true,
            supervisedUpgrade: true,
            upgradeProgress: { apiVersion: 1 }
          }
        };
        socket.receive('capabilities', capabilities);
        if (replace) {
          await vi.waitFor(() => expect(availability).toHaveBeenCalledWith('0.11.37', true, false));
          control.attach(current.websocket);
          current.receive('authenticate', {
            nodeId: identity.nodeId,
            credential: identity.credential
          });
          await vi.waitFor(() => expect(current.send).toHaveBeenCalled());
          current.receive('capabilities', {
            ...capabilities,
            nodeAppVersion: '0.11.38',
            metadata: { ...capabilities.metadata, upgradeRegistry: true }
          });
          await vi.waitFor(() => expect(consider).toHaveBeenCalledTimes(2));
        }
        availabilityGate.resolve();
        const findUpgrade = (connection: AdmissionSocket) =>
          connection.send.mock.calls
            .map(([text]) => JSON.parse(text as string))
            .find(
              (frame) =>
                frame.type === 'node.request' && frame.payload.operation === 'node.upgrade.request'
            );
        await vi.waitFor(() => expect(findUpgrade(current)).toBeDefined());
        if (replace) {
          expect(findUpgrade(socket)).toBeUndefined();
          expect(availability).toHaveBeenNthCalledWith(2, '0.11.38', true, true);
          expect(releaseUndispatched).toHaveBeenCalledExactlyOnceWith(
            identity.nodeId,
            retiredAttemptId
          );
        } else expect(releaseUndispatched).not.toHaveBeenCalled();
        const request = findUpgrade(current);
        expect(request.payload.data).toEqual({
          attemptId,
          targetVersion,
          idleOnly: true,
          ...(replace ? { npmRegistry } : {})
        });
        const execute = vi.fn(async () => ({ status: 'ACCEPTED' }));
        const node = new NodeRequestService({
          nodeId: () => identity.nodeId,
          databaseAvailable: () => true,
          execute,
          send: (type, payload, replyTo) => current.receive(type, payload, replyTo)
        });
        await node.handle(request);
        expect(execute).toHaveBeenCalledExactlyOnceWith(
          'node.upgrade.request',
          expect.objectContaining({ attemptId, targetVersion, idleOnly: true })
        );
        await scheduler.drain();
        expect(markAccepted).toHaveBeenCalledExactlyOnceWith(identity.nodeId, attemptId);
      } finally {
        scheduler.stop();
        availabilityGate.resolve();
        control.close();
        await scheduler.drain();
        database.close();
      }
    }
  );

  it('keeps Relay negotiation open regardless of the reported application version', async () => {
    const database = new ServerDatabase(':memory:');
    const user = { userId: database.getAdmin().id, sessionHash: 'test-session' };
    const token = database.createNodeRegistrationToken(user.userId).token;
    const identity = database.registerNode(token, { metadata: '{}' })!;
    const control = createTestNodeControl(database, async () => true);
    const node = new AdmissionSocket();
    const pending = new AdmissionSocket();
    const after = new AdmissionSocket();
    try {
      control.attach(node.websocket);
      node.receive('authenticate', { nodeId: identity.nodeId, credential: identity.credential });
      await vi.waitFor(() => expect(control.isNodeConnected(identity.nodeId)).toBe(true));
      control.attachClientRelay(pending.websocket, identity.nodeId, user);
      expect(pending.close).not.toHaveBeenCalled();
      expect(pending.send).not.toHaveBeenCalled();

      node.receive('capabilities', {
        platform: 'linux',
        architecture: 'x64',
        nodeVersion: 'v24',
        nodeAppVersion: '0.11.37',
        codex: { available: false },
        claudeCode: { available: false }
      });
      await vi.waitFor(() => expect(node.send).toHaveBeenCalledTimes(2));
      expect(control.isNodeConnected(identity.nodeId)).toBe(true);
      expect(control.nodeCapabilities(identity.nodeId)).toBeDefined();
      expect(control.nodeCapabilities(identity.nodeId)?.nodeAppVersion).toBe('0.11.37');
      expect(pending.close).not.toHaveBeenCalled();

      control.attachClientRelay(after.websocket, identity.nodeId, user);
      expect(after.close).not.toHaveBeenCalled();
      expect(after.send).not.toHaveBeenCalled();
    } finally {
      control.close();
      database.close();
    }
  });

  it.each([3] as const)(
    'authorizes, correlates and cancels an upgrade on wire v%i without admitting business',
    async (version) => {
      const database = new ServerDatabase(':memory:');
      const token = database.createNodeRegistrationToken(database.getAdmin().id).token;
      const identity = database.registerNode(token, {
        metadata: JSON.stringify({
          platform: 'linux',
          architecture: 'x64',
          nodeVersion: 'v24.0.0',
          nodeAppVersion: '0.11.37',
          codex: { available: false },
          claudeCode: { available: false },
          supervisedUpgrade: true
        })
      })!;
      const authorize = vi.fn(async () => true);
      const control = createTestNodeControl(database, authorize);
      const sent: Array<{
        version: number;
        id: string;
        type: string;
        payload: { operation?: string };
      }> = [];
      const socket = {
        OPEN: 1,
        readyState: 1,
        send: (text: string) => sent.push(JSON.parse(text)),
        close: vi.fn()
      };
      const internal = control as unknown as {
        handleMessage(
          socket: unknown,
          raw: string,
          setId: (id: string) => void,
          getId: () => string | undefined
        ): Promise<void>;
      };
      let nodeId: string | undefined;
      const receive = (type: string, payload: unknown, replyTo?: string) =>
        internal.handleMessage(
          socket,
          JSON.stringify({
            version,
            id: `incoming-${sent.length}`,
            type,
            payload,
            ...(replyTo === undefined ? {} : { replyTo })
          }),
          (id) => {
            nodeId = id;
          },
          () => nodeId
        );
      const user = { userId: database.getAdmin().id, sessionHash: 'test-session' };
      try {
        await receive('authenticate', { nodeId: identity.nodeId, credential: identity.credential });
        expect(nodeId).toBe(identity.nodeId);
        await expect(
          control.requestNode(identity.nodeId, 'workspace.list', {}, user)
        ).rejects.toThrow('NODE_CAPABILITIES_PENDING');
        expect(authorize).not.toHaveBeenCalled();
        const upgrade = control.requestNode(
          identity.nodeId,
          'node.upgrade.request',
          { targetVersion: '0.11.39' },
          user
        );
        await vi.waitFor(() =>
          expect(sent.some((frame) => frame.payload?.operation === 'node.upgrade.request')).toBe(
            true
          )
        );
        const request = sent.find((frame) => frame.payload?.operation === 'node.upgrade.request')!;
        expect(request.version).toBe(version);
        await receive('node.response', { result: { state: 'WAITING_FOR_RUNS' } }, request.id);
        await expect(upgrade).resolves.toEqual({ state: 'WAITING_FOR_RUNS' });
        const cancel = control.requestNode(identity.nodeId, 'node.upgrade.cancel', {}, user);
        await vi.waitFor(() =>
          expect(sent.some((frame) => frame.payload?.operation === 'node.upgrade.cancel')).toBe(
            true
          )
        );
        const cancellation = sent.find(
          (frame) => frame.payload?.operation === 'node.upgrade.cancel'
        )!;
        expect(cancellation.version).toBe(version);
        await receive('node.response', { result: { cancelled: true } }, cancellation.id);
        await expect(cancel).resolves.toEqual({ cancelled: true });
        expect(authorize).toHaveBeenCalledTimes(2);
        authorize.mockResolvedValue(false);
        await expect(
          control.requestNode(identity.nodeId, 'node.upgrade.cancel', {}, user)
        ).rejects.toThrow('NODE_ACCESS_DENIED');
        expect(
          sent.filter((frame) => frame.payload?.operation === 'node.upgrade.cancel')
        ).toHaveLength(1);
        authorize.mockResolvedValue(true);
        const pending = control.requestNode(identity.nodeId, 'node.upgrade.cancel', {}, user);
        await vi.waitFor(() =>
          expect(
            sent.filter((frame) => frame.payload?.operation === 'node.upgrade.cancel')
          ).toHaveLength(2)
        );
        const pendingResult = expect(pending).rejects.toThrow('NODE_CONNECTION_REPLACED');
        const replacement = { OPEN: 1, readyState: 1, send: vi.fn(), close: vi.fn() };
        let replacementId: string | undefined;
        await internal.handleMessage(
          replacement,
          JSON.stringify({
            version,
            id: 'replacement',
            type: 'authenticate',
            payload: { nodeId: identity.nodeId, credential: identity.credential }
          }),
          (id) => {
            replacementId = id;
          },
          () => replacementId
        );
        expect(replacementId).toBe(identity.nodeId);
        await pendingResult;
        const revoked = control.requestNode(identity.nodeId, 'node.upgrade.cancel', {}, user);
        await vi.waitFor(() => expect(replacement.send).toHaveBeenCalledTimes(2));
        const revokedResult = expect(revoked).rejects.toThrow('NODE_OFFLINE');
        control.closeNode(identity.nodeId, 4003, 'NODE_REVOKED');
        await revokedResult;
      } finally {
        control.close();
        database.close();
      }
    }
  );
});

class AdmissionSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = this.OPEN;
  readonly send = vi.fn();
  readonly ping = vi.fn();
  readonly close = vi.fn((_code: number, _reason: string) => this.terminate());

  get websocket(): Parameters<ReturnType<typeof createTestNodeControl>['attach']>[0] {
    return this as unknown as Parameters<ReturnType<typeof createTestNodeControl>['attach']>[0];
  }

  receive(type: string, payload: unknown, replyTo?: string, id = type): void {
    this.emit('message', Buffer.from(JSON.stringify({ version: 3, id, type, payload, replyTo })));
  }

  terminate(): void {
    if (this.readyState !== this.OPEN) return;
    this.readyState = 3;
    this.emit('close');
  }
}
