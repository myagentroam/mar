import { computed, onBeforeUnmount, shallowRef, watch, type Ref } from 'vue';
import { operatorTargetSchema, type OperatorTarget } from '@myagentroam/protocol';
import { MarMessageBox } from '../message-box-service.js';
import { translate as t } from '../locale-preference-service.js';
import { showMessage } from '../message-feedback-service.js';

export interface OperatorChoice {
  target: OperatorTarget;
  title: string;
  workspace?: string;
}
export function context(choice: OperatorChoice) {
  return 'sessionId' in choice.target
    ? t('miniApps.debugWork', { workspace: choice.workspace ?? '' })
    : t('miniApps.debugChat');
}
export function targetName(choice: OperatorChoice) {
  return [context(choice), choice.title].join(' · ');
}
export function targetKey(target: OperatorTarget) {
  return JSON.stringify(
    'sessionId' in target
      ? [target.nodeId, target.workspaceId, target.sessionId]
      : [target.nodeId, target.conversationId]
  );
}
// Each decision has its own key so concurrent tabs cannot overwrite unrelated grants.
export function operatorPermissions(
  account: Ref<string>,
  targets: Ref<OperatorChoice[]>,
  page: Ref<string | undefined>,
  busy: Ref<boolean>
) {
  const prefix = computed(() => 'mar.operator.v1.' + account.value + '.');
  const saved = shallowRef<OperatorChoice[]>([]);
  const preferred = shallowRef<string>();
  // A failed removal must stop local control without hiding the persistent record.
  const failedRemovals = shallowRef(new Set<string>());
  const key = (choice: OperatorChoice) => prefix.value + targetKey(choice.target);
  function reload() {
    const list: OperatorChoice[] = [];
    if (account.value)
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const id = localStorage.key(i);
          if (!id?.startsWith(prefix.value)) continue;
          try {
            const value = JSON.parse(localStorage.getItem(id) ?? 'null');
            const target = operatorTargetSchema.parse(value.target);
            if (
              id !== prefix.value + targetKey(target) ||
              typeof value.title !== 'string' ||
              ('sessionId' in target && typeof value.workspace !== 'string')
            )
              continue;
            list.push({
              target,
              title: value.title,
              ...('sessionId' in target ? { workspace: value.workspace } : {})
            });
          } catch {
            /* Ignore an invalid record, not the other grants. */
          }
        }
      } catch {
        list.length = 0;
      }
    saved.value = list;
    failedRemovals.value = new Set(list.map(key).filter((id) => failedRemovals.value.has(id)));
  }
  function has(choice: OperatorChoice) {
    return saved.value.some((item) => key(item) === key(choice));
  }
  const selected = computed(() => {
    const available = targets.value.filter(
      (item) => has(item) && !failedRemovals.value.has(key(item))
    );
    return available.find((item) => key(item) === preferred.value) ?? available[0];
  });
  function forget(choice: OperatorChoice) {
    try {
      localStorage.removeItem(key(choice));
      reload();
    } catch (e) {
      failedRemovals.value = new Set(failedRemovals.value).add(key(choice));
      showMessage(t('miniApps.debugStorage'), 'error', e);
    }
  }
  let invalidatePrompt: (() => void) | undefined;
  async function enable(choice: OperatorChoice) {
    if (!page.value || busy.value || has(choice)) return;
    const id = key(choice);
    const present = () => targets.value.some((item) => key(item) === id);
    if (!present()) return;
    // A round trip to the same target must not revive an earlier confirmation.
    let valid = true;
    invalidatePrompt = () => {
      valid = false;
    };
    const unwatch = watch([page, account, present], invalidatePrompt, { flush: 'sync' });
    busy.value = true;
    try {
      await MarMessageBox.confirm(
        [targetName(choice), t('miniApps.operatorRisk'), t('miniApps.nextRun')].join('\n\n'),
        t('miniApps.allowDebug'),
        { confirmButtonText: t('miniApps.allowDebug'), type: 'danger' }
      );
    } catch {
      return;
    } finally {
      unwatch();
      invalidatePrompt = undefined;
      busy.value = false;
    }
    if (!valid) {
      showMessage(t('miniApps.debugChanged'), 'warning');
      return;
    }
    try {
      localStorage.setItem(id, JSON.stringify(choice));
      preferred.value = id;
      reload();
    } catch (e) {
      showMessage(t('miniApps.debugStorage'), 'error', e);
    }
  }
  function sync(event: StorageEvent) {
    if (event.key === null || event.key.startsWith(prefix.value)) reload();
  }
  watch(
    account,
    () => {
      preferred.value = undefined;
      reload();
    },
    { immediate: true, flush: 'sync' }
  );
  window.addEventListener('storage', sync);
  onBeforeUnmount(() => {
    invalidatePrompt?.();
    window.removeEventListener('storage', sync);
  });
  return { saved, selected, has, forget, enable };
}
