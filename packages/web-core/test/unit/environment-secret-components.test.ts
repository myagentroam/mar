import { apiErrorFromResponse } from '../../src/util/api-error.js';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSSRApp, defineComponent, h, reactive, ref } from 'vue';
import { renderToString } from 'vue/server-renderer';
import SecretPage from '../../src/view/settings/SecretManagementPage.vue?unit-render';
import Details from '../../src/view/settings/NodeDetailsDialogs.vue?unit-render';
import SecretManager from '../../src/view/settings/EnvironmentSecretManager.vue?unit-render';
import ManagementPagination from '../../src/view/settings/ManagementPagination.vue?unit-render';
import {
  flushComponent,
  renderComponent,
  textContent,
  trigger
} from './support/component-renderer.js';
import { i18n } from '../../src/service/locale-preference-service.js';
import { commonMessages } from '../../src/i18n/messages.js';
import { AuthenticationContextChangedError } from '../../src/service/workbench-http-service.js';
import { MarMessageBox } from '../../src/service/message-box-service.js';

const originalLocale = i18n.global.locale.value;
beforeEach(() => vi.stubGlobal('HTMLElement', class {}));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  i18n.global.locale.value = originalLocale;
});

describe('Public environment secret management', () => {
  it.each([
    { scope: 'PERSONAL', nodeId: undefined, workspaceId: undefined, sortable: 1 },
    { scope: 'NODE', nodeId: 'node-fixture', workspaceId: undefined, sortable: 0 },
    { scope: 'WORKSPACE', nodeId: 'node-fixture', workspaceId: 'workspace-fixture', sortable: 0 }
  ])(
    'loads the table for the first $scope read and manual refresh',
    async ({ scope, nodeId, workspaceId, sortable }) => {
      vi.stubGlobal('window', {
        location: { search: '', href: 'http://fixture/console' },
        history: { replaceState: vi.fn() },
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
      });
      const first = Promise.withResolvers<unknown>();
      const next = Promise.withResolvers<unknown>();
      const result = { secrets: [], page: 1, pageSize: 20, total: 0, hasMore: false };
      const request = vi.fn().mockReturnValueOnce(first.promise).mockReturnValue(next.promise);
      const view = renderComponent(SecretManager, {
        request,
        writable: true,
        scopes: [scope],
        nodeId,
        workspaceId
      });
      const table = () => view.findAll('MarTable')[0]!.props;
      const refresh = () =>
        view
          .findAll('MarButton')
          .find(
            (node) =>
              textContent(node).trim() ===
              i18n.global.t('generated.environmentSecretManager.refresh')
          )!;
      try {
        await flushComponent();
        expect(table()['aria-busy']).toBe(true);
        expect(
          view.findAll('span').filter((node) => node.props.role === 'progressbar')
        ).toHaveLength(1);
        first.resolve(result);
        await flushComponent();
        expect(table()['aria-busy']).toBe(false);
        expect(
          view.findAll('button').filter((node) => node.props.class === 'mar-ui-table__sort')
        ).toHaveLength(sortable);

        const refreshing = trigger(refresh(), 'onClick');
        await flushComponent();
        expect(request).toHaveBeenCalledTimes(2);
        expect(refresh().props['disabled']).toBe(true);
        const create = view
          .findAll('MarButton')
          .find(
            (node) =>
              textContent(node).trim() ===
              i18n.global.t('generated.environmentSecretManager.addSecret')
          )!;
        expect(create.props['disabled']).not.toBe(true);
        expect(refresh().props['loading']).not.toBe(true);
        expect(table()['aria-busy']).toBe(true);
        expect(
          view.findAll('span').filter((node) => node.props.role === 'progressbar')
        ).toHaveLength(1);
        next.resolve(result);
        await refreshing;
        expect(refresh().props['disabled']).toBe(false);
        expect(table()['aria-busy']).toBe(false);
      } finally {
        view.unmount();
      }
    }
  );

  it('loads the table for filter reads after the first page has loaded empty', async () => {
    vi.stubGlobal('window', {
      location: { search: '', href: 'http://fixture/console' },
      history: { replaceState: vi.fn() },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
    });
    const result = { secrets: [], page: 1, pageSize: 20, total: 0, hasMore: false };
    const filtered = Promise.withResolvers<unknown>();
    const request = vi.fn().mockResolvedValueOnce(result).mockReturnValue(filtered.promise);
    const view = renderComponent(SecretManager, { request, scopes: ['PERSONAL'] });
    const table = () => view.findAll('MarTable')[0]!.props;
    try {
      await flushComponent();
      expect(table()['aria-busy']).toBe(false);
      await trigger(view.findAll('MarInput')[0]!, 'onUpdate:modelValue', 'FILTER');
      expect(request).toHaveBeenLastCalledWith(expect.stringContaining('keyword=FILTER'));
      expect(table()['aria-busy']).toBe(true);
      expect(view.findAll('span').filter((node) => node.props.role === 'progressbar')).toHaveLength(
        1
      );
      filtered.resolve(result);
      await flushComponent();
      expect(table()['aria-busy']).toBe(false);
    } finally {
      view.unmount();
    }
  });

  it('reserves a single secret validation and drops it when write access is lost and restored', async () => {
    vi.stubGlobal('window', {
      location: { search: '', href: 'http://fixture/console' },
      history: { replaceState: vi.fn() },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
    });
    const pending = Promise.withResolvers<boolean>();
    const validate = vi.fn(() => pending.promise);
    const request = vi.fn().mockResolvedValue({ secrets: [] });
    const props = reactive({
      request,
      scopes: ['NODE'],
      nodeId: 'node',
      writable: true,
      active: true
    });
    const view = renderComponent(SecretManager, props, {}, { validate });
    try {
      await flushComponent();
      await trigger(
        view.findAll('MarButton').find((node) => node.props.type === 'primary')!,
        'onClick'
      );
      const save = view
        .findAll('MarButton')
        .filter((node) => node.props.type === 'primary')
        .at(-1)!;
      const first = trigger(save, 'onClick');
      const duplicate = trigger(save, 'onClick');
      await flushComponent();
      props.writable = false;
      await flushComponent();
      props.writable = true;
      await flushComponent();
      pending.resolve(true);
      await Promise.all([first, duplicate]);
      expect(request.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
      expect(validate).toHaveBeenCalledOnce();
      expect(view.findAll('MarForm')[0]?.props.disabled).toBe(false);
    } finally {
      pending.resolve(false);
      view.unmount();
    }
  });

  it.each(['switch', 'freeze', 'close', 'unmount'])(
    'invalidates a pending secret deletion on %s',
    async (change) => {
      vi.stubGlobal('window', {
        location: { search: '', href: 'http://fixture/console' },
        history: { replaceState: vi.fn() },
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
      });
      const answer = Promise.withResolvers<'confirm'>();
      const confirm = vi.spyOn(MarMessageBox, 'confirm').mockReturnValue(answer.promise);
      const row = {
        id: 'target',
        name: 'FIXTURE_KEY',
        scope: 'WORKSPACE',
        nodeId: 'node',
        workspaceId: 'one'
      };
      const request = vi.fn().mockResolvedValue({ secrets: [row] });
      const props = reactive({
        request,
        scopes: ['WORKSPACE'],
        active: true,
        writable: true,
        nodeId: 'node',
        workspaceId: 'one'
      });
      const view = renderComponent(SecretManager, props);
      let mounted = true;
      try {
        await flushComponent();
        const remove = view
          .findAll('MarButton')
          .find(
            (node) =>
              textContent(node).trim() ===
              i18n.global.t('generated.environmentSecretManager.delete')
          )!;
        const pending = trigger(remove, 'onClick');
        await flushComponent();
        expect(confirm).toHaveBeenCalledOnce();
        if (change === 'switch') props.workspaceId = 'two';
        if (change === 'freeze') props.writable = false;
        if (change === 'close') props.active = false;
        if (change === 'unmount') {
          view.unmount();
          mounted = false;
        }
        await flushComponent();
        answer.resolve('confirm');
        await pending;
        expect(request.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(0);
        expect(confirm.mock.lastCall?.[2]?.signal?.aborted).toBe(true);
      } finally {
        answer.resolve('confirm');
        if (mounted) view.unmount();
      }
    }
  );

  it.each([
    { scope: 'PERSONAL', nodeId: undefined, workspaceId: undefined },
    { scope: 'NODE', nodeId: 'node', workspaceId: undefined },
    { scope: 'WORKSPACE', nodeId: 'node', workspaceId: 'workspace' }
  ])(
    'retires visible and pending secret reads when the $scope list loses access',
    async ({ scope, nodeId, workspaceId }) => {
      vi.stubGlobal('window', {
        location: { search: '', href: 'http://fixture/console' },
        history: { replaceState: vi.fn() },
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
      });
      const row = { id: 'secret-1', name: 'DEMO_KEY', scope, nodeId, workspaceId };
      const data = { secrets: [row], page: 1, pageSize: 20, total: 1, hasMore: false };
      const pending = Promise.withResolvers<{ value: string }>();
      const denial = apiErrorFromResponse({}, 403);
      const request = vi
        .fn()
        .mockResolvedValueOnce(data)
        .mockResolvedValueOnce({ value: 'shown-fixture' })
        .mockRejectedValueOnce(new Error('offline'))
        .mockRejectedValueOnce(denial)
        .mockResolvedValueOnce(data)
        .mockReturnValueOnce(pending.promise)
        .mockRejectedValueOnce(denial);
      const view = renderComponent(SecretManager, {
        request,
        scopes: [scope],
        nodeId,
        workspaceId
      });
      const open = () => trigger(view.findAll('MarTable')[0]!, 'onRowClick', row);
      const reveal = () =>
        trigger(
          view.findAll('button').find((n) => 'aria-pressed' in n.props)!,
          'onClick'
        );
      const refresh = () =>
        trigger(
          view
            .findAll('MarButton')
            .find(
              (n) =>
                textContent(n).trim() ===
                i18n.global.t('generated.environmentSecretManager.refresh')
            )!,
          'onClick'
        );
      try {
        await flushComponent();
        await open();
        await reveal();
        await refresh();
        expect(textContent(view.root)).toContain('shown-fixture');
        await refresh();
        await flushComponent();
        expect(textContent(view.root)).not.toContain('shown-fixture');
        expect(view.findAll('MarTable')[0]!.props.data).toEqual([]);
        await refresh();
        await open();
        const showing = reveal();
        await flushComponent();
        const signal = request.mock.calls.at(-1)![1].signal as AbortSignal;
        await refresh();
        await flushComponent();
        expect(signal.aborted).toBe(true);
        pending.resolve({ value: 'late-fixture' });
        await showing;
        expect(textContent(view.root)).not.toContain('late-fixture');
      } finally {
        pending.resolve({ value: 'late-fixture' });
        view.unmount();
      }
    }
  );

  it('reads a secret only on reveal and discards a response from a closed detail', async () => {
    vi.stubGlobal('window', {
      location: { search: '', href: 'http://fixture/console' },
      history: { replaceState: vi.fn() },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
    });
    const row = { id: 'secret-1', name: 'FIXTURE_KEY', scope: 'PERSONAL' };
    const pending = Promise.withResolvers<{ value: string }>();
    const request = vi
      .fn()
      .mockResolvedValueOnce({ secrets: [row], page: 1, pageSize: 20, total: 1, hasMore: false })
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ value: 'current-fixture-value' });
    const view = renderComponent(SecretManager, { request, scopes: ['PERSONAL'] });
    const open = () => trigger(view.findAll('MarTable')[0]!, 'onRowClick', row);
    const toggle = () => view.findAll('button').find((node) => 'aria-pressed' in node.props)!;
    try {
      await flushComponent();
      await open();
      expect(request).toHaveBeenCalledOnce();
      expect(toggle().props['aria-pressed']).toBe(false);
      const reveal = trigger(toggle(), 'onClick');
      await flushComponent();
      expect(request).toHaveBeenLastCalledWith('/api/environment-secrets/secret-1/value', {
        cache: 'no-store',
        signal: expect.any(AbortSignal)
      });
      const signal = request.mock.calls[1]![1].signal as AbortSignal;
      await trigger(view.findAll('MarDialog')[0]!, 'onUpdate:modelValue', false);
      expect(signal.aborted).toBe(true);
      await open();
      pending.resolve({ value: 'discarded-fixture-value' });
      await reveal;
      expect(textContent(view.root)).not.toContain('discarded-fixture-value');
      expect(toggle().props['aria-pressed']).toBe(false);
      await trigger(toggle(), 'onClick');
      expect(textContent(view.root)).toContain('current-fixture-value');
      expect(toggle().props['aria-pressed']).toBe(true);
      await trigger(toggle(), 'onClick');
      expect(textContent(view.root)).not.toContain('current-fixture-value');
      expect(request).toHaveBeenCalledTimes(3);
    } finally {
      view.unmount();
    }
  });

  it.each([
    [new AuthenticationContextChangedError(), 0],
    [new DOMException('Request aborted', 'AbortError'), 1],
    [new Error('Request failed'), 1]
  ] as const)(
    'reports current initial-read failures without an incremental retry (%s)',
    async (cause, expectedFailures) => {
      vi.stubGlobal('window', {
        location: { search: '', href: 'http://fixture/console' },
        history: { replaceState: vi.fn() },
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
      });
      const error = feedback.error;
      const request = vi.fn().mockRejectedValue(cause);
      const view = renderComponent(SecretManager, {
        request,
        scopes: ['PERSONAL'],
        writable: true
      });
      try {
        await flushComponent();
        expect(request).toHaveBeenCalledOnce();
        expect(error).not.toHaveBeenCalled();
        expect(view.findAll('MarTable')[0]!.props['aria-busy']).toBe(false);
        expect(textContent(view.root).includes(i18n.global.t('common.listLoadFailed'))).toBe(
          expectedFailures === 1
        );
        expect(textContent(view.root)).not.toContain(i18n.global.t('common.loadFailedRetry'));
      } finally {
        view.unmount();
      }
    }
  );

  it('exposes an explicit retry for a failed mobile incremental page', async () => {
    const retry = vi.fn();
    const view = renderComponent(ManagementPagination, {
      mobile: true,
      mobileVisibleCount: 1,
      total: 2,
      page: 1,
      pageSize: 20,
      hasMore: true,
      failed: true,
      incrementalFailed: true,
      error: new Error('Page unavailable'),
      onRetry: retry
    });
    try {
      const button = view
        .findAll('MarButton')
        .find((node) => textContent(node).includes(i18n.global.t('common.loadFailedRetry')));
      expect(button).toBeDefined();
      await trigger(button!, 'onClick');
      expect(retry).toHaveBeenCalledOnce();
    } finally {
      view.unmount();
    }
  });

  it.each([undefined, false, true])(
    'reads only the permitted Workspace scope (permission=%s) and resets on target change',
    async (manageable) => {
      vi.stubGlobal('window', {
        location: { search: '' },
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
      });
      const workspaceId = ref('workspace/one');
      const overridesPath = () =>
        `/api/connectors/nodes/node%2Fid/workspaces/${encodeURIComponent(workspaceId.value)}/overrides`;
      const request = vi.fn(async (path: string, _init?: RequestInit) => {
        if (path === overridesPath()) return { overrides: [] };
        return {
          secrets: [
            {
              id: 'node-secret',
              scope: 'NODE',
              nodeId: 'node/id',
              workspaceId: null,
              name: 'WRONG_NODE',
              value: 'node-only'
            },
            {
              id: 'other-workspace',
              scope: 'WORKSPACE',
              nodeId: 'node/id',
              workspaceId: 'workspace/other',
              name: 'WRONG_WORKSPACE',
              value: 'other-only'
            },
            {
              id: 'target',
              scope: 'WORKSPACE',
              nodeId: 'node/id',
              workspaceId: workspaceId.value,
              name: 'TARGET_WORKSPACE',
              value: workspaceId.value
            }
          ]
        };
      });
      const view = renderComponent(
        defineComponent({
          setup: () => () =>
            h(Details, {
              request,
              nodeOpen: false,
              workspaceOpen: true,
              usageOpen: false,
              usageDisabledReason: () => '',
              workspace: { id: workspaceId.value, label: 'Workspace fixture', path: '/fixture' },
              workspaceNodeId: 'node/id',
              workspaceSecretManageable: manageable,
              secretWritable: true
            })
        })
      );
      try {
        await flushComponent();
        if (manageable !== true) {
          expect(request.mock.calls.map(([path]) => path)).toEqual([overridesPath()]);
          expect(textContent(view.root)).not.toContain('TARGET_WORKSPACE');
          return;
        }
        expect(request).toHaveBeenCalledWith(
          '/api/environment-secrets?nodeId=node%2Fid&workspaceId=workspace%2Fone'
        );
        expect(textContent(view.root)).toContain('TARGET_WORKSPACE');
        expect(textContent(view.root)).not.toMatch(/WRONG_NODE|WRONG_WORKSPACE/u);
        const add = view.findAll('MarButton').find((node) => node.props['type'] === 'primary')!;
        await trigger(add, 'onClick');
        expect(view.findAll('MarForm')).toHaveLength(1);
        workspaceId.value = 'workspace/two';
        await flushComponent();
        expect(request).toHaveBeenLastCalledWith(
          '/api/environment-secrets?nodeId=node%2Fid&workspaceId=workspace%2Ftwo'
        );
        expect(view.findAll('MarForm')).toHaveLength(0);
        expect(textContent(view.root)).not.toContain('workspace/one');
      } finally {
        view.unmount();
      }
    }
  );
  it('passes host form context, saves through the API, and reports failures without browser persistence', async () => {
    i18n.global.locale.value = 'en-US';
    const replaceState = vi.fn();
    vi.stubGlobal('window', {
      location: { search: '', href: 'http://fixture/console' },
      history: { replaceState },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
    });
    const storage = {
      getItem: vi.fn().mockReturnValue('stale-browser-fixture'),
      setItem: vi.fn(),
      removeItem: vi.fn()
    };
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('sessionStorage', storage);
    const error = feedback.error;

    let failSave = true;
    const request = vi.fn(async (_path: string, init?: RequestInit) => {
      if (init?.method === 'POST' && failSave) throw new Error('Fixture save failure');
      return { secrets: [], page: 1, pageSize: 20, total: 0, hasMore: false };
    });
    const validate = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const view = renderComponent(
      SecretManager,
      {
        request,
        scopes: ['PERSONAL'],
        writable: true,
        active: true,
        formContext: { fixtureOwner: 27 }
      },
      {
        'create-fields': () => h('p', 'Host owner fields')
      },
      { validate }
    );
    try {
      await flushComponent();
      const keyword = view.findAll('MarInput')[0]!;
      await trigger(keyword, 'onUpdate:modelValue', 'fixture-filter');
      expect(replaceState.mock.calls.at(-1)?.[2]).toContain('secrets.keyword=fixture-filter');
      await trigger(
        view
          .findAll('MarButton')
          .find(
            (node) =>
              textContent(node).trim() ===
              commonMessages['en-US'].generated.environmentSecretManager.addSecret
          )!,
        'onClick'
      );
      expect(textContent(view.root)).toContain('Host owner fields');
      expect(view.findAll('MarForm')[0]?.props['model']).toMatchObject({ fixtureOwner: 27 });
      const inputs = view.findAll('MarInput').filter((node) => node !== keyword);
      await trigger(inputs[0]!, 'onUpdate:modelValue', 'FIXTURE_VALUE');
      await trigger(inputs[1]!, 'onUpdate:modelValue', 'fixture-only-value');
      await trigger(
        view.findAll('MarButton').find((node) => textContent(node).trim() === 'Save')!,
        'onClick'
      );
      expect(validate).toHaveBeenCalledOnce();
      expect(request.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
      await trigger(
        view.findAll('MarButton').find((node) => textContent(node).trim() === 'Save')!,
        'onClick'
      );
      expect(request).toHaveBeenCalledWith('/api/environment-secrets', {
        method: 'POST',
        body: JSON.stringify({
          scope: 'PERSONAL',
          name: 'FIXTURE_VALUE',
          value: 'fixture-only-value'
        })
      });
      expect(error).toHaveBeenCalledOnce();
      expect(view.findAll('MarForm')).toHaveLength(1);
      failSave = false;
      await trigger(
        view.findAll('MarButton').find((node) => textContent(node).trim() === 'Save')!,
        'onClick'
      );
      expect(view.findAll('MarForm')).toHaveLength(0);
      expect(storage.getItem).not.toHaveBeenCalled();
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(storage.removeItem).not.toHaveBeenCalled();
    } finally {
      view.unmount();
    }
  });

  it.each(['en-US', 'zh-CN'] as const)(
    'has complete independent messages and read-only rendering in %s',
    async (locale) => {
      for (const file of [
        'view/settings/EnvironmentSecretManager.vue',
        'view/settings/SecretManagementPage.vue',
        'service/environment-secret-service.ts'
      ]) {
        const source = readFileSync(new URL(`../../src/${file}`, import.meta.url), 'utf8');
        for (const match of source.matchAll(/translate\(\s*['"]([^'"]+)['"]/gu)) {
          let value: unknown = commonMessages[locale];
          for (const key of match[1]!.split('.')) value = (value as Record<string, unknown>)?.[key];
          expect(value, match[1]).toBeTypeOf('string');
        }
      }
      vi.stubGlobal('window', { location: { search: '' }, matchMedia: () => ({ matches: false }) });
      i18n.global.locale.value = locale;
      const request = vi.fn(async <T>() => ({ secrets: [] }) as T);
      const app = createSSRApp({
        render: () => h(SecretPage, { request, writable: false })
      });
      app.use(i18n);
      app.directive('tooltip', { getSSRProps: () => ({}) });
      const html = await renderToString(app);
      expect(html).toContain(
        commonMessages[locale].generated.environmentSecretManager.environmentSecrets
      );
      expect(html).not.toContain(
        commonMessages[locale].generated.environmentSecretManager.addSecret
      );
      expect(request).not.toHaveBeenCalled();
    }
  );
});

beforeEach(() => {
  for (const spy of Object.values(feedback)) spy.mockClear();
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
