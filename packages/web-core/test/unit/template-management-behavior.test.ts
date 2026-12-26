import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, provide, reactive } from 'vue';
import { DOCUMENTATION_AVAILABLE_KEY } from '../../src/service/documentation-availability.js';
import { MarMessageBox } from '../../src/service/message-box-service.js';
import Page from '../../src/view/settings/ConversationTemplateManagementPage.vue?unit-render';
import { i18n } from '../../src/service/locale-preference-service.js';
import { showMessage } from '../../src/service/message-feedback-service.js';
import {
  flushComponent,
  renderComponent,
  textContent,
  trigger
} from './support/component-renderer.js';

vi.mock('../../src/service/message-feedback-service.js', () => ({ showMessage: vi.fn() }));
const originalLocale = i18n.global.locale.value;
const template = {
  id: 'template-1',
  nodeId: 'node-1',
  name: 'Review template',
  description: '',
  status: 'ACTIVE',
  currentVersionId: 'version-1',
  available: true,
  createdAt: 1,
  updatedAt: 2,
  draftRevision: 3,
  publishedVersion: 1
};
const draft = {
  templateId: template.id,
  nodeId: template.nodeId,
  workspaceId: 'workspace-1',
  revision: 3,
  name: template.name,
  description: '',
  allowedModels: [{ modelId: 'coding-config-id', name: 'Coding' }],
  defaultModelId: 'coding-config-id',
  connectorIds: [],
  networkMode: 'NONE',
  quotas: { maxStorageBytes: 1024, maxUploadBytes: 512 },
  updatedAt: 2
};
const version = {
  id: 'version-1',
  templateId: template.id,
  version: 1,
  status: 'AVAILABLE',
  contentHash: 'a'.repeat(64),
  manifestHash: 'b'.repeat(64),
  mcpConfigHash: 'c'.repeat(64),
  fileCount: 42,
  totalBytes: 4096,
  hostPolicyVersion: 1,
  publishedByUserId: 1,
  publishedAt: 2
};
function detail(id = template.id) {
  return {
    template: { ...template, id, name: id },
    draft: { ...draft, templateId: id },
    versions: [{ ...version, templateId: id }]
  };
}
function fixture() {
  return vi.fn(async (path: string, _init?: RequestInit): Promise<unknown> => {
    if (path.startsWith('/api/admin/conversation-templates?')) {
      const page = Number(new URL(path, 'http://fixture').searchParams.get('page'));
      return {
        templates: [{ ...template, id: `template-${page}` }],
        page,
        pageSize: 20,
        total: 21,
        hasMore: page === 1
      };
    }
    if (path.includes('/model-options?')) return { models: draft.allowedModels };
    if (path.includes('/connector-options?')) return { connectors: [] };
    if (path.startsWith('/api/workspaces?')) return { workspaces: [] };
    if (path.endsWith('/template-1') || path.endsWith('/template-2'))
      return detail(path.split('/').at(-1));
    throw new Error(`Unexpected request: ${path}`);
  });
}
function button(view: ReturnType<typeof renderComponent>, label: string) {
  return view.findAll('MarButton').find((node) => textContent(node).trim() === label)!;
}
function developmentGuidePaths(view: ReturnType<typeof renderComponent>, label: string) {
  return view
    .findAll('a')
    .filter((link) => textContent(link).trim() === label)
    .map((link) => link.props.href);
}
beforeEach(() => {
  i18n.global.locale.value = 'en-US';
  vi.stubGlobal('Document', class {});
  vi.stubGlobal('ShadowRoot', class {});
  vi.mocked(showMessage).mockClear();
  vi.stubGlobal('window', {
    location: { search: '', href: 'http://fixture/console' },
    history: { replaceState() {} },
    setTimeout: (callback: () => void, delay: number) => globalThis.setTimeout(callback, delay),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  i18n.global.locale.value = originalLocale;
});

describe('Template management component behavior', () => {
  it('links to the development guide in the current language from the list only', async () => {
    const view = renderComponent(Page, { request: fixture(), writable: true, nodes: [] });
    try {
      await flushComponent();
      const label = 'Conversation Template Development Guide';
      const english = '/docs/en-US/administration/template-workspace-maintenance';
      expect(developmentGuidePaths(view, label)).toEqual([english]);
      await trigger(button(view, 'Edit'), 'onClick');
      expect(developmentGuidePaths(view, label)).toEqual([english]);
      i18n.global.locale.value = 'zh-CN';
      await flushComponent();
      const chinese = '/docs/administration/template-workspace-maintenance';
      expect(developmentGuidePaths(view, '对话模板开发手册')).toEqual([chinese]);
    } finally {
      view.unmount();
    }
  });

  it('does not offer a broken development guide link when documentation is unavailable', async () => {
    const request = fixture();
    const view = renderComponent(
      defineComponent({
        setup() {
          provide(DOCUMENTATION_AVAILABLE_KEY, false);
          return () => h(Page, { request, writable: true, nodes: [] });
        }
      })
    );
    try {
      await flushComponent();
      await trigger(button(view, 'Edit'), 'onClick');
      expect(developmentGuidePaths(view, 'Conversation Template Development Guide')).toHaveLength(
        0
      );
    } finally {
      view.unmount();
    }
  });

  it.each([
    {
      outcome: 'a passing preflight without claiming runtime validation',
      inspection: { valid: true, code: null, message: 'OK', checkedAt: 1 },
      message: 'Draft files and configuration passed validation. The template was not run.',
      type: 'success'
    },
    {
      outcome: 'a reserved path with actionable feedback',
      inspection: {
        valid: false,
        code: 'CONVERSATION_TEMPLATE_RESERVED_PATH',
        message: 'The conversation template source is invalid.',
        checkedAt: 1
      },
      message:
        'Draft validation failed: Rename any entry named files or scratch at the source Workspace root. These names are reserved for conversation directories.',
      type: 'error'
    }
  ])('reports $outcome', async ({ inspection, message, type }) => {
    const base = fixture();
    const view = renderComponent(
      Page,
      {
        request: (path: string, init?: RequestInit) =>
          path.endsWith('/template-1/test') ? Promise.resolve({ inspection }) : base(path, init),
        writable: true,
        nodes: []
      },
      {},
      { validate: async () => true }
    );
    try {
      await flushComponent();
      await trigger(button(view, 'Edit'), 'onClick');
      await trigger(button(view, 'Test draft'), 'onClick');
      expect(showMessage).toHaveBeenCalledWith(message, type);
    } finally {
      view.unmount();
    }
  });

  it('renders authoritative pages without slicing twice, opens version history and closes details', async () => {
    const request = fixture();
    const view = renderComponent(Page, { request, writable: true, nodes: [] });
    try {
      await flushComponent();
      const paging = view.findAll('MarPagination')[0]!;
      expect(paging.props.total).toBe(21);
      await trigger(paging, 'onCurrentChange', 2);
      const table = view.findAll('MarTable')[0]!;
      const rows = table.props.data as Array<{ id: string }>;
      expect(rows.map((row) => row.id)).toEqual(['template-2']);
      await trigger(table, 'onRowClick', rows[0]);
      expect(view.findAll('MarDialog')[0]!.props.title).toBe('template-2');
      expect(view.findAll('MarTable').at(-1)!.props.data).toEqual([
        { ...version, templateId: 'template-2' }
      ]);
      await trigger(button(view, i18n.global.t('common.close')), 'onClick');
      expect(view.findAll('MarDialog')).toHaveLength(0);
    } finally {
      view.unmount();
    }
  });

  it('ignores a late detail response after another row has been opened', async () => {
    let release!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    const base = fixture();
    const request = vi.fn((path: string, init?: RequestInit) =>
      path.endsWith('/template-1') ? pending : base(path, init)
    );
    const view = renderComponent(Page, { request, writable: false, nodes: [] });
    try {
      await flushComponent();
      const table = view.findAll('MarTable')[0]!;
      const first = trigger(table, 'onRowClick', template);
      await trigger(table, 'onRowClick', { ...template, id: 'template-2' });
      release(detail());
      await first;
      expect(view.findAll('MarDialog')[0]!.props.title).toBe('template-2');
      expect(showMessage).not.toHaveBeenCalled();
    } finally {
      view.unmount();
    }
  });

  it.each(['Save', 'Test draft'])(
    'blocks a second submission and invalidates %s during validation',
    async (action) => {
      const pending = Promise.withResolvers<boolean>();
      const validate = vi.fn(() => pending.promise);
      const request = fixture();
      const props = reactive({ request, writable: true, nodes: [] });
      const view = renderComponent(Page, props, {}, { validate });
      try {
        await flushComponent();
        await trigger(button(view, 'Edit'), 'onClick');
        const first = trigger(button(view, action), 'onClick');
        const second = trigger(button(view, action === 'Save' ? 'Test draft' : 'Save'), 'onClick');
        props.writable = false;
        await flushComponent();
        props.writable = true;
        await flushComponent();
        pending.resolve(true);
        await Promise.all([first, second]);
        expect(request.mock.calls.filter(([, init]) => init?.method)).toHaveLength(0);
        expect(validate).toHaveBeenCalledOnce();
      } finally {
        pending.resolve(false);
        view.unmount();
      }
    }
  );

  it.each(['Publish', 'Disable', 'Archive', 'Delete'])(
    'does not submit a stale %s confirmation after write access changes',
    async (action) => {
      const answer = Promise.withResolvers<'confirm'>();
      const confirm = vi.spyOn(MarMessageBox, 'confirm').mockReturnValue(answer.promise);
      const request = fixture();
      const props = reactive({ request, writable: true, nodes: [] });
      const view = renderComponent(Page, props);
      try {
        await flushComponent();
        const operation = trigger(button(view, action), 'onClick');
        await flushComponent();
        expect(confirm).toHaveBeenCalledOnce();
        props.writable = false;
        await flushComponent();
        props.writable = true;
        await flushComponent();
        answer.resolve('confirm');
        await operation;
        expect(request.mock.calls.filter(([, init]) => init?.method)).toHaveLength(0);
        expect(confirm.mock.lastCall?.[2]?.signal?.aborted).toBe(true);
      } finally {
        answer.resolve('confirm');
        view.unmount();
      }
    }
  );

  it('deduplicates publish preflight and refuses to confirm a different draft revision', async () => {
    const read = Promise.withResolvers<unknown>();
    const base = fixture();
    const request = vi.fn((path: string, init?: RequestInit) =>
      path.endsWith('/template-1') ? read.promise : base(path, init)
    );
    const confirm = vi.spyOn(MarMessageBox, 'confirm').mockRejectedValue('cancel');
    const view = renderComponent(Page, { request, writable: true, nodes: [] });
    try {
      await flushComponent();
      const publish = button(view, 'Publish');
      const first = trigger(publish, 'onClick');
      const second = trigger(publish, 'onClick');
      read.resolve({
        ...detail(),
        draft: { ...draft, revision: 4 },
        template: { ...template, draftRevision: 4 }
      });
      await Promise.all([first, second]);
      expect(request.mock.calls.filter(([path]) => path.endsWith('/template-1'))).toHaveLength(1);
      expect(confirm).not.toHaveBeenCalled();
      expect(showMessage).toHaveBeenCalledWith(
        i18n.global.t('conversationTemplates.errorRevisionConflict'),
        'error'
      );
      expect(button(view, 'Publish').props.loading).toBe(false);
    } finally {
      read.resolve(detail());
      view.unmount();
    }
  });

  it.each(['Disable', 'Archive', 'Delete'])(
    'reserves %s once through the authoritative refresh',
    async (action) => {
      const answer = Promise.withResolvers<'confirm'>();
      const refresh = Promise.withResolvers<void>();
      const confirm = vi
        .spyOn(MarMessageBox, 'confirm')
        .mockImplementation(async (_message, _title, options) => {
          await answer.promise;
          await options!.submit!(new AbortController().signal);
          return 'confirm' as const;
        });
      const base = fixture();
      const request = vi.fn(async (path: string, init?: RequestInit) => {
        if (init?.method) return;
        if (confirm.mock.calls.length > 0) await refresh.promise;
        return base(path, init);
      });
      const view = renderComponent(Page, { request, writable: true, nodes: [] });
      try {
        await flushComponent();
        const first = trigger(button(view, action), 'onClick');
        const second = trigger(button(view, action), 'onClick');
        answer.resolve('confirm');
        await flushComponent();
        expect(confirm).toHaveBeenCalledOnce();
        expect(request.mock.calls.filter(([, init]) => init?.method)).toEqual([
          [
            `/api/admin/conversation-templates/template-1${action === 'Delete' ? '' : '/' + action.toLowerCase()}`,
            { method: action === 'Delete' ? 'DELETE' : 'POST', signal: expect.any(AbortSignal) }
          ]
        ]);
        expect(button(view, action).props.loading).toBe(true);
        expect(button(view, 'Publish').props.disabled).toBe(true);
        refresh.resolve();
        await Promise.all([first, second]);
        expect(button(view, action).props.loading).toBe(false);
        expect(button(view, 'Publish').props.disabled).toBe(false);
      } finally {
        answer.resolve('confirm');
        refresh.resolve();
        view.unmount();
      }
    }
  );

  it('ignores a late failed history refresh after closing the detail of a successful publication', async () => {
    const result = Promise.withResolvers<unknown>();
    const history = Promise.withResolvers<unknown>();
    vi.spyOn(MarMessageBox, 'confirm').mockResolvedValue('confirm');
    const base = fixture();
    let finished = false;
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith('/publish')) return result.promise;
      if (finished && path.endsWith('/template-1')) return history.promise;
      return base(path, init);
    });
    const view = renderComponent(Page, { request, writable: true, nodes: [] });
    try {
      await flushComponent();
      const publishing = trigger(button(view, 'Publish'), 'onClick');
      await flushComponent();
      await trigger(view.findAll('MarTable')[0]!, 'onRowClick', template);
      finished = true;
      result.resolve({
        job: {
          id: 'job-1',
          templateId: template.id,
          draftRevision: 3,
          status: 'SUCCEEDED',
          stage: 'REGISTERED',
          versionId: version.id,
          errorCode: null,
          createdAt: 1,
          updatedAt: 2
        }
      });
      await flushComponent();
      expect(request.mock.calls.filter(([path]) => path.endsWith('/template-1'))).toHaveLength(3);
      await trigger(button(view, i18n.global.t('common.close')), 'onClick');
      history.reject(new Error('History is unavailable'));
      await publishing;
      expect(showMessage).toHaveBeenCalledWith(
        i18n.global.t('conversationTemplates.publishSucceeded'),
        'success'
      );
      expect(showMessage).toHaveBeenCalledOnce();
    } finally {
      result.resolve({});
      history.resolve(detail());
      view.unmount();
    }
  });

  it.each(['SUCCEEDED', 'FAILED'])(
    'confirms publication, polls the job and reports %s',
    async (status) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(MarMessageBox, 'confirm').mockResolvedValue(
        'confirm' as Awaited<ReturnType<typeof MarMessageBox.confirm>>
      );
      const job = {
        id: 'job-1',
        templateId: template.id,
        draftRevision: 3,
        stage: 'VALIDATING',
        status: 'RUNNING',
        errorCode: null,
        createdAt: 1,
        updatedAt: 2
      };
      const base = fixture();
      const request = vi.fn(async (path: string, init?: RequestInit) => {
        if (path.endsWith('/publish')) return { job };
        if (path.endsWith('/publish-jobs/job-1'))
          return {
            job: {
              ...job,
              status,
              ...(status === 'SUCCEEDED'
                ? { stage: 'REGISTERED', versionId: version.id }
                : { errorCode: 'CONVERSATION_TEMPLATE_MODEL_INVALID' })
            }
          };
        return base(path, init);
      });
      const view = renderComponent(Page, { request, writable: true, nodes: [] });
      try {
        await flushComponent();
        const publishing = trigger(
          button(view, i18n.global.t('conversationTemplates.publish')),
          'onClick'
        );
        await flushComponent();
        expect(MarMessageBox.confirm).toHaveBeenCalledOnce();
        const write = request.mock.calls.find(([, init]) => init?.method === 'POST')!;
        expect(write[0]).toBe('/api/admin/conversation-templates/template-1/publish');
        expect(JSON.parse(String(write[1]!.body))).toMatchObject({
          templateId: template.id,
          draftRevision: 3,
          requestId: expect.any(String)
        });
        expect(button(view, i18n.global.t('conversationTemplates.publish')).props.loading).toBe(
          true
        );
        expect(button(view, 'Edit').props.disabled).not.toBe(true);
        const table = view.findAll('MarTable')[0]!;
        await trigger(table, 'onRowClick', template);
        await trigger(button(view, i18n.global.t('common.close')), 'onClick');
        expect(view.findAll('MarDialog')).toHaveLength(0);
        const duplicate = trigger(button(view, 'Publish'), 'onClick');
        await flushComponent();
        expect(MarMessageBox.confirm).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1000);
        await Promise.all([publishing, duplicate]);
        // Preflight and the explicit history read only; closing cancels the refresh target.
        expect(request.mock.calls.filter(([path]) => path.endsWith('/template-1'))).toHaveLength(2);
        expect(request).toHaveBeenCalledWith(
          '/api/admin/conversation-templates/template-1/publish-jobs/job-1'
        );
        expect(showMessage).toHaveBeenCalledWith(
          i18n.global.t(
            status === 'SUCCEEDED'
              ? 'conversationTemplates.publishSucceeded'
              : 'conversationTemplates.errorModelInvalid'
          ),
          status === 'SUCCEEDED' ? 'success' : 'error'
        );
      } finally {
        view.unmount();
      }
    }
  );
});
