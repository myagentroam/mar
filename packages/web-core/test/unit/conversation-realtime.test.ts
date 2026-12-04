import { workspaceTargetRef } from './support/workspace-fixture.js';
import { describe, expect, it } from 'vitest';
import { ref } from 'vue';
import type { CachedSessionDetail, ConversationTurn } from '../../src/model/workbench.js';
import { createWorkbenchConversationRealtimeService } from '../../src/service/workbench-conversation-realtime-service.js';
import { createWorkspaceViewCacheService } from '../../src/service/workspace-view-cache-service.js';
import { conversationProjectionFixture } from './support/conversation-paging-fixture.js';

function fixture() {
  const segment = (id: string, segmentIndex: number): ConversationTurn => ({
    id,
    turnId: 'turn-1',
    segmentIndex,
    sessionId: 'session-1',
    runId: 'run-1',
    status: segmentIndex === 0 ? 'SUCCEEDED' : 'RUNNING',
    items: []
  });
  const turns = ref([segment('segment-0', 0), segment('segment-1', 1)]);
  const cached: CachedSessionDetail = {
    sessionId: 'session-1',
    runs: [],
    turns: [segment('segment-0', 0), segment('segment-1', 1)],
    nextCursor: null,
    contextUsage: undefined,
    lastAccessedAt: 0
  };
  const selectedNodeId = ref<string>();
  const cache = createWorkspaceViewCacheService(
    (nodeId, workspaceId) => `${nodeId}:${workspaceId}`
  );
  cache.activate('node-1', 'workspace-1');
  cache.captureActive(
    {
      sessions: [
        {
          id: 'session-1',
          workspaceId: 'workspace-1',
          runner: 'codex',
          externalSessionId: 'native'
        }
      ],
      selectedSessionId: 'session-1',
      detail: cached
    },
    2
  );
  const selectedRunId = ref<string>();
  const service = createWorkbenchConversationRealtimeService({
    workspaceTarget: workspaceTargetRef(selectedNodeId),
    selectedRunId,
    syncTurnStatus: conversationProjectionFixture(turns, ref<string | null>(null)).syncRunStatus,
    syncCachedRunStatus: (sessionId, runId, status) =>
      cache.syncRunStatus('node-1', 'workspace-1', sessionId, runId, status)
  });
  return {
    service,
    selectedNodeId,
    selectedRunId,
    turns,
    cached: () => cache.detail('node-1', 'workspace-1', 'session-1')!
  };
}

describe('Public Conversation Real-Time Coordination', () => {
  it('does not open a run without a selected Node', () => {
    const state = fixture();
    state.service.openRun('run-1');
    expect(state.selectedRunId.value).toBeUndefined();
    state.selectedNodeId.value = 'node-1';
    state.service.openRun('run-1');
    expect(state.selectedRunId.value).toBe('run-1');
  });

  it.each([
    ['CANCELLING', 'RUNNING'],
    ['SUCCEEDED', 'SUCCEEDED'],
    ['FAILED', 'FAILED']
  ])(
    'Synchronize %s to the current and cached latest segments without rewriting completed older segments',
    (status, expected) => {
      const state = fixture();
      state.service.syncConversationTurnStatus('run-1', status, 'session-1');
      expect(state.turns.value.map((turn) => turn.status)).toEqual(['SUCCEEDED', expected]);
      expect(state.cached().turns.map((turn) => turn.status)).toEqual(['SUCCEEDED', expected]);
    }
  );

  it('does not project onto unrelated records when no run or cache entry matches', () => {
    const state = fixture();
    const previous = [...state.turns.value];
    state.service.syncConversationTurnStatus('other-run', 'FAILED', 'missing-session');
    expect(state.turns.value).toEqual(previous);
    expect(state.cached().turns.map((turn) => turn.status)).toEqual(['SUCCEEDED', 'RUNNING']);
  });
});
