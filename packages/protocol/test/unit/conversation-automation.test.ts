import { expect, test } from 'vitest';
import {
  automationExecutionCapabilitySchema,
  conversationAutomationScope,
  isConversationAutomationScope,
  conversationAutomationSchema
} from '../../src/index.js';

test('hosted scheduling is opt-in, scoped and ignores unrelated capability extensions', () => {
  const scope = conversationAutomationScope(17);
  expect(isConversationAutomationScope(scope)).toBe(true);
  expect(scope).not.toBe(conversationAutomationScope(18));
  expect(isConversationAutomationScope('workspace')).toBe(false);
  expect(
    automationExecutionCapabilitySchema.parse({ apiVersion: 1, conversation: true, future: true })
  ).toEqual({ apiVersion: 1, conversation: true });
  expect(
    automationExecutionCapabilitySchema.safeParse({ apiVersion: 1, conversation: 'yes' }).success
  ).toBe(false);
  expect(
    conversationAutomationSchema.safeParse({ executionId: 'bad', notifyOnTerminal: true }).success
  ).toBe(false);
});
