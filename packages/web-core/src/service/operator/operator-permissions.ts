import { createUuid } from '../../util/uuid.js';
import { computed, onBeforeUnmount, shallowRef, watch, type Ref } from 'vue';
import { operatorTargetSchema, type OperatorTarget } from '@myagentroam/protocol';
import { MarMessageBox } from '../message-box-service.js';
import { translate as t } from '../locale-preference-service.js';
import { showMessage } from '../message-feedback-service.js';

export interface OperatorChoice {
  target: OperatorTarget;
  title: string;
  workspace?: string;
  decisionId?: string;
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
  busy: Ref<boolean>,
  onEnable: (choice: OperatorChoice) => void
) {
  const prefix = computed(() => 'mar.operator.v1.' + account.value + '.');
  const saved = shallowRef<OperatorChoice[]>([]);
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
              ...(typeof value.decisionId === 'string' ? { decisionId: value.decisionId } : {}),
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
  const allowed = computed(() =>
    saved.value.filter((item) => !failedRemovals.value.has(key(item)))
  );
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
  async function enable(choice: OperatorChoice, row?: () => OperatorChoice | undefined) {
    if (!page.value || busy.value || has(choice)) return;
    const id = key(choice);
    // A decision in another tab invalidates this prompt, even if revoked again before confirmation.
    const present = () => {
      if (has(choice) || key(choice) !== id) return false;
      if (!row) return targets.value.some((item) => key(item) === id);
      const current = row();
      return !!current && key(current) === id;
    };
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
      // The storage event can still be queued when the user confirms.
      if (localStorage.getItem(id) !== null) {
        reload();
        if (has(choice)) return;
      }
      const decision = { ...choice, decisionId: createUuid() };
      localStorage.setItem(id, JSON.stringify(decision));
      reload();
      onEnable(decision);
    } catch (e) {
      showMessage(t('miniApps.debugStorage'), 'error', e);
    }
  }
  function sync(event: StorageEvent) {
    if (event.key !== null && !event.key.startsWith(prefix.value)) return;
    // A later regrant may already be in storage. Retire the previous binding first.
    if (event.newValue === null)
      saved.value = event.key === null ? [] : saved.value.filter((item) => key(item) !== event.key);
    reload();
  }
  watch(account, reload, { immediate: true, flush: 'sync' });
  window.addEventListener('storage', sync);
  onBeforeUnmount(() => {
    invalidatePrompt?.();
    window.removeEventListener('storage', sync);
  });
  return { saved, allowed, has, forget, enable };
}
