// @test-covers mar-node/src/connector.ts
// @test-covers mar-node/src/service/planned-restart-handoff.ts
// @test-covers mar-node/src/service/continuous-run-coordinator.ts
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { NodeConnector } from '../../src/connector.js';
import { NodeDatabase } from '../../src/database.js';
import type { NodeRuntimeState } from '../../src/runtime-state.js';
import type { ContinuousRunCoordinator } from '../../src/service/continuous-run-coordinator.js';
import type { PlannedRestartHandoff } from '../../src/service/planned-restart-handoff.js';
import { RestartSessionRestorer } from '../../src/service/restart-session-restorer.js';
import type { WorkspaceQueueWorkbenchService } from '../../src/workspace/workspace-queue-workbench-service.js';

it.each([
  'queue deletion',
  'Goal cleanup',
  'restart restore',
  'failed restore',
  'missing manifest'
] as const)('wakes Server automations when a Session blocker clears: %s', async (mode) => {
  const root = await mkdtemp(join(tmpdir(), 'schedule-availability-'));
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse('2025-01-01T00:00:00Z'));
  const nodeId = 'schedule-availability';
  const serverUrl = 'https://server.example.test';
  const database = new NodeDatabase(':memory:', nodeId);
  const workspace = database.saveWorkspace({ path: root, kind: 'DIRECTORY', gitSummary: null });
  const connector = new NodeConnector({
    reconnect: false,
    database,
    config: {
      nodeId,
      serverUrl,
      allowedRoots: [root],
      dataDirectory: root,
      credential: 'test-only'
    }
  });
  const internals = connector as unknown as {
    runtime: NodeRuntimeState;
    continuousRunCoordinator: ContinuousRunCoordinator<never>;
    workspaceQueueWorkbenchService: WorkspaceQueueWorkbenchService;
    restartHandoff: PlannedRestartHandoff;
    controlChannel: { connected(): boolean };
  };
  try {
    const queueBlocker = mode === 'queue deletion' || mode === 'Goal cleanup';
    const runner = mode === 'queue deletion' ? 'claude-code' : 'mar-agent';
    const session = internals.runtime.createAgentSession({
      workspaceId: workspace.id,
      runner,
      externalSessionId: 'scheduled-session',
      nativeControl: 'MAR_MANAGED',
      cwd: root,
      modelId: runner === 'claude-code' ? 'claude-sonnet' : 'test-model',
      access: 'full'
    });
    database.saveNativeSessionMetadata({
      runner,
      externalSessionId: session.id,
      workspaceId: workspace.id
    });
    vi.spyOn(internals.controlChannel, 'connected').mockReturnValue(true);
    const send = vi.spyOn(
      connector as unknown as { send(type: string, payload: unknown): void },
      'send'
    );

    let clearBlocker: () => unknown;
    if (queueBlocker) {
      const { item } = internals.runtime.createQueueItem({
        sessionId: session.id,
        clientMessageId: 'queued',
        content: 'Queued input',
        initiatedByUserId: 7
      });
      if (mode === 'Goal cleanup') {
        internals.continuousRunCoordinator.prepare(item.id, {
          ...session,
          runId: item.id,
          sessionId: session.id,
          input: item.content,
          attachments: [],
          attachmentPaths: [],
          collaborationMode: 'default',
          secretEnvironment: {},
          executionContext: { runner },
          goal: { id: 'goal', revision: 1, epoch: 1 }
        });
        clearBlocker = () =>
          expect(internals.continuousRunCoordinator.removeGoalQueue(session.id)).toBe(true);
      } else {
        clearBlocker = () =>
          internals.workspaceQueueWorkbenchService.operations()['workspace.queue.message.delete']!({
            workspaceId: workspace.id,
            queueItemId: item.id,
            __requestUserId: 7
          });
      }
    } else {
      const { id, workspaceId, cwd, modelId, effort, access } = session;
      await internals.restartHandoff.publish({
        schemaVersion: 4,
        id: 'handoff',
        nodeId,
        serverUrl,
        createdAt: Date.now(),
        sessions: [
          {
            session: { id, workspaceId, cwd, modelId, effort, access },
            paused: false,
            plan: false,
            awaitingGoal: false,
            queue: []
          }
        ]
      });
      await internals.restartHandoff.load();
      expect(internals.restartHandoff.blocks(session.id)).toBe(true);
      if (mode === 'failed restore')
        vi.spyOn(RestartSessionRestorer.prototype, 'restore').mockRejectedValue(
          new Error('Restore failed')
        );
      if (mode === 'missing manifest') await rm(join(root, 'planned-restart-handoff.json'));
      clearBlocker = () => internals.restartHandoff.recover();
    }

    const wakes = () => send.mock.calls.filter(([type]) => type === 'automation.execution.wake');
    expect(wakes()).toHaveLength(0);
    await clearBlocker();
    expect(wakes()).not.toHaveLength(0);
    expect(wakes().every(([, payload]) => payload === null)).toBe(true);
  } finally {
    try {
      await connector.stop();
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  }
});
