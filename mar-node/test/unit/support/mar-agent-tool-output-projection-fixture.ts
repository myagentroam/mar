import { expect } from 'vitest';
import { conversationItemSchema } from '@myagentroam/protocol';
import type { AgentEvent } from '@myagentroam/agent';
import { MarAgentConversationNormalizer } from '../../../src/runner/mar-agent/conversation-normalizer.js';

let sequence = 0;

export function toolEvent(fields: Record<string, unknown>): AgentEvent {
  sequence += 1;
  return {
    eventId: `output-event-${sequence}`,
    sequence,
    timestamp: '2026-10-26T00:00:00.000Z',
    sessionId: 'session-1',
    executionId: 'execution-1',
    turnId: 'turn-1',
    ...fields
  } as unknown as AgentEvent;
}

export function toolOutput(
  callId: string,
  stdout: string,
  processId = 'process-1',
  parentCallId?: string,
  toolName: 'run_command' | 'run_command_wait' = 'run_command'
): AgentEvent {
  return toolEvent({
    type: 'tool.output',
    toolName,
    callId,
    ...(parentCallId === undefined ? {} : { parentCallId }),
    output: { processId, stdout, stderr: '', truncated: false }
  });
}

export function expectValidConversationItems(
  items: readonly ReturnType<MarAgentConversationNormalizer['normalize']>[number][]
): void {
  for (const [index, item] of items.entries())
    expect(
      conversationItemSchema.parse({
        id: item.itemId,
        sessionId: 'session-1',
        turnId: 'turn-1',
        runId: 'run-1',
        parentItemId: null,
        sourceSequence: index + 1,
        revision: 0,
        status: item.status,
        startedAt: 0,
        completedAt: item.status === 'IN_PROGRESS' ? null : 1,
        kind: item.kind,
        payload: item.payload,
        ...(item.permissionStop === undefined ? {} : { permissionStop: item.permissionStop })
      })
    ).toBeDefined();
}
