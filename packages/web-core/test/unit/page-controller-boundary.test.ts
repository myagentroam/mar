import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { i18n } from '../../src/service/locale-preference-service.js';
import WorkbenchPage from '../../src/view/workbench/WorkbenchPage.vue';

// Keep page composition real; unrelated child domains do not participate in slot routing.
vi.mock('../../src/view/workbench/WorkbenchNavigation.vue', () => ({
  default: { render: () => null }
}));
vi.mock('../../src/view/workspace/QuickOpenDialog.vue', () => ({
  default: { render: () => null }
}));
vi.mock('../../src/view/conversation/ImagePreviewDialogs.vue', () => ({
  default: { render: () => null }
}));
vi.mock('../../src/view/workbench/WorkbenchSurface.vue', () => ({
  default: { render: () => h('p', 'Default work surface') }
}));
vi.mock('../../src/view/settings/NodeDetailsDialogs.vue', () => ({
  default: { render: () => h('p', 'Default resource details') }
}));

function pageFixture(
  authenticated: boolean,
  state: 'loading' | 'error' | 'ready' | undefined = undefined
) {
  return {
    identity: { adminLoaded: true, admin: { authenticated }, locked: false, loading: false },
    layout: { panelWidths: {} },
    files: {
      standaloneFileMode: state !== undefined,
      standaloneFileLoading: state === 'loading',
      standaloneFileError: state === 'error' ? 'FILE_UNAVAILABLE' : undefined
    },
    application: {},
    registration: {},
    tree: {},
    selection: { strip: { directory: 'nodes' } },
    notifications: {},
    uploads: {},
    conversation: {},
    resources: { nodes: [], nodeLabel: () => '' },
    interactions: {},
    sessionList: { sessions: [] }
  };
}

describe('public Workbench page controller', () => {
  it.each(['loading', 'error', 'ready'] as const)(
    'renders standalone file bootstrap state without exposing background controls (%s)',
    async (state) => {
      const page = pageFixture(true, state);
      const app = createSSRApp({ render: () => h(WorkbenchPage, { page, surface: page }) });
      app.use(i18n);
      const html = await renderToString(app);
      expect(html).toContain('inert');
      expect(html.includes('class="standalone-file-loading"')).toBe(state !== 'ready');
      expect(html.includes('role="status"')).toBe(state === 'loading');
      if (state === 'error')
        expect(html).toContain(
          i18n.global.t('generated.standaloneFilePreviewPage.unableToReadTheFileCheckYour')
        );
    }
  );
  it.each([
    [false, true],
    [true, true],
    [true, false]
  ])(
    'renders page extensions or public defaults (authenticated=%s, hostSlots=%s)',
    async (authenticated, hostSlots) => {
      const page = pageFixture(authenticated);
      const app = createSSRApp({
        render: () =>
          h(
            WorkbenchPage,
            // Supply the state consumed by this page; child domain fixtures are isolated above.
            { page, surface: page },
            hostSlots
              ? {
                  'identity-extension': () => h('p', 'Host identity entry'),
                  surface: () => h('p', 'Host work surface'),
                  'resource-details': () => h('p', 'Host resource details')
                }
              : {}
          )
      });
      app.use(i18n);
      const html = await renderToString(app);
      expect(html.includes('Host identity entry')).toBe(!authenticated && hostSlots);
      expect(html.includes('Host work surface')).toBe(authenticated && hostSlots);
      expect(html.includes('Host resource details')).toBe(authenticated && hostSlots);
      expect(html.includes('Default work surface')).toBe(authenticated && !hostSlots);
      expect(html.includes('Default resource details')).toBe(authenticated && !hostSlots);
    }
  );
  it.each(['en-US', 'zh-CN'] as const)('owns every fixed controller message in %s', (locale) => {
    const source =
      readFileSync(
        new URL('../../src/service/workbench-page-controller.ts', import.meta.url),
        'utf8'
      ) +
      readFileSync(
        new URL('../../src/view/workbench/WorkbenchSurface.vue', import.meta.url),
        'utf8'
      ) +
      readFileSync(new URL('../../src/view/workbench/WorkbenchPage.vue', import.meta.url), 'utf8');
    const keys = new Set(
      Array.from(source.matchAll(/(?:translate|\bt)\(\s*['"]([^'"]+)['"]/gu), (match) => match[1]!)
    );
    expect(keys).toContain('errors.sessionReferenceUnavailable');
    for (const key of keys) expect(i18n.global.te(key, locale), key).toBe(true);
  });
});
