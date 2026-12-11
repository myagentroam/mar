import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { notificationChannelsApiVersion, type RunnerName } from '@myagentroam/protocol';
import { expect, it, vi } from 'vitest';
import { NodeConnector } from '../../src/connector.js';
import { NodeDatabase } from '../../src/database.js';
import type { RunnerRegistry } from '../../src/runner/runner-registry.js';
import type { NodeRuntimeState } from '../../src/runtime-state.js';
import type { ContinuousRunCoordinator } from '../../src/service/continuous-run-coordinator.js';
import type { NotificationChannelControl } from '../../src/service/notification-channel-control.js';

it('omits the notification MCP only from MAR Agent subagent dispatches', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mar-notification-dispatch-'));
  const database = new NodeDatabase(':memory:', 'node-notification-dispatch');
  const workspace = database.saveWorkspace({
    path: directory,
    kind: 'DIRECTORY',
    gitSummary: null
  });
  const connector = new NodeConnector({ reconnect: false, database });
  const { runtime, continuousRunCoordinator, notificationChannelControl, runners } =
    connector as unknown as {
      runtime: NodeRuntimeState;
      continuousRunCoordinator: ContinuousRunCoordinator<unknown>;
      notificationChannelControl: NotificationChannelControl;
      runners: RunnerRegistry;
    };
  const start = vi.spyOn(runners, 'startManagedRun').mockReturnValue(true);
  const createSession = (runner: RunnerName, parentSessionId: string | null = null) =>
    runtime.createAgentSession({
      workspaceId: workspace.id,
      cwd: directory,
      runner,
      parentSessionId
    });

  try {
    notificationChannelControl.connected();
    notificationChannelControl.setFeatures({
      notificationChannels: { apiVersion: notificationChannelsApiVersion }
    });
    const root = createSession('mar-agent');
    const child = createSession('mar-agent', root.id);
    const grandchild = createSession('mar-agent', child.id);
    const codexChild = createSession('codex', root.id);

    for (const session of [root, child, grandchild, codexChild]) {
      const { run } = runtime.createMessageRun({
        sessionId: session.id,
        clientMessageId: `message-${session.id}`,
        content: 'Work',
        initiatedByUserId: 7
      });
      continuousRunCoordinator.prepare(run.id, {
        runId: run.id,
        sessionId: session.id,
        workspaceId: workspace.id,
        cwd: directory,
        input: 'Work',
        attachments: [],
        attachmentPaths: [],
        externalSessionId: null,
        modelId: null,
        effort: null,
        access: null,
        collaborationMode: 'default',
        executionContext: { runner: session.runner },
        secretEnvironment: {}
      });
      await continuousRunCoordinator.dispatch(session.id);
    }

    const serversBySession = new Map(
      start.mock.calls.map(([{ payload }]) => {
        const { sessionId, executionMcpServers } = payload as {
          sessionId: string;
          executionMcpServers: { name: string }[];
        };
        return [sessionId, executionMcpServers.map(({ name }) => name)];
      })
    );
    expect(serversBySession.get(root.id)).toContain('mar_notification');
    expect(serversBySession.get(codexChild.id)).toContain('mar_notification');
    for (const session of [child, grandchild]) {
      expect(serversBySession.get(session.id)).toContain('mar_automation');
      expect(serversBySession.get(session.id)).not.toContain('mar_notification');
    }
  } finally {
    start.mockRestore();
    await connector.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
