import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { NodeRequestError } from '../../src/node-request-error.js';
import { hashOpaque } from '../../src/session-token.js';
import { registerNodeUpgradeRoutes } from '../../src/node-upgrade-routes.js';
import {
  NodeUpgradeProgress,
  type NodeUpgradeAttemptRecord,
  type NodeUpgradeProgressStore,
  type StoredNodeUpgrade
} from '../../src/node-upgrade-progress.js';

describe('Node upgrade reporting endpoint', () => {
  it.each(['rejected', 'timeout', 'busy', 'reconnected'] as const)(
    'projects and records a manual upgrade with a %s receipt accurately',
    async (outcome) => {
      let record: StoredNodeUpgrade | null = null;
      const history = new Map<string, NodeUpgradeAttemptRecord>();
      const store: NodeUpgradeProgressStore = {
        async updateNodeUpgrade<T>(
          _id: string,
          update: (current: StoredNodeUpgrade | null) => {
            next: StoredNodeUpgrade | null;
            result: T;
            history?: NodeUpgradeAttemptRecord;
          }
        ) {
          const change = update(record);
          record = change.next;
          if (change.history) history.set(change.history.attemptId, change.history);
          return change.result;
        },
        async listNodeUpgradeAttempts() {
          return { attempts: [...history.values()], total: history.size };
        }
      };
      const progress = new NodeUpgradeProgress(
        store,
        () => 100,
        async () => true
      );
      const failure =
        outcome !== 'timeout'
          ? new NodeRequestError(
              {
                error: outcome === 'busy' ? 'NODE_UPGRADE_BUSY' : 'NODE_UPGRADE_REQUEST_INVALID',
                message: 'Rejected.'
              },
              'request',
              'node'
            )
          : new NodeRequestError(
              { error: 'NODE_REQUEST_TIMEOUT', message: 'Timed out.' },
              'request',
              'transport'
            );
      const requestNode = vi.fn().mockRejectedValue(failure);
      let registrySupported = true;
      const app = Fastify();
      registerNodeUpgradeRoutes({
        app,
        progress,
        database: {
          findCurrentUserSession: () => ({
            userId: 1,
            username: 'admin',
            isAdmin: true,
            sessionHash: 'hash',
            mustChangePassword: false,
            csrfTokenHash: hashOpaque('csrf')
          })
        },
        nodeControl: {
          listNodes: () => [
            {
              id: 'node',
              connected: true,
              disabled: false,
              metadata: JSON.stringify({ nodeAppVersion: '1.0.0', supervisedUpgrade: true })
            }
          ],
          requestNode,
          nodeCapabilities: () => ({
            metadata: {
              ...(registrySupported ? { upgradeRegistry: true } : {}),
              upgradeProgress: { apiVersion: 1 }
            }
          })
        } as never,
        nodeUpgrades: {
          availability: async (_version, _supervised, supported) => {
            if (outcome === 'reconnected') registrySupported = false;
            return {
              state: 'AVAILABLE',
              targetVersion: '1.2.3',
              ...(supported ? { npmRegistry: 'https://mirror.example/' } : {})
            };
          }
        },
        publicOrigin: undefined,
        authorize: async () => undefined,
        databaseError: (reply) => reply.code(409).send()
      });
      try {
        const input = {
          method: 'POST' as const,
          url: '/api/nodes/node/upgrade',
          payload: { targetVersion: '1.2.3', npmRegistry: 'https://ignored.example/' },
          headers: { cookie: 'mar_user_session=session', 'x-csrf-token': 'csrf' }
        };
        for (const payload of [{}, { targetVersion: '1.2.2' }]) {
          const conflict = await app.inject({ ...input, payload });
          expect(conflict.statusCode).toBe(409);
          expect(conflict.json().error.code).toBe('NODE_UPGRADE_TARGET_CHANGED');
          expect(requestNode).not.toHaveBeenCalled();
          expect(record).toBeNull();
        }
        registrySupported = true;
        const response = await app.inject(input);
        expect(response.statusCode).toBe(409);
        if (outcome === 'reconnected') {
          expect(requestNode).not.toHaveBeenCalled();
          expect(response.json().error.code).toBe('NODE_UPGRADE_TARGET_CHANGED');
          expect(history.size).toBe(0);
          expect(await progress.snapshot('node')).toBeNull();
          return;
        }
        expect(requestNode.mock.calls[0]?.[2]).toMatchObject({
          npmRegistry: 'https://mirror.example/'
        });
        const snapshot = await progress.snapshot('node');
        expect(snapshot?.state).toBe(
          outcome === 'rejected' ? 'FAILED' : outcome === 'timeout' ? 'WAITING_FOR_RUNS' : undefined
        );
        expect(snapshot?.operationEnded).toBe(outcome === 'rejected' ? true : undefined);
        expect([...history.values()].map(({ state }) => state)).toEqual(
          outcome === 'rejected' ? ['FAILED'] : []
        );
        const retry = await app.inject(input);
        expect(requestNode).toHaveBeenCalledTimes(outcome === 'timeout' ? 1 : 2);
        if (outcome === 'timeout') {
          expect(retry.statusCode).toBe(202);
          expect(retry.json()).toMatchObject({
            status: 'PENDING_CONFIRMATION',
            attemptId: snapshot!.attemptId
          });
          await progress.confirmConnection('node', snapshot!.attemptId, '1.2.3');
          expect(history.size).toBe(0);
          await progress.markAccepted('node', snapshot!.attemptId, 2);
          expect([...history.values()]).toMatchObject([
            { attemptId: snapshot!.attemptId, origin: 'MANUAL', state: 'WAITING_FOR_RUNS' }
          ]);
        }
      } finally {
        await app.close();
      }
    }
  );
  it('requires an admin and target management authority to read offline upgrade history', async () => {
    let isAdmin = false;
    const history = vi.fn(async () => ({ attempts: [], total: 0 }));
    const authorize = vi.fn(async () => {});
    const app = Fastify();
    registerNodeUpgradeRoutes({
      app,
      progress: new NodeUpgradeProgress(
        {
          updateNodeUpgrade: async () => {
            throw new Error('Unexpected write');
          },
          listNodeUpgradeAttempts: history
        },
        () => 100,
        async () => true
      ),
      database: {
        findCurrentUserSession: () => ({
          userId: 1,
          username: 'user',
          isAdmin,
          sessionHash: 'hash',
          mustChangePassword: false,
          csrfTokenHash: hashOpaque('csrf')
        })
      },
      nodeControl: {} as never,
      nodeUpgrades: {} as never,
      publicOrigin: undefined,
      authorize,
      databaseError: (reply) => reply.code(403).send()
    });
    try {
      const query = {
        url: '/api/nodes/offline-node/upgrade-history?offset=20&limit=10',
        headers: { cookie: 'mar_user_session=session' }
      };
      expect((await app.inject(query)).statusCode).toBe(403);
      expect(authorize).not.toHaveBeenCalled();
      expect(history).not.toHaveBeenCalled();
      isAdmin = true;
      authorize.mockRejectedValueOnce(new Error('NODE_FORBIDDEN'));
      expect((await app.inject(query)).statusCode).toBe(403);
      expect(history).not.toHaveBeenCalled();
      expect((await app.inject(query)).json()).toEqual({ attempts: [], total: 0 });
      expect(authorize).toHaveBeenCalledWith(1, 'offline-node');
      expect(history).toHaveBeenCalledWith('offline-node', { offset: 20, limit: 10 });
    } finally {
      await app.close();
    }
  });
  it('accepts only the current scoped credential and validated, bounded reports', async () => {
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
      () => 100,
      async () => true
    );
    const { attemptId } = await progress.begin('node', '1.2.3', {
      userId: 1,
      sessionHash: 'session-hash'
    });
    const token = await progress.issueReportCredential('node', attemptId);
    const app = Fastify();
    registerNodeUpgradeRoutes({
      app,
      progress,
      database: {} as never,
      nodeControl: {} as never,
      nodeUpgrades: {} as never,
      publicOrigin: undefined,
      authorize: async () => undefined,
      databaseError: (reply) => reply.code(500).send()
    });
    try {
      const url = '/api/nodes/node/upgrade/report';
      const payload = { attemptId, step: 'INSTALLING' };
      expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(401);
      expect(
        (
          await app.inject({
            method: 'POST',
            url,
            headers: { authorization: `Bearer ${token}` },
            payload: { ...payload, extra: true }
          })
        ).statusCode
      ).toBe(400);
      const response = await app.inject({
        method: 'POST',
        url,
        headers: { authorization: `Bearer ${token}` },
        payload
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ attemptId, state: 'UPGRADING', step: 'INSTALLING' });
      expect(response.body).not.toContain(token);
      expect(response.json()).not.toHaveProperty('reportCredentialHash');
      expect(
        (
          await app.inject({
            method: 'POST',
            url,
            headers: { authorization: `Bearer ${'A'.repeat(43)}` },
            payload
          })
        ).statusCode
      ).toBe(401);
    } finally {
      await app.close();
    }
  });
});
