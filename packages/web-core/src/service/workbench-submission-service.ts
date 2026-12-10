import { computed, ref, shallowRef, type Ref } from 'vue';
import type { DraftTarget } from './session-draft-service.js';

// Timed Workbench submissions expire locally without cancelling the in-flight request.
const SUBMISSION_TIMEOUT_MS = 8_000;

export function sessionSubmissionContext(sessionId: string | undefined): string {
  return `session:${sessionId === undefined || sessionId.startsWith('draft:') ? 'draft' : sessionId}`;
}

export function createWorkbenchSubmissionService() {
  const owner = createWorkbenchSubmissionOwner();
  const slot = {};
  return {
    ...owner.bind(() => slot),
    clear: owner.clear,
    transferSession: (previousId: string, nextId: string) =>
      owner.transfer(slot, slot, previousId, nextId)
  };
}

/** Owns admission tokens and timeouts across target handoffs; clear retires the current lifecycle. */
export function createWorkbenchSubmissionOwner() {
  interface Group {
    readonly slots: Set<object>;
    readonly tokens: Ref<Token[]>;
  }
  interface Token {
    group: Group;
    context: string | undefined;
    active: boolean;
    timeout?: ReturnType<typeof setTimeout> | undefined;
  }
  let groups = new WeakMap<object, Group>();
  const targets = new Map<string, object>();
  const finishes = new Set<() => boolean>();
  const targetKeys = new WeakMap<object, string>();
  function forTarget(target: DraftTarget, operation: 'submit' | 'stop' = 'submit'): object {
    const key = JSON.stringify([
      operation,
      target.nodeId,
      target.workspaceId,
      target.kind,
      target.kind === 'session' ? target.sessionId : null
    ]);
    let slot = targets.get(key);
    if (slot === undefined) {
      slot = {};
      targets.set(key, slot);
      targetKeys.set(slot, key);
    }
    return slot;
  }
  const revision = ref(0);
  const emptySlot = {};
  function groupFor(slot: object): Group {
    let group = groups.get(slot);
    if (group === undefined) {
      group = { slots: new Set([slot]), tokens: shallowRef([]) };
      groups.set(slot, group);
    }
    return group;
  }
  function bind(slot: () => object | undefined) {
    const group = computed(() => {
      void revision.value;
      return groupFor(slot() ?? emptySlot);
    });
    function acquire(context: string | undefined, timed: boolean, onTimeout?: () => void) {
      const current = group.value;
      if (current.tokens.value.length !== 0) return undefined;
      const token: Token = { group: current, context, active: true };
      function finish(): boolean {
        if (!token.active) return false;
        token.active = false;
        clearTimeout(token.timeout);
        finishes.delete(finish);
        token.group.tokens.value = token.group.tokens.value.filter((item) => item !== token);
        return true;
      }
      current.tokens.value = [...current.tokens.value, token];
      finishes.add(finish);
      if (timed)
        token.timeout = setTimeout(() => {
          if (finish()) onTimeout?.();
        }, SUBMISSION_TIMEOUT_MS);
      return finish;
    }
    return {
      pending: computed(() => group.value.tokens.value.length !== 0),
      context: computed(
        () => group.value.tokens.value.find((token) => token.context !== undefined)?.context
      ),
      begin: (context?: string, onTimeout?: () => void) => acquire(context, true, onTimeout),
      // History mutations must stay exclusive until their authoritative result settles.
      beginUntilSettled: (context?: string) => acquire(context, false)
    };
  }
  function transfer(
    from: object,
    to: object,
    previousId: string,
    nextId: string,
    releaseSource = false
  ): void {
    const source = groups.get(from);
    if (source === undefined) return;
    const target = groups.get(to) ?? source;
    for (const token of source.tokens.value) {
      if (token.context === sessionSubmissionContext(previousId))
        token.context = sessionSubmissionContext(nextId);
      token.group = target;
    }
    if (target !== source) {
      target.tokens.value = [...target.tokens.value, ...source.tokens.value];
      for (const slot of source.slots) {
        groups.set(slot, target);
        target.slots.add(slot);
      }
    } else target.tokens.value = [...target.tokens.value];
    groups.set(to, target);
    target.slots.add(to);
    if (releaseSource && from !== to) {
      groups.delete(from);
      target.slots.delete(from);
      // Retire this source identity so a late reply cannot claim a newer Workspace submission.
      const key = targetKeys.get(from);
      if (key !== undefined && targets.get(key) === from) targets.delete(key);
    }
    revision.value += 1;
  }
  function clear(): void {
    for (const finish of finishes) finish();
    targets.clear();
    groups = new WeakMap();
    revision.value += 1;
  }
  return { bind, transfer, forTarget, clear };
}
