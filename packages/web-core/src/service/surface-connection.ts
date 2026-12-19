import { computed, shallowRef, watch } from 'vue';

/** Project the same interruption policy for Work and Chat. A routine cached open
 * is not a reconnect. Only the interrupted target waits for its replacement data. */
export function useSurfaceConnection(input: {
  target: () => string | undefined;
  disconnected: () => boolean;
  nodeOffline: () => boolean;
  synchronized: () => boolean;
}) {
  const interrupted = shallowRef<string>();
  const reason = computed(() =>
    input.disconnected() ? 'reconnecting' : input.nodeOffline() ? 'offline' : undefined
  );
  watch(
    [input.target, reason, input.synchronized],
    ([target, outage, synchronized]) => {
      if (outage) interrupted.value = target;
      else if (target !== interrupted.value || synchronized) interrupted.value = undefined;
    },
    { immediate: true }
  );
  return computed(
    () =>
      reason.value ??
      (interrupted.value !== undefined && interrupted.value === input.target()
        ? 'reconnecting'
        : 'ready')
  );
}
