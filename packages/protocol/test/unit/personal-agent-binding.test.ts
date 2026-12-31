import { describe, expect, it } from 'vitest';
import {
  personalAgentCommandSchema,
  personalAgentBindingSchema,
  personalAgentChangeSchema
} from '../../src/index.js';

it('accepts only a subscription identifier for internal queued receipt checks', () => {
  const command = {
    action: 'receipt.check',
    subscriptionId: 'c9cc542b-e967-4229-8cf6-49355753ab18'
  };
  expect(personalAgentCommandSchema.parse(command)).toEqual(command);
  expect(personalAgentCommandSchema.safeParse({ ...command, userId: 7 }).success).toBe(false);
  expect(
    personalAgentCommandSchema.safeParse({ ...command, subscriptionId: 'invalid' }).success
  ).toBe(false);
});

it('admits Composer steering without promising a separate result for a joined turn', () => {
  const command = {
    action: 'send',
    nodeId: 'n',
    workspaceId: 'w',
    sessionId: 's',
    clientMessageId: 'i',
    content: 'follow up',
    deliveryIntent: 'REPLACE_CURRENT'
  };
  expect(personalAgentCommandSchema.parse(command)).toEqual(command);
  expect(personalAgentCommandSchema.safeParse({ ...command, wake: true }).success).toBe(false);
  for (const deliveryIntent of ['QUEUE', 'SEND'])
    expect(
      personalAgentCommandSchema.safeParse({ ...command, deliveryIntent, wake: true }).success
    ).toBe(true);
});

describe('Personal Agent binding preference protocol', () => {
  it('keeps legacy binding writes valid and defaults older responses to off', () => {
    const change = { revision: 4, target: null };
    expect(personalAgentChangeSchema.parse(change)).toEqual(change);
    const binding = personalAgentBindingSchema.parse({ revision: 4, bound: false, item: null });
    expect(binding).toEqual({
      revision: 4,
      autoHandle: false,
      autoRevision: 0,
      bound: false,
      item: null
    });
    const partialLegacyBinding = personalAgentBindingSchema.parse({
      revision: 4,
      autoHandle: true,
      bound: false,
      item: null
    });
    expect(partialLegacyBinding).toMatchObject({ autoHandle: true, autoRevision: 0 });
  });

  it('requires the preference value and its independent revision together', () => {
    const target = { revision: 4, target: null };
    expect(personalAgentChangeSchema.safeParse({ ...target, autoHandle: true }).success).toBe(
      false
    );
    expect(
      personalAgentChangeSchema.parse({ ...target, autoHandle: true, autoRevision: 2 })
    ).toEqual({ ...target, autoHandle: true, autoRevision: 2 });
  });
});

it('keeps dispatch and exact lookup identifiers intact through a workspace receipt', async () => {
  const { personalAgentTurnSchema, workOriginSchema, workspaceQueueItemSchema } =
    await import('../../src/index.js');
  for (const size of [128, 160, 161, 512, 513]) {
    const clientMessageId = 'a'.repeat(size);
    const ref = { workspaceId: 'w', sessionId: 's', clientMessageId };
    for (const parsed of [
      personalAgentCommandSchema.safeParse({
        ...ref,
        nodeId: 'n',
        action: 'send',
        deliveryIntent: 'QUEUE',
        content: 'x',
        wake: true
      }),
      personalAgentCommandSchema.safeParse({ ...ref, nodeId: 'n', action: 'history' }),
      personalAgentTurnSchema.safeParse({ ...ref, view: 'turn', status: 'QUEUED', extra: true }),
      workspaceQueueItemSchema.safeParse({
        ...ref,
        queueItemId: 'q',
        runner: 'codex',
        sessionTitle: 't',
        content: 'x',
        createdAt: 1,
        extra: true
      }),
      workOriginSchema.safeParse({
        sourceNode: 'n',
        sourceWorkspace: 'w',
        userId: 1,
        revision: 1,
        conversationId: 's',
        messageId: clientMessageId,
        extra: true
      })
    ]) {
      expect(parsed.success).toBe(size <= 512);
      if (parsed.success) expect(parsed.data).not.toHaveProperty('extra');
    }
  }
});

it('validates nested Network inputs at the host boundary before any relay', () => {
  const host = (input: Record<string, unknown>) =>
    personalAgentCommandSchema.safeParse({
      action: 'session',
      nodeId: 'n',
      workspaceId: 'w',
      command: { action: 'network', command: { operation: 'send', input } }
    });
  const valid = { agentId: 's', content: 'task', clientMessageId: 'x'.repeat(512) };
  expect(host(valid).success).toBe(true);
  expect(host({ ...valid, clientMessageId: 'x'.repeat(513) }).success).toBe(false);
  expect(host({ ...valid, origin: { sourceWorkspace: 'w' } }).success).toBe(false);
});
