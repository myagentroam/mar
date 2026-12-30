import EnterpriseConnectors from '../../src/view/settings/ConnectorManagementPage.vue?unit-render';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { translate } from '../../src/service/locale-preference-service.js';
import { MarMessageBox } from '../../../../packages/web-core/src/service/message-box-service.js';
import { createSSRApp, defineComponent, h, ref, type Component } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { createResourceHostingService } from '../../src/service/resource-hosting-service.js';
import ResourceGrantExtension from '../../src/view/settings/ResourceGrantExtension.vue?unit-render';
import ModelGrantExtension from '../../src/view/settings/ModelGrantExtension.vue?unit-render';
import ConnectorGrantExtension from '../../src/view/settings/ConnectorGrantExtension.vue?unit-render';
import EnvironmentSecretManager from '../../src/view/settings/EnvironmentSecretManager.vue?unit-render';
import OAuthManagementPage from '../../src/view/settings/OAuthManagementPage.vue?unit-render';
import EnterpriseNodeDetails from '../../src/view/settings/NodeDetailsDialogs.vue?unit-render';
import EnterpriseUserManagementPage from '../../src/view/settings/EnterpriseUserManagementPage.vue?unit-render';
import OrganizationManagementPage from '../../src/view/settings/OrganizationManagementPage.vue?unit-render';
import EnterpriseModels from '../../src/view/settings/MarAgentModelManagementPage.vue?unit-render';
import EnterpriseResources from '../../src/view/settings/ResourceManagementPanel.vue?unit-render';
import EnterpriseSkillCenter from '../../src/view/skill/SkillCenterPage.vue?unit-render';
import ResourceManagementFilters from '../../src/view/settings/ResourceManagementFilters.vue?unit-render';
import WorkspaceRegistrationPicker from '../../src/view/workspace/WorkspaceRegistrationPicker.vue?unit-render';
import { i18n } from '../../../../packages/web-core/src/service/locale-preference-service.js';
import {
  flushComponent,
  renderComponent,
  textContent,
  trigger
} from '../../../../packages/web-core/test/unit/support/component-renderer.js';

vi.mock(
  '@myagentroam/mar-ui/select',
  () => import('../../../../packages/web-core/test/unit/support/mar-select-stub.js')
);

const originalLocale = i18n.global.locale.value;
const organizations = [
  { id: 1, name: 'Engineering', parentOrganizationId: null },
  { id: 2, name: 'Research', parentOrganizationId: 1 },
  { id: 3, name: 'Platform', parentOrganizationId: 2 },
  { id: 9, name: 'Operations', parentOrganizationId: null }
];

