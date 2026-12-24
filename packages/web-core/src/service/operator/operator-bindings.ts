import { createUuid } from '../../util/uuid.js';
import { shallowReactive, watch, onBeforeUnmount, type Ref } from 'vue';
import { ApiError } from '../../util/api-error.js';
import type { WorkbenchHttpService } from '../workbench-http-service.js';
import { targetKey, type OperatorChoice } from './operator-permissions.js';

export const root = '/api/workbench/operator';
type Entry = {
  choice: OperatorChoice;
  bindingId?: string;
  issue?: string;
};
// A new tab can inherit sessionStorage from its opener. Only a reload keeps the terminal.
function workbenchTerminal() {
  const key = 'mar.operator.terminal';
  const fresh = createUuid();
  try {
    const navigation = performance.getEntriesByType('navigation')[0] as
      PerformanceNavigationTiming | undefined;
    const previous = navigation?.type === 'reload' && sessionStorage.getItem(key);
    if (previous) return previous;
    sessionStorage.setItem(key, fresh);
  } catch {
    /* Without tab storage the terminal lasts until reload. */
  }
  return fresh;
}
/** One ephemeral registration per allowed session. Entry identity fences late POSTs. */
export function operatorBindings(
  http: WorkbenchHttpService,
  page: Ref<string | undefined>,
  account: Ref<string>,
  allowed: Ref<OperatorChoice[]>,
  retire: (id: string) => void
) {
  const terminalId = workbenchTerminal();
  const entries = shallowReactive(new Map<string, Entry>());
  const release = (id: string) =>
    http.request(root + '/' + id, { method: 'DELETE' }).catch(() => {});
  function remove(key: string, notify = true) {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    if (entry.bindingId) {
      retire(entry.bindingId);
      if (notify) void release(entry.bindingId);
    }
  }
  function reset(notify = true) {
    for (const key of entries.keys()) remove(key, notify);
  }
  function status(choice: OperatorChoice) {
    const entry = entries.get(targetKey(choice.target));
    return !entry
      ? page.value
        ? 'miniApps.debugUnbound'
        : 'miniApps.debugOffline'
      : (entry.issue ?? (entry.bindingId ? 'miniApps.debugBound' : 'miniApps.debugConnecting'));
  }
  function canRetry(choice: OperatorChoice) {
    const entry = entries.get(targetKey(choice.target));
    return (
      !!page.value &&
      (!entry || !!entry.issue) &&
      allowed.value.some((item) => targetKey(item.target) === targetKey(choice.target))
    );
  }
  async function bind(choice: OperatorChoice) {
    const connectionId = page.value,
      key = targetKey(choice.target);
    if (!connectionId || !canRetry(choice)) return;
    const entry: Entry = { choice };
    entries.set(key, entry);
    try {
      const { bindingId } = await http.request<{ bindingId: string }>(root, {
        method: 'POST',
        body: JSON.stringify({
          target: choice.target,
          connectionId,
          terminalId,
          decisionId: choice.decisionId
        })
      });
      if (entries.get(key) !== entry) {
        await release(bindingId);
        return;
      }
      entries.set(key, { ...entry, bindingId });
    } catch (e) {
      if (entries.get(key) !== entry) return;
      const code = e instanceof ApiError ? e.code : '';
      entries.set(key, {
        ...entry,
        issue:
          code === 'CONFLICT'
            ? 'miniApps.debugConflict'
            : code === 'NODE_OFFLINE' || code === 'NETWORK_UNAVAILABLE'
              ? 'miniApps.debugOffline'
              : 'miniApps.debugFailed'
      });
    }
  }
  function resume(nodeId?: string) {
    for (const { choice, issue } of entries.values())
      if (
        issue &&
        issue !== 'miniApps.debugConflict' &&
        (!nodeId || choice.target.nodeId === nodeId)
      )
        void bind(choice);
  }
  // A grant made in another tab is listed here but must not race its author.
  watch(
    allowed,
    (list) => {
      const saved = new Map(list.map((item) => [targetKey(item.target), item]));
      for (const [key, { choice }] of entries)
        if (!saved.has(key) || saved.get(key)?.decisionId !== choice.decisionId) remove(key);
    },
    { flush: 'sync' }
  );
  // Remember only this tab's targets across transport changes, never its credentials.
  watch(
    [account, page],
    ([user, connection], [previousUser]) => {
      // Transport loss already retires the binding on Server. DELETE means explicit revocation.
      const restore =
        user !== previousUser
          ? allowed.value.map((choice) => ({ choice }))
          : [...entries.values()].filter((entry) => entry.issue !== 'miniApps.debugConflict');
      reset(user !== previousUser);
      for (const { choice } of restore) {
        entries.set(targetKey(choice.target), {
          choice,
          issue: 'miniApps.debugOffline'
        });
        if (connection) void bind(choice);
      }
    },
    { immediate: true, flush: 'sync' }
  );
  watch(http.networkUnavailable, (offline) => {
    if (!offline) resume();
  });
  onBeforeUnmount(reset);
  function stopped(choice: OperatorChoice, reason: unknown) {
    const key = targetKey(choice.target);
    const previous = entries.get(key);
    remove(key, false);
    if (previous && reason === 'disconnected') {
      entries.set(key, {
        choice,
        issue: 'miniApps.debugOffline'
      });
      void bind(choice);
    }
  }
  return { entries, bind, status, canRetry, stopped, nodeReady: resume };
}
