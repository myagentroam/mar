import { windowsKeys } from './windows-keys.ts';
import { app, type BrowserWindow, type WebContents } from 'electron';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { serverRoot } from './policy.ts';
import {
  appKeys,
  appKeyStore,
  validBinding,
  validId,
  type Bindings,
  type Binding
} from './app-keys.ts';
import { appWindows } from './app-windows.ts';

export interface ShortcutApproval {
  server: string;
  account: string;
  name: string;
  id: string;
  key: string;
}

type Entry = { id: string; enabled: boolean; available: boolean; standalone: boolean };
type Request =
  | { action: 'bind'; account: string; locked: boolean }
  | ({ owner: string } & (
      | { action: 'sync'; ready: boolean; apps: Entry[] }
      | { action: 'save'; binding: Binding | null; id: string; name: string }
      | { action: 'record'; session: number }
      | { action: 'show' | 'retry'; id: string }
    ));

/** One active main document. A session lookup establishes the local account namespace;
 * subsequent catalog changes are projections, never permission to create native grants. */
export function appShortcuts(
  confirmKey: (details: ShortcutApproval, signal: AbortSignal) => Promise<boolean>,
  attach: (win: BrowserWindow, placement: string) => void
) {
  const store = appKeyStore(join(app.getPath('userData'), 'app-shortcuts.json'));
  let current:
    | {
        web: WebContents;
        win: BrowserWindow;
        owner: string;
        scope: string;
        server: string;
        username: string;
        bindings: Bindings;
      }
    | undefined;
  let windows: ReturnType<typeof appWindows> | undefined,
    windowScope = '';
  let epoch = 0,
    recording = 0,
    ready = false,
    confirming: { id: string; controller: AbortController } | undefined;
  let staging: string | undefined;
  let recovery: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = 1000;
  const pauses = new Set<string>();
  let apps = new Map<string, Entry>();
  const paused = () => !ready || pauses.size > 0;
  const canRegister = (id: string) => {
    const entry = apps.get(id);
    return !paused() && !!entry?.enabled && entry.standalone;
  };
  const system = windowsKeys(() => {
    keys.reset();
    publish();
  });
  const keys = appKeys(system, (id, key) => {
    if (!current || paused() || confirming || staging) return;
    if (recording && current.win.isFocused()) {
      current.web.send('desktop:app-state', { owner: current.owner, session: recording, key });
      return;
    }
    windows?.activate(id);
  });
  function snapshot() {
    if (!current) return;
    return {
      owner: current.owner,
      bindings: current.bindings,
      windows: windows?.ids() ?? [],
      active: keys.ids(),
      paused: paused()
    };
  }
  function desired() {
    const target = new Map<string, string>();
    if (current)
      for (const [id, b] of Object.entries(current.bindings))
        if (b.separate && apps.get(id)?.available && canRegister(id)) target.set(id, b.key);

    return target;
  }
  function stopRecovery() {
    clearTimeout(recovery);
    recovery = undefined;
    retryDelay = 1000;
  }
  function publish() {
    const state = snapshot();
    if (!current || !state || current.web.isDestroyed()) return;
    current.web.send('desktop:app-state', state);
    // Retry only committed grants. Recompute eligibility on every attempt, never replay an intent.
    if (![...desired().keys()].some((id) => !state.active.includes(id))) stopRecovery();
    else if (!recovery) {
      recovery = setTimeout(() => {
        recovery = undefined;
        reconcile();
      }, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 60000);
    }
  }
  function reconcile() {
    void keys.sync(desired(), staging && canRegister(staging) ? staging : undefined).then(publish);
  }
  function pause(reason: string, value: boolean) {
    if (pauses.has(reason) === value) return;
    if (value) {
      ++epoch;
      confirming?.controller.abort();
      pauses.add(reason);
      windows?.pause(reason === 'lock');
    } else pauses.delete(reason);
    reconcile();
  }
  function reset(dispose: boolean) {
    epoch++;
    confirming?.controller.abort();
    stopRecovery();
    current = undefined;
    recording = 0;
    ready = false;
    apps.clear();
    keys.reset();
    system.dispose();
    if (dispose) {
      windows?.dispose();
      windows = undefined;
      windowScope = '';
    } else windows?.pause(true);
  }
  async function receive(win: BrowserWindow, address: string, r: Request) {
    if (!r || process.platform !== 'win32') return 'failed';
    const web = win.webContents;
    if (r.action === 'bind') {
      reset(!r.account && !r.locked);
      if (!r.account || r.locked) return 'ok';
      const stamp = epoch,
        server = serverRoot(address).href;
      const response = await web.session.fetch(new URL('api/auth/me', server).href, {
        credentials: 'include',
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(10000)
      });
      if (!response.ok) return 'failed';
      const user = await response.json();
      if (
        stamp !== epoch ||
        web.isDestroyed() ||
        !Number.isSafeInteger(user.userId) ||
        String(user.userId) !== r.account ||
        user.mustChangePassword ||
        typeof user.username !== 'string'
      )
        return 'failed';
      const scope = server + ':' + user.userId;
      if (windowScope !== scope) {
        windows?.dispose();
        windows = appWindows(address, web.session, scope, attach, publish);
        windowScope = scope;
      }
      current = {
        web,
        win,
        scope,
        server,
        username: user.username,
        owner: user.userId + ':' + randomUUID(),
        bindings: store.read(scope)
      };
      return snapshot();
    }
    const c = current;
    // A lost session may be rebuilt. A superseded document must never displace a live owner.
    if (!c && r.action === 'sync') return 'stale';
    if (!c || c.web !== web || r.owner !== c.owner) return 'failed';
    switch (r.action) {
      case 'sync': {
        if (
          !Array.isArray(r.apps) ||
          r.apps.some(
            (a) =>
              !a ||
              !validId(a.id) ||
              typeof a.enabled !== 'boolean' ||
              typeof a.standalone !== 'boolean' ||
              typeof a.available !== 'boolean'
          )
        )
          return 'failed';
        apps = new Map(r.apps.map((a) => [a.id, a]));
        ready = r.ready === true;
        if (!ready || (confirming && !canRegister(confirming.id))) {
          epoch++;
          confirming?.controller.abort();
        }
        if (!ready) {
          windows?.pause(false);
        } else {
          for (const id of windows?.ids() ?? []) {
            const entry = apps.get(id);
            if (!entry?.enabled) windows?.remove(id);
            else if (!entry.standalone || !entry.available) windows?.cancelOpening(id);
          }
        }
        reconcile();
        return 'ok';
      }
      case 'record':
        recording = Number.isSafeInteger(r.session) && win.isFocused() ? r.session : 0;
        return 'ok';
      case 'show':
        return !paused() && apps.get(r.id)?.enabled && windows?.activate(r.id, true)
          ? 'ok'
          : 'failed';
      case 'retry': {
        const id = r.id,
          binding = c.bindings[id];
        if (
          !c.win.isFocused() ||
          confirming ||
          staging ||
          !binding?.separate ||
          !apps.get(id)?.available ||
          !canRegister(id)
        )
          return 'failed';
        const result = await keys.commit(id, binding.key, () => current === c && canRegister(id));
        publish();
        return result;
      }
      case 'save': {
        const { id, binding: b } = r;
        if (
          confirming ||
          staging ||
          !validId(id) ||
          !win.isFocused() ||
          (b !== null && !validBinding(b))
        )
          return 'failed';
        const old = c.bindings[id];
        if (b?.separate) {
          if (!canRegister(id)) return 'failed';
          if (!old?.separate || old.key !== b.key) {
            const controller = new AbortController();
            confirming = { id, controller };
            try {
              const allowed = await confirmKey(
                {
                  server: c.server,
                  account: c.username,
                  name: String(r.name)
                    .replace(/[\p{Cc}\p{Cf}]/gu, '')
                    .slice(0, 100),
                  id,
                  key: b.key
                },
                controller.signal
              );
              if (controller.signal.aborted || current !== c || !canRegister(id)) return 'failed';
              if (!allowed) return 'denied';
            } finally {
              confirming = undefined;
            }
          }
        }
        const next = { ...c.bindings };
        if (b) next[id] = { key: b.key, separate: b.separate };
        else delete next[id];
        staging = id;
        let result: string;
        try {
          result = await keys.commit(id, b?.separate ? b.key : undefined, () => {
            if (current !== c || (b?.separate && !canRegister(id))) return false;
            if (!store.write(c.scope, next)) return false;
            c.bindings = next;
            if (!b?.separate) windows?.cancelOpening(id);
            return true;
          });
        } finally {
          staging = undefined;
        }
        if (result === 'ok') {
          publish();
        }
        return result;
      }
      default:
        return 'failed';
    }
  }
  return {
    receive,
    reset,
    pause,
    blur() {
      recording = 0;
    }
  };
}
