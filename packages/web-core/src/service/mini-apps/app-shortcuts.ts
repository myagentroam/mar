import {
  computed,
  inject,
  onBeforeUnmount,
  provide,
  ref,
  shallowRef,
  watch,
  watchEffect,
  type InjectionKey,
  type Ref
} from 'vue';
import { desktopHost, type AppBinding, type AppShortcutSnapshot } from '../desktop-host.js';
import type { AccountStorage } from '../account-storage-service.js';
import { consoleKeyboardShortcutService as keyboard } from '../console-keyboard-shortcut-service.js';
import {
  miniAppUrl,
  type createMiniAppCatalogService,
  type MiniAppSummary
} from './mini-app-catalog-service.js';
import { conflict, parseChord } from './shortcut-keys.js';
import { translate as t } from '../locale-preference-service.js';

const injection: InjectionKey<ReturnType<typeof installAppShortcuts>> = Symbol('app-shortcuts');
export const useAppShortcuts = () => inject(injection, undefined);
const storageKey = 'mini-app.shortcuts.v1';

const nameOf = (app: MiniAppSummary) =>
  app.published?.name || app.published?.shortName || app.appId;
function supports(app: MiniAppSummary, separate: boolean) {
  return app.enabled && !!(separate ? app.published?.app : app.published?.widget);
}

