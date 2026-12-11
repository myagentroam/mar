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
  ) => Promise<{ sessionIds: string[]; automationSessionIds?: string[] }>;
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
  const snapshot = shallowRef<{
    scope: string;
    upcoming: ReadonlySet<string>;
    bound: ReadonlySet<string>;
  }>();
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
      // Keep same-scope refreshes stable, but never resurrect a snapshot on re-entry.
      if (snapshot.value?.scope !== key) snapshot.value = undefined;
      const scope = options.scope();
      if (scope === undefined) return;
      const controller = new AbortController();
      cleanup(() => controller.abort());
      const requested = JSON.parse(ids) as string[];
      const batches: string[][] = [];
      for (let offset = 0; offset < requested.length; offset += 100)
        batches.push(requested.slice(offset, offset + 100));
      void Promise.all(batches.map((batch) => options.read(scope, batch, controller.signal))).then(
        (pages) => {
          if (!controller.signal.aborted)
            snapshot.value = {
              scope: key,
              upcoming: new Set(pages.flatMap((page) => page.sessionIds)),
              bound: new Set(pages.flatMap((page) => page.automationSessionIds ?? page.sessionIds))
            };
        },
        () => {
          if (!controller.signal.aborted) snapshot.value = undefined;
        }
      );
    },
    { immediate: true }
  );
  const has = (kind: 'bound' | 'upcoming', id: string | null | undefined) =>
    typeof id === 'string' &&
    snapshot.value?.scope === scopeKey.value &&
    snapshot.value[kind].has(id);
  return {
    hasAutomation: (id: string | null | undefined) => has('bound', id),
    hasUpcomingAutomation: (id: string | null | undefined) => has('upcoming', id)
  };
}
