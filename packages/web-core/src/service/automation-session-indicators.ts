import { computed, shallowRef, watch } from 'vue';
import type { AutomationInvalidation, AutomationScope } from './automation-client.js';

/** Projects only visible native Session IDs; the existing Workbench stream invalidates it. */
export function createAutomationSessionIndicators(options: {
  scope: () => AutomationScope | undefined;
  sessionIds: () => readonly (string | null | undefined)[];
  invalidation: () => AutomationInvalidation | undefined;
  read: (
    scope: AutomationScope,
    ids: readonly string[],
    signal: AbortSignal
  ) => Promise<{ sessionIds: string[] }>;
}) {
  const scopeKey = computed(() => {
    const scope = options.scope();
    return scope === undefined ? '' : JSON.stringify([scope.nodeId, scope.workspaceId]);
  });
  const idsKey = computed(() =>
    JSON.stringify(
      [
        ...new Set(
          options.sessionIds().filter((id): id is string => typeof id === 'string' && id.length > 0)
        )
      ].sort()
    )
  );
  const snapshot = shallowRef<{ scope: string; ids: ReadonlySet<string> }>();
  const refresh = shallowRef<AutomationInvalidation>();
  watch(options.invalidation, (event) => {
    const scope = options.scope();
    if (
      event !== undefined &&
      scope !== undefined &&
      (event.nodeId === undefined || event.nodeId === scope.nodeId) &&
      (event.workspaceId === undefined || event.workspaceId === scope.workspaceId)
    )
      refresh.value = event;
  });
  watch(
    [scopeKey, idsKey, refresh],
    ([key, ids], _, cleanup) => {
      const scope = options.scope();
      if (scope === undefined) {
        snapshot.value = undefined;
        return;
      }
      const controller = new AbortController();
      cleanup(() => controller.abort());
      const requested = JSON.parse(ids) as string[];
      const batches: string[][] = [];
      for (let offset = 0; offset < requested.length; offset += 100)
        batches.push(requested.slice(offset, offset + 100));
      void Promise.all(batches.map((batch) => options.read(scope, batch, controller.signal))).then(
        (pages) => {
          if (!controller.signal.aborted)
            snapshot.value = { scope: key, ids: new Set(pages.flatMap((page) => page.sessionIds)) };
        },
        () => {
          if (!controller.signal.aborted) snapshot.value = undefined;
        }
      );
    },
    { immediate: true }
  );
  return (id: string | null | undefined) =>
    typeof id === 'string' &&
    snapshot.value?.scope === scopeKey.value &&
    snapshot.value.ids.has(id);
}
