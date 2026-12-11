import { effectScope, nextTick, ref } from 'vue';
import { expect, it, vi } from 'vitest';
import { createAutomationSessionIndicators } from '../../src/service/automation-session-indicators.js';
import type { AutomationInvalidation } from '../../src/service/automation-client.js';

it('refreshes native Session markers only for the active scope and discards obsolete replies', async () => {
  const scope = effectScope();
  const target = ref({ nodeId: 'node', workspaceId: 'first' });
  const event = ref<AutomationInvalidation>();
  const signals: AbortSignal[] = [];
  type Indicators = { sessionIds: string[]; automationSessionIds?: string[] };
  const responses: Array<(value: Indicators) => void> = [];
  const read = vi.fn((_scope, _ids, signal: AbortSignal) => {
    signals.push(signal);
    return new Promise<Indicators>((resolve) => responses.push(resolve));
  });
  const { hasAutomation, hasUpcomingAutomation } = scope.run(() =>
    createAutomationSessionIndicators({
      scope: () => target.value,
      sessionIds: () => ['native', null, 'native'],
      invalidation: () => event.value,
      read
    })
  )!;
  try {
    expect(read).toHaveBeenCalledWith(target.value, ['native'], expect.any(AbortSignal));
    event.value = { nodeId: 'node', workspaceId: 'other' };
    await nextTick();
    expect(read).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);
    responses[0]!({ sessionIds: ['native'] });
    await vi.waitFor(() => expect(hasAutomation('native')).toBe(true));
    expect(hasUpcomingAutomation('native')).toBe(true);
    event.value = { nodeId: 'node', workspaceId: 'first' };
    await nextTick();
    expect(read).toHaveBeenCalledTimes(2);
    expect(hasAutomation('native')).toBe(true);
    expect(hasUpcomingAutomation('native')).toBe(true);
    target.value = { nodeId: 'node', workspaceId: 'second' };
    await nextTick();
    expect(signals[1]?.aborted).toBe(true);
    expect(hasAutomation('native')).toBe(false);
    expect(hasUpcomingAutomation('native')).toBe(false);
    responses[1]!({ sessionIds: ['native'] });
    responses[2]!({ sessionIds: [], automationSessionIds: ['native'] });
    await vi.waitFor(() => expect(hasAutomation('native')).toBe(true));
    expect(hasUpcomingAutomation('native')).toBe(false);
    event.value = { nodeId: 'node', workspaceId: 'second' };
    await nextTick();
    responses[3]!({ sessionIds: [], automationSessionIds: [] });
    await vi.waitFor(() => expect(hasAutomation('native')).toBe(false));
  } finally {
    scope.stop();
  }
});

it('does not restore a stale marker when returning before another workspace finishes loading', async () => {
  const scope = effectScope();
  const first = { nodeId: 'node', workspaceId: 'first' };
  const second = { nodeId: 'node', workspaceId: 'second' };
  const target = ref(first);
  type Indicators = { sessionIds: string[]; automationSessionIds: string[] };
  const previous = Promise.withResolvers<Indicators>();
  const pending = Promise.withResolvers<Indicators>();
  const reopened = Promise.withResolvers<Indicators>();
  const read = vi
    .fn()
    .mockReturnValueOnce(previous.promise)
    .mockReturnValueOnce(pending.promise)
    .mockReturnValueOnce(reopened.promise);
  const { hasAutomation, hasUpcomingAutomation } = scope.run(() =>
    createAutomationSessionIndicators({
      scope: () => target.value,
      sessionIds: () => ['native'],
      invalidation: () => undefined,
      read
    })
  )!;
  try {
    previous.resolve({ sessionIds: ['native'], automationSessionIds: ['native'] });
    await vi.waitFor(() => expect(hasUpcomingAutomation('native')).toBe(true));
    target.value = second;
    await nextTick();
    target.value = first;
    await nextTick();
    expect(read).toHaveBeenCalledTimes(3);
    expect(hasAutomation('native')).toBe(false);
    expect(hasUpcomingAutomation('native')).toBe(false);
    reopened.resolve({ sessionIds: [], automationSessionIds: ['native'] });
    await vi.waitFor(() => expect(hasAutomation('native')).toBe(true));
    pending.resolve({ sessionIds: ['native'], automationSessionIds: ['native'] });
    await pending.promise;
    await nextTick();
    expect(hasUpcomingAutomation('native')).toBe(false);
  } finally {
    scope.stop();
  }
});
