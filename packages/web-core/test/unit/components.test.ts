import { apiErrorFromResponse } from '../../src/util/api-error.js';
import { defineComponent, h } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { localePreferenceService } from '../../src/service/locale-preference-service.js';
import LoginPage from '../../src/view/LoginPage.vue?unit-render';
import PasswordGate from '../../src/view/PasswordGate.vue?unit-render';
import SystemInformationPage from '../../src/view/SystemInformationPage.vue?unit-render';
import {
  flushComponent,
  renderComponent,
  textContent,
  trigger
} from './support/component-renderer.js';

const originalLocale = localePreferenceService().locale.value;
afterEach(() => {
  vi.unstubAllGlobals();
  localePreferenceService().setLocale(originalLocale);
});

describe('independently composed public pages', () => {
  it.each(['zh-CN', 'en-US'] as const)(
    'renders password authentication without global UI registration or identity-provider requests (%s)',
    async (locale) => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      localePreferenceService().setLocale(locale);
      const view = renderComponent(
        defineComponent({
          render: () =>
            h('main', [
              h(LoginPage, { loading: false, logoUrl: '/logo.png' }),
              h(PasswordGate, { loading: false, password: '', validationError: '' })
            ])
        })
      );
      try {
        await flushComponent();
        const inputs = view.findAll('MarInput');
        const placeholder = (name: string) =>
          inputs.find((field) => field.props['name'] === name)?.props['placeholder'];
        expect(placeholder('username')).toBe(
          locale === 'zh-CN' ? '请输入账户' : 'Enter your account'
        );
        expect(placeholder('password')).toBe(
          locale === 'zh-CN' ? '请输入密码' : 'Enter your password'
        );
        const fields = inputs.map((field) => field.props['autocomplete']);
        expect(fields).toEqual(
          expect.arrayContaining(['username', 'current-password', 'new-password'])
        );
        expect(textContent(view.root)).not.toMatch(
          /OAuth|License|auth\.title|passwordGate\.title/u
        );
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        view.unmount();
      }
    }
  );

  it.each([true, false])(
    'gates status requests and mounts the license extension on demand (admin=%s)',
    async (isAdmin) => {
      localePreferenceService().setLocale('en-US');
      const request = vi.fn().mockRejectedValue(new Error('Status unavailable'));
      const mounted = vi.fn();
      const extension = defineComponent({
        setup() {
          mounted();
          return () => h('div', 'Fixture license');
        }
      });
      const view = renderComponent(SystemInformationPage, {
        authenticated: true,
        isAdmin,
        canReadSystemStatus: isAdmin,
        logoUrl: '/logo.png',
        onlineNodeCount: 1,
        nodeCount: 2,
        serverVersion: '0.9.63',
        request,
        extension
      });
      try {
        await flushComponent();
        const tabs = view.findAll('button').filter((node) => node.props['role'] === 'tab');
        expect(tabs.map((tab) => textContent(tab).trim())).toEqual([
          'Runtime status',
          ...(isAdmin ? ['Usage statistics'] : []),
          'Version and license'
        ]);
        expect(tabs[0]!.props['aria-selected']).toBe(true);
        expect(mounted).not.toHaveBeenCalled();
        if (isAdmin) {
          expect(request).toHaveBeenCalledExactlyOnceWith('/api/admin/system-status?days=30', {
            signal: expect.any(AbortSignal)
          });
        } else {
          expect(textContent(view.root)).toContain('1/2');
        }
        await trigger(tabs.at(-1)!, 'onClick');
        expect(tabs.at(-1)!.props['aria-selected']).toBe(true);
        expect(textContent(view.root)).toContain('0.9.63');
        expect(mounted).toHaveBeenCalledTimes(isAdmin ? 1 : 0);
        expect(request).toHaveBeenCalledTimes(isAdmin ? 1 : 0);
      } finally {
        view.unmount();
      }
    }
  );
});
it('retires the system snapshot when a refresh loses access and retries in place', async () => {
  localePreferenceService().setLocale('en-US');
  const snapshot = {
    enabled: false,
    rows: [],
    days: 30,
    timeZone: 'Asia/Shanghai',
    asOf: Date.now()
  };
  const request = vi
    .fn()
    .mockResolvedValueOnce(snapshot)
    .mockRejectedValueOnce(apiErrorFromResponse({}, 403))
    .mockResolvedValueOnce(snapshot);
  const view = renderComponent(SystemInformationPage, {
    authenticated: true,
    isAdmin: true,
    canReadSystemStatus: true,
    request,
    logoUrl: '/logo.png',
    nodeCount: 0,
    onlineNodeCount: 0
  });
  const click = (label: string) =>
    trigger(
      view.findAll('MarButton').find((node) => textContent(node).trim() === label)!,
      'onClick'
    );
  try {
    await flushComponent();
    expect(textContent(view.root)).toContain('Status collection is disabled.');
    await click('Refresh');
    await flushComponent();
    expect(textContent(view.root)).not.toContain('Status collection is disabled.');
    await click('Retry');
    await flushComponent();
    expect(textContent(view.root)).toContain('Status collection is disabled.');
  } finally {
    view.unmount();
  }
});
