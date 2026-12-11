import { effectScope, nextTick, ref } from 'vue';
import { expect, it, vi } from 'vitest';
import { createAutomationSessionIndicators } from '../../src/service/automation-session-indicators.js';
import type { AutomationInvalidation } from '../../src/service/automation-client.js';

it('refreshes native Session markers only for the active scope and discards obsolete replies', async () => {
  const scope = effectScope();
  const target = ref({ nodeId: 'node', workspaceId: 'first' });
  const event = ref<AutomationInvalidation>();
  const signals: AbortSignal[] = [];
  const responses: Array<(value: { sessionIds: string[] }) => void> = [];
  const read = vi.fn((_scope, _ids, signal: AbortSignal) => {
    signals.push(signal);
    return new Promise<{ sessionIds: string[] }>((resolve) => responses.push(resolve));
  });
  const hasUpcoming = scope.run(() =>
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
    await vi.waitFor(() => expect(hasUpcoming('native')).toBe(true));
    event.value = { nodeId: 'node', workspaceId: 'first' };
    await nextTick();
    expect(read).toHaveBeenCalledTimes(2);
    target.value = { nodeId: 'node', workspaceId: 'second' };
    await nextTick();
    expect(signals[1]?.aborted).toBe(true);
    expect(hasUpcoming('native')).toBe(false);
    responses[1]!({ sessionIds: ['native'] });
    responses[2]!({ sessionIds: [] });
    await nextTick();
    expect(hasUpcoming('native')).toBe(false);
  } finally {
    scope.stop();
  }
});
