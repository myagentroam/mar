import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, provide, ref } from 'vue';
import {
  AuthenticationContextChangedError,
  createWorkbenchHttpService,
  WORKBENCH_HTTP_KEY
} from '../../src/service/workbench-http-service.js';
import { MarMessageBox } from '../../src/service/message-box-service.js';
import NodePage from '../../src/view/settings/NodeManagementPage.vue?unit-render';
import WorkspacePage from '../../src/view/settings/WorkspaceManagementPage.vue?unit-render';
import { i18n } from '../../src/service/locale-preference-service.js';
import { commonMessages } from '../../src/i18n/messages.js';
import { showMessage } from '../../src/service/message-feedback-service.js';
import {
  flushComponent,
  renderComponent,
  textContent,
  trigger
} from './support/component-renderer.js';

vi.mock('../../src/service/message-feedback-service.js', () => ({ showMessage: vi.fn() }));

const messages = commonMessages['en-US'].generated.resourceSharingPage;
const common = commonMessages['en-US'].common;
const previousLocale = i18n.global.locale.value;
beforeEach(() => {
  vi.mocked(showMessage).mockClear();
  i18n.global.locale.value = 'en-US';
  vi.stubGlobal('window', {
    location: { search: '', href: 'http://fixture/console' },
    history: { replaceState() {} },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  });
  vi.stubGlobal('Document', class {});
  vi.stubGlobal('ShadowRoot', class {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  i18n.global.locale.value = previousLocale;
});

describe('Public resource operation behavior', () => {
  it.each(['failure', 'pending', 'identity', 'stale response'] as const)(
    'owns confirmed upgrades after unmount: %s',
    async (outcome) => {
      const first = Promise.withResolvers<unknown>();
      const nodes = ['alpha', 'beta'].map((id) => ({
        id,
        connected: true,
        ownership: { ownerType: 'PERSONAL', ownerUserId: 37 },
        upgradeAvailability: { state: 'AVAILABLE', targetVersion: '0.10.40' }
      }));
      const posts: string[] = [];
      const request = vi.fn(async (path: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          posts.push(path);
          return posts.length === 1 ? first.promise : {};
        }
        return { nodes, workspaces: [], page: 1, pageSize: 20, total: 2, hasMore: false };
      });
      const http = createWorkbenchHttpService({
        csrfToken: ref(''),
        csrfStorageKey: 'test',
        onUnauthenticated: vi.fn()
      });
      vi.spyOn(MarMessageBox, 'confirm').mockImplementation(async (_message, _title, options) => {
        await options?.submit?.(new AbortController().signal);
        return 'confirm' as const;
      });
      const alert = vi.spyOn(MarMessageBox, 'alert').mockResolvedValue('confirm');
      const view = renderComponent(
        defineComponent({
          setup() {
            provide(WORKBENCH_HTTP_KEY, http);
            return () => h(NodePage, { request: request as never, writable: true });
          }
        })
      );
      await flushComponent();
      const submit = trigger(
        view
          .findAll('MarButton')
          .find((node) => textContent(node).trim() === messages.pushAllUpgrades)!,
        'onClick'
      );
      await flushComponent();
      view.unmount();
      expect(posts).toEqual(['/api/nodes/alpha/upgrade']);
      if (outcome === 'identity') http.invalidateAuthentication();
      if (outcome === 'failure') first.reject(new Error('Offline'));
      else if (outcome === 'stale response') first.reject(new AuthenticationContextChangedError());
      else first.resolve({ status: 'PENDING_CONFIRMATION' });
      await submit;
      if (outcome === 'identity' || outcome === 'stale response') {
        expect(posts).toHaveLength(1);
        expect(showMessage).not.toHaveBeenCalled();
        expect(alert).not.toHaveBeenCalled();
        return;
      }
      expect(posts).toEqual(['/api/nodes/alpha/upgrade', '/api/nodes/beta/upgrade']);
      expect(request).toHaveBeenCalledTimes(5);
      if (outcome === 'failure') {
        expect(alert).toHaveBeenCalledOnce();
        expect(alert.mock.calls[0]![0]).toMatchObject({
          children: expect.stringContaining('alpha: Offline')
        });
        expect(alert.mock.calls[0]![2]?.signal?.aborted).not.toBe(true);
        expect(showMessage).not.toHaveBeenCalled();
      } else {
        expect(alert).not.toHaveBeenCalled();
        expect(showMessage).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining('alpha'),
          'warning'
        );
      }
    }
  );

  it('does not remove a resource if the confirmation outlives the management panel', async () => {
    const confirmation = Promise.withResolvers<'confirm'>();
    const confirm = vi.spyOn(MarMessageBox, 'confirm').mockReturnValue(confirmation.promise);
    const request = vi.fn(async () => ({
      nodes: [{ id: 'node-1', ownership: { ownerType: 'PERSONAL', ownerUserId: 37 } }],
      workspaces: [],
      page: 1,
      pageSize: 20,
      total: 1,
      hasMore: false
    }));
    const view = renderComponent(NodePage, { request, writable: true });
    await flushComponent();
    const remove = view
      .findAll('MarButton')
      .find((node) => textContent(node).trim() === common.delete)!;
    const pending = trigger(remove, 'onClick');
    view.unmount();
    confirmation.resolve('confirm');
    await pending;
    expect(request).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0]![2]?.signal?.aborted).toBe(true);
  });

  it('reports an already submitted removal failure after leaving the panel', async () => {
    vi.spyOn(MarMessageBox, 'confirm').mockImplementation(async (_message, _title, options) => {
      await options?.submit?.(new AbortController().signal);
      return 'confirm' as const;
    });
    const removal = Promise.withResolvers<void>();
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        nodes: [{ id: 'node-1', ownership: { ownerType: 'PERSONAL', ownerUserId: 37 } }],
        workspaces: [],
        page: 1,
        pageSize: 20,
        total: 1,
        hasMore: false
      })
      .mockReturnValueOnce(removal.promise);
    const view = renderComponent(NodePage, { request, writable: true });
    await flushComponent();
    const action = trigger(
      view.findAll('MarButton').find((node) => textContent(node).trim() === common.delete)!,
      'onClick'
    );
    await flushComponent();
    expect(request).toHaveBeenLastCalledWith('/api/nodes/node-1', { method: 'DELETE' });
    view.unmount();
    const error = new Error('Removal refused');
    removal.reject(error);
    await action;
    expect(showMessage).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/node-1.*Removal refused/),
      'error',
      error
    );
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('does not issue a registration key if validation finishes after leaving management', async () => {
    const validation = Promise.withResolvers<boolean>();
    const request = vi.fn().mockResolvedValue({ nodes: [], workspaces: [], total: 0 });
    const view = renderComponent(
      NodePage,
      { request, writable: true, openRegistrationOnEntry: true },
      {},
      { validate: () => validation.promise }
    );
    await flushComponent();
    const submit = view
      .findAll('MarButton')
      .find((node) => textContent(node).trim() === messages.createOneTimeRegistrationToken)!;
    expect(submit.props.nativeType).toBe('submit');
    const form = view.findAll('MarForm').find((item) => item.props.id === submit.props.form)!;
    const saving = trigger(form, 'onSubmit', { preventDefault: vi.fn() });
    await flushComponent();
    view.unmount();
    validation.resolve(true);
    await saving;
    expect(request).not.toHaveBeenCalledWith('/api/node-registration-tokens', expect.anything());
  });

  it.each(['NODE', 'WORKSPACE'] as const)(
    'validates %s edits, reloads the authoritative name, and confirms removal without deleting host files',
    async (resourceType) => {
      let displayName = 'Before edit';
      let removed = false;
      const endpoint =
        resourceType === 'NODE'
          ? '/api/nodes/node%20one'
          : '/api/workspaces/work%2Fone?nodeId=node%20one';
      const request = vi.fn(async (path: string, init?: RequestInit) => {
        if (path === endpoint) {
          if (init?.method === 'PATCH') displayName = 'Server canonical name';
          if (init?.method === 'DELETE') removed = true;
          return {};
        }
        if (path.startsWith('/api/resources?'))
          return {
            nodes:
              resourceType === 'NODE' && !removed
                ? [
                    {
                      id: 'node one',
                      displayName,
                      ownership: { ownerType: 'PERSONAL', ownerUserId: 37 }
                    }
                  ]
                : [],
            workspaces:
              resourceType === 'WORKSPACE' && !removed
                ? [
                    {
                      nodeId: 'node one',
                      workspaceId: 'work/one',
                      displayName,
                      ownership: { ownerType: 'PERSONAL', ownerUserId: 37 }
                    }
                  ]
                : [],
            page: 1,
            pageSize: 20,
            total: removed ? 0 : 1,
            hasMore: false
          };
        throw new Error(`Unexpected fixture request: ${path}`);
      });
      const confirmation = vi
        .spyOn(MarMessageBox, 'confirm')
        .mockRejectedValueOnce('cancel')
        .mockImplementation(async (_message, _title, options) => {
          await options?.submit?.(new AbortController().signal);
          return 'confirm' as const;
        });
      const validate = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
      const changed = vi.fn();
      const view = renderComponent(
        resourceType === 'NODE' ? NodePage : WorkspacePage,
        { request, writable: true, onChanged: changed },
        {},
        { validate }
      );
      const button = (label: string) =>
        view.findAll('MarButton').find((node) => textContent(node).trim() === label)!;
      try {
        await flushComponent();
        const actionRow = view
          .findAll('div')
          .find((node) => node.props['class'] === 'mar-row-actions')!;
        expect(
          view
            .findAll('MarButton')
            .filter((node) => node.parent === actionRow)
            .map((node) => textContent(node).trim())
        ).toEqual([messages.edit, common.delete]);
        await trigger(button(messages.edit), 'onClick');
        const name = () =>
          view
            .findAll('MarInput')
            .find((node) => node.props['maxlength'] === (resourceType === 'NODE' ? 128 : 255))!;
        const submitEdit = () => {
          const save = button(common.save);
          expect(save.props.nativeType).toBe('submit');
          const form = view.findAll('MarForm').find((item) => item.props.id === save.props.form)!;
          return trigger(form, 'onSubmit', { preventDefault: vi.fn() });
        };
        await trigger(name(), 'onUpdate:modelValue', '  New client name  ');
        await submitEdit();
        expect(request.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
        const pending = Promise.withResolvers<Record<string, never>>();
        request.mockImplementationOnce(() => pending.promise);
        const save = submitEdit();
        await flushComponent();
        expect(button(messages.cancel4)?.props.disabled).toBe(true);
        expect(button(common.save)?.props.loading).toBe(true);
        pending.resolve({});
        await save;
        await trigger(button(messages.edit), 'onClick');
        await trigger(name(), 'onUpdate:modelValue', 'Second draft');
        expect(button(common.save)).toBeDefined();
        expect(name().props.modelValue).toBe('Second draft');
        expect(changed).toHaveBeenCalledOnce();
        changed.mockClear();
        await trigger(name(), 'onUpdate:modelValue', '  New client name  ');
        await submitEdit();
        expect(request).toHaveBeenCalledWith(endpoint, {
          method: 'PATCH',
          body: JSON.stringify({ displayName: 'New client name' })
        });
        expect(textContent(view.root)).toContain('Server canonical name');
        expect(changed).toHaveBeenCalledOnce();
        await trigger(button(common.delete), 'onClick');
        expect(request.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
        await trigger(button(common.delete), 'onClick');
        expect(confirmation).toHaveBeenCalledTimes(2);
        expect(request).toHaveBeenCalledWith(endpoint, { method: 'DELETE' });
        expect(view.findAll('MarTable')[0]?.props['data']).toEqual([]);
        expect(changed).toHaveBeenCalledTimes(2);
      } finally {
        view.unmount();
      }
    }
  );

  it('refreshes live Node details, preserves failed refresh state, and drives confirmed upgrade/cancellation', async () => {
    let version = '0.10.2';
    let waiting = false;
    let failRefresh = false;
    const node = () => ({
      id: 'node-1',
      displayName: 'Live fixture Node',
      connected: true,
      disabled: false,
      manageable: true,
      nodeAppVersion: version,
      ownership: { ownerType: 'PERSONAL', ownerUserId: 37 },
      metadata: {
        upgrade: { state: waiting ? 'WAITING_FOR_RUNS' : 'IDLE', activeRunCount: waiting ? 2 : 0 }
      },
      upgradeAvailability: { state: 'AVAILABLE', targetVersion: '0.10.40' }
    });
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith('/api/resources?'))
        return { nodes: [node()], workspaces: [], page: 1, pageSize: 20, total: 1, hasMore: false };
      if (path === '/api/nodes') {
        if (failRefresh) throw new Error('Fixture capability refresh unavailable');
        return { nodes: [node()] };
      }
      if (path.startsWith('/api/runner-usage/status')) return { statuses: [] };
      if (path.startsWith('/api/environment-secrets?')) return { secrets: [] };
      if (path === '/api/nodes/node-1/upgrade' && init?.method === 'POST') {
        waiting = true;
        return {};
      }
      if (path === '/api/nodes/node-1/upgrade/cancel' && init?.method === 'POST') {
        waiting = false;
        return {};
      }
      throw new Error(`Unexpected fixture request: ${path}`);
    });
    const confirmation = vi
      .spyOn(MarMessageBox, 'confirm')
      .mockRejectedValueOnce('cancel')
      .mockImplementation(async (_message, _title, options) => {
        await options?.submit?.(new AbortController().signal);
        return 'confirm' as const;
      });
    const view = renderComponent(NodePage, { request, writable: true });
    const button = (label: string) =>
      view.findAll('MarButton').find((node) => textContent(node).trim() === label)!;
    const refreshLabel = commonMessages['en-US'].generated.nodeDetailsDialogs.refreshCapabilities;
    try {
      await flushComponent();
      const table = view.findAll('MarTable')[0]!;
      const row = (table.props['data'] as object[])[0];
      await trigger(table, 'onRowClick', row);
      expect(request).toHaveBeenCalledWith('/api/nodes');
      expect(textContent(view.findAll('MarDialog')[0]!)).toContain('0.10.2');
      failRefresh = true;
      await trigger(button(refreshLabel), 'onClick');
      expect(showMessage).toHaveBeenCalledWith(
        'Fixture capability refresh unavailable',
        'error',
        expect.any(Error)
      );
      expect(textContent(view.findAll('MarDialog')[0]!)).toContain('0.10.2');
      failRefresh = false;
      version = '0.10.40';
      await trigger(button(refreshLabel), 'onClick');
      expect(textContent(view.findAll('MarDialog')[0]!)).toContain('0.10.40');
      expect(button(messages.pushUpgrade2).props['icon']).toBeTruthy();
      expect(button(messages.pushUpgrade2).props['type']).not.toBe('primary');
      await trigger(button(messages.pushUpgrade2), 'onClick');
      expect(request.mock.calls.some(([path]) => path.endsWith('/upgrade'))).toBe(false);
      await trigger(button(messages.pushUpgrade2), 'onClick');
      expect(confirmation).toHaveBeenCalledTimes(2);
      expect(request).toHaveBeenCalledWith('/api/nodes/node-1/upgrade', {
        method: 'POST',
        body: JSON.stringify({ targetVersion: '0.10.40' })
      });
      expect(button(messages.cancelUpgrade)).toBeDefined();
      expect(button(messages.cancelUpgrade).props['icon']).toBeTruthy();
      expect(button(messages.cancelUpgrade).props['type']).not.toBe('primary');
      await trigger(button(messages.cancelUpgrade), 'onClick');
      expect(request).toHaveBeenCalledWith('/api/nodes/node-1/upgrade/cancel', { method: 'POST' });
      expect(button(messages.cancelUpgrade)).toBeUndefined();
    } finally {
      view.unmount();
    }
  });
});