beforeEach(() => {
  i18n.global.locale.value = 'en-US';
  vi.stubGlobal('HTMLElement', class {});
  vi.stubGlobal('window', {
    location: {
      search: '',
      href: 'https://console.example.test/console',
      origin: 'https://console.example.test'
    },
    history: { replaceState: vi.fn() },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  i18n.global.locale.value = originalLocale;
});

function button(view: ReturnType<typeof renderComponent>, label: string) {
  const found = view.findAll('MarButton').find((node) => textContent(node).trim() === label);
  expect(found).toBeDefined();
  return found!;
}

describe('Enterprise management components', () => {
  it.each([
    ['NODE', true],
    ['NODE', false],
    ['WORKSPACE', true],
    ['WORKSPACE', false]
  ] as const)(
    'keeps %s removal after organization grants when writable=%s',
    async (resourceType, writable) => {
      const rows = [
        {
          id: 'organization-node',
          nodeId: 'organization-node',
          workspaceId: 'organization-workspace',
          displayName: 'Organization resource',
          ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 2 }
        },
        {
          id: 'personal-node',
          nodeId: 'personal-node',
          workspaceId: 'personal-workspace',
          displayName: 'Personal resource',
          ownership: { ownerType: 'PERSONAL', ownerUserId: 7 }
        }
      ];
      const request = vi.fn(async (path: string) => {
        if (path === '/api/organizations') return { organizations };
        if (path === '/api/enterprise/users') return { users: [] };
        if (path.startsWith('/api/resources?'))
          return {
            nodes: resourceType === 'NODE' ? rows : [],
            workspaces: resourceType === 'WORKSPACE' ? rows : [],
            page: 1,
            pageSize: 20,
            total: rows.length,
            hasMore: false
          };
        throw new Error(`Unexpected fixture request: ${path}`);
      });
      const view = renderComponent(EnterpriseResources, {
        request,
        writable,
        resourceType,
        edition: 'ENTERPRISE',
        role: 'ADMIN'
      });
      try {
        await flushComponent();
        const all = view.findAll('input').find((node) => node.props.value === 'ALL')!;
        await trigger(all, 'onChange');
        await flushComponent();
        expect(request.mock.calls.some(([path]) => path.includes('management=all'))).toBe(true);
        const actionRows = view
          .findAll('div')
          .filter((node) => node.props['class'] === 'mar-row-actions');
        expect(actionRows).toHaveLength(2);
        for (const [index, actionRow] of actionRows.entries()) {
          const actions = view.findAll('MarButton').filter((node) => node.parent === actionRow);
          expect(actions.map((node) => textContent(node).trim())).toEqual(
            index === 0 ? ['Edit', 'Grant', 'Delete'] : ['Edit', 'Delete']
          );
          expect(actions.every((node) => node.props['disabled'] === !writable)).toBe(true);
          expect(actions.at(-1)?.props['type']).toBe('danger');
        }
        expect(request.mock.calls.every(([path]) => !path.startsWith('/api/resource-grants'))).toBe(
          true
        );
      } finally {
        view.unmount();
      }
    }
  );

  it.each([
    ['ADMIN', 'Fixture organization'],
    ['ORG_ADMIN', 'Fixture organization'],
    ['ORG_ADMIN', undefined],
    ['MEMBER', undefined]
  ] as const)(
    'projects personal model management and scoped ownership for enterprise %s (organization name: %s)',
    async (role, organizationName) => {
      const request = vi.fn(async (path: string) => {
        if (path === '/api/organizations')
          return {
            organizations: organizationName
              ? [{ id: 2, name: organizationName, parentOrganizationId: null }]
              : []
          };
        if (path === '/api/admin/mar-agent/models' || path === '/api/mar-agent/models')
          return {
            models: [
              {
                id: 'visible-model',
                name: 'Scoped fixture model',
                protocol: 'OPENAI_RESPONSES',
                baseUrl: 'https://models.invalid/v1',
                modelId: 'fixture-model',
                contextWindowTokens: 128_000,
                maxOutputTokens: 16_000,
                inputCapabilities: ['TEXT'],
                outputCapabilities: ['TEXT'],
                reasoningEfforts: ['medium', 'high'],
                conversationModel: true,
                hostedWebSearch: false,
                responsesTransport: 'HTTP2',
                defaultReasoningEffort: 'medium',
                titleGeneration: false,
                codeMode: false,
                enabled: true,
                sortOrder: 0,
                ownership:
                  role === 'MEMBER'
                    ? { ownerType: 'PERSONAL', ownerUserId: 7 }
                    : { ownerType: 'ORGANIZATION', ownerOrganizationId: 2 },
                access: 'PUBLIC'
              }
            ]
          };
        if (path === '/api/admin/mar-agent/codex-credentials') return { credentials: [] };
        throw new Error(`Unexpected fixture request: ${path}`);
      });
      const view = renderComponent(EnterpriseModels, {
        request,
        writable: true,
        nodes: [],
        edition: 'ENTERPRISE',
        role,
        organizationId: 2
      });
      try {
        await flushComponent();
        if (role === 'MEMBER') expect(request).not.toHaveBeenCalledWith('/api/organizations');
        else expect(request).toHaveBeenCalledWith('/api/organizations');
        const organization = view
          .findAll('input')
          .find((node) => node.props.value === 'ORGANIZATION');
        if (role === 'MEMBER') expect(organization).toBeUndefined();
        else {
          expect(organization!.props.checked).toBe(false);
          expect(textContent(view.root)).not.toContain('Scoped fixture model');
          await trigger(organization!, 'onChange');
        }
        const modelTable = view
          .findAll('MarTable')
          .find((node) => (node.props['data'] as unknown[])?.length === 1)!;
        await trigger(modelTable, 'onRowClick', (modelTable.props['data'] as unknown[])[0]);
        expect(textContent(view.findAll('MarDialog')[0]!)).toContain(
          role === 'MEMBER'
            ? i18n.global.t('marAgentModels.codexCredentialScopePersonal')
            : i18n.global.t('marAgentModels.codexCredentialScopeOrganization', {
                value0: organizationName ?? '2'
              })
        );
        await trigger(view.findAll('MarDialog')[0]!, 'onUpdate:modelValue', false);
        const tabs = view.findAll('MarTabPane').map((node) => node.props['name']);
        expect(tabs).toEqual(expect.arrayContaining(['models', 'codexCredentials']));
        expect(tabs).not.toContain('imageGeneration');
        expect(tabs).not.toContain('modelOrder');
        expect(tabs).not.toContain('connectors');
        expect(tabs.includes('compact')).toBe(role === 'ADMIN');
        await trigger(button(view, i18n.global.t('marAgentModels.add')), 'onClick');
        const ownership = view
          .findAll('div')
          .find((node) =>
            node.children.some(
              (child) =>
                typeof child.props.class === 'string' &&
                child.props.class.includes('mar-ui-form-item__label') &&
                textContent(child).trim() === i18n.global.t('marAgentModels.modelOwnership')
            )
          )!;
        const options = view.findAll('MarOption').filter((node) => {
          for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent)
            if (ancestor === ownership) return true;
          return false;
        });
        expect(options[0]?.props['label']).toBe(
          i18n.global.t('marAgentModels.codexCredentialScopePersonal')
        );
        const values = options.map((node) => node.props['value']);
        expect(values).toEqual(role === 'MEMBER' ? ['PERSONAL'] : ['PERSONAL', 'ORGANIZATION']);
        await trigger(button(view, i18n.global.t('marAgentModels.cancel')), 'onClick');
        expect(request.mock.calls.some(([path]) => path.includes('/models/load'))).toBe(false);
      } finally {
        view.unmount();
      }
    }
  );

  it('restores the organization page keyword without consuming the user page filter', async () => {
    window.location.search = '?organizations.keyword=Research&users.keyword=unrelated-user';
    window.location.href = `https://console.example.test/console${window.location.search}`;
    const request = vi.fn(async () => ({ organizations }));
    const view = renderComponent(OrganizationManagementPage, {
      request: request as never,
      writable: true
    });
    try {
      await flushComponent();
      expect(request).toHaveBeenCalledWith('/api/organizations');
      const keyword = view
        .findAll('MarInput')
        .find((node) => node.props['modelValue'] === 'Research');
      expect(keyword).toBeDefined();
      await trigger(keyword!, 'onUpdate:modelValue', 'Platform');
      const updated = new URL(
        String(vi.mocked(window.history.replaceState).mock.calls.at(-1)?.[2]),
        window.location.href
      );
      expect(updated.searchParams.get('organizations.keyword')).toBe('Platform');
      expect(updated.searchParams.get('users.keyword')).toBe('unrelated-user');
    } finally {
      view.unmount();
    }
  });

  it('uses scalar organization selections in user management and the resource owner filter', async () => {
    window.location.search =
      '?users.organization=9&users.keyword=fixture-user&organizations.keyword=Research';
    window.location.href = `https://console.example.test/console${window.location.search}`;
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/organizations') return { organizations };
      if (path.startsWith('/api/enterprise/users') && init?.method === 'POST')
        return { user: { username: 'new-user' }, temporaryPassword: 'temporary-password' };
      if (path.startsWith('/api/enterprise/users'))
        return { users: [], page: 1, pageSize: 20, total: 0, hasMore: false };
      throw new Error(`Unexpected request: ${path}`);
    });
    const view = renderComponent(
      EnterpriseUserManagementPage,
      { request: request as never, writable: true, admin: true },
      {},
      { validate: async () => true }
    );
    try {
      await flushComponent();
      const filter = view.findAll('MarCascader')[0]!;
      expect(filter.props['modelValue']).toBe(9);
      expect(
        view.findAll('MarInput').some((node) => node.props['modelValue'] === 'fixture-user')
      ).toBe(true);
      expect(filter.props).toHaveProperty('filterable');
      expect(filter.props['props']).toEqual({ checkStrictly: true, emitPath: false });
      await trigger(filter, 'onUpdate:modelValue', 3);
      const updated = new URL(
        String(vi.mocked(window.history.replaceState).mock.calls.at(-1)?.[2]),
        window.location.href
      );
      expect(updated.searchParams.get('users.organization')).toBe('3');
      expect(updated.searchParams.get('organizations.keyword')).toBe('Research');
      expect(request.mock.calls.some(([path]) => path.includes('organizationId=3'))).toBe(true);
      const create = view
        .findAll('MarButton')
        .find((node) => textContent(node).trim() === 'Create user')!;
      await trigger(create, 'onClick');
      const formCascade = view.findAll('MarCascader').at(-1)!;
      await trigger(formCascade, 'onUpdate:modelValue', 2);
      const username = view
        .findAll('MarInput')
        .find((node) => String(node.props['placeholder']).toLowerCase().includes('username'))!;
      await trigger(username, 'onUpdate:modelValue', 'new-user');
      const save = view
        .findAll('MarButton')
        .filter((node) => textContent(node).trim() === 'Create user')
        .at(-1)!;
      await trigger(save, 'onClick');
      expect(request).toHaveBeenCalledWith('/api/enterprise/users', {
        method: 'POST',
        body: JSON.stringify({
          username: 'new-user',
          email: undefined,
          nickname: undefined,
          role: 'MEMBER',
          organizationId: 2
        })
      });
    } finally {
      view.unmount();
    }

    const updates = vi.fn();
    const filters = renderComponent(ResourceManagementFilters, {
      scope: 'ALL',
      resourceType: 'NODE',
      keyword: '',
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: 2,
      ownerUserId: undefined,
      status: '',
      organizationOptions: [{ value: 1, label: 'Engineering', children: [] }],
      userOptions: [],
      'onUpdate:ownerOrganizationId': updates
    });
    try {
      const organizationFilter = filters.findAll('MarCascader')[0]!;
      expect(organizationFilter.props).toHaveProperty('filterable');
      expect(organizationFilter.props['props']).toEqual({ checkStrictly: true, emitPath: false });
      await trigger(organizationFilter, 'onUpdate:modelValue', 1);
      expect(updates).toHaveBeenCalledWith(1);
    } finally {
      filters.unmount();
    }
  });

  it('limits EE hosting operations by resource ownership and forwards rendered detail actions', async () => {
    const disabled = {
      state: 'DISABLED',
      apiVersion: 1,
      acceptsNewConversations: false,
      supportsExistingConversations: false,
      capacity: 'AVAILABLE'
    } as const;
    const enabled = {
      ...disabled,
      state: 'AVAILABLE',
      acceptsNewConversations: true,
      sandboxBackend: 'BUBBLEWRAP',
      sandboxPolicyVersion: 1,
      supportsExistingConversations: true
    } as const;
    const request = vi.fn(async () => ({ capability: enabled }));
    const confirm = vi
      .spyOn(MarMessageBox, 'confirm')
      .mockImplementation(async (_message, _title, options) => {
        await options?.submit?.(new AbortController().signal);
        return 'confirm' as const;
      });
    const context = { role: 'ADMIN' as const, writable: true, edition: 'ENTERPRISE' as const };
    const service = createResourceHostingService(request as never, () => context);
    const organizationNode = {
      resourceType: 'NODE',
      nodeId: 'organization-node',
      platform: 'linux',
      connected: true,
      disabled: false,
      ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 1 },
      capabilities: { conversationHosting: disabled }
    } as Parameters<typeof service.describe>[0];
    const personalNode = {
      ...organizationNode,
      nodeId: 'personal-node',
      ownership: { ownerType: 'PERSONAL', ownerUserId: 4 }
    } as never;
    expect(service.describe(organizationNode)?.canEnable).toBe(true);
    expect(service.describe(personalNode)).toBeUndefined();
    const update = vi.fn();
    await service.enable(personalNode, update);
    expect(confirm).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    confirm.mockRejectedValueOnce('cancel');
    await service.enable(organizationNode, update);
    expect(request).not.toHaveBeenCalled();
    await service.enable(organizationNode, update);
    expect(request).toHaveBeenCalledWith(
      '/api/management/nodes/organization-node/conversation-hosting/enable',
      { method: 'POST', body: '{"enabled":true}' }
    );
    const updateRow = update.mock.calls[0]![0] as (row: typeof organizationNode) => unknown;
    expect(updateRow(organizationNode)).toMatchObject({
      capabilities: { conversationHosting: enabled }
    });
    request.mockClear();
    update.mockClear();
    const enabledNode = {
      ...organizationNode,
      capabilities: { conversationHosting: enabled }
    } as never;
    confirm.mockRejectedValueOnce('cancel');
    await service.disable(enabledNode, update);
    expect(request).not.toHaveBeenCalled();
    await service.disable(enabledNode, update);
    expect(request).toHaveBeenCalledWith(
      '/api/management/nodes/organization-node/conversation-hosting/disable',
      { method: 'POST', body: '{}' }
    );

    const warnings = vi.spyOn(console, 'warn');
    const enableHosting = vi.fn();
    const enableView = renderComponent(
      defineComponent({
        setup: () => () =>
          h(EnterpriseNodeDetails, {
            nodeOpen: true,
            workspaceOpen: false,
            usageOpen: false,
            node: {
              id: 'organization-node',
              label: 'Organization node',
              platform: 'linux'
            } as never,
            ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 1 },
            hosting: {
              enabled: false,
              canEnable: true,
              canDisable: false,
              hint: 'Available',
              changing: false
            },
            usageDisabledReason: () => '',
            request: request as never,
            onEnableHosting: enableHosting
          })
      })
    );
    try {
      expect(enableView.findAll('MarTag').map((tag) => textContent(tag).trim())).toContain(
        translate('generated.resourceSharingPage.organization')
      );
      const enable = button(enableView, 'Enable conversation hosting');
      expect(enable.props['type']).toBe('primary');
      expect(await renderToString(createSSRApp(enable.props['icon'] as Component))).toContain(
        'data-mar-icon="success"'
      );
      await trigger(enable, 'onClick');
      expect(enableHosting).toHaveBeenCalledOnce();
      expect(warnings).not.toHaveBeenCalled();
    } finally {
      enableView.unmount();
    }
    const disableHosting = vi.fn();
    const disableView = renderComponent(
      defineComponent({
        setup: () => () =>
          h(EnterpriseNodeDetails, {
            nodeOpen: true,
            workspaceOpen: false,
            usageOpen: false,
            node: {
              id: 'organization-node',
              label: 'Organization node',
              platform: 'linux'
            } as never,
            hosting: {
              enabled: true,
              canEnable: false,
              canDisable: true,
              hint: 'Enabled',
              changing: false
            },
            usageDisabledReason: () => '',
            request: request as never,
            onDisableHosting: disableHosting
          })
      })
    );
    try {
      const disable = button(disableView, 'Disable conversation hosting');
      expect(disable.props['type']).toBe('warning');
      expect(await renderToString(createSSRApp(disable.props['icon'] as Component))).toContain(
        'data-mar-icon="error"'
      );
      await trigger(disable, 'onClick');
      expect(disableHosting).toHaveBeenCalledOnce();
    } finally {
      disableView.unmount();
    }
  });

  it('starts each node registration with a personal owner', async () => {
    const view = renderComponent(EnterpriseResources, {
      request: async (path: string) => {
        if (path === '/api/organizations') return { organizations };
        if (path === '/api/enterprise/users') return { users: [] };
        return { nodes: [], workspaces: [], page: 1, pageSize: 20, total: 0, hasMore: false };
      },
      writable: true,
      resourceType: 'NODE',
      edition: 'ENTERPRISE',
      role: 'ADMIN'
    });
    try {
      await flushComponent();
      await trigger(button(view, 'Register Node'), 'onClick');
      const owner = () => view.findAll('MarCascader').at(-1)!;
      await trigger(owner(), 'onUpdate:modelValue', 2);
      expect(owner().props.modelValue).toBe(2);
      await trigger(button(view, 'Close'), 'onClick');
      await trigger(button(view, 'Register Node'), 'onClick');
      expect(owner().props.modelValue).toBe('PERSONAL');
    } finally {
      view.unmount();
    }
  });

  it.each(['success', 'failure'] as const)(
    'isolates resource grant drafts and reports detached revoke %s after reopening the same resource',
    async (outcome) => {
      const first = Promise.withResolvers<{ grants: unknown[] }>();
      const write = Promise.withResolvers<void>();
      const revoke = Promise.withResolvers<void>();
      const created = { id: 'created', targetType: 'ORGANIZATION', targetOrganizationId: 3 };
      vi.spyOn(MarMessageBox, 'confirm').mockImplementation(async (_message, _title, options) => {
        await Promise.race([
          options!.submit!(new AbortController().signal),
          new Promise<never>((_, reject) =>
            options!.signal!.addEventListener('abort', () => reject('cancel'), { once: true })
          )
        ]);
        return 'confirm' as const;
      });
      feedback.error.mockClear();
      feedback.success.mockClear();
      const request = vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce({ grants: [] })
        .mockReturnValueOnce(write.promise)
        .mockResolvedValueOnce({ grants: [] })
        .mockResolvedValueOnce({ grants: [created] })
        .mockReturnValueOnce(revoke.promise)
        .mockResolvedValueOnce({ grants: [created] })
        .mockResolvedValueOnce({ grants: [] });
      const exposed = ref<{ open: (row: never) => Promise<void> }>();
      const view = renderComponent(
        defineComponent({
          setup: () => () =>
            h(ResourceGrantExtension, {
              ref: exposed,
              request: (path: string, init?: RequestInit) =>
                path === '/api/enterprise/users'
                  ? Promise.resolve({ users: [] })
                  : request(path, init),
              writable: true,
              organizations,
              users: []
            })
        }),
        {},
        {},
        { validate: async () => true }
      );
      const open = (nodeId: string) =>
        exposed.value!.open({ resourceType: 'NODE', nodeId, label: nodeId } as never);
      try {
        const stale = open('first');
        await flushComponent();
        expect(view.findAll('MarTable')[0]!.props['aria-busy']).toBe(true);
        expect(button(view, 'Grant').props.disabled).toBe(true);
        await trigger(button(view, 'Close'), 'onClick');
        await open('next');
        first.resolve({
          grants: [{ id: 'old', targetType: 'ORGANIZATION', targetOrganizationId: 3 }]
        });
        await stale;
        await flushComponent();
        expect(view.findAll('MarTable')[0]!.props.data).toEqual([]);
        const owner = () => view.findAll('MarCascader')[0]!;
        await trigger(owner(), 'onUpdate:modelValue', 3);
        const submit = trigger(button(view, 'Grant'), 'onClick');
        await flushComponent();
        expect(button(view, 'Grant').props.loading).toBe(true);
        expect(view.findAll('MarTable')[0]!.props['aria-busy']).toBe(false);
        expect(request).toHaveBeenCalledTimes(3);
        expect(button(view, 'Close').props.disabled).toBe(true);
        await open('next');
        await flushComponent();
        expect(owner().props.modelValue).toBeUndefined();
        expect(button(view, 'Grant').props.loading).toBe(false);
        expect(button(view, 'Grant').props.disabled).toBe(false);
        await trigger(owner(), 'onUpdate:modelValue', 2);
        write.resolve();
        await submit;
        expect(request).toHaveBeenCalledTimes(5);
        expect(view.findAll('MarTable')[0]!.props.data).toEqual([created]);
        expect(owner().props.modelValue).toBe(2);
        expect(button(view, 'Grant').props.disabled).toBe(false);
        const removing = trigger(button(view, 'Revoke'), 'onClick');
        await flushComponent();
        expect(vi.mocked(MarMessageBox.confirm).mock.lastCall?.[2]?.type).toBe('danger');
        expect(request).toHaveBeenLastCalledWith('/api/resource-grants/created', {
          method: 'DELETE'
        });
        expect(button(view, 'Close').props.disabled).toBe(true);
        await open('next');
        await flushComponent();
        await trigger(owner(), 'onUpdate:modelValue', 2);
        feedback.success.mockClear();
        if (outcome === 'success') revoke.resolve();
        else revoke.reject(new Error('Revoke failed'));
        await removing;
        await flushComponent();
        expect(owner().props.modelValue).toBe(2);
        if (outcome === 'success') {
          expect(feedback.success).toHaveBeenCalledExactlyOnceWith(
            expect.stringMatching(/next.*Platform/)
          );
          expect(view.findAll('MarTable')[0]!.props.data).toEqual([]);
          expect(request).toHaveBeenCalledTimes(8);
        } else
          expect(feedback.error).toHaveBeenCalledExactlyOnceWith(
            expect.stringMatching(/next.*Platform.*Revoke failed/)
          );
      } finally {
        first.resolve({ grants: [] });
        write.resolve();
        view.unmount();
      }
    }
  );

  it('opens resource grants, renders organization labels, and submits a scalar organization ID', async () => {
    const grants = [
      { id: 'grant-1', targetType: 'ORGANIZATION', targetOrganizationId: 3 },
      { id: 'grant-unknown', targetType: 'ORGANIZATION', targetOrganizationId: 88 }
    ];
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith('/api/resource-grants?')) return { grants };
      if (path === '/api/resource-grants' && init?.method === 'POST') return {};
      throw new Error(`Unexpected request: ${path}`);
    });
    const exposed = ref<{ open: (row: never) => Promise<void> }>();
    const view = renderComponent(
      defineComponent({
        setup: () => () =>
          h(ResourceGrantExtension, {
            ref: exposed,
            request: request as never,
            writable: true,
            organizations,
            users: []
          })
      })
    );
    const row = {
      resourceType: 'NODE',
      nodeId: 'node-a',
      workspaceId: null,
      label: 'Managed node',
      ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 1 }
    };
    try {
      await exposed.value!.open(row as never);
      await flushComponent();
      expect(textContent(view.root)).toContain('Engineering / Research / Platform');
      expect(textContent(view.root)).toContain('88');
      const cascader = view.findAll('MarCascader')[0]!;
      expect(cascader.props).toHaveProperty('filterable');
      expect(cascader.props['props']).toEqual({ checkStrictly: true, emitPath: false });
      await trigger(cascader, 'onUpdate:modelValue', 3);
      const submit = button(view, 'Grant');
      expect(submit.props['icon']).toBeUndefined();
      await trigger(submit, 'onClick');
      expect(request).toHaveBeenCalledWith('/api/resource-grants', {
        method: 'POST',
        body: JSON.stringify({
          resourceType: 'NODE',
          nodeId: 'node-a',
          targetType: 'ORGANIZATION',
          targetOrganizationId: 3
        })
      });
    } finally {
      view.unmount();
    }
  });

  it('does not restore revoked connector access when an older grant refresh finishes last', async () => {
    const grant = { id: 'connector-grant', targetType: 'ORGANIZATION', targetOrganizationId: 3 };
    const delayed = Promise.withResolvers<{ grants: (typeof grant)[] }>();
    const reads = vi
      .fn()
      .mockResolvedValueOnce({ grants: [grant] })
      .mockReturnValueOnce(delayed.promise)
      .mockResolvedValueOnce({ grants: [] });
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith('/api/resource-grants?')) return reads();
      if (path === '/api/organizations') return { organizations };
      if (path === '/api/enterprise/users') return { users: [] };
      if (init?.method === 'POST' || init?.method === 'DELETE') return {};
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.spyOn(MarMessageBox, 'confirm').mockImplementation(async (_message, _title, options) => {
      await options?.submit?.(new AbortController().signal);
      return 'confirm' as const;
    });
    const exposed = ref<{ open: (instance: never) => Promise<void> }>();
    const view = renderComponent(
      defineComponent({
        setup: () => () =>
          h(ConnectorGrantExtension, { ref: exposed, request: request as never, writable: true })
      })
    );
    try {
      await exposed.value!.open({ id: 'connector-1', packageId: 'imagegen' } as never);
      await flushComponent();
      await trigger(view.findAll('MarCascader')[0]!, 'onUpdate:modelValue', 2);
      const saving = trigger(button(view, 'Grant'), 'onClick');
      await flushComponent();
      expect(reads).toHaveBeenCalledTimes(2);
      await trigger(button(view, 'Revoke'), 'onClick');
      expect(vi.mocked(MarMessageBox.confirm).mock.lastCall?.[2]?.type).toBe('danger');
      expect(request).toHaveBeenCalledWith('/api/resource-grants/connector-grant', {
        method: 'DELETE'
      });
      expect(view.findAll('MarTable')[0]!.props['data']).toEqual([]);
      delayed.resolve({ grants: [grant] });
      await saving;
      expect(view.findAll('MarTable')[0]!.props['data']).toEqual([]);
    } finally {
      delayed.resolve({ grants: [] });
      view.unmount();
    }
  });

  it.each([
    ['media-tools', 'connectors.mediaTools.name', 'SKILL'],
    ['custom-example', 'Example', 'SCRIPT'],
    ['imagegen', 'connectors.imagegen.name', 'TOOL']
  ])(
    'explains shared script credentials only when granting script access: %s',
    async (packageId, name, capability) => {
      const request = vi.fn(async (path: string, init?: RequestInit) => {
        if (path === '/api/admin/mar-agent/models') return { models: [] };
        if (path === '/api/connectors/catalog')
          return {
            catalog: [
              {
                id: packageId,
                name,
                version: '1.0.0',
                configVersion: 1,
                scenes: ['RUN'],
                capabilities: capability === 'SKILL' ? ['SKILL'] : ['SKILL', capability]
              }
            ]
          };
        if (path === '/api/connectors/instances')
          return {
            instances: [
              {
                id: 'connector-1',
                packageId,
                revision: 1,
                configVersion: 1,
                ownership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 3 },
                enabled: true,
                defaultEnabled: true,
                config: {},
                configured: {}
              }
            ]
          };
        if (path.startsWith('/api/resource-grants?'))
          return {
            grants: [{ id: 'connector-grant', targetType: 'ORGANIZATION', targetOrganizationId: 9 }]
          };
        if (path === '/api/resource-grants' && init?.method === 'POST') return {};
        if (path === '/api/organizations') return { organizations };
        if (path === '/api/enterprise/users') return { users: [] };
        throw new Error(`Unexpected request: ${path}`);
      });
      const view = renderComponent(EnterpriseConnectors, {
        request,
        writable: true,
        edition: 'ENTERPRISE',
        role: 'ADMIN',
        organizationId: 1
      });
      try {
        await flushComponent();
        expect(
          request.mock.calls.some(([path]) => String(path).includes('/mar-agent/models'))
        ).toBe(false);
        const scope = view.findAll('input').find((node) => node.props.value === 'ORGANIZATION')!;
        expect(scope.props.checked).toBe(false);
        expect(textContent(view.root)).not.toContain(translate(name));
        await trigger(scope, 'onChange');
        expect(textContent(view.root)).toContain(translate(name));
        await trigger(button(view, 'Grant'), 'onClick');
        const dialog = view.findAll('MarDialog')[0]!;
        expect(textContent(dialog)).toContain(packageId);
        expect(textContent(dialog).includes('raw credentials')).toBe(capability === 'SCRIPT');
        expect(view.findAll('MarAlert')).toHaveLength(0);
        expect(request).toHaveBeenCalledWith(
          '/api/resource-grants?resourceType=CONNECTOR&connectorId=connector-1'
        );
        await trigger(view.findAll('MarCascader')[0]!, 'onUpdate:modelValue', 3);
        const grant = view
          .findAll('MarButton')
          .find(
            (node) => node.props['type'] === 'primary' && textContent(node).trim() === 'Grant'
          )!;
        expect(button(view, 'Revoke').props['icon']).toBeDefined();
        await trigger(grant, 'onClick');
        expect(request).toHaveBeenCalledWith('/api/resource-grants', {
          method: 'POST',
          body: JSON.stringify({
            resourceType: 'CONNECTOR',
            connectorId: 'connector-1',
            targetType: 'ORGANIZATION',
            targetOrganizationId: 3
          })
        });
      } finally {
        view.unmount();
      }
    }
  );

  it('loads model grants and submits their organization target through the rendered control', async () => {
    const model = { id: 'model-a', name: 'Assistant', modelId: 'vendor/assistant' };
    const grants = [{ id: 'model-grant', targetType: 'ORGANIZATION', targetOrganizationId: 2 }];
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/organizations') return { organizations };
      if (path === '/api/enterprise/users') return { users: [] };
      if (path.startsWith('/api/resource-grants?')) return { grants };
      if (path === '/api/resource-grants' && init?.method === 'POST') return {};
      throw new Error(`Unexpected request: ${path}`);
    });
    const refresh = vi.fn(async () => [model]);
    const exposed = ref<{ open: (row: never) => Promise<void> }>();
    const view = renderComponent(
      defineComponent({
        setup: () => () =>
          h(ModelGrantExtension, {
            ref: exposed,
            request: request as never,
            writable: true,
            refresh
          })
      })
    );
    try {
      await exposed.value!.open(model as never);
      await flushComponent();
      expect(textContent(view.root)).toContain('Engineering / Research');
      const cascader = view.findAll('MarCascader')[0]!;
      expect(cascader.props['props']).toEqual({ checkStrictly: true, emitPath: false });
      await trigger(cascader, 'onUpdate:modelValue', 3);
      const submit = button(view, 'Grant');
      expect(submit.props['icon']).toBeUndefined();
      await trigger(submit, 'onClick');
      expect(request).toHaveBeenCalledWith('/api/resource-grants', {
        method: 'POST',
        body: JSON.stringify({
          resourceType: 'MODEL',
          modelId: 'model-a',
          targetType: 'ORGANIZATION',
          targetOrganizationId: 3
        })
      });
      expect(refresh).toHaveBeenCalledOnce();
    } finally {
      view.unmount();
    }
  });

  it('keeps direct-Node workspace registration personal and limits organizational choices to the Node subtree', async () => {
    const personalRequest = vi.fn();
    const personalRegister = vi.fn();
    const personalView = renderComponent(
      defineComponent({
        setup: () => () =>
          h(WorkspaceRegistrationPicker, {
            open: true,
            directory: undefined,
            selectedPath: '/workspace',
            pendingDirectoryName: '',
            loadingDirectory: false,
            loading: false,
            nodeReady: true,
            selectedPathValid: true,
            enterprise: true,
            role: 'MEMBER',
            nodeOwnership: { ownerType: 'PERSONAL', ownerUserId: 4 },
            nodeManageable: false,
            workspaceCreatable: true,
            request: personalRequest as never,
            onRegister: personalRegister
          })
      })
    );
    try {
      await flushComponent();
      expect(personalRequest).not.toHaveBeenCalled();
      expect(textContent(personalView.root)).toContain('Personal');
      const form = personalView.findAll('MarForm')[0]!;
      await trigger(form, 'onSubmit', { preventDefault() {} });
      expect(personalRegister).toHaveBeenCalledOnce();
      expect(personalRegister).toHaveBeenCalledWith();
    } finally {
      personalView.unmount();
    }

    const request = vi.fn(async () => ({ organizations }));
    const register = vi.fn();
    const view = renderComponent(
      defineComponent({
        setup: () => () =>
          h(WorkspaceRegistrationPicker, {
            open: true,
            directory: undefined,
            selectedPath: '/workspace',
            pendingDirectoryName: '',
            loadingDirectory: false,
            loading: false,
            nodeReady: true,
            selectedPathValid: true,
            enterprise: true,
            role: 'ADMIN',
            nodeOwnership: { ownerType: 'ORGANIZATION', ownerOrganizationId: 2 },
            nodeManageable: true,
            workspaceCreatable: true,
            request: request as never,
            onRegister: register
          })
      })
    );
    try {
      await flushComponent();
      const cascader = view.findAll('MarCascader')[0]!;
      expect(cascader?.props).toMatchObject({
        modelValue: 2,
        props: { checkStrictly: true, emitPath: false },
        options: [
          {
            value: 2,
            label: 'Engineering / Research',
            children: [{ value: 3, label: 'Platform', children: [] }]
          }
        ]
      });
      await trigger(cascader, 'onUpdate:modelValue', 3);
      await trigger(view.findAll('MarForm')[0]!, 'onSubmit', { preventDefault() {} });
      expect(register).toHaveBeenCalledWith({ ownerType: 'ORGANIZATION', ownerOrganizationId: 3 });
    } finally {
      view.unmount();
    }
  });

  it('renders organization secret ownership and submits organization-scoped fields through the shared form', async () => {
    const existing = {
      id: 'secret-1',
      scope: 'ORGANIZATION',
      name: 'DEPLOY_TOKEN',
      value: 'fixture-secret-value',
      nodeId: null,
      workspaceId: null,
      organizationId: 3,
      visibility: 'PUBLIC',
      createdAt: 1,
      updatedAt: 1
    };
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith('/api/environment-secrets') && init?.method === 'POST') return {};
      if (path.startsWith('/api/environment-secrets'))
        return { secrets: [existing], page: 1, pageSize: 20, total: 1, hasMore: false };
      throw new Error(`Unexpected request: ${path}`);
    });
    const view = renderComponent(
      EnvironmentSecretManager,
      {
        request: request as never,
        scopes: ['PERSONAL', 'ORGANIZATION'],
        active: true,
        writable: true,
        organizations
      },
      {},
      { validate: async () => true }
    );
    try {
      await flushComponent();
      expect(textContent(view.root)).toContain('Engineering / Research / Platform');
      const actionCell = view
        .findAll('div')
        .find((node) => node.props['class'] === 'mar-row-actions');
      expect(actionCell).toBeDefined();
      const stopSecretRowClick = vi.fn();
      await trigger(actionCell!, 'onClick', { stopPropagation: stopSecretRowClick });
      expect(stopSecretRowClick).toHaveBeenCalledOnce();
      const table = view.findAll('MarTable')[0]!;
      await trigger(table, 'onRowClick', existing);
      expect(textContent(view.root)).toContain('DEPLOY_TOKEN');
      expect(textContent(view.findAll('MarDescriptions')[0]!)).not.toContain(
        'fixture-secret-value'
      );
      await trigger(button(view, 'Close'), 'onClick');
      await trigger(button(view, 'Add Environment Secret'), 'onClick');
      const scope = view.findAll('MarSelect').find((node) => node.props.modelValue === 'PERSONAL')!;
      await trigger(scope, 'onUpdate:modelValue', 'ORGANIZATION');
      await flushComponent();
      const cascader = view.findAll('MarCascader')[0]!;
      expect(cascader.props['props']).toEqual({ checkStrictly: true, emitPath: false });
      await trigger(cascader, 'onUpdate:modelValue', 2);
      const inputs = view.findAll('MarInput');
      const nameInput = inputs.find((node) =>
        String(node.props['placeholder']).includes('environment variable name')
      )!;
      const valueInput = inputs.find((node) =>
        String(node.props['placeholder']).includes('secret value')
      )!;
      await trigger(nameInput, 'onUpdate:modelValue', 'CI_TOKEN');
      await trigger(valueInput, 'onUpdate:modelValue', 'new-secret-value');
      await trigger(button(view, 'Save'), 'onClick');
      expect(request).toHaveBeenCalledWith('/api/environment-secrets', {
        method: 'POST',
        body: JSON.stringify({
          scope: 'ORGANIZATION',
          name: 'CI_TOKEN',
          value: 'new-secret-value',
          organizationId: 2,
          visibility: 'PRIVATE'
        })
      });
    } finally {
      view.unmount();
    }
  });

  it('opens OAuth provider details without exposing the client secret and confirms status changes', async () => {
    const provider = {
      providerKey: 'corp-login',
      name: 'Corporate login',
      clientId: 'client-id',
      clientSecret: 'must-not-render',
      authorizationEndpoint: 'https://identity.example.test/authorize',
      tokenEndpoint: 'https://identity.example.test/token',
      userinfoEndpoint: 'https://identity.example.test/userinfo',
      scopes: ['openid', 'profile'],
      mappings: { externalUserId: '/sub', email: '/email', displayName: '/name' },
      pkceMode: 'S256',
      tokenAuthMethod: 'client_secret_post',
      autoProvisioningEnabled: false,
      enabled: true,
      testedAt: 1
    };
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/oauth-providers') return { providers: [provider] };
      if (path.endsWith('/enabled') && init?.method === 'POST') return {};
      throw new Error(`Unexpected request: ${path}`);
    });
    const confirm = vi.spyOn(MarMessageBox, 'confirm');
    confirm
      .mockRejectedValueOnce('cancel')
      .mockImplementation(async (_message, _title, options) => {
        await options?.submit?.(new AbortController().signal);
        return 'confirm' as const;
      });
    const view = renderComponent(OAuthManagementPage, {
      request: request as never,
      writable: true
    });
    try {
      await flushComponent();
      const table = view.findAll('MarTable')[0]!;
      const actionCell = view
        .findAll('div')
        .find((node) => node.props['class'] === 'mar-row-actions');
      expect(actionCell).toBeDefined();
      const stopProviderRowClick = vi.fn();
      await trigger(actionCell!, 'onClick', { stopPropagation: stopProviderRowClick });
      expect(stopProviderRowClick).toHaveBeenCalledOnce();
      await trigger(table, 'onRowClick', provider);
      expect(textContent(view.root)).toContain(
        'https://console.example.test/api/oauth/corp-login/callback'
      );
      expect(textContent(view.root)).toContain('https://identity.example.test/authorize');
      expect(textContent(view.root)).not.toContain('must-not-render');
      const disable = button(view, 'Disable');
      await trigger(disable, 'onClick');
      expect(request).not.toHaveBeenCalledWith(
        '/api/oauth-providers/corp-login/enabled',
        expect.anything()
      );
      await trigger(disable, 'onClick');
      expect(request).toHaveBeenCalledWith('/api/oauth-providers/corp-login/enabled', {
        method: 'POST',
        body: '{"enabled":false}'
      });
    } finally {
      view.unmount();
    }
  });

  it.each(['Delete', 'Disable'])(
    'cancels a pending OAuth %s confirmation when leaving management',
    async (action) => {
      const confirmation = Promise.withResolvers<'confirm'>();
      const confirm = vi.spyOn(MarMessageBox, 'confirm').mockReturnValueOnce(confirmation.promise);
      const request = vi.fn().mockResolvedValue({
        providers: [
          { providerKey: 'corp-login', name: 'Corporate login', enabled: true, testedAt: 1 }
        ]
      });
      const view = renderComponent(OAuthManagementPage, { request, writable: true });
      await flushComponent();
      const pending = trigger(button(view, action), 'onClick');
      view.unmount();
      confirmation.resolve('confirm');
      await pending;
      expect(request).toHaveBeenCalledTimes(1);
      expect(confirm.mock.calls[0]![2]?.signal?.aborted).toBe(true);
    }
  );

  it('reports a submitted OAuth removal failure even after leaving management', async () => {
    feedback.error.mockClear();
    vi.spyOn(MarMessageBox, 'confirm').mockImplementation(async (_message, _title, options) => {
      await options?.submit?.(new AbortController().signal);
      return 'confirm' as const;
    });
    const removal = Promise.withResolvers<void>();
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        providers: [
          { providerKey: 'corp-login', name: 'Corporate login', enabled: true, testedAt: 1 }
        ]
      })
      .mockReturnValueOnce(removal.promise);
    const view = renderComponent(OAuthManagementPage, { request, writable: true });
    await flushComponent();
    const action = trigger(button(view, 'Delete'), 'onClick');
    await flushComponent();
    expect(request).toHaveBeenLastCalledWith('/api/oauth-providers/corp-login', {
      method: 'DELETE'
    });
    view.unmount();
    removal.reject(new Error('Removal refused'));
    await action;
    expect(feedback.error).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('Corporate login')
    );
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('does not overwrite a new OAuth draft when a cancelled form finishes saving', async () => {
    const write = Promise.withResolvers<void>();
    const request = vi
      .fn()
      .mockResolvedValueOnce({ providers: [] })
      .mockReturnValueOnce(write.promise)
      .mockResolvedValue({ providers: [] });
    const view = renderComponent(
      OAuthManagementPage,
      { request, writable: true },
      {},
      { validate: async () => true }
    );
    try {
      await flushComponent();
      await trigger(button(view, 'Add provider'), 'onClick');
      const save = trigger(button(view, 'Save and disable'), 'onClick');
      await flushComponent();
      expect(request).toHaveBeenCalledWith(
        '/api/oauth-providers',
        expect.objectContaining({ method: 'POST' })
      );
      const providerKey = () =>
        view
          .findAll('MarInput')
          .find(
            (input) =>
              input.props.placeholder ===
              translate('generated.oAuthManagementPage.forExampleFeishu')
          )!;
      expect(button(view, 'Save and disable').props.loading).toBe(true);
      expect(providerKey().props.disabled).toBe(true);
      await trigger(button(view, 'Cancel'), 'onClick');
      await trigger(button(view, 'Add provider'), 'onClick');
      expect(providerKey().props.disabled).toBe(false);
      expect(button(view, 'Save and disable').props.loading).toBe(false);
      await trigger(providerKey(), 'onUpdate:modelValue', 'new-login');
      write.resolve();
      await save;
      expect(request).toHaveBeenCalledTimes(3);
      expect(providerKey().props.modelValue).toBe('new-login');
      expect(button(view, 'Save and disable').props.loading).toBe(false);
    } finally {
      write.resolve();
      view.unmount();
    }
  });

  it('acknowledges an OAuth save before its separate table read and marks only the stale list after a failed background read', async () => {
    let rejectRead!: (error: Error) => void;
    const pendingRead = new Promise<never>((_, reject) => {
      rejectRead = reject;
    });
    const failure = new Error('Provider list unavailable');
    const request = vi
      .fn()
      .mockResolvedValueOnce({ providers: [] })
      .mockResolvedValueOnce({})
      .mockReturnValueOnce(pendingRead);
    feedback.success.mockClear();
    feedback.error.mockClear();
    const view = renderComponent(
      OAuthManagementPage,
      { request, writable: true },
      {},
      { validate: async () => true }
    );
    try {
      await flushComponent();
      await trigger(button(view, 'Add provider'), 'onClick');
      const saving = trigger(button(view, 'Save and disable'), 'onClick');
      await flushComponent();
      const successBeforeReadSettled = feedback.success.mock.calls.slice();
      const tableBusy = view.findAll('MarTable')[0]!.props['aria-busy'];

      rejectRead(failure);
      await saving;

      expect(request).toHaveBeenCalledTimes(3);
      expect(tableBusy).toBe(false);
      expect(successBeforeReadSettled).toEqual([
        [translate('generated.oAuthManagementPage.oAuthProviderSavedTestItBeforeEnabling')]
      ]);
      expect(feedback.success).toHaveBeenCalledOnce();
      await flushComponent();
      expect(feedback.error).not.toHaveBeenCalled();
      expect(textContent(view.root)).toContain(translate('common.listStale'));
      const table = view.findAll('MarTable')[0]!;
      expect(table.props['aria-busy']).toBe(false);
      expect(table.props.data).toEqual([]);
    } finally {
      view.unmount();
    }
  });
});

