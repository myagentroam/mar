import type { ConversationHostingCapability } from '@myagentroam/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import RuntimeEnvironment from '../../src/view/settings/NodeRuntimeEnvironment.vue';
import WorkspaceGitSettings from '../../src/view/settings/WorkspaceGitSettings.vue';
import HostingDetails from '../../src/view/settings/HostingNodeDetailsDialogs.vue?unit-render';
import UnitDetails from '../../src/view/settings/NodeDetailsDialogs.vue?unit-render';
import UnitRuntimeEnvironment from '../../src/view/settings/NodeRuntimeEnvironment.vue?unit-render';
import UnitWorkspaceGitSettings from '../../src/view/settings/WorkspaceGitSettings.vue?unit-render';
import { i18n } from '../../src/service/locale-preference-service.js';
import { commonMessages } from '../../src/i18n/messages.js';
import {
  flushComponent,
  renderComponent,
  textContent,
  trigger
} from './support/component-renderer.js';

const originalLocale = i18n.global.locale.value;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  i18n.global.locale.value = originalLocale;
});
describe('Public resource details', () => {
  it.each([true, false])(
    'keeps Computer Use settings independent of automatic desktop availability (%s)',
    async (available) => {
      vi.stubGlobal('HTMLElement', class {});
      vi.stubGlobal('window', {
        location: { search: '', href: 'http://fixture/console' },
        history: { replaceState() {} },
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        addEventListener() {},
        removeEventListener() {}
      });
      i18n.global.locale.value = 'en-US';
      const computerUse = { apiVersion: 3, enabled: false };
      const enabled = { ...computerUse, enabled: true };
      const remoteDesktop = available
        ? {
            apiVersion: 1,
            available: true,
            nodeGeneration: 'generation-1',
            backend: 'TIGERVNC_X0',
            supportsView: true,
            supportsControl: true,
            supportsMultiDisplay: false,
            supportsUnicodePaste: false,
            transports: ['DIRECT', 'RELAY']
          }
        : {
            apiVersion: 1,
            available: false,
            nodeGeneration: 'generation-1',
            reasonCode: 'DESKTOP_UNAVAILABLE'
          };
      const changed = vi.fn();
      const request = vi.fn(
        async <T>(path: string) =>
          (path.includes('/computer-use/') ? { capability: enabled } : { secrets: [] }) as T
      );
      const view = renderComponent(UnitDetails, {
        request,
        nodeOpen: true,
        workspaceOpen: false,
        usageOpen: false,
        node: {
          id: 'node-1',
          label: 'Node',
          connected: true,
          manageable: true,
          metadata: { desktopSession: available ? 'UNAVAILABLE' : 'AVAILABLE' },
          capabilities: { computerUse, remoteDesktop }
        },
        usageDisabledReason: () => '',
        onComputerUseChanged: changed
      });
      try {
        await flushComponent();
        const controls = view.findAll('input').filter((input) => input.props['role'] === 'switch');
        expect(controls).toHaveLength(1);
        expect(view.findAll('MarDescriptionsItem').map((item) => item.props['label'])).toContain(
          commonMessages['en-US'].generated.nodeDetailsDialogs.computerUse
        );
        expect(textContent(view.root)).not.toContain('Remote Desktop');
        const desktopRow = view
          .findAll('div')
          .find((row) => String(row.props['class']).includes('runtime-desktop-session'))!;
        expect(textContent(desktopRow)).toBe(
          available ? 'Desktop SessionNot accessible' : 'Desktop SessionAvailable'
        );
        expect(controls[0]!.props['checked']).toBe(false);
        expect(controls[0]!.props['aria-label']).toBe('Computer Use');
        await trigger(controls[0]!, 'onChange', { currentTarget: { checked: true } });
        await flushComponent();
        const toggle = view.findAll('input').find((input) => input.props['role'] === 'switch')!;
        expect(toggle.props['checked']).toBe(true);
        expect(request).toHaveBeenCalledWith('/api/management/nodes/node-1/computer-use/enable', {
          method: 'POST',
          body: JSON.stringify({ enabled: true })
        });
        expect(changed).toHaveBeenCalledWith(enabled);
        expect(request.mock.calls.every(([path]) => !path.includes('/remote-desktop/'))).toBe(true);
        expect(remoteDesktop.available).toBe(available);
      } finally {
        view.unmount();
      }
    }
  );
  it('delegates hosting actions to the hosting extension', () => {
    expect(UnitDetails).toHaveProperty('props.ownershipTypeLabel');
    expect(UnitDetails).not.toHaveProperty('props.ownerOrganizationId');
    expect(UnitDetails).toHaveProperty('emits', expect.arrayContaining(['refreshNode']));
    for (const event of ['enableHosting', 'disableHosting']) {
      expect(HostingDetails).toHaveProperty('emits', expect.arrayContaining([event]));
      expect(UnitDetails).not.toHaveProperty('emits', expect.arrayContaining([event]));
    }
  });
  it('renders hosting controls without leaking hosting props to the base dialog', async () => {
    const warnings = vi.spyOn(console, 'warn');
    const enable = vi.fn();
    const view = renderComponent(HostingDetails, {
      request: vi.fn(async () => ({ secrets: [] })),
      nodeOpen: true,
      workspaceOpen: false,
      usageOpen: false,
      node: {
        id: 'node-1',
        label: 'Fixture Node',
        platform: 'linux',
        connected: true,
        disabled: false
      },
      usageDisabledReason: () => '',
      hosting: {
        enabled: false,
        changing: false,
        canEnable: true,
        canDisable: false,
        hint: 'Ready to host'
      },
      hostingCapability: {
        state: 'DISABLED',
        apiVersion: 1,
        acceptsNewConversations: false,
        supportsExistingConversations: false,
        capacity: 'AVAILABLE'
      } satisfies ConversationHostingCapability,
      onEnableHosting: enable
    });
    try {
      await flushComponent();
      expect(textContent(view.root)).toContain('Ready to host');
      const label = i18n.global.t('conversationHostingEnablement.enable');
      await trigger(
        view.findAll('MarButton').find((button) => textContent(button).trim() === label)!,
        'onClick'
      );
      expect(enable).toHaveBeenCalledOnce();
      expect(warnings).not.toHaveBeenCalled();
    } finally {
      view.unmount();
    }
  });
  it('renders public detail extension slots and forwards capability refresh', async () => {
    vi.stubGlobal('HTMLElement', class {});
    vi.stubGlobal('window', {
      location: { search: '', href: 'http://fixture/console' },
      history: { replaceState() {} },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {}
    });
    i18n.global.locale.value = 'en-US';
    const request = vi.fn(
      async <T>() => ({ secrets: [], page: 1, pageSize: 20, total: 0, hasMore: false }) as T
    );
    const refreshNode = vi.fn();
    const view = renderComponent(
      UnitDetails,
      {
        request,
        nodeOpen: true,
        workspaceOpen: false,
        usageOpen: false,
        node: {
          id: 'node-1',
          label: 'Fixture Node',
          connected: true,
          manageable: true,
          nodeAppVersion: '0.10.1',
          metadata: {
            runtimeCommands: [
              { id: 'git', command: 'git', available: true, version: '2.45', path: '/usr/bin/git' }
            ]
          }
        },
        nodeRefreshable: true,
        nodeRefreshing: true,
        usageDisabledReason: () => '',
        onRefreshNode: refreshNode
      },
      {
        'node-properties': ({ node }: { node: { id: string } }) =>
          h('p', `Host node property ${node.id}`),
        'node-sections': ({ node }: { node: { id: string } }) =>
          h('p', `Host node section ${node.id}`)
      }
    );
    try {
      await flushComponent();
      expect(textContent(view.root)).toContain('Host node property node-1');
      expect(textContent(view.root)).toContain('Host node section node-1');
      expect(textContent(view.root)).toContain('/usr/bin/git');
      expect(request).toHaveBeenCalledWith('/api/environment-secrets?nodeId=node-1');
      const refresh = view
        .findAll('MarButton')
        .find((button) => textContent(button).trim() === 'Refresh capabilities')!;
      expect(refresh.props['loading']).toBe(true);
      await trigger(refresh, 'onClick');
      expect(refreshNode).toHaveBeenCalledOnce();
    } finally {
      view.unmount();
    }
  });

  it('disables the idle-upgrade preference while the enterprise license is frozen', async () => {
    vi.stubGlobal('HTMLElement', class {});
    vi.stubGlobal('window', {
      location: { search: '', href: 'http://fixture/console' },
      history: { replaceState() {} },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {}
    });
    i18n.global.locale.value = 'en-US';
    const request = vi.fn(
      async <T>() => ({ secrets: [], page: 1, pageSize: 20, total: 0, hasMore: false }) as T
    );
    const view = renderComponent(UnitDetails, {
      request,
      nodeOpen: true,
      workspaceOpen: false,
      usageOpen: false,
      idleUpgradeAdmin: true,
      idleUpgradeFrozen: true,
      node: {
        id: 'node-1',
        label: 'Fixture Node',
        connected: true,
        manageable: true,
        idleUpgradeEnabled: true
      },
      usageDisabledReason: () => ''
    });
    try {
      await flushComponent();
      const preference = view
        .findAll('input')
        .filter((input) => input.props['role'] === 'switch')
        .at(-1)!;
      // A frozen license keeps the preference visible but forbids the write.
      expect(preference.props['disabled']).toBe(true);
    } finally {
      view.unmount();
    }
  });
  it('renders capability refresh independently of reported command rows', async () => {
    i18n.global.locale.value = 'en-US';
    const refresh = vi.fn();
    const view = renderComponent(UnitRuntimeEnvironment, {
      connected: true,
      refreshable: true,
      refreshing: true,
      onRefresh: refresh
    });
    try {
      await flushComponent();
      expect(textContent(view.root)).toContain(
        commonMessages['en-US'].generated.nodeRuntimeEnvironment.commandsNotReported
      );
      expect(textContent(view.root)).toContain('Not confirmed');
      const root = view.findAll('div')[0]!;
      expect(root.props['class']).toContain('runtime-environment--refreshable');
      const action = view
        .findAll('MarButton')
        .find((button) => textContent(button).trim() === 'Refresh capabilities')!;
      expect(action.props['loading']).toBe(true);
      await trigger(action, 'onClick');
      expect(refresh).toHaveBeenCalledOnce();
    } finally {
      view.unmount();
    }
  });
  it.each(['zh-CN', 'en-US'] as const)(
    'interpolates an upgrade target and explains the Server version ceiling in %s',
    (locale) => {
      i18n.global.locale.value = locale;
      const targetVersion = '1.2.3-fixture';
      const message = i18n.global.t(
        'generated.resourceSharingPage.upgradeToLimitedByTheLatestStable',
        { value0: targetVersion }
      );
      expect(message).toContain(targetVersion);
      expect(message).not.toContain('{value0}');
      expect(message).toMatch(/Server/u);
      expect(message).toMatch(/npm/u);
      expect(message).toMatch(
        locale === 'zh-CN' ? /不高于|不超过/u : /no newer than|not exceeding|at most/iu
      );
      expect(message).toMatch(locale === 'zh-CN' ? /稳定/u : /stable/iu);
    }
  );
  it('keeps Workspace Git settings concise without stale message keys', async () => {
    i18n.global.locale.value = 'en-US';

    const request = vi.fn(
      async <T>() => ({ preserveGitConfig: false, includeParentRepository: true }) as T
    );
    const view = renderComponent(UnitWorkspaceGitSettings, {
      request,
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      connected: true,
      writable: true
    });
    try {
      await flushComponent();
      expect(textContent(view.root)).toContain(commonMessages['en-US'].personalGit.workspaceTitle);
      expect(textContent(view.root)).toContain(commonMessages['en-US'].personalGit.preserve);
      expect(textContent(view.root)).toContain(commonMessages['en-US'].personalGit.includeParent);
      expect(view.findAll('p')).toHaveLength(0);
      expect(textContent(view.root)).not.toContain('personalGit.workspaceScope');
      expect(textContent(view.root)).not.toContain('personalGit.appliesLater');
      expect(view.findAll('MarCheckbox')).toHaveLength(2);
      const controls = view
        .findAll('div')
        .find((element) => element.props['class'] === 'workspace-git-controls');
      expect(controls).toBeDefined();
      await trigger(view.findAll('MarCheckbox')[0]!, 'onUpdate:modelValue', true);
      await trigger(view.findAll('MarCheckbox')[1]!, 'onUpdate:modelValue', false);
      const save = view
        .findAll('MarButton')
        .find((button) => textContent(button).trim() === commonMessages['en-US'].personalGit.save)!;
      await trigger(save, 'onClick');
      expect(request).toHaveBeenLastCalledWith(
        '/api/workspaces/workspace-1/git-policy?nodeId=node-1',
        {
          method: 'PUT',
          cache: 'no-store',
          body: JSON.stringify({ preserveGitConfig: true, includeParentRepository: false })
        }
      );
    } finally {
      view.unmount();
    }
  });
  it.each(['en-US', 'zh-CN'] as const)(
    'renders the Workspace Git save action with an icon and text in %s',
    async (locale) => {
      i18n.global.locale.value = locale;
      const app = createSSRApp({
        render: () =>
          h(WorkspaceGitSettings, {
            request: async <T>() =>
              ({ preserveGitConfig: false, includeParentRepository: true }) as T,
            nodeId: 'node-1',
            workspaceId: 'workspace-1',
            connected: true,
            writable: true
          })
      });
      // Tooltip layout is browser-only; SSR has no tooltip output.
      app.directive('tooltip', {});
      app.use(i18n);
      const html = await renderToString(app);
      const save = html
        .match(/<button\b[^>]*>[\s\S]*?<\/button>/gu)
        ?.find((button) => button.includes(commonMessages[locale].personalGit.save));
      expect(save).toContain('<svg');
      expect(save).toContain('disabled');
      expect(html).not.toContain('<p ');
    }
  );
  it.each(['en-US', 'zh-CN'] as const)(
    'renders node, workspace and usage dialogs independently in %s',
    async (locale) => {
      vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
      i18n.global.locale.value = locale;
      const request = vi.fn(async (_path: string) => ({ overrides: [] }));
      const view = renderComponent(UnitDetails, {
        request: async <T>(path: string) => (await request(path)) as T,
        nodeOpen: true,
        workspaceOpen: true,
        usageOpen: true,
        node: {
          id: 'node-1',
          label: 'Public Node',
          connected: true,
          manageable: false,
          nodeAppVersion: '0.9.63',
          capabilities: { codex: { available: true, version: '1.0' } }
        },
        workspace: {
          id: 'workspace-1',
          label: 'Public Workspace',
          path: '/workspace',
          kind: 'DIRECTORY'
        },
        usage: {
          runner: 'codex',
          windows: [{ id: 'five_hour', label: '5 hours', usedPercentage: 25, resetsAt: null }],
          fetchedAt: 1,
          cached: false
        },
        usageDisabledReason: () => ''
      });
      try {
        const text = textContent(view.root);
        expect(view.findAll('MarDialog')).toHaveLength(3);
        expect(text).toContain('Public Node');
        expect(text).toContain('Public Workspace');
        expect(text).toContain('25%');
        expect(text).not.toMatch(/组织|企业|托管/iu);
        // Node details read the server-filtered override list even in read-only mode.
        expect(request.mock.calls).toEqual([['/api/connectors/nodes/node-1/overrides']]);
      } finally {
        view.unmount();
      }
    }
  );
  it('shows only structurally valid runtime command rows', async () => {
    const app = createSSRApp({
      render: () =>
        h(RuntimeEnvironment, {
          connected: true,
          metadata: {
            runtimeCommands: [
              { id: 'git', command: 'git', available: true, version: '2.45', path: '/usr/bin/git' },
              { id: 'unknown', command: 'invalid-entry', available: true },
              { id: 'pip', command: 'bad-version', available: true, version: 42 }
            ]
          }
        })
    });
    app.directive('tooltip', {});
    app.use(i18n);
    const html = await renderToString(app);
    expect(html).toContain('/usr/bin/git');
    expect(html).not.toContain('invalid-entry');
    expect(html).not.toContain('bad-version');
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
