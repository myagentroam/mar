import { nextTick, reactive } from 'vue';
import { describe, expect, it } from 'vitest';
import { useSurfaceConnection } from '../../src/service/surface-connection.js';

function fixture() {
  const facts = reactive({
    target: 'a',
    disconnected: false,
    nodeOffline: false,
    synchronized: false
  });
  const state = useSurfaceConnection({
    target: () => facts.target,
    disconnected: () => facts.disconnected,
    nodeOffline: () => facts.nodeOffline,
    synchronized: () => facts.synchronized
  });
  return { facts, state };
}

describe('Work and Chat connection presentation', () => {
  it.each(['disconnected', 'nodeOffline'] as const)(
    'retains the interruption after %s until confirmation',
    async (source) => {
      const { facts, state } = fixture();
      expect(state.value).toBe('ready');
      facts[source] = true;
      await nextTick();
      expect(state.value).toBe(source === 'nodeOffline' ? 'offline' : 'reconnecting');
      facts[source] = false;
      await nextTick();
      expect(state.value).toBe('reconnecting');
      facts.synchronized = true;
      await nextTick();
      expect(state.value).toBe('ready');
      facts.synchronized = false;
      await nextTick();
      expect(state.value).toBe('ready');
    }
  );

  it('does not apply the previous target’s recovery to a different cached conversation', async () => {
    const { facts, state } = fixture();
    facts.nodeOffline = true;
    await nextTick();
    facts.nodeOffline = false;
    facts.target = 'b';
    await nextTick();
    expect(state.value).toBe('ready');
  });
});