describe('Enterprise Skill Center adapter', () => {
  it('injects enterprise ownership labels into the shared Skill catalog', async () => {
    const favorites = (id: string, scope: 'ENTERPRISE' | 'ORGANIZATION') => ({
      id,
      sourceId: 'source-1',
      scope,
      normalizedName: id,
      featured: false,
      tags: [],
      description: 'Fixture skill',
      repositoryIdentity: 'example/skills',
      skillPath: `skills/${id}`,
      commitSha: '0123456789abcdef',
      currentVersionId: 'version-1',
      tlsVerified: true,
      updatedAt: 1,
      manageable: true
    });
    const request = vi.fn(async <T>(path: string): Promise<T> => {
      if (path.startsWith('/api/skill-favorites?'))
        return {
          favorites: [
            favorites('enterprise-skill', 'ENTERPRISE'),
            favorites('org-skill', 'ORGANIZATION')
          ],
          page: 1,
          pageSize: 20,
          total: 2,
          hasMore: false
        } as T;
      if (path === '/api/resources') return { nodes: [], workspaces: [] } as T;
      throw new Error(`Unexpected fixture request: ${path}`);
    });
    const view = renderComponent(EnterpriseSkillCenter, { request, nodes: [] });
    try {
      await flushComponent();
      const text = textContent(view.root);
      const enterpriseKey = 'generated.skillCenterPage.enterprise';
      const organizationKey = 'generated.skillCenterPage.organization';
      expect(i18n.global.te(enterpriseKey, 'en-US')).toBe(true);
      expect(i18n.global.te(organizationKey, 'en-US')).toBe(true);
      expect(text).toContain('enterprise-skill');
      expect(text).toContain(translate(enterpriseKey));
      expect(text).toContain('org-skill');
      expect(text).toContain(translate(organizationKey));
      expect(request).toHaveBeenCalledWith('/api/resources');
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
vi.mock('../../../../packages/web-core/src/service/mar-message-presenter.js', () => ({
  presentMessage: (message: string, type: keyof typeof feedback) => feedback[type](message),
  dismissMessages: vi.fn()
}));
