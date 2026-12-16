import { describe, it, vi, expect } from 'vitest';
import { ConversationApprovals } from '../../src/runner/mar-agent/conversation-approvals.js';
const request = {
  approvalId: 'id',
  expiresAt: 100,
  reason: 'Confirm export.',
  input: { target: 'report' },
  source: { toolName: 'export', executionId: 'run', sessionId: 'session', callId: 'call' }
};

describe('Execution-local conversation approvals', () => {
  it.each(['APPROVED', 'REJECTED'] as const)(
    'settles %s once, without replaying a tool',
    async (decision) => {
      const emit = vi.fn();
      const approvals = new ConversationApprovals(emit, () => 1);
      const signal = new AbortController();
      const response = approvals.request(request, signal.signal);
      expect(approvals.pending('id')).toBe(true);
      expect(approvals.decide('other', decision)).toBe(false);
      expect(approvals.decide('id', decision)).toBe(true);
      expect(approvals.decide('id', decision)).toBe(false);
      signal.abort();
      await expect(response).resolves.toBe(decision);
      expect(emit.mock.calls.map(([, item]) => item.payload.approvalStatus)).toEqual([
        'PENDING',
        decision
      ]);
    }
  );
  it.each([
    ['MAR_AGENT_APPROVAL_EXPIRED', 'EXPIRED'],
    ['MAR_AGENT_APPROVAL_INTERRUPTED', 'WITHDRAWN'],
    ['CANCELLED', 'WITHDRAWN']
  ])('honors SDK %s', async (code, status) => {
    let now = 1;
    const emit = vi.fn();
    const approvals = new ConversationApprovals(emit, () => now);
    const signal = new AbortController();
    const response = approvals.request(request, signal.signal);
    if (status === 'EXPIRED') {
      now = 101;
      expect(approvals.decide('id', 'APPROVED')).toBe(false);
    }
    signal.abort({ code });
    await expect(response).rejects.toEqual({ code });
    expect(approvals.pending('id')).toBe(false);
    expect(approvals.decide('id', 'APPROVED')).toBe(false);
    expect(emit.mock.calls[1]?.[1].payload.approvalStatus).toBe(status);
  });
});
