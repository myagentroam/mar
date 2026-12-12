import { beforeEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  mounted: [] as (() => void)[],
  unmounted: [] as (() => void)[],
  watchers: [] as { source: unknown; callback: (...args: unknown[]) => void }[]
}));
vi.mock('vue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue')>()),
  onMounted: (callback: () => void) => hooks.mounted.push(callback),
  onBeforeUnmount: (callback: () => void) => hooks.unmounted.push(callback),
  watch: (source: unknown, callback: (...args: unknown[]) => void) =>
    hooks.watchers.push({ source, callback })
}));
import { installWorkbenchPageLifecycle } from '../../src/service/workbench-page-lifecycle-service.js';

beforeEach(() => {
  hooks.mounted.length = 0;
  hooks.unmounted.length = 0;
  hooks.watchers.length = 0;
});

describe('Shared workbench lifecycle', () => {
  it('restores state once and tears down the same page-level resources', () => {
    const calls: string[] = [];
    const document = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
    const window = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
    vi.stubGlobal('document', document);
    vi.stubGlobal('window', window);
    const values: Record<string, unknown> = { workspaceShortcuts: [] };
    const options = new Proxy(values, {
      get: (target, name: string) =>
        (target[name] ??= () => {
          calls.push(name);
        })
    }) as unknown as Parameters<typeof installWorkbenchPageLifecycle>[0];
    try {
      installWorkbenchPageLifecycle(options);
      expect(hooks.mounted).toHaveLength(1);
      expect(hooks.unmounted).toHaveLength(1);
      hooks.mounted[0]!();
      expect(calls).toEqual([
        'restoreWorkbenchState',
        'restoreWorkbenchEventCursors',
        'restoreWorkspaceUploads',
        'startNavigation',
        'refreshAdmin'
      ]);
      expect(document.addEventListener).toHaveBeenCalledWith(
        'visibilitychange',
        options.handleSessionWatchVisibility
      );
      expect(window.addEventListener.mock.calls.some(([name]) => name === 'keydown')).toBe(false);
      expect(window.addEventListener).toHaveBeenCalledWith('online', options.recoverAuthentication);
      calls.length = 0;
      hooks.unmounted[0]!();
      expect(calls).toEqual([
        'cancelFileReferenceSearch',
        'disposeNavigation',
        'disposeWorkspaceUploads',
        'disposeWorkbenchNotifications',
        'disposeWebVersionUpdateCheck',
        'stopSelectedSessionWatch',
        'stopWorkspaceWatch',
        'disposeDirectTransport',
        'closeWorkbenchLive',
        'clearNewSessionAttachments',
        'releaseRunImagePreviews'
      ]);
      // Passive is a registration option. Removal matches the event, listener and capture flag.
      const activity = document.addEventListener.mock.calls.slice(1);
      expect(activity.map(([name]) => name)).toEqual(['pointerdown', 'keydown', 'wheel', 'click']);
      for (const [, , options] of activity)
        expect(options).toEqual({ capture: true, passive: true });
      expect(document.removeEventListener.mock.calls).toEqual([
        ['visibilitychange', options.handleSessionWatchVisibility],
        ...activity.map(([name, listener]) => [name, listener, true])
      ]);
      expect(window.removeEventListener.mock.calls).toEqual(window.addEventListener.mock.calls);
      const selection = hooks.watchers.find((entry) => entry.source === options.selectedSessionId)!;
      calls.length = 0;
      selection.callback('same', 'same');
      expect(calls).toEqual([]);
      selection.callback('next', 'previous');
      expect(calls).toEqual(['stopSelectedSessionWatch']);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
