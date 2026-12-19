import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { commonMessages } from '../../src/i18n/messages.js';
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
  it('delegates file protocols and native history transactions to domain owners', () => {
    const source = readFileSync(
      new URL('../../src/service/workbench-page-controller.ts', import.meta.url),
      'utf8'
    );
    expect(source).not.toContain('/files/direct-metadata');
    expect(source).not.toContain('/git/file-metadata');
    expect(source).not.toContain('createWorkspaceDirectObjectUrlSink(');
    expect(source).not.toContain('createWorkspaceDirectDownloadStream(');
  });
  it('owns the root page without OAuth or enterprise resource implementations', () => {
    const source = readFileSync(
      new URL('../../src/view/workbench/WorkbenchPage.vue', import.meta.url),
      'utf8'
    );
    expect(source).not.toMatch(/@\/|oauth|OAuth|EnterpriseLoginExtension|__MAR_WEB_/u);
  });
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
  it('owns the work surface with slots for identity, registration and management notices', () => {
    const source = readFileSync(
      new URL('../../src/view/workbench/WorkbenchSurface.vue', import.meta.url),
      'utf8'
    );
    expect(source).not.toMatch(/@\/|ENTERPRISE_FROZEN|ownerOrganizationId|node-ownership/u);
  });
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
    const matches = [...source.matchAll(/(?:translate|\bt)\(\s*['"]([^'"]+)['"]/gu)];
    expect(matches.length).toBeGreaterThan(0);
    for (const match of matches) {
      let value: unknown = commonMessages[locale];
      for (const part of match[1]!.split('.')) {
        value =
          typeof value === 'object' && value !== null
            ? (value as Record<string, unknown>)[part]
            : undefined;
      }
      expect(value, match[1]).toBeTypeOf('string');
    }
  });
  it('owns composition without enterprise modules, ownership policy or build constants', () => {
    const source = readFileSync(
      new URL('../../src/service/workbench-page-controller.ts', import.meta.url),
      'utf8'
    );
    expect(source).not.toMatch(/@\/|__MAR_WEB_|ownerOrganizationId|ownerType|ORGANIZATION/u);
  });
});
