import { describe, expect, it } from 'vitest';
import { connectBuiltinMcp } from '../support/builtin-mcp.js';
import { NodeRuntimeState } from '../../src/runtime-state.js';
import { GoalRuntime } from '../../src/service/goal-runtime.js';
import { GoalMcpBridge } from '../../src/service/goal-mcp-bridge.js';
import { ScheduleMcpBridge } from '../../src/service/schedule-mcp-bridge.js';
import {
  NotificationMcpBridge,
  resolveNotificationCapability
} from '../../src/service/notification-mcp-bridge.js';

function fixture() {
  const runtime = new NodeRuntimeState(
    () => 'node-1',
    (id) =>
      id === 'workspace-1'
        ? { id, path: '/workspace', kind: 'DIRECTORY', gitSummary: null }
        : undefined
  );
  const session = runtime.createAgentSession({
    workspaceId: 'workspace-1',
    runner: 'mar-agent',
    cwd: '/workspace'
  });
  const run = runtime.createMessageRun({
    sessionId: session.id,
    clientMessageId: 'message-1',
    content: 'Work',
    initiatedByUserId: 7
  }).run;
  const execution = runtime.createExecution(run.id);
  const scope = {
    executionId: execution.id,
    sessionId: session.id,
    workspaceId: session.workspaceId,
    userId: 7
  };
  return { runtime, session, run, execution, scope };
}

describe('Execution-owned MCP authorization', () => {
  it('resolves the current execution across Session promotion without changing claims', () => {
    const f = fixture();
    expect(f.runtime.resolveMcpExecution(f.scope)?.id).toBe(f.run.id);
    f.runtime.promoteSessionIdentity(f.session.id, 'native-session');
    expect(f.runtime.resolveMcpExecution(f.scope)?.sessionId).toBe('native-session');
    expect(f.scope.sessionId).toBe(f.session.id);
  });

  it.each([
    { executionId: 'unknown' },
    { executionId: 'run-not-execution' },
    { sessionId: 'other' },
    { workspaceId: 'other' },
    { userId: 8 }
  ])('rejects identity substitution (%j)', (change) => {
    const f = fixture();
    expect(f.runtime.resolveMcpExecution({ ...f.scope, ...change })).toBeUndefined();
  });

  it.each(['release', 'interrupt', 'cancelling', 'terminal'])(
    'rejects credentials immediately after %s without a token denylist',
    (action) => {
      const f = fixture();
      if (action === 'release') f.runtime.revokeExecutionMcps(f.execution.id);
      if (action === 'interrupt') f.runtime.requestExecutionInterrupt(f.execution.id);
      if (action === 'cancelling') f.runtime.transitionRun(f.run.id, 'CANCELLING');
      if (action === 'terminal') f.runtime.finishRun(f.run.id, 'SUCCEEDED');
      expect(f.runtime.resolveMcpExecution(f.scope)).toBeUndefined();
    }
  );
});

describe.each(['goal', 'schedule', 'notification'] as const)(
  '%s MCP live authorization',
  (domain) => {
    it.each(['release', 'interrupt', 'cancelling', 'terminal'])(
      'rejects an otherwise valid signed credential after %s',
      async (action) => {
        const f = fixture();
        const goals = new GoalRuntime(() => undefined);
        const goal = goals.start(f.session.id, 'Check authorization');
        const bridge =
          domain === 'goal'
            ? new GoalMcpBridge(
                goals,
                () => undefined,
                (capability) => f.runtime.resolveMcpExecution(capability)?.sessionId
              )
            : domain === 'schedule'
              ? new ScheduleMcpBridge(
                  async (capability) =>
                    f.runtime.resolveMcpExecution({ ...capability, userId: capability.actorUserId })
                      ?.sessionId,
                  async () => ({ items: [] })
                )
              : new NotificationMcpBridge(
                  (capability) => resolveNotificationCapability(f.runtime, capability),
                  {
                    supported: () => true,
                    send: async ({ callId }) => ({ callId, submitted: true })
                  }
                );
        try {
          const descriptor = await bridge.prepare({
            ...f.scope,
            actorUserId: 7,
            source: 'MANUAL',
            goalId: goal.id,
            revision: goal.revision
          });
          const endpoint = descriptor.url!;
          const token = descriptor.headers!['Authorization']!;
          const client = await connectBuiltinMcp(endpoint, token);
          const tool =
            domain === 'goal'
              ? 'get_goal'
              : domain === 'schedule'
                ? 'list_scheduled_tasks'
                : 'send_notification';
          const invoke = () =>
            client.callTool({
              name: tool,
              arguments: domain === 'notification' ? { message: 'Fixture only' } : {}
            });
          try {
            expect((await invoke()).isError).not.toBe(true);
            const unauthenticated = await fetch(endpoint, {
              method: 'POST',
              headers: { Authorization: 'Bearer invalid' },
              body: '{}'
            });
            expect(unauthenticated.status).toBe(401);
            if (action === 'release') f.runtime.revokeExecutionMcps(f.execution.id);
            if (action === 'interrupt') f.runtime.requestExecutionInterrupt(f.execution.id);
            if (action === 'cancelling') f.runtime.transitionRun(f.run.id, 'CANCELLING');
            if (action === 'terminal') f.runtime.finishRun(f.run.id, 'SUCCEEDED');
            expect((await invoke()).isError).toBe(true);
          } finally {
            await client.close();
          }
        } finally {
          await bridge.close();
        }
      }
    );
  }
);
