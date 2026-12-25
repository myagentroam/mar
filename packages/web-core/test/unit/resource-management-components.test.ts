import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSSRApp, defineComponent, h, provide } from 'vue';
import { renderToString } from 'vue/server-renderer';
import ResourcePanel from '../../src/view/settings/ResourceManagementPanel.vue?unit-render';
import NodePage from '../../src/view/settings/NodeManagementPage.vue?unit-render';
import WorkspacePage from '../../src/view/settings/WorkspaceManagementPage.vue?unit-render';
import { i18n } from '../../src/service/locale-preference-service.js';
import { commonMessages } from '../../src/i18n/messages.js';
import { DOCUMENTATION_AVAILABLE_KEY } from '../../src/service/documentation-availability.js';
import {
  flushComponent,
  renderComponent,
  textContent,
  trigger
} from './support/component-renderer.js';

const originalLocale = i18n.global.locale.value;
afterEach(() => {
  vi.unstubAllGlobals();
  i18n.global.locale.value = originalLocale;
});

function resourcePage(nodes: readonly object[]) {
  return {
    nodes: nodes.map((node, index) => ({
      id: `node-${index}`,
      ownership: { ownerType: 'PERSONAL' },
      ...node
    })),
    workspaces: [],
    page: 1,
    pageSize: 20,
    total: nodes.length,
    hasMore: false
  };
}
describe('Public resource management', () => {
  it.each(['en-US', 'zh-CN'] as const)(
    'renders upgrade facts without claiming unconfirmed acceptance in %s',
    async (locale) => {
      vi.stubGlobal('window', {
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        location: { search: '', href: 'http://localhost/console' }
      });
      i18n.global.locale.value = locale;
      const messages = commonMessages[locale].generated.resourceSharingPage;
      const now = Date.now();
      const base = {
        attemptId: 'attempt',
        targetVersion: '1.2.3',
        installed: false,
        targetOnline: false,
        createdAt: now,
        updatedAt: now
      };
      const rows = [
        {
          nodeId: 'a',
          upgradeProgress: { ...base, state: 'WAITING_FOR_RUNS', requestAccepted: false }
        },
        {
          nodeId: 'b',
          upgradeProgress: {
            ...base,
            state: 'UPGRADING',
            step: 'WAITING_FOR_ONLINE',
            installed: true,
            lastReportReceivedAt: now
          }
        },
        { nodeId: 'c', upgradeProgress: { ...base, state: 'UPGRADING', step: 'INSTALLING' } },
        { nodeId: 'd', upgradeProgress: { ...base, state: 'WAITING_FOR_RUNS' } },
        {
          nodeId: 'e',
          connected: true,
          metadata: { upgrade: { state: 'WAITING_FOR_RUNS', activeRunCount: 123 } }
        },
        {
          nodeId: 'f',
          connected: true,
          upgradeProgress: null,
          metadata: { upgrade: { state: 'WAITING_FOR_RUNS', activeRunCount: 456 } }
        }
      ];
      const view = renderComponent(NodePage, {
        request: async <T>() =>
          resourcePage(rows.map(({ nodeId, ...row }) => ({ id: nodeId, ...row }))) as T,
        writable: true,
        nodeUpgradeProgress: { d: { ...base, state: 'SUCCEEDED', updatedAt: now + 1 }, e: null }
      });
      try {
        await flushComponent();
        const text = textContent(view.findAll('MarTable')[0]!);
        expect(text).toContain(messages.upgradePendingConfirmation);
        expect(text).toContain(messages.upgradeInProgressOnline);
        expect(text).not.toContain(messages.upgradeWaitingLong);
        expect(text).toContain(messages.upgradeProgressInterrupted);
        expect(text).toContain(messages.upgradeCompleted);
        expect(text).toContain('1.2.3');
        expect(text).not.toContain('123');
        expect(text).toContain('456');
      } finally {
        view.unmount();
      }
    }
  );
  it('accepts resource extensions without requiring enterprise identity', () => {
    expect(ResourcePanel).toHaveProperty('props.registrationBody');
    expect(ResourcePanel).toHaveProperty('props.detailsExtension');
    for (const field of ['role', 'edition', 'ownerOrganizationId'])
      expect(ResourcePanel).not.toHaveProperty(['props', field]);
  });
  it.each([false, true])(
    'shows a busy registration form and a key receipt with documentation=%s',
    async (documentationAvailable) => {
      vi.stubGlobal('window', {
        location: { href: 'https://console.example.com/console' },
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
      });
      i18n.global.locale.value = 'en-US';
      let complete!: (result: { token: string }) => void;
      const registration = new Promise<{ token: string }>((resolve) => {
        complete = resolve;
      });
      const request = vi.fn(async (path: string) => {
        if (path === '/api/node-registration-tokens') return registration;
        if (path.startsWith('/api/resources?'))
          return { nodes: [], workspaces: [], page: 1, pageSize: 20, total: 0, hasMore: false };
        throw new Error(`Unexpected request: ${path}`);
      });
      const view = renderComponent(
        defineComponent({
          setup() {
            provide(DOCUMENTATION_AVAILABLE_KEY, documentationAvailable);
            return () => h(NodePage, { request, writable: true });
          }
        })
      );
      const buttons = (label: string) =>
        view
          .findAll('MarButton')
          .find((node) => textContent(node).trim().toLowerCase() === label.toLowerCase())!;
      try {
        await flushComponent();
        await trigger(buttons('Register Node'), 'onClick');
        const form = view.findAll('MarForm')[0]!;
        const input = view.findAll('MarInput').find((node) => node.props['maxlength'] === '128')!;
        await trigger(input, 'onUpdate:modelValue', '  Fixture Node  ');
        expect(view.findAll('MarDialog')).toHaveLength(1);
        expect(view.findAll('MarLink')).toHaveLength(0);
        const submit = buttons('Create registration key');
        expect(submit.props.nativeType).toBe('submit');
        expect(submit.props.form).toBe(form.props.id);
        const saving = trigger(form, 'onSubmit', { preventDefault: vi.fn() });
        try {
          await flushComponent();
          expect(submit.props['loading']).toBe(true);
          expect(form.props['disabled']).toBe(true);
          expect(view.findAll('MarDialog')[0]!.props['doing']).toBe(true);
          expect(request).toHaveBeenCalledWith('/api/node-registration-tokens', {
            method: 'POST',
            body: JSON.stringify({ displayName: 'Fixture Node' })
          });
        } finally {
          complete({ token: 'fixture-registration-key' });
          await saving;
        }
        expect(view.findAll('MarForm')).toHaveLength(0);
        expect(textContent(view.root)).toContain('fixture-registration-key');
        expect(textContent(view.root)).toContain(
          commonMessages['en-US'].generated.resourceSharingPage.registrationTokenInstructions
        );
        expect(view.findAll('MarLink')).toHaveLength(documentationAvailable ? 1 : 0);
        if (documentationAvailable)
          expect(view.findAll('MarLink')[0]?.props['href']).toContain(
            '/deployment/node-installation'
          );
        await trigger(view.findAll('MarDialog')[0]!, 'onUpdate:modelValue', false);
        expect(view.findAll('MarDialog')).toHaveLength(0);
        expect(textContent(view.root)).not.toContain('fixture-registration-key');
      } finally {
        view.unmount();
      }
    }
  );
  it.each(['en-US', 'zh-CN'] as const)(
    'uses consistent user-facing registration wording in %s',
    (locale) => {
      const messages = commonMessages[locale].generated.resourceSharingPage;
      const label = locale === 'zh-CN' ? '注册密钥' : 'Registration key';
      expect(messages.registrationTokenLabel).toBe(label);
      expect(messages.registrationTokenCreated).toContain(label);
      expect(messages.registrationTokenInstructions).not.toMatch(
        /registrationToken|\bNode\b|\bKey\b|令牌/u
      );
      expect(messages.createOneTimeRegistrationToken).not.toMatch(/一次性|one-time|token/u);
    }
  );
  it.each(['en-US', 'zh-CN'] as const)(
    'renders the current Node application version and unknown fallback only for Nodes in %s',
    async (locale) => {
      vi.stubGlobal('window', {
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        location: { search: '', href: 'http://localhost/console' }
      });
      i18n.global.locale.value = locale;
      const messages = commonMessages[locale].generated;
      const rows = [
        { nodeAppVersion: '0.10.24', nodeVersion: 'v22.20.0' },
        { nodeVersion: 'v22.20.0' }
      ];
      for (const component of [NodePage, WorkspacePage]) {
        const request = vi.fn(async <T>() => resourcePage(component === NodePage ? rows : []) as T);
        const view = renderComponent(component, { request, writable: true });
        try {
          await flushComponent();
          const text = textContent(view.findAll('MarTable')[0]!);
          if (component === NodePage) {
            expect(text).toContain(messages.resourceSharingPage.currentVersion);
            expect(text).toContain('0.10.24');
            expect(text).toContain(messages.nodeDetailsDialogs.unknown);
            expect(text.indexOf(messages.resourceSharingPage.currentVersion)).toBeLessThan(
              text.indexOf(messages.resourceSharingPage.upgradeStatus)
            );
          } else {
            expect(text).not.toContain(messages.resourceSharingPage.currentVersion);
            expect(text).not.toContain('0.10.24');
          }
          expect(text).not.toContain('v22.20.0');
        } finally {
          view.unmount();
        }
      }
    }
  );
  it.each(['en-US', 'zh-CN'] as const)(
    'renders personal node and workspace entry points in %s',
    async (locale) => {
      vi.stubGlobal('window', {
        matchMedia: () => ({ matches: false }),
        location: { search: '', href: 'http://localhost/console' }
      });
      i18n.global.locale.value = locale;
      for (const [name, required] of [
        ['ResourceManagementPanel', 'generated.resourceSharingPage.registerNode'],
        ['ResourceManagementFilters', 'generated.resourceSharingPage.keyword']
      ] as const) {
        const source = readFileSync(
          new URL(`../../src/view/settings/${name}.vue`, import.meta.url),
          'utf8'
        );
        const keys = new Set(
          Array.from(source.matchAll(/translate\(\s*['"]([^'"]+)['"]/gu), (match) => match[1]!)
        );
        expect(keys, name).toContain(required);
        for (const key of keys) expect(i18n.global.te(key, locale), key).toBe(true);
      }
      for (const component of [NodePage, WorkspacePage]) {
        const request = vi.fn(async <T>() => ({}) as T);
        const app = createSSRApp({ render: () => h(component, { request, writable: true }) });
        app.use(i18n);
        app.directive('tooltip', { getSSRProps: () => ({}) });
        const html = await renderToString(app);
        const labels = commonMessages[locale].generated.resourceSharingPage;
        expect(html).toContain(labels.keyword);
        expect(html.includes(labels.registerNode)).toBe(component === NodePage);
        expect(html).not.toMatch(/organization|enterprise|组织|企业|授权/u);
        expect(request).not.toHaveBeenCalled();
      }
    }
  );
});
