import { conversationAutomationScope } from '@myagentroam/protocol';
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
      void readBatches(options.read, scope, requested, controller.signal).then(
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

/** Unlike Workspace lists, one visible conversation page may span several Nodes. */
export function conversationAutomationIndicators(options: {
  owner: () => number | undefined;
  visible: () => readonly { nodeId: string; id: string }[];
  invalidation: () => AutomationInvalidation | undefined;
  read: Parameters<typeof createAutomationSessionIndicators>[0]['read'];
}) {
  const workspace = computed(() => {
    const userId = options.owner();
    return userId === undefined ? undefined : conversationAutomationScope(userId);
  });
  const rows = computed(() =>
    JSON.stringify(options.visible().map(({ nodeId, id }) => [nodeId, id]))
  );
  const bound = shallowRef(new Map<string, Set<string>>());
  const refresh = shallowRef<AutomationInvalidation>();
  watch(options.invalidation, (event) => {
    if (!event?.workspaceId || event.workspaceId === workspace.value) refresh.value = event;
  });
  watch(
    [workspace, rows, refresh],
    async ([workspaceId, keys], _, cleanup) => {
      if (!workspaceId) return;
      const controller = new AbortController();
      cleanup(() => controller.abort());
      const groups = new Map<string, string[]>();
      for (const [node, id] of JSON.parse(keys) as [string, string][]) {
        if (!groups.has(node)) groups.set(node, []);
        groups.get(node)!.push(id);
      }
      const result = new Map<string, Set<string>>();
      await Promise.all(
        [...groups].map(async ([nodeId, ids]) => {
          const pages = await readBatches(
            options.read,
            { workspaceId, nodeId },
            ids,
            controller.signal
          ).catch(() => []);
          result.set(
            nodeId,
            new Set(pages.flatMap((page) => page.automationSessionIds ?? page.sessionIds))
          );
        })
      );
      if (!controller.signal.aborted) bound.value = result;
    },
    { immediate: true }
  );
  return (nodeId: string, id: string) => bound.value.get(nodeId)?.has(id);
}

function readBatches(
  read: Parameters<typeof createAutomationSessionIndicators>[0]['read'],
  scope: AutomationScope,
  ids: readonly string[],
  signal: AbortSignal
) {
  const pages = [];
  for (let i = 0; i < ids.length; i += 100) pages.push(read(scope, ids.slice(i, i + 100), signal));
  return Promise.all(pages);
}
