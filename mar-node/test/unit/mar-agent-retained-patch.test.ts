import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent, AgentSessionHistoryEntry, CodeToolCallRecord } from '@myagentroam/agent';
import type { EventPayload } from '../../../mar-agent/src/runtime/events.js';
import { expect, it, vi } from 'vitest';
import { NodeConnector } from '../../src/connector.js';
import { NodeDatabase } from '../../src/database.js';
import type { NodeRuntimeState } from '../../src/runtime-state.js';
import { MarAgentConversationNormalizer } from '../../src/runner/mar-agent/conversation-normalizer.js';
import { projectMarAgentHistory } from '../../src/runner/mar-agent/history-projection.js';
import type { MarAgentSessionRuntime } from '../../src/runner/mar-agent/session-runtime.js';
import { MarAgentSessionRuntimeRegistry } from '../../src/runner/mar-agent/session-runtime-registry.js';
import { conversationSegments } from '../../src/service/conversation-segment-service.js';
import type { NativeSessionWatchService } from '../../src/service/native-session-watch-service.js';
import type { RunEventService } from '../../src/service/run-event-service.js';
import { runConversationItemId } from '../../src/session/runtime/conversation-projection.js';

it.each([
  { status: 'completed', evicted: false },
  { status: 'failed', evicted: false },
  { status: 'completed', evicted: true }
] as const)(
  'keeps a $status background patch on its original Turn across Runs (evicted=$evicted)',
  async ({ status, evicted }) => {
    const root = await mkdtemp(join(tmpdir(), 'mar-retained-patch-'));
    const database = new NodeDatabase(':memory:', 'retained-patch');
    const workspace = database.saveWorkspace({ path: root, kind: 'DIRECTORY', gitSummary: null });
    const node = new NodeConnector({ database, reconnect: false });
    const { runtime, marAgentRunController, nativeSessionWatchService, runEventService } =
      node as unknown as {
        runtime: NodeRuntimeState;
        marAgentRunController: { project(executionId: string, event: AgentEvent): void };
        nativeSessionWatchService: NativeSessionWatchService;
        runEventService: RunEventService;
      };
    try {
      const session = runtime.createAgentSession({
        workspaceId: workspace.id,
        runner: 'mar-agent',
        cwd: root,
        externalSessionId: 'retained-session',
        nativeControl: 'MAR_MANAGED'
      });
      // Only the SDK stream is scripted. Both Node executions use one warm Session normalizer.
      using warm = vi.spyOn(MarAgentSessionRuntimeRegistry.prototype, 'findRuntime');
      warm.mockReturnValue({
        normalizer: new MarAgentConversationNormalizer()
      } as MarAgentSessionRuntime);
      using live = vi.spyOn(nativeSessionWatchService, 'emitRealtime').mockReturnValue(true);
      const entries: AgentSessionHistoryEntry[] = [];
      const start = (input: string) => {
        const run = runtime.createMessageRun({
          sessionId: session.id,
          clientMessageId: input,
          content: input
        }).run;
        const execution = runtime.createExecution(run.id);
        runEventService.emit(execution.id, 'run.running', {}, 'RUNNING');
        const base = {
          sessionId: session.id,
          executionId: `sdk-${input}`,
          turnId: `native-${input}`,
          timestamp: new Date().toISOString()
        };
        entries.push({
          ...base,
          kind: 'user',
          sequence: entries.length + 1,
          clientMessageId: input,
          text: input
        });
        const emit = (fact: EventPayload) => {
          const sequence = entries.length + 1;
          const event: AgentEvent = { ...base, eventId: `event-${sequence}`, sequence, ...fact };
          entries.push({ kind: 'event', sequence, event });
          marAgentRunController.project(execution.id, event);
        };
        emit({ type: 'execution.started', mode: 'run' });
        return {
          run,
          execution,
          emit,
          finish: () => {
            emit({ type: 'execution.completed' });
            runEventService.emit(execution.id, 'run.completed', {}, 'SUCCEEDED');
          }
        };
      };
      const a = start('patch');
      const patch = { toolName: 'apply_patch', callId: 'patch-call', input: { input: 'patch' } };
      const cell = { toolName: 'code_exec', callId: 'cell-call' };
      // An earlier Segment of this Turn may not have been paged in by the viewer.
      a.emit({
        type: 'message.completed',
        itemId: 'intro',
        phase: 'commentary',
        text: 'Preparing a patch.',
        modelId: 'fixture',
        modelName: 'Fixture'
      });
      a.emit({
        ...cell,
        type: 'tool.started',
        input: { code: 'await tools.apply_patch({input: "patch"});' }
      });
      a.emit({ ...patch, type: 'tool.started', parentCallId: cell.callId });
      a.emit({
        ...cell,
        type: 'tool.completed',
        summary: 'running',
        data: { cellId: 'cell', status: 'running' }
      });
      const original = runtime.conversationTurnForExecution(a.execution.id)!;
      const pending = original.items.find((item) => item.kind === 'file_change')!;
      expect(pending.status).toBe('IN_PROGRESS');
      a.finish();
      expect(runtime.getRun(a.run.id)).toBeUndefined();
      const closed = runtime.conversationTurnForExecution(a.execution.id)!;
      if (evicted) {
        // The Session retains only the ten most recent completed Turns.
        for (let index = 0; index < 10; index++) start(`other-${index}`).finish();
        expect(runtime.conversationTurnForExecution(a.execution.id)).toBeUndefined();
      }
      const b = start('collect');
      expect(b.run.id).not.toBe(a.run.id);
      const call: CodeToolCallRecord =
        status === 'completed'
          ? {
              ...patch,
              status,
              result: {
                content: '',
                data: {
                  files: [
                    { path: 'background.txt', operation: 'added', addedLines: 1, deletedLines: 0 }
                  ],
                  totals: { files: 1, addedLines: 1, deletedLines: 0 }
                }
              }
            }
          : {
              ...patch,
              status,
              error: { code: 'MAR_AGENT_PATCH_PARTIAL', message: 'A later file failed.' },
              resultExtensions: [
                {
                  type: 'file_changes',
                  version: 1,
                  entries: [
                    {
                      changeId: 'c10a59dd-680f-46f6-9b75-31bfbd520506',
                      path: 'background.txt',
                      change: 'added',
                      additions: 1,
                      deletions: 0,
                      diff: { status: 'unavailable', reason: 'limit-exceeded' }
                    }
                  ]
                }
              ]
            };
      live.mockClear();
      for (const cached of [false, true]) {
        const wait = { toolName: 'code_exec_wait', callId: cached ? 'cached' : 'wait' };
        b.emit({ ...wait, type: 'tool.started', input: { cellId: 'cell' } });
        b.emit({
          ...wait,
          ...(status === 'failed'
            ? { type: 'tool.failed' as const, code: 'MAR_AGENT_CODE_EXEC_FAILED' }
            : { type: 'tool.completed' as const, summary: status }),
          data: { cellId: 'cell', status, cached, calls: [call] }
        });
      }
      const current = runtime.conversationTurnForExecution(b.execution.id)!;
      expect(current.items.some((item) => item.kind === 'file_change')).toBe(false);
      expect(current.items.filter((item) => item.kind === 'command_execution')).toMatchObject(
        ['wait', 'cached'].map((callId) => ({
          id: runConversationItemId(b.run.id, `mar-agent-tool:${callId}`),
          payload: { toolPresentation: { execution: { toolName: 'code_exec_wait' } } }
        }))
      );
      const corrections = live.mock.calls
        .flatMap(([, event]) => (event.category === 'conversation' ? [event.payload] : []))
        .filter((payload) =>
          (payload as { segments?: { turnId: string }[] }).segments?.some(
            (segment) => segment.turnId === original.id
          )
        );
      if (evicted) {
        expect(corrections).toEqual([]);
        expect(runtime.conversationTurnForExecution(a.execution.id)).toBeUndefined();
        b.finish();
        return;
      }
      const owner = runtime.conversationTurnForExecution(a.execution.id)!;
      expect(owner.items.map((item) => item.id)).toEqual(original.items.map((item) => item.id));
      expect(owner).toMatchObject({
        id: original.id,
        runId: a.run.id,
        status: 'SUCCEEDED',
        completedAt: closed.completedAt
      });
      const changes = owner.items.filter((item) => item.kind === 'file_change');
      expect(changes).toMatchObject([
        {
          id: pending.id,
          startedAt: pending.startedAt,
          status: status.toUpperCase(),
          payload: { changes: [{ path: 'background.txt', change: 'ADDED' }] }
        }
      ]);
      const segments = conversationSegments(owner);
      expect(segments).toHaveLength(2);
      expect(corrections).toEqual([{ sessionId: session.id, segments: [segments[1]] }]);
      expect(runtime.getRun(a.run.id)).toBeUndefined();
      b.finish();
      const history = projectMarAgentHistory(session, entries).flatMap(conversationSegments);
      const patches = history.flatMap((segment) =>
        segment.items.filter((item) => item.kind === 'file_change')
      );
      expect(patches).toMatchObject([
        {
          turnId: 'native-patch',
          segmentId: segments[1]!.id,
          status: changes[0]!.status
        }
      ]);
      expect(runConversationItemId(a.run.id, patches[0]!.id)).toBe(pending.id);
      expect(patches[0]!.payload).toEqual(changes[0]!.payload);
    } finally {
      await node.stop();
      await rm(root, { recursive: true, force: true });
    }
  }
);
