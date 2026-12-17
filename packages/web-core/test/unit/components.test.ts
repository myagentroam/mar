import { createSSRApp, defineComponent, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { i18n, localePreferenceService } from '../../src/service/locale-preference-service.js';
import LoginPage from '../../src/view/LoginPage.vue';
import PasswordGate from '../../src/view/PasswordGate.vue';
import SystemInformationPage from '../../src/view/SystemInformationPage.vue';

afterEach(() => vi.unstubAllGlobals());

describe('independently composed public pages', () => {
  it.each(['zh-CN', 'en-US'] as const)(
    'renders password authentication without global UI registration or identity-provider requests (%s)',
    async (locale) => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      localePreferenceService().setLocale(locale);
      const app = createSSRApp({
        render: () =>
          h('main', [
            h(LoginPage, { loading: false, logoUrl: '/logo.png' }),
            h(PasswordGate, { loading: false, password: '', validationError: '' })
          ])
      });
      app.use(i18n);
      const html = await renderToString(app);
      expect(html).toContain('autocomplete="username"');
      expect(html).toContain('autocomplete="new-password"');
      expect(html).not.toMatch(/OAuth|License|auth\.title|passwordGate\.title/u);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it('renders both system-information tabs and keeps the license extension lazy', async () => {
    const request = vi.fn();
    localePreferenceService().setLocale('en-US');
    const app = createSSRApp(SystemInformationPage, {
      authenticated: true,
      isAdmin: false,
      canReadSystemStatus: false,
      logoUrl: '/logo.png',
      onlineNodeCount: 1,
      nodeCount: 2,
      serverVersion: '0.9.63',
      request
    });
    const html = await renderToString(app);
    expect(html).toContain('Runtime status');
    expect(html).not.toContain('class="system-status"');
    expect(html).toContain('Version and license');
    expect(html).toContain('0.9.63');
    expect(html).toContain('1/2');
    expect(html).not.toContain('License');
    expect(request).not.toHaveBeenCalled();
  });

  it('does not mount the license extension before opening the version tab', async () => {
    const extension = defineComponent({
      setup: () => () => h('div', { 'data-extension': 'fixture' })
    });
    for (const isAdmin of [true, false]) {
      const app = createSSRApp(SystemInformationPage, {
        authenticated: true,
        isAdmin,
        canReadSystemStatus: isAdmin,
        logoUrl: '/logo.png',
        onlineNodeCount: 0,
        nodeCount: 0,
        request: vi.fn(),
        extension
      });
      const html = await renderToString(app);
      expect(html.includes('class="system-status"')).toBe(isAdmin);
      expect(html.includes('data-extension="fixture"')).toBe(false);
    }
  });
});
