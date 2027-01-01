import { UI_THEME_COLORS } from '../model/theme-colors.js';
import { tryResolvedColorToHex } from '../util/theme-palette.js';
import type { ConsoleShortcutKey as Key } from './console-keyboard-shortcut-service.js';
export interface DesktopDownloadStatus {
  active: boolean;
  failed: boolean;
  event?: 'start' | 'completed';
}
export type AppBinding = { key: string; separate: boolean };
export type AppShortcutSnapshot = {
  owner: string;
  bindings: Record<string, AppBinding>;
  active: string[];
  windows: string[];
  paused: boolean;
};
export type AppShortcutRequest =
  | { action: 'bind'; account: string; locked: boolean }
  | {
      action: 'sync';
      owner: string;
      ready: boolean;
      apps: { id: string; available: boolean; enabled: boolean; standalone: boolean }[];
    }
  | { action: 'save'; owner: string; id: string; binding: AppBinding | null; name: string }
  | { action: 'record'; owner: string; session: number }
  | { action: 'show' | 'retry'; owner: string; id: string };
interface Host {
  copyPerformanceReport?(report: string): Promise<boolean>;
  appShortcuts?: {
    version: 1;
    send(
      request: AppShortcutRequest
    ): Promise<AppShortcutSnapshot | 'ok' | 'failed' | 'denied' | 'busy' | 'stale'>;
    watch(
      callback: (
        state: AppShortcutSnapshot | { owner: string; session: number; key: string }
      ) => void
    ): () => void;
  };
  version: 1;
  desktopVersion?: string;
  savedLogin?: {
    fill(): Promise<boolean | undefined>;
    forget(): Promise<boolean>;
    save(username: string, password: string): Promise<boolean>;
  };
  pageNotifications?: boolean;
  notify?(title: string, body: string, click: () => void): () => void;
  platform: 'win32' | 'darwin';
  showMenu?(keyboard?: boolean): void;
  showDownloads?(): void;
  watchNodeResult?: (notify: (success: boolean) => void) => () => void;
  watchDownloads?: (notify: (status: DesktopDownloadStatus) => void) => () => void;
  overlay(ready: boolean): void;
  appearance(colors: Record<string, string | boolean | Record<string, string>> | null): void;
}
/** The only optional desktop boundary. A missing or newer bridge leaves the web app intact. */
export function desktopHost(): Host | undefined {
  const value = (globalThis as typeof globalThis & { marDesktop?: Host }).marDesktop;
  if (
    value?.version === 1 &&
    ['win32', 'darwin'].includes(value.platform) &&
    typeof value.overlay === 'function' &&
    typeof value.appearance === 'function'
  )
    return value;
}
// Web and Server ship together. A live capability response can precede the window reload.
export function desktopVersionLabel(
  host: Host | undefined,
  webVersion: string,
  t: (key: string, values: { version: string }) => string
): string {
  return [
    host?.desktopVersion && t('navigation.desktopVersion', { version: host.desktopVersion }),
    webVersion && t('navigation.serverVersion', { version: webVersion.replace(/^v/i, '') })
  ]
    .filter(Boolean)
    .join(' · ');
}

export type ShortcutDelta =
  { mode: 'disable' } | { mode: 'append' | 'replace'; keys: readonly Key[] };
export function applyShortcutDelta(base: readonly Key[], delta?: ShortcutDelta): readonly Key[] {
  if (!delta) return base;
  if (delta.mode === 'disable') return [];
  const result: Key[] = delta.mode === 'append' ? [...base] : [];
  for (const key of delta.keys)
    if (
      !result.some(
        (k) =>
          k.key === key.key &&
          k.code === key.code &&
          !!k.alt === !!key.alt &&
          !!k.ctrl === !!key.ctrl &&
          !!k.meta === !!key.meta &&
          !!k.shift === !!key.shift
      )
    )
      result.push(key);
  return result;
}
// Only add explicit differences here. Do not infer Command from Control.
const overrides: Record<Host['platform'], Partial<Record<string, ShortcutDelta>>> = {
  win32: {},
  darwin: {}
};
export function desktopKeys(command: string, base: readonly Key[]) {
  const host = desktopHost();
  return applyShortcutDelta(base, host && overrides[host.platform][command]);
}

/** Publish the resolved root palette, never extension CSS or preview subtree values. */
export function publishAppearance(host: Host) {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  // Custom properties may retain color-mix expressions; resolve them in the active document.
  const probe = document.createElement('span');
  probe.hidden = true;
  document.body.append(probe);
  const resolve = (property: string) => {
    const value = style.getPropertyValue(property).trim();
    // The native frame requires opaque RGB; #rrggbbff is equivalent to #rrggbb.
    if (/^#[a-f\d]{6}(?:ff)?$/i.test(value)) return value.slice(0, 7).toLowerCase();
    if (!value || !CSS.supports('color', value)) return;
    probe.style.color = value;
    return tryResolvedColorToHex(getComputedStyle(probe).color);
  };
  const read = (token: string) => {
    const hex = resolve('--mar-' + token);
    return hex?.length === 7 ? hex : undefined;
  };
  const page = read('bg-page'),
    chrome = read('bg-chrome'),
    text = read('text-primary'),
    panel = read('bg-panel'),
    accent = read('ui-control-primary-bg');
  // Button fills, foregrounds and states are independent of the generic accent.
  const ui: Record<string, string> = {};
  for (const { property } of UI_THEME_COLORS) {
    const color = resolve(property);
    if (color) ui[property] = color;
  }
  probe.remove();
  host.appearance(
    page && text
      ? {
          page,
          chrome: chrome ?? page,
          text,
          panel: panel ?? page,
          accent: accent ?? text,
          ui,
          dark: root.dataset.theme === 'dark'
        }
      : null
  );
}
