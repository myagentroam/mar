import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reactive } from 'vue';
import SecretManager from '../../../../packages/web-core/src/view/settings/EnvironmentSecretManager.vue?unit-render';
import ScheduleEditor from '../../../../packages/web-core/src/view/automation/AutomationEditor.vue?unit-render';
import { automationClient } from '../../../../packages/web-core/src/service/automation-client.js';
import OrganizationPage from '../../src/view/settings/OrganizationManagementPage.vue?unit-render';
import EnterpriseSettings from '../../src/view/settings/SettingsContent.vue?unit-render';
import {
  i18n,
  translate
} from '../../../../packages/web-core/src/service/locale-preference-service.js';
import { showMessage } from '../../../../packages/web-core/src/service/message-feedback-service.js';
import { MarMessageBox } from '../../../../packages/web-core/src/service/message-box-service.js';
import {
  flushComponent,
  renderComponent,
  textContent,
  trigger
} from '../../../../packages/web-core/test/unit/support/component-renderer.js';

vi.mock('../../../../packages/web-core/src/service/message-feedback-service.js', () => ({
  showMessage: vi.fn()
}));

const originalLocale = i18n.global.locale.value;
const summary = {
  organizationId: 2,
  name: 'Team',
  parentName: 'Root',
  parentId: 1,
  counts: {},
  templates: [],
  sensitive: []
};
beforeEach(() => {
  i18n.global.locale.value = 'en-US';
  vi.stubGlobal('__MAR_WEB_VERSION__', 'test');
  vi.stubGlobal('HTMLElement', class {});
  vi.stubGlobal('Document', class {});
  vi.stubGlobal('ShadowRoot', class {});
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {} });
  vi.stubGlobal('document', {
    documentElement: {
      setAttribute() {},
      removeAttribute() {},
      classList: { add() {}, remove() {} },
      style: { setProperty() {}, removeProperty() {} }
    }
  });
  vi.stubGlobal('window', {
    location: { search: '', href: 'https://fixture.test/console', origin: 'https://fixture.test' },
    history: { replaceState() {} },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  });
  vi.spyOn(MarMessageBox, 'confirm').mockImplementation(async (_message, _title, options) => {
    await options?.submit?.(new AbortController().signal);
    return 'confirm' as const;
  });
});
afterEach(() => {
  i18n.global.locale.value = originalLocale;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(showMessage).mockClear();
});

function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function button(view: ReturnType<typeof renderComponent>, label: string) {
  const found = view
    .findAll('MarButton')
    .find((node) => textContent(node).trim() === label || node.props['aria-label'] === label);
  expect(found, label).toBeDefined();
  return found!;
}
function clickPending(view: ReturnType<typeof renderComponent>, label: string) {
  const action = button(view, label);
  if (action.props.nativeType === 'submit') {
    const form = view.findAll('MarForm').find((node) => node.props.id === action.props.form)!;
    return trigger(form, 'onSubmit', { preventDefault: vi.fn() });
  }
  return (action.props.onClick as () => Promise<void>)();
}

