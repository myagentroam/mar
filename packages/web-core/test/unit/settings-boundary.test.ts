import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import IntelligentUiPreference from '../../src/view/settings/IntelligentUiPreference.vue?unit-render';
import SettingsContent from '../../src/view/settings/SettingsContent.vue?unit-render';
import QuickPromptSettings from '../../src/view/settings/QuickPromptSettings.vue?unit-render';
import PersonalInstructionsSettings from '../../src/view/settings/PersonalInstructionsSettings.vue?unit-render';
import { i18n, localePreferenceService } from '../../src/service/locale-preference-service.js';
import {
  flushComponent,
  renderComponent,
  textContent,
  trigger
} from './support/component-renderer.js';

const locale = localePreferenceService().locale.value;
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localePreferenceService().setLocale(locale);
});

describe('Public personal settings ownership', () => {
  it.each([
    ['account', 'Account security'],
    ['appearance', 'Theme'],
    ['shortcuts', 'Shortcuts'],
    ['about', '3.7.9-fixture'],
    ['quick-prompts', 'Quick Prompts'],
    ['personal-instructions', 'Personal Instructions']
  ] as const)(
    'renders the %s section and host-owned extension content',
    async (section, content) => {
      vi.stubGlobal('localStorage', { getItem: () => null, setItem() {} });
      vi.stubGlobal('document', {
        documentElement: {
          setAttribute() {},
          removeAttribute() {},
          classList: { add() {}, remove() {} },
          style: { setProperty() {}, removeProperty() {} }
        }
      });
      localePreferenceService().setLocale('en-US');
      const request = vi.fn();
      const app = createSSRApp({
        render: () =>
          h(
            SettingsContent,
            {
              section,
              webVersion: '3.7.9-fixture',
              sessions: [],
              newPassword: '',
              passwordValidationError: '',
              loading: false,
              changePassword: async () => true,
              formatSessionTime: String,
              request,
              quickPrompts: [],
              quickPromptsLoading: false,
              quickPromptsFailed: false,
              refreshQuickPrompts: async () => undefined
            },
            {
              'account-identity': () => h('p', 'Host identity extension')
            }
          )
      });
      app.use(i18n);
      app.directive('tooltip', { getSSRProps: () => ({}) });
      const html = await renderToString(app);
      expect(html.toLowerCase()).toContain(content.toLowerCase());
      expect(html.includes('Host identity extension')).toBe(section === 'account');
      expect(request).not.toHaveBeenCalled();
    }
  );

  it('retries a failed Intelligent UI read before allowing changes', async () => {
    localePreferenceService().setLocale('en-US');
    const warnings = vi.spyOn(console, 'warn');
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error('Read failed'))
      .mockResolvedValueOnce({ enabled: true })
      .mockResolvedValueOnce(undefined);
    const view = renderComponent(IntelligentUiPreference, { request });
    try {
      await flushComponent();
      const path = '/api/auth/preferences/intelligent-ui';
      expect(request).toHaveBeenCalledWith(path, { signal: expect.any(AbortSignal) });
      expect(view.findAll('MarSelect')[0]!.props['disabled']).toBe(true);
      expect(textContent(view.root)).toContain(i18n.global.t('settings.intelligentUiLoadFailed'));
      expect(request).toHaveBeenCalledTimes(1);
      await trigger(view.findAll('MarButton')[0]!, 'onClick');
      expect(request).toHaveBeenNthCalledWith(2, path, { signal: expect.any(AbortSignal) });
      expect(textContent(view.root)).not.toContain(
        i18n.global.t('settings.intelligentUiLoadFailed')
      );
      const select = view.findAll('MarSelect')[0]!;
      expect(select.props['disabled']).toBe(false);
      expect(select.props['modelValue']).toBe(true);
      await trigger(select, 'onUpdate:modelValue', false);
      expect(request).toHaveBeenLastCalledWith(path, {
        method: 'PUT',
        body: JSON.stringify({ enabled: false })
      });
      expect(view.findAll('MarSelect')[0]!.props['modelValue']).toBe(false);
      expect(warnings).not.toHaveBeenCalled();
    } finally {
      view.unmount();
    }
  });

  it('loads and saves personal instructions through the API without persisting their contents', async () => {
    vi.stubGlobal('Document', class {});
    vi.stubGlobal('ShadowRoot', class {});
    const storage = {
      getItem: vi.fn().mockReturnValue('stale-browser-fixture'),
      setItem: vi.fn(),
      removeItem: vi.fn()
    };
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('sessionStorage', storage);

    const error = feedback.error;
    const instructions = {
      common: 'API-only private instructions',
      codex: 'Codex draft',
      claudeCode: '',
      openCode: '',
      marAgent: 'MAR Agent draft'
    };
    const request = vi
      .fn()
      .mockResolvedValueOnce({ instructions })
      .mockRejectedValueOnce(new Error('Fixture save unavailable'))
      .mockResolvedValue({ instructions });
    const view = renderComponent(PersonalInstructionsSettings, { request });
    try {
      await flushComponent();
      expect(request).toHaveBeenCalledWith('/api/personal-instructions');
      const editor = view.findAll('MarInput')[0]!;
      expect(editor.props).toMatchObject({ type: 'textarea', modelValue: instructions.common });
      await trigger(editor, 'onUpdate:modelValue', 'Changed API-only instructions');
      const save = view.findAll('MarButton').find((node) => node.props['type'] === 'primary')!;
      await trigger(save, 'onClick');
      expect(error).toHaveBeenCalledOnce();
      expect(view.findAll('MarInput')[0]!.props['modelValue']).toBe(
        'Changed API-only instructions'
      );
      await trigger(save, 'onClick');
      expect(request).toHaveBeenLastCalledWith('/api/personal-instructions/COMMON', {
        method: 'PUT',
        body: JSON.stringify({ content: 'Changed API-only instructions' })
      });
      expect(storage.getItem).not.toHaveBeenCalled();
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(storage.removeItem).not.toHaveBeenCalled();
    } finally {
      view.unmount();
    }
  });

  it('saves quick prompts through the API and refreshes without browser persistence', async () => {
    localePreferenceService().setLocale('en-US');
    const storage = {
      getItem: vi.fn().mockReturnValue('stale-browser-fixture'),
      setItem: vi.fn(),
      removeItem: vi.fn()
    };
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('sessionStorage', storage);

    const draft = { phrase: 'private-prompt', prompt: 'API-only quick prompt body' };
    const request = vi.fn().mockResolvedValue({ prompt: { ...draft, id: 'saved', updatedAt: 1 } });
    const refresh = vi.fn().mockResolvedValue(undefined);
    const view = renderComponent(QuickPromptSettings, {
      request,
      refresh,
      prompts: [],
      loading: false,
      failed: false
    });
    try {
      await flushComponent();
      await trigger(
        view.findAll('MarButton').find((node) => textContent(node).trim() === 'Add prompt')!,
        'onClick'
      );
      const inputs = view.findAll('MarInput');
      await trigger(inputs[0]!, 'onUpdate:modelValue', 'private-prompt');
      await trigger(inputs[1]!, 'onUpdate:modelValue', 'API-only quick prompt body');
      const save = view.findAll('MarButton').find((node) => textContent(node).trim() === 'Save')!;
      await trigger(save, 'onClick');
      expect(request).toHaveBeenCalledWith('/api/quick-prompts', {
        method: 'POST',
        body: JSON.stringify(draft),
        signal: expect.any(AbortSignal)
      });
      expect(refresh).toHaveBeenCalledTimes(2);
      expect(view.findAll('MarDialog')).toHaveLength(0);
      expect(storage.getItem).not.toHaveBeenCalled();
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(storage.removeItem).not.toHaveBeenCalled();
    } finally {
      view.unmount();
    }
  });
});

const feedback = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn()
}));
vi.mock('../../src/service/mar-message-presenter.js', () => ({
  presentMessage: (message: string, type: keyof typeof feedback) => feedback[type](message),
  dismissMessages: vi.fn()
}));
