import { operatorPermissions } from '../../src/service/operator/operator-permissions.js';
import { MarMessageBox } from '../../src/service/message-box-service.js';
import { createSSRApp, h, reactive, ref, defineComponent } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SettingsContent from '../../src/view/settings/SettingsContent.vue';
import QuickPromptSettings from '../../src/view/settings/QuickPromptSettings.vue';
import MarLoadingPanel from '../../../mar-ui/components/loading/MarLoadingPanel.vue';
import { i18n, localePreferenceService } from '../../src/service/locale-preference-service.js';
import { commonMessages } from '../../src/i18n/messages.js';
import type { SettingsSection } from '../../src/model/settings.js';
import InteractiveSettingsContent from '../../src/view/settings/SettingsContent.vue?unit-render';
import {
  THEME_STORAGE_KEY,
  themePreferenceService
} from '../../src/service/theme-preference-service.js';
import { showMessage } from '../../src/service/message-feedback-service.js';
import {
  flushComponent,
  renderComponent,
  textContent,
  trigger
} from './support/component-renderer.js';

vi.mock('../../src/service/message-feedback-service.js', () => ({ showMessage: vi.fn() }));

const originalLocale = localePreferenceService().locale.value;
beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal('document', {
    documentElement: {
      lang: '',
      style: { setProperty: vi.fn(), removeProperty: vi.fn() },
      setAttribute: vi.fn(),
      removeAttribute: vi.fn(),
      classList: { add: vi.fn(), remove: vi.fn() }
    }
  });
});
afterEach(() => {
  localePreferenceService().setLocale(originalLocale);
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function render(section: SettingsSection, slots = {}) {
  const request = vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>(async () => ({}));
  const app = createSSRApp({
    render: () =>
      h(
        SettingsContent,
        {
          section,
          webVersion: 'test-version',
          sessions: [],
          newPassword: '',
          changePassword: async () => false,
          passwordValidationError: '',
          loading: false,
          formatSessionTime: String,
          request: async <T>(path: string, init?: RequestInit) => (await request(path, init)) as T,
          quickPrompts: [],
          quickPromptsLoading: false,
          quickPromptsFailed: false,
          refreshQuickPrompts: async () => undefined
        },
        slots
      )
  });
  app.use(i18n);
  app.directive('tooltip', { getSSRProps: () => ({}) });
  return { html: await renderToString(app), request };
}

describe('Shared personal settings components', () => {
  it.each(['zh-CN', 'en-US'] as const)(
    'shows Desktop and the loaded Server release without a new request: %s',
    async (locale) => {
      localePreferenceService().setLocale(locale);
      vi.stubGlobal('marDesktop', {
        version: 1,
        platform: 'win32',
        desktopVersion: '0.20.3',
        overlay: vi.fn(),
        appearance: vi.fn()
      });
      const { html, request } = await render('about');
      for (const value of ['MAR Desktop', 'Desktop 0.20.3 · Server test-version'])
        expect(html).toContain(value);
      expect(html).toContain(locale === 'zh-CN' ? '安装包' : 'installer');
      expect(request).not.toHaveBeenCalled();
    }
  );
  it.each(
    (['en-US', 'zh-CN'] as const).flatMap((locale) =>
      [
        { mode: 'browser', matches: false, ios: false },
        { mode: 'standalone', matches: true, ios: false },
        { mode: 'ios-standalone', matches: false, ios: true }
      ].map((mode) => ({ locale, ...mode }))
    )
  )('shows the current window mode and removes its listener: $locale / $mode', async (mode) => {
    localePreferenceService().setLocale(mode.locale);
    const media = Object.assign(new EventTarget(), { matches: mode.matches });
    const addListener = vi.spyOn(media, 'addEventListener');
    const removeListener = vi.spyOn(media, 'removeEventListener');
    const matchMedia = vi.fn(() => media);
    vi.stubGlobal('window', { matchMedia });
    vi.stubGlobal('navigator', { standalone: mode.ios });
    const view = renderComponent(InteractiveSettingsContent, {
      section: 'about',
      webVersion: 'test-version',
      sessions: [],
      newPassword: '',
      changePassword: async () => false,
      passwordValidationError: '',
      loading: false,
      formatSessionTime: String,
      request: vi.fn(),
      quickPrompts: [],
      quickPromptsLoading: false,
      quickPromptsFailed: false,
      refreshQuickPrompts: async () => undefined
    });
    const labels =
      mode.locale === 'zh-CN'
        ? { label: '运行方式', browser: '浏览器标签页', standalone: 'PWA 独立窗口' }
        : { label: 'Display mode', browser: 'Browser tab', standalone: 'Standalone PWA window' };
    const displayMode = () => {
      const label = view.findAll('dt').find((node) => textContent(node) === labels.label)!;
      return label.parent!.children.find((node) => node.type === 'dd')!;
    };
    try {
      await flushComponent();
      expect(textContent(displayMode())).toBe(
        mode.matches || mode.ios ? labels.standalone : labels.browser
      );
      expect(matchMedia).toHaveBeenCalledWith('(display-mode: standalone)');
      media.matches = !media.matches;
      media.dispatchEvent(new Event('change'));
      await flushComponent();
      expect(textContent(displayMode())).toBe(
        media.matches || mode.ios ? labels.standalone : labels.browser
      );
    } finally {
      view.unmount();
    }
    expect(removeListener).toHaveBeenCalledWith('change', addListener.mock.calls[0]![1]);
  });

  it.each(['en-US', 'zh-CN'] as const)(
    'reports each failed color theme preference save and allows retry: %s',
    async (locale) => {
      localePreferenceService().setLocale(locale);
      const service = themePreferenceService();
      service.setTheme('dark');
      const setItem = vi.fn((key: string): void => {
        if (key === THEME_STORAGE_KEY) throw new Error('Storage unavailable');
      });
      vi.stubGlobal('localStorage', { getItem: () => 'dark', setItem });
      const view = renderComponent(InteractiveSettingsContent, {
        section: 'appearance',
        webVersion: 'test-version',
        sessions: [],
        newPassword: '',
        changePassword: async () => false,
        passwordValidationError: '',
        loading: false,
        formatSessionTime: String,
        request: vi.fn(),
        quickPrompts: [],
        quickPromptsLoading: false,
        quickPromptsFailed: false,
        refreshQuickPrompts: async () => undefined
      });
      try {
        const select = () =>
          view.findAll('MarSelect').find((node) => node.props['id'] === 'appearance-theme')!;
        expect(select().props['modelValue']).toBe('dark');
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          await trigger(select(), 'onUpdate:modelValue', 'daylight');
          expect(service.theme.value).toBe('dark');
          expect(select().props['modelValue']).toBe('dark');
          expect(showMessage).toHaveBeenCalledTimes(attempt);
          expect(showMessage).toHaveBeenLastCalledWith(
            commonMessages[locale].settings.storageFailed,
            'error'
          );
        }
        setItem.mockImplementation(() => undefined);
        await trigger(select(), 'onUpdate:modelValue', 'daylight');
        expect(setItem).toHaveBeenLastCalledWith(THEME_STORAGE_KEY, 'daylight');
        expect(select().props['modelValue']).toBe('daylight');
        expect(showMessage).toHaveBeenCalledTimes(2);
      } finally {
        view.unmount();
      }
    }
  );

  it.each([false, true])(
    'keeps loading panel content and caller attributes when busy=%s',
    async (loading) => {
      const app = createSSRApp({
        render: () =>
          h(
            MarLoadingPanel,
            {
              loading,
              variant: 'region',
              'aria-label': 'Page content',
              'element-loading-text': 'Loading content'
            },
            () => h('p', 'Retained page content')
          )
      });
      const html = await renderToString(app);
      expect(html).toContain(`aria-busy="${loading}"`);
      expect(html).toContain('aria-label="Page content"');
      expect(html).toContain('element-loading-text="Loading content"');
      expect(html).toContain('Retained page content');
    }
  );

  it.each(['en-US', 'zh-CN'] as const)(
    'preserves loaded quick prompts and leaves row actions available during reads: %s',
    async (locale) => {
      localePreferenceService().setLocale(locale);
      const app = createSSRApp(QuickPromptSettings, {
        prompts: [{ id: 'review', phrase: 'review', prompt: 'Review this change', updatedAt: 1 }],
        loading: true,
        failed: false,
        request: vi.fn(),
        refresh: async () => undefined
      });
      app.use(i18n);
      const html = await renderToString(app);
      expect(html).toContain('aria-busy="true"');
      expect(html).toContain('#review');
      expect(html).toContain('Review this change');
      expect(html).not.toContain(commonMessages[locale].quickPrompts.empty);
      expect(html.match(/<button\b[^>]*\bdisabled/gu)).toHaveLength(2);
      const row = html.match(/<li\b[^>]*>[\s\S]*?<\/li>/u)?.[0] ?? '';
      expect(row).toContain(commonMessages[locale].quickPrompts.edit);
      expect(row).toContain(commonMessages[locale].quickPrompts.remove);
      expect(row).not.toMatch(/<button\b[^>]*\bdisabled/u);
    }
  );

  it.each(['en-US', 'zh-CN'] as const)(
    'renders localized about, shortcuts and account without enterprise requests: %s',
    async (locale) => {
      localePreferenceService().setLocale(locale);
      const about = await render('about');
      expect(about.html).toContain('test-version');
      expect(about.html).toContain('THIRD_PARTY_NOTICES.txt');
      expect(about.html).not.toContain('Element Plus');
      expect(about.html).toContain(commonMessages[locale].settings.about);
      for (const component of [
        'Vue',
        'Fastify',
        'mysql2',
        'Nodemailer',
        'Web Push',
        'node-pty',
        'node-datachannel',
        'Playwright',
        'QuickJS',
        'MCP SDK',
        'ripgrep',
        'Universal Ctags',
        'Tabler Icons'
      ]) {
        expect(about.html).toContain(component);
      }
      expect(about.html).toContain(
        locale === 'zh-CN' ? '查看 Web 第三方许可声明' : 'View Web third-party notices'
      );
      expect(about.html).toContain(
        locale === 'zh-CN' ? '不是完整依赖清单' : 'not a complete dependency inventory'
      );
      expect(about.request).not.toHaveBeenCalled();
      const shortcuts = await render('shortcuts');
      expect(shortcuts.html).toContain(commonMessages[locale].keyboardShortcuts.saveEditor);
      expect(shortcuts.html).toContain(commonMessages[locale].keyboardShortcuts.platformHint);
      expect(shortcuts.html).toContain(
        commonMessages[locale].keyboardShortcuts.quickOpenWorkspaceFile
      );
      const groups = [
        ['workspace', 12, 'openRecentSessions'],
        ['files', 7, 'openCompanionPreview'],
        ['editing', 11, 'findInPreview'],
        ['composer', 10, 'saveQueuedMessage']
      ] as const;
      const sections = [
        ...shortcuts.html
          .replaceAll('&amp;', '&')
          .matchAll(
            /<section class="shortcut-group" aria-labelledby="shortcut-([^"]+)"[^>]*>([\s\S]*?)<\/section>/g
          )
      ];
      expect(sections).toHaveLength(groups.length);
      for (const [index, [group, count, example]] of groups.entries()) {
        expect(sections[index]?.[1]).toBe(group);
        expect(sections[index]?.[2]).toContain(commonMessages[locale].shortcutGroups[group]);
        expect(sections[index]?.[2]).toContain(commonMessages[locale].keyboardShortcuts[example]);
        expect(sections[index]?.[2]?.match(/<dd\b[^>]*>/g)).toHaveLength(count);
      }
      // App binding controls and compact action hints are not built-in reference rows.
      const {
        pasteAttachment,
        updated,
        configure,
        apps,
        separate,
        unset,
        local,
        page,
        global,
        paused,
        unavailable,
        record,
        hint,
        warning,
        invalid,
        inUse,
        failed,
        denied,
        recovering,
        busy,
        clearKey,
        applyKey,
        retryKey,
        cancelKey,
        actionHint,
        focusContentSearch,
        focusSessionHistorySearch,
        refreshGitChanges,
        toggleTerminal,
        queueMessage,
        platformHint,
        ...descriptions
      } = commonMessages[locale].keyboardShortcuts;
      const rows = sections.flatMap((section) =>
        [...section[2]!.matchAll(/<dd\b[^>]*>(.*?)<\/dd>/gs)].map((match) => match[1]!.trim())
      );
      expect(rows.sort()).toEqual(
        [
          ...Object.values(descriptions),
          commonMessages[locale].generated.conversationHeader.findInSession
        ].sort()
      );
      const account = await render('account');
      expect(account.html).not.toContain('oauth-bindings');
      expect(account.html).toContain('mar-icon-action');
      expect(account.html).toContain('account-actions');
      expect(account.request).not.toHaveBeenCalled();
      expect(account.html).toContain(
        locale === 'zh-CN' ? '当前账号：未知。' : 'Current account: Unknown.'
      );
    }
  );

  it.each([
    ['en-US', 'Current account: admin.', 'Current account: bob.'],
    ['zh-CN', '当前账号：admin。', '当前账号：bob。']
  ] as const)(
    'updates the signed-in username in account security: %s',
    async (locale, before, after) => {
      localePreferenceService().setLocale(locale);
      const props = reactive({
        section: 'account' as SettingsSection,
        username: 'admin',
        webVersion: 'test-version',
        sessions: [],
        newPassword: '',
        changePassword: async () => false,
        passwordValidationError: '',
        loading: false,
        formatSessionTime: String,
        request: vi.fn(),
        quickPrompts: [],
        quickPromptsLoading: false,
        quickPromptsFailed: false,
        refreshQuickPrompts: async () => undefined
      });
      const view = renderComponent(InteractiveSettingsContent, props);
      try {
        await flushComponent();
        expect(textContent(view.root)).toContain(before);
        props.username = 'bob';
        await flushComponent();
        expect(textContent(view.root)).toContain(after);
        expect(textContent(view.root)).not.toContain(before);
      } finally {
        view.unmount();
      }
    }
  );

  it.each(['en-US', 'zh-CN'] as const)(
    'shows developer risk guidance without authorizing a session: %s',
    async (locale) => {
      localePreferenceService().setLocale(locale);
      const result = await render('developer');
      expect(result.html).toContain(commonMessages[locale].miniApps.noTarget);
      const choice = {
        title: 'Review',
        target: { nodeId: 'node-a', conversationId: 'conversation-a' }
      };
      const activate = vi.fn();
      const confirm = vi.spyOn(MarMessageBox, 'confirm').mockRejectedValueOnce('cancel');
      vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
      try {
        await renderToString(
          createSSRApp(
            defineComponent({
              async setup() {
                const permissions = operatorPermissions(
                  ref('account'),
                  ref([choice]),
                  ref('workbench'),
                  ref(false),
                  activate
                );
                await permissions.enable(choice);
                return () => h('div');
              }
            })
          )
        );
        expect(confirm).toHaveBeenCalledWith(
          expect.stringContaining(commonMessages[locale].miniApps.operatorRisk),
          commonMessages[locale].miniApps.allowDebug,
          expect.objectContaining({ type: 'danger' })
        );
        expect(activate).not.toHaveBeenCalled();
      } finally {
        confirm.mockRestore();
      }
      expect(result.request).not.toHaveBeenCalled();
    }
  );

  it('renders the host identity extension only in account settings', async () => {
    const slots = { 'account-identity': () => h('aside', 'identity-extension') };
    const account = await render('account', slots);
    expect(account.html).toContain('identity-extension');
    const appearance = await render('appearance', slots);
    expect(appearance.html).not.toContain('identity-extension');
    expect(appearance.request).not.toHaveBeenCalled();
  });

  it.each(['en-US', 'zh-CN'] as const)(
    'renders quick prompt and personal instruction sections with public messages: %s',
    async (locale) => {
      localePreferenceService().setLocale(locale);
      const prompts = await render('quick-prompts');
      expect(prompts.html).toContain(commonMessages[locale].quickPrompts.title);
      const instructions = await render('personal-instructions');
      expect(instructions.html).toContain('MAR Agent');
      expect(instructions.html).toContain(commonMessages[locale].personalInstructions.scopeHelp);
      expect(instructions.html).not.toContain('personalInstructions.title');
    }
  );
});
