import { describe, expect, it } from 'vitest';
import * as protocol from '../../src/index.js';

describe('Scheduled run authorization protocol', () => {
  it('accepts generic execution preparation without accepting persisted capabilities', () => {
    const request = {
      userId: 7,
      workspaceId: 'workspace',
      sessionId: 'session',
      runner: 'mar-agent',
      modelId: 'selected'
    };
    expect(protocol.executionPrepareRequestSchema.parse(request)).toEqual(request);
    for (const extra of [
      { userId: 0 },
      { secretEnvironment: {} },
      { gitConfiguration: {} },
      { ticket: {} },
      { handoffId: 'restart-only' }
    ])
      expect(
        protocol.executionPrepareRequestSchema.safeParse({ ...request, ...extra }).success
      ).toBe(false);
    expect(
      protocol.executionPrepareResponseSchema.safeParse({
        context: { secretEnvironment: {}, gitConfiguration: { credentials: [] } }
      }).success
    ).toBe(true);
  });
  it('does not expose retired Node scheduling or restart authorization messages', () => {
    expect(protocol).not.toHaveProperty('restartRunAuthorizeRequestSchema');
    expect(protocol).not.toHaveProperty('restartRunAuthorizeResponseSchema');
    expect(protocol).not.toHaveProperty('scheduledRunAuthorizeRequestSchema');
    expect(protocol).not.toHaveProperty('scheduledRunAuthorizeResponseSchema');
  });

  it('preserves explicit authorization failures instead of accepting partial credentials', () => {
    const error = { code: 'WORKSPACE_ACCESS_DENIED', message: 'Workspace access is denied.' };
    expect(protocol.executionPrepareResponseSchema.parse({ error })).toEqual({ error });
    expect(protocol.executionPrepareResponseSchema.safeParse({}).success).toBe(false);
  });

  it('keeps Server invalidations scoped and outside the Node event sequence', () => {
    const message = { type: 'automation.changed', nodeId: 'node', workspaceId: 'workspace' };
    expect(protocol.automationChangedMessageSchema.parse(message)).toEqual(message);
    for (const extra of [{ sequence: 1 }, { task: {} }])
      expect(
        protocol.automationChangedMessageSchema.safeParse({ ...message, ...extra }).success
      ).toBe(false);
  });
});