describe('submission and authoritative reread loading', () => {
  it.each([
    ['PERSONAL', 'success'],
    ['NODE', 'success'],
    ['PERSONAL', 'failure'],
    ['NODE', 'failure'],
    ['PERSONAL', 'read-failure'],
    ['NODE', 'read-failure']
  ] as const)('separates %s secret submission from list loading (%s)', async (scope, outcome) => {
    const write = deferred();
    const read = deferred();
    const result = { secrets: [], page: 1, pageSize: 20, total: 0, hasMore: false };
    const request = vi
      .fn()
      .mockResolvedValueOnce(result)
      .mockImplementation((_path: string, init?: RequestInit) =>
        init?.method === 'POST' ? write.promise : read.promise
      );
    const view = renderComponent(SecretManager, {
      request,
      scopes: [scope],
      active: true,
      writable: true,
      ...(scope === 'NODE' ? { nodeId: 'node' } : {})
    });
    const table = () => view.findAll('MarTable')[0]!;
    try {
      await flushComponent();
      await trigger(
        button(view, translate('generated.environmentSecretManager.addSecret')),
        'onClick'
      );
      const fields = view.findAll('MarInput').slice(-2);
      await trigger(fields[0]!, 'onUpdate:modelValue', 'FIXTURE_SECRET');
      await trigger(fields[1]!, 'onUpdate:modelValue', 'fixture value');
      const submission = clickPending(view, 'Save');
      await flushComponent();
      expect(button(view, 'Save').props.loading).toBe(true);
      expect(button(view, 'Cancel').props.disabled).toBe(true);
      expect(view.findAll('MarForm')[0]!.props.disabled).toBe(true);
      expect(table().props['aria-busy']).toBe(false);
      expect(view.findAll('MarDialog')[0]!.props.doing).toBe(true);
      await clickPending(view, 'Save');
      expect(request.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
      if (outcome === 'failure') {
        write.reject(new Error('Write failed'));
        await submission;
        await flushComponent();
        expect(button(view, 'Save').props.loading).toBe(false);
        expect(view.findAll('MarForm')[0]!.props.disabled).toBe(false);
        expect(view.findAll('MarDialog')[0]!.props.doing).toBe(false);
        expect(request).toHaveBeenCalledTimes(2);
      } else {
        write.resolve({});
        await flushComponent();
        expect(view.findAll('MarForm')).toHaveLength(0);
        expect(request).toHaveBeenCalledTimes(3);
        expect(table().props['aria-busy']).toBe(false);
        expect(showMessage).toHaveBeenCalledWith(translate('common.created'), 'success');
        const add = button(view, translate('generated.environmentSecretManager.addSecret'));
        expect(add.props.disabled).toBe(false);
        await trigger(add, 'onClick');
        await trigger(view.findAll('MarInput').at(-2)!, 'onUpdate:modelValue', 'NEXT_SECRET');
        if (outcome === 'read-failure') read.reject(new Error('Read failed'));
        else read.resolve(result);
        await submission;
        await flushComponent();
        expect(table().props['aria-busy']).toBe(false);
        expect(view.findAll('MarInput').at(-2)?.props.modelValue).toBe('NEXT_SECRET');
        expect(
          button(view, translate('generated.environmentSecretManager.addSecret')).props.disabled
        ).toBe(false);
      }
      expect(vi.mocked(showMessage).mock.calls.filter(([, type]) => type === 'error')).toHaveLength(
        outcome === 'failure' ? 1 : 0
      );
      if (scope === 'PERSONAL' && outcome === 'read-failure') {
        expect(
          view
            .findAll('button')
            .some((node) => textContent(node).includes(translate('common.loadFailedRetry')))
        ).toBe(false);
      }
    } finally {
      view.unmount();
    }
  });

  it.each(['validation', 'confirmation'] as const)(
    'invalidates organization %s across a write freeze',
    async (phase) => {
      const request = vi.fn().mockResolvedValue({
        summary,
        organizations: [{ id: 2, name: 'Team', parentOrganizationId: 1 }]
      });
      const props = reactive({ request, writable: true });
      const validation = Promise.withResolvers<boolean>();
      const validate = vi.fn(() => validation.promise);
      const answer = Promise.withResolvers<'confirm'>();
      const confirm = vi.mocked(MarMessageBox.confirm).mockReturnValue(answer.promise);
      const view = renderComponent(OrganizationPage, props, {}, { validate });
      try {
        await flushComponent();
        const label = (key: string) => translate('generated.organizationUserManagementPage.' + key);
        if (phase === 'validation') await clickPending(view, label('edit'));
        const first = clickPending(view, label(phase === 'validation' ? 'save' : 'delete'));
        const second = clickPending(view, label(phase === 'validation' ? 'save' : 'delete'));
        await flushComponent();
        props.writable = false;
        await flushComponent();
        props.writable = true;
        await flushComponent();
        validation.resolve(true);
        answer.resolve('confirm');
        await Promise.all([first, second]);
        expect(request.mock.calls.filter(([, init]) => init?.method)).toEqual([]);
        if (phase === 'validation') expect(validate).toHaveBeenCalledOnce();
        else {
          expect(confirm).toHaveBeenCalledOnce();
          expect(confirm.mock.lastCall?.[2]).toMatchObject({
            type: 'danger',
            signal: { aborted: true }
          });
        }
      } finally {
        validation.resolve(false);
        answer.resolve('confirm');
        view.unmount();
      }
    }
  );

  it.each(['success', 'failure'] as const)(
    'does not refresh or report a late organization deletion after leaving the page (%s)',
    async (outcome) => {
      const write = deferred();
      const request = vi
        .fn()
        .mockResolvedValueOnce({
          organizations: [{ id: 2, name: 'Team', parentOrganizationId: 1 }]
        })
        .mockResolvedValueOnce({ summary })
        .mockReturnValueOnce(write.promise);
      const view = renderComponent(OrganizationPage, { request, writable: true });
      await flushComponent();
      const deletion = clickPending(
        view,
        translate('generated.organizationUserManagementPage.delete')
      );
      await flushComponent();
      view.unmount();
      expect(request).toHaveBeenLastCalledWith('/api/organizations/2', {
        method: 'DELETE',
        body: JSON.stringify(summary)
      });
      if (outcome === 'success') write.resolve({});
      else write.reject(new Error('Late deletion failure'));
      await deletion;
      expect(request).toHaveBeenCalledTimes(3);
      expect(showMessage).not.toHaveBeenCalled();
    }
  );

  it.each(['success', 'failure'] as const)(
    'keeps the organization reread authoritative after deletion when the older refresh ends in %s',
    async (outcome) => {
      const previous = { organizations: [{ id: 2, name: 'Team', parentOrganizationId: 1 }] };
      const oldRead = deferred<typeof previous>();
      const freshRead = deferred<typeof previous>();
      const write = deferred();
      const request = vi
        .fn()
        .mockResolvedValueOnce(previous)
        .mockImplementationOnce(() => oldRead.promise)
        .mockResolvedValueOnce({ summary })
        .mockImplementationOnce(() => write.promise)
        .mockImplementationOnce(() => freshRead.promise);
      const view = renderComponent(OrganizationPage, { request, writable: true });
      const table = () => view.findAll('MarTable')[0]!;
      const refreshLabel = translate('generated.organizationUserManagementPage.refresh');
      const readError = new Error('Current organization read failed');
      try {
        await flushComponent();
        const refresh = clickPending(view, refreshLabel);
        await flushComponent();
        expect(button(view, refreshLabel).props.loading).not.toBe(true);
        expect(button(view, refreshLabel).props.disabled).toBe(true);
        expect(table().props['aria-busy']).toBe(true);
        expect(textContent(table())).toContain('Team');

        const deletion = clickPending(
          view,
          translate('generated.organizationUserManagementPage.delete')
        );
        await flushComponent();
        const removeLabel = translate('generated.organizationUserManagementPage.delete');
        expect(button(view, removeLabel).props.loading).toBe(true);
        expect(request).toHaveBeenNthCalledWith(3, '/api/organizations/2/deletion-summary');
        expect(request).toHaveBeenNthCalledWith(4, '/api/organizations/2', {
          method: 'DELETE',
          body: JSON.stringify(summary)
        });
        expect(request).toHaveBeenCalledTimes(4);
        write.resolve({});
        await flushComponent();
        expect(request).toHaveBeenNthCalledWith(5, '/api/organizations');
        expect(table().props['aria-busy']).toBe(false);
        expect(table().props.data).toEqual([]);
        expect(
          view.findAll('MarButton').some((node) => textContent(node).trim() === removeLabel)
        ).toBe(false);
        expect(request).toHaveBeenCalledTimes(5);
        expect(MarMessageBox.confirm).toHaveBeenCalledOnce();
        expect(showMessage).toHaveBeenCalledExactlyOnceWith(translate('common.deleted'), 'success');
        if (outcome === 'success') {
          freshRead.resolve({ organizations: [] });
          await deletion;
          await flushComponent();
          expect(table().props.data).toEqual([]);

          oldRead.resolve(previous);
          await refresh;
          await flushComponent();
          expect(table().props.data).toEqual([]);
          expect(showMessage).toHaveBeenCalledExactlyOnceWith(
            translate('common.deleted'),
            'success'
          );
        } else {
          oldRead.reject(new Error('Stale organization refresh failed'));
          await refresh;
          await flushComponent();
          expect(showMessage).toHaveBeenCalledExactlyOnceWith(
            translate('common.deleted'),
            'success'
          );
          expect(table().props['aria-busy']).toBe(false);
          expect(textContent(table())).not.toContain('Team');

          freshRead.reject(readError);
          await deletion;
          await flushComponent();
          expect(textContent(table())).not.toContain('Team');
          expect(showMessage).toHaveBeenCalledExactlyOnceWith(
            translate('common.deleted'),
            'success'
          );
          expect(textContent(view.root)).toContain(translate('common.listStale'));
        }
        expect(table().props['aria-busy']).toBe(false);
        expect(button(view, refreshLabel).props.loading).not.toBe(true);
        expect(button(view, refreshLabel).props.disabled).not.toBe(true);
      } finally {
        write.resolve({});
        oldRead.resolve(previous);
        freshRead.resolve(previous);
        view.unmount();
      }
    }
  );

  it.each([
    ['create', true],
    ['edit', true],
    ['create', false],
    ['edit', false]
  ] as const)('locks organization %s until the write ends (success=%s)', async (mode, success) => {
    const write = deferred();
    const read = deferred();
    const result = { organizations: [{ id: 1, name: 'Root', parentOrganizationId: null }] };
    const request = vi
      .fn()
      .mockResolvedValueOnce(result)
      .mockImplementation((_path: string, init?: RequestInit) =>
        init?.method ? write.promise : read.promise
      );
    const view = renderComponent(OrganizationPage, { request, writable: true });
    try {
      await flushComponent();
      const openLabel = translate(
        mode === 'create'
          ? 'generated.organizationUserManagementPage.addChild'
          : 'generated.organizationUserManagementPage.edit'
      );
      // Row actions are rendered through the public table slot.
      const rowButton = view
        .findAll('MarButton')
        .find((node) => textContent(node).trim() === openLabel);
      expect(rowButton).toBeDefined();
      await trigger(rowButton!, 'onClick', { stopPropagation() {} });
      const saveLabel = translate(
        mode === 'create'
          ? 'generated.organizationUserManagementPage.createOrganization2'
          : 'generated.organizationUserManagementPage.save'
      );
      const name = view
        .findAll('MarInput')
        .find(
          (node) =>
            node.props.placeholder ===
            translate('generated.organizationUserManagementPage.enterAnOrganizationName2')
        );
      await trigger(name!, 'onUpdate:modelValue', 'Fixture Team');
      const submission = clickPending(view, saveLabel);
      await flushComponent();
      expect(button(view, saveLabel).props.loading).toBe(true);
      expect(view.findAll('MarForm')[0]!.props.disabled).toBe(true);
      await clickPending(view, saveLabel);
      expect(request).toHaveBeenCalledTimes(2);
      if (success) {
        write.resolve({});
        await flushComponent();
        expect(view.findAll('MarForm')).toHaveLength(0);
        expect(request).toHaveBeenCalledTimes(3);
        expect(button(view, openLabel).props.disabled).toBe(true);
        read.resolve(result);
      } else {
        write.reject(new Error('Write failed'));
      }
      await submission;
      await flushComponent();
      if (!success) {
        expect(button(view, saveLabel).props.loading).toBe(false);
        expect(view.findAll('MarForm')[0]!.props.disabled).toBe(false);
        expect(request).toHaveBeenCalledTimes(2);
      }
    } finally {
      view.unmount();
    }
  });

  it.each(
    (['save', 'remove', 'accept', 'reject'] as const).flatMap((action) =>
      [true, false].map((success) => [action, success] as const)
    )
  )('loads only the triggered schedule %s button (success=%s)', async (action, success) => {
    const write = deferred();
    const key = { id: 'task', nodeId: 'node', workspaceId: 'workspace' };
    const detail = {
      mine: true,
      task: {
        id: 'task',
        name: 'Task',
        objective: 'Objective',
        triggers: [{ kind: 'daily', time: '09:00' }],
        timezone: 'UTC',
        sessionId: 'session',
        newSession: null,
        enabled: true,
        notifyOnTerminal: false,
        revision: 1,
        graceMinutes: 60
      },
      proposals: [
        { id: 'proposal', baseRevision: 1, name: null, objective: 'New objective', triggers: null }
      ]
    };
    const request = vi.fn((path: string, init?: RequestInit) =>
      !init?.method
        ? Promise.resolve(
            path.startsWith('/api/workspaces')
              ? { workspaces: [{ id: 'workspace', path: 'project' }] }
              : { sessions: [], nextCursor: null }
          )
        : path.endsWith('/preview')
          ? Promise.resolve({ timezone: 'UTC', times: [] })
          : write.promise
    );
    const close = vi.fn();
    const changed = vi.fn();
    const view = renderComponent(
      ScheduleEditor,
      {
        client: automationClient(request as never),
        nodes: [{ id: 'node', name: 'Node', connected: true, supported: true }],
        editing: { key, detail },
        onClose: close,
        onChanged: changed
      },
      {},
      { validate: async () => true }
    );
    const writeCount = () =>
      request.mock.calls.filter(([path, init]) => init?.method && !path.endsWith('/preview'))
        .length;
    try {
      await flushComponent();
      const label = translate(`generated.automation.${action}`);
      const submission = clickPending(view, label);
      await flushComponent();
      expect(button(view, label).props.loading).toBe(true);
      expect(view.findAll('MarButton').filter((node) => node.props.loading)).toHaveLength(1);
      expect(view.findAll('MarForm')[0]!.props.disabled).toBe(true);
      const dialog = view.findAll('MarDialog')[0]!;
      const guard = dialog.props['before-close'] as (done: () => void) => Promise<void>;
      const allowClose = vi.fn();
      await guard(allowClose);
      expect(allowClose).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
      await clickPending(view, label);
      expect(writeCount()).toBe(1);
      if (success) write.resolve({});
      else write.reject(new Error('Write failed'));
      await submission;
      await flushComponent();
      expect(view.findAll('MarButton').filter((node) => node.props.loading)).toHaveLength(0);
      expect(view.findAll('MarForm')[0]!.props.disabled).toBe(false);
      expect(writeCount()).toBe(1);
      expect(changed).toHaveBeenCalledTimes(success ? 1 : 0);
      if (!success) expect(textContent(view.root)).toContain('Write failed');
      await guard(allowClose);
      expect(allowClose).toHaveBeenCalledOnce();
    } finally {
      view.unmount();
    }
  });

  it.each([true, false])(
    'keeps OAuth refresh feedback in the table while preserving existing rows (success=%s)',
    async (success) => {
      const read = deferred();
      const result = { bindings: [{ providerKey: 'fixture', name: 'Fixture', bound: false }] };
      const request = vi
        .fn()
        .mockResolvedValueOnce(result)
        .mockImplementation(() => read.promise);
      const view = renderComponent(EnterpriseSettings, {
        section: 'account',
        sessions: [],
        newPassword: '',
        passwordValidationError: '',
        loading: false,
        changePassword: async () => true,
        formatSessionTime: String,
        request,
        edition: 'ENTERPRISE',
        managementWritable: true,
        quickPrompts: [],
        quickPromptsLoading: false,
        quickPromptsFailed: false,
        refreshQuickPrompts: async () => undefined
      });
      try {
        await flushComponent();
        const label = translate('generated.settingsContent.refresh');
        const table = () =>
          view.findAll('MarTable').find((node) => node.props['row-key'] === 'providerKey')!;
        const refresh = clickPending(view, label);
        await flushComponent();
        expect(button(view, label).props.loading).not.toBe(true);
        expect(button(view, label).props.disabled).toBe(true);
        expect(table().props['aria-busy']).toBe(true);
        expect(table().props.data).toEqual(result.bindings);
        expect(button(view, translate('generated.settingsContent.bind')).props.disabled).toBe(true);
        await clickPending(view, label);
        expect(request).toHaveBeenCalledTimes(2);
        if (success) read.resolve(result);
        else read.reject(new Error('Read failed'));
        await refresh;
        await flushComponent();
        expect(button(view, label).props.loading).not.toBe(true);
        expect(button(view, label).props.disabled).toBe(false);
        const bind = view
          .findAll('MarButton')
          .find((node) => textContent(node).trim() === translate('generated.settingsContent.bind'));
        expect(bind?.props.disabled).toBe(false);
        expect(table().props['aria-busy']).toBe(false);
        expect(table().props.data).toEqual(result.bindings);
        expect(
          vi.mocked(showMessage).mock.calls.filter(([, type]) => type === 'error')
        ).toHaveLength(success ? 0 : 1);
      } finally {
        view.unmount();
      }
    }
  );

  it.each([true, false])(
    'rereads after unbinding and ignores the older refresh (success=%s)',
    async (success) => {
      const write = deferred();
      const oldRead = deferred();
      const freshRead = deferred();
      const original = { bindings: [{ providerKey: 'fixture', name: 'Fixture', bound: true }] };
      const updated = { bindings: [{ ...original.bindings[0]!, bound: false }] };
      const request = vi
        .fn()
        .mockResolvedValueOnce(original)
        .mockImplementation((_path: string, init?: RequestInit) =>
          init?.method === 'DELETE' ? write.promise : oldRead.promise
        );
      const view = renderComponent(EnterpriseSettings, {
        section: 'account',
        sessions: [],
        newPassword: '',
        passwordValidationError: '',
        loading: false,
        changePassword: async () => true,
        formatSessionTime: String,
        request,
        edition: 'ENTERPRISE',
        managementWritable: true,
        quickPrompts: [],
        quickPromptsLoading: false,
        quickPromptsFailed: false,
        refreshQuickPrompts: async () => undefined
      });
      try {
        await flushComponent();
        const unbind = clickPending(view, translate('generated.settingsContent.unbind'));
        await flushComponent();
        const refreshLabel = translate('generated.settingsContent.refresh');
        const refresh = clickPending(view, refreshLabel);
        await flushComponent();
        expect(request).toHaveBeenCalledTimes(3);
        request.mockImplementationOnce(() => freshRead.promise);
        write.resolve({});
        await flushComponent();
        expect(request).toHaveBeenCalledTimes(4);
        expect(button(view, refreshLabel).props.loading).not.toBe(true);
        const table = () =>
          view.findAll('MarTable').find((node) => node.props['row-key'] === 'providerKey')!;
        expect(table().props['aria-busy']).toBe(false);
        expect(showMessage).toHaveBeenCalledWith(
          translate('generated.settingsContent.oAuthBindingRemoved'),
          'success'
        );
        freshRead.resolve(updated);
        await unbind;
        await flushComponent();
        expect(table().props.data).toEqual(updated.bindings);
        expect(table().props['aria-busy']).toBe(false);
        if (success) oldRead.resolve(original);
        else oldRead.reject(new Error('Stale refresh failed'));
        await refresh;
        await flushComponent();
        expect(table().props.data).toEqual(updated.bindings);
        expect(table().props['aria-busy']).toBe(false);
        expect(
          vi.mocked(showMessage).mock.calls.filter(([, type]) => type === 'error')
        ).toHaveLength(0);
      } finally {
        write.resolve({});
        oldRead.resolve(original);
        freshRead.resolve(updated);
        view.unmount();
      }
    }
  );
});