// One model per authenticated workbench. Rendering settings never owns a registration.
export function installAppShortcuts(
  catalog: ReturnType<typeof createMiniAppCatalogService>,
  account: Readonly<Ref<string>>,
  storage: Readonly<Ref<AccountStorage>>,
  connected: () => string | undefined,
  suspended: () => boolean
) {
  const capability = desktopHost()?.appShortcuts;
  const host = capability?.version === 1 ? capability : undefined;
  const native = shallowRef<AppShortcutSnapshot>();
  const local = shallowRef<Record<string, AppBinding>>({});
  const bindings = computed(() => native.value?.bindings ?? local.value);
  const editing = ref('');
  const bindFailed = ref(false);
  const failure = ref('');
  // Only the latest action in the current dialog can report an operation error.
  let actionId = 0;
  function beginAction() {
    failure.value = '';
    return ++actionId;
  }
  watch(editing, beginAction, { flush: 'sync' });
  const syncFailed = ref(false);
  const recording = shallowRef<(key: string) => void>();
  const widget = shallowRef<(app: MiniAppSummary) => void>();
  const apps = computed(() =>
    account.value
      ? catalog.apps.value.filter(
          (a) =>
            a.published?.widget ||
            a.published?.app ||
            bindings.value[a.appId] ||
            native.value?.windows.includes(a.appId)
        )
      : []
  );
  function read() {
    let raw: string | null;
    try {
      raw = storage.value.getItem(storageKey);
    } catch {
      // A transient read failure must not turn the next save into a full reset.
      return undefined;
    }
    try {
      const data = JSON.parse(raw ?? '{}');
      return Object.fromEntries(
        Object.entries(data).filter(([, v]) => {
          const b = v as AppBinding;
          return (
            b && typeof b.separate === 'boolean' && typeof b.key === 'string' && parseChord(b.key)
          );
        })
      ) as Record<string, AppBinding>;
    } catch {
      // Unparseable preferences can still be replaced by a new user binding.
      return {};
    }
  }
  function load() {
    const next = read();
    if (!next) return false;
    local.value = next;
    return true;
  }
  function storageChanged(e: StorageEvent) {
    if (!e.key || e.key === storage.value.physicalKey(storageKey)) load();
  }
  // Retain an established owner when a disabled app returns. Cold ties have no winner.
  const owners = new Map<string, string>();
  watchEffect(
    () => {
      const contenders = new Map<string, string[]>();
      for (const a of apps.value) {
        const b = bindings.value[a.appId];
        if (b && supports(a, b.separate)) {
          const ids = contenders.get(b.key) ?? [];
          ids.push(a.appId);
          contenders.set(b.key, ids);
        }
      }
      for (const [key, id] of owners) if (!contenders.get(key)?.includes(id)) owners.delete(key);
      for (const [key, ids] of contenders) if (ids.length === 1) owners.set(key, ids[0]!);
    },
    { flush: 'sync' }
  );
  function problem(app: MiniAppSummary, b: AppBinding) {
    const reason = conflict(b.key);
    if (reason) return reason;
    if (owners.get(b.key) === app.appId) return '';
    const other = apps.value.find((a) => {
      const v = bindings.value[a.appId];
      return a.appId !== app.appId && v?.key === b.key && supports(a, v.separate);
    });
    return other ? t('keyboardShortcuts.inUse', { name: nameOf(other) }) : '';
  }
  const rows = computed(() =>
    apps.value.map((app) => {
      const id = app.appId,
        binding = bindings.value[id];
      const issue =
        binding &&
        (!supports(app, binding.separate)
          ? t('keyboardShortcuts.unavailable')
          : problem(app, binding));
      const available = !!binding && !issue;
      const status =
        issue ||
        (!binding
          ? t('keyboardShortcuts.unset')
          : !binding.separate
            ? t('keyboardShortcuts.local')
            : !host
              ? t('keyboardShortcuts.page')
              : native.value?.active.includes(id)
                ? t('keyboardShortcuts.global')
                : native.value?.paused
                  ? t('keyboardShortcuts.paused')
                  : t('keyboardShortcuts.recovering'));
      return {
        app,
        id,
        name: nameOf(app),
        binding,
        available,
        status,
        retry:
          !!host &&
          !!binding?.separate &&
          available &&
          !!native.value &&
          !native.value.paused &&
          !native.value.active.includes(id),
        existing: native.value?.windows.includes(id)
      };
    })
  );
  let session = 0;
  function record(fn?: (key: string) => void) {
    recording.value = fn;
    const request = beginAction();
    const owner = native.value?.owner;
    if (!host || !owner) return;
    void host
      .send({ action: 'record', owner, session: fn ? ++session : 0 })
      .catch(() => null)
      .then((result) => {
        if (request === actionId && native.value?.owner === owner && result !== 'ok')
          failure.value = t('keyboardShortcuts.failed');
      });
  }
  if (host) {
    const stop = host.watch((state) => {
      if (state.owner !== native.value?.owner) return;
      if ('key' in state) {
        if (state.session === session) recording.value?.(state.key);
        return;
      }
      native.value = state;
    });
    let attempt = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;
    async function bind() {
      clearTimeout(retry);
      const id = ++attempt;
      const result = await host!
        .send({ action: 'bind', account: account.value, locked: suspended() })
        .catch(() => null);
      if (id !== attempt || !account.value) return;
      // Only the response to this bind establishes ownership; pushed snapshots cannot replace it.
      if (result && typeof result === 'object') {
        native.value = result;
        bindFailed.value = false;
        if (recording.value) record(recording.value);
        delay = 1000;
        return;
      }
      bindFailed.value = true;
      if (connected()) {
        retry = setTimeout(bind, delay);
        delay = Math.min(delay * 2, 60000);
      } else delay = 1000;
    }
    watch(
      [account, suspended],
      () => {
        native.value = undefined;
        recording.value = undefined;
        editing.value = '';
        bindFailed.value = false;
        void bind();
      },
      { immediate: true }
    );
    watch(connected, (connection) => {
      if (connection && account.value && !native.value && bindFailed.value) void bind();
    });
    // Observe only effective intent, not registration receipts, to avoid a feedback loop.
    const projection = computed(() => {
      const state = native.value;
      if (!state) return '';
      const ids = new Set([...Object.keys(state.bindings), ...state.windows, editing.value]);
      return {
        action: 'sync' as const,
        owner: state.owner,
        ready: !!connected() && catalog.fresh.value,
        apps: rows.value
          .filter((r) => ids.has(r.id))
          .map((r) => ({
            id: r.id,
            enabled: r.app.enabled,
            available: r.available,
            standalone: !!r.app.published?.app
          }))
      };
    });
    // Only retry the latest state, never an operation such as save, show or record.
    watch(
      () => JSON.stringify(projection.value),
      (_, __, cleanup) => {
        const value = projection.value;
        syncFailed.value = false;
        if (!value) return;
        let cancelled = false,
          timer: ReturnType<typeof setTimeout> | undefined;
        let backoff = 1000;
        cleanup(() => {
          cancelled = true;
          clearTimeout(timer);
        });
        const sync = async () => {
          const result = await host.send(value).catch(() => null);
          if (cancelled || native.value?.owner !== value.owner) return;
          if (result === 'stale') {
            native.value = undefined;
            void bind();
            return;
          }
          syncFailed.value = result !== 'ok';
          if (result === 'ok') return;
          timer = setTimeout(sync, backoff);
          backoff = Math.min(backoff * 2, 60000);
        };
        void sync();
      },
      { immediate: true }
    );

    onBeforeUnmount(() => {
      attempt++;
      clearTimeout(retry);
      stop();
      void host.send({ action: 'bind', account: '', locked: true }).catch(() => {});
    });
  } else {
    watch(
      [account, storage],
      () => {
        recording.value = undefined;
        editing.value = '';
        failure.value = '';
        local.value = read() ?? {};
      },
      { immediate: true, flush: 'sync' }
    );
    window.addEventListener('storage', storageChanged);
    onBeforeUnmount(() => window.removeEventListener('storage', storageChanged));
  }
  watchEffect((cleanup) => {
    const remove = rows.value.flatMap(({ app, binding, available }) => {
      if (!binding || !available || (binding.separate && host)) return [];
      return [
        keyboard.register({
          command: 'miniApp.' + app.appId,
          scope: 'global',
          priority: 1,
          keys: [parseChord(binding.key)!],
          when: (e) =>
            !recording.value &&
            !e.repeat &&
            !e.getModifierState('AltGraph') &&
            !(
              e.target instanceof Element &&
              e.target.closest(
                'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="menu"],[role="textbox"],.xterm'
              )
            ) &&
            !Array.from(document.querySelectorAll('[role="menu"]')).some(
              (menu) => menu.getClientRects().length
            ),
          execute: () => {
            if (binding.separate) window.open(miniAppUrl(app), '_blank', 'noopener,noreferrer');
            else if (widget.value) widget.value(app);
            else return 'IGNORED';
            return 'HANDLED';
          }
        })
      ];
    });
    cleanup(() => remove.forEach((fn) => fn()));
  });
  async function save(app: MiniAppSummary, binding: AppBinding | null) {
    beginAction();
    const id = app.appId;
    if (!host) {
      // A storage event may still be queued when the user clicks Save.
      const before = local.value[id];
      if (!load()) return t('keyboardShortcuts.failed');
      const latest = local.value[id];
      if (before?.key !== latest?.key || before?.separate !== latest?.separate)
        return t('keyboardShortcuts.updated');
    }
    if (binding) {
      const error = problem(app, binding);
      if (error) return error;
      if (!supports(app, binding.separate)) return t('keyboardShortcuts.unavailable');
    }
    try {
      if (host) {
        if (!native.value) return t('keyboardShortcuts.failed');
        const result = await host.send({
          action: 'save',
          owner: native.value.owner,
          id,
          binding,
          name: nameOf(app)
        });
        return result === 'ok'
          ? ''
          : result === 'busy'
            ? t('keyboardShortcuts.busy')
            : result === 'denied'
              ? t('keyboardShortcuts.denied')
              : t('keyboardShortcuts.failed');
      }
      const next = { ...local.value };
      if (binding) next[id] = binding;
      else delete next[id];
      storage.value.setItem(storageKey, JSON.stringify(next));
      local.value = next;
      return '';
    } catch {
      return t('keyboardShortcuts.failed');
    }
  }
  async function invoke(action: 'show' | 'retry', id: string) {
    const owner = native.value?.owner;
    if (!host || !owner) return;
    const request = beginAction();
    const result = await host.send({ action, owner, id }).catch(() => null);
    if (request !== actionId || native.value?.owner !== owner || result === 'ok') return;
    // Registration status belongs to the row. A second, sticky error would outlive recovery.
    if (action === 'show') failure.value = t('keyboardShortcuts.unavailable');
    else if (!result) failure.value = t('keyboardShortcuts.failed');
  }
  const model = {
    rows,
    editing,
    widget,
    save,
    record,
    show: (id: string) => invoke('show', id),
    retry: (id: string) => invoke('retry', id),
    failure: computed(() =>
      bindFailed.value || syncFailed.value ? t('keyboardShortcuts.failed') : failure.value
    ),
    ready: computed(() => !host || !!native.value),
    global: !!host
  };
  provide(injection, model);
  return model;
}
