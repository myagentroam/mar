import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { createSSRApp, h, reactive } from 'vue';
import { renderToString } from 'vue/server-renderer';
import PreferenceForm from '../../src/view/settings/ModelPreferenceForm.vue';
import UnitPreferenceForm from '../../src/view/settings/ModelPreferenceForm.vue?unit-render';
import { showMessage } from '../../src/service/message-feedback-service.js';
import {
  renderComponent,
  flushComponent,
  textContent,
  trigger
} from './support/component-renderer.js';
import { createMarAgentCompactService } from '../../src/service/mar-agent-compact-service.js';
import { ApiError } from '../../src/util/api-error.js';
import { i18n } from '../../src/service/locale-preference-service.js';
import { commonMessages } from '../../src/i18n/messages.js';
import type { MarAgentCompactConfiguration } from '@myagentroam/protocol';

vi.mock('../../src/service/message-feedback-service.js', () => ({ showMessage: vi.fn() }));

const configuration: MarAgentCompactConfiguration = {
  enabled: true,
  modelId: 'coding-compact',
  reasoningEffort: 'high'
};

describe('MAR Agent compact web service', () => {
  it('loads configuration and the managed model directory from fixed management routes', async () => {
    const calls = vi.fn();
    const request = async <T>(path: string, init?: RequestInit): Promise<T> => {
      calls(path, init);
      if (path === '/api/admin/mar-agent/compact') return { configuration } as T;
      return { models: [{ id: 'coding-compact', enabled: true }] } as T;
    };
    const signal = new AbortController().signal;
    const service = createMarAgentCompactService(request);
    await expect(service.load(signal)).resolves.toEqual({
      configuration,
      models: [{ id: 'coding-compact', enabled: true }]
    });
    expect(calls).toHaveBeenNthCalledWith(1, '/api/admin/mar-agent/compact', { signal });
    expect(calls).toHaveBeenNthCalledWith(2, '/api/admin/mar-agent/models', { signal });
  });

  it('saves a schema-normalised payload and parses the server response', async () => {
    const calls = vi.fn();
    const request = async <T>(path: string, init?: RequestInit): Promise<T> => {
      calls(path, init);
      return { configuration } as T;
    };
    const signal = new AbortController().signal;
    const service = createMarAgentCompactService(request);
    await expect(
      service.save({ enabled: false, modelId: null, reasoningEffort: null }, signal)
    ).resolves.toEqual(configuration);
    expect(calls).toHaveBeenCalledWith('/api/admin/mar-agent/compact', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: false,
        modelId: null,
        reasoningEffort: null
      }),
      signal
    });
  });

  it('preserves the original diagnostic when the stored configuration cannot be loaded', async () => {
    const invalidConfiguration = new ApiError(
      'MAR_AGENT_COMPACT_STORED_CONFIG_INVALID',
      'The stored Compact configuration is invalid.',
      {},
      undefined,
      'compact-read-1'
    );
    const service = createMarAgentCompactService(async <T>(path: string): Promise<T> => {
      if (path.endsWith('/compact')) throw invalidConfiguration;
      return { models: [] } as T;
    });
    const result = await service.load(new AbortController().signal);
    expect(result).toHaveProperty('configuration', null);
    expect(result).toHaveProperty('invalidConfiguration', invalidConfiguration);
  });

  it.each([
    ['settings', { models: [] } as never],
    ['save response', { configuration: { enabled: true, modelId: null } } as never]
  ])('rejects malformed %s payloads', async (_kind, payload) => {
    const request = async (): Promise<unknown> => payload;
    const service = createMarAgentCompactService(request as never);
    if (_kind === 'settings')
      await expect(service.load(new AbortController().signal)).rejects.toThrow();
    else await expect(service.save(configuration, new AbortController().signal)).rejects.toThrow();
  });
});

describe('MAR Agent compact settings form', () => {
  it('keeps complete bilingual copy for dedicated Compact', () => {
    expect(commonMessages['en-US'].marAgentModels.compactSave).toBe('Save');
    expect(commonMessages['zh-CN'].marAgentModels.compactSave).toBe('保存');
    for (const locale of ['zh-CN', 'en-US'] as const) {
      const messages = commonMessages[locale].marAgentModels;
      for (const key of [
        'compactTab',
        'compactHint',
        'compactEnabled',
        'compactModel',
        'compactEffort',
        'compactModelRequired',
        'compactEffortRequired',
        'compactSave',
        'compactSaved'
      ] as const)
        expect(typeof messages[key]).toBe('string');
    }
  });

  it('renders the disabled form shell before data is ready in both locales', async () => {
    for (const locale of ['zh-CN', 'en-US'] as const) {
      i18n.global.locale.value = locale;
      const app = createSSRApp({
        render: () =>
          h(PreferenceForm, {
            kind: 'compact',
            request: (async () => ({}) as never) as never,
            writable: true
          })
      });
      app.use(i18n);
      const html = await renderToString(app);
      expect(html).toContain(commonMessages[locale].marAgentModels.compactHint);
      expect(html).toContain(commonMessages[locale].marAgentModels.compactSave);
      expect(html).toContain('mar-ui-form');
    }
  });

  it.each([false, true])(
    'gates saves and resets effort through the model control (writable=%s)',
    async (writable) => {
      const request = vi.fn(async (path: string, init?: RequestInit) => {
        if (path.endsWith('/models'))
          return {
            models: [
              {
                id: 'coding-compact',
                enabled: true,
                reasoningEfforts: ['high'],
                defaultReasoningEffort: 'high'
              },
              {
                id: 'other-model',
                enabled: true,
                reasoningEfforts: ['medium', 'low'],
                defaultReasoningEffort: 'medium'
              }
            ]
          };
        return {
          configuration: init?.method === 'PUT' ? JSON.parse(String(init.body)) : configuration
        };
      });
      const view = renderComponent(UnitPreferenceForm, { kind: 'compact', request, writable });
      try {
        expect(view.findAll('MarForm')[0]!.props.disabled).toBe(true);
        await flushComponent();
        expect(view.findAll('MarForm')[0]!.props.disabled).toBe(!writable);
        const switches = view.findAll('input').filter((node) => node.props['role'] === 'switch');
        expect(switches).toHaveLength(1);
        expect(switches[0]!.props.checked).toBe(true);
        const model = view.findAll('MarSelect')[0]!;
        await trigger(model, 'onUpdate:modelValue', 'other-model');
        await trigger(model, 'onChange', 'other-model');
        const effort = view.findAll('MarSelect')[1]!;
        expect(effort.props.modelValue).toBe('medium');
        expect(effort.props.disabled).toBeUndefined();
        expect(
          effort.children
            .filter((option) => option.type === 'MarOption')
            .map((option) => option.props.value)
        ).toEqual(['low', 'medium']);
        const save = view.findAll('MarButton').find((button) => button.props.type === 'primary')!;
        await trigger(save, 'onClick');
        const writes = request.mock.calls.filter(([, init]) => init?.method === 'PUT');
        expect(writes).toHaveLength(writable ? 1 : 0);
        if (writable)
          expect(JSON.parse(String(writes[0]![1]!.body))).toEqual({
            enabled: true,
            modelId: 'other-model',
            reasoningEffort: 'medium'
          });
      } finally {
        view.unmount();
      }
      expect(request.mock.calls[0]![1]!.signal!.aborted).toBe(true);
    }
  );

  it.each(['modelId', 'reasoningEffort'])('rejects a missing %s without saving', async (field) => {
    const request = vi.fn(async (_path: string, _init?: RequestInit) => ({
      configuration,
      models: [
        {
          id: 'coding-compact',
          enabled: true,
          reasoningEfforts: ['high'],
          defaultReasoningEffort: 'high'
        }
      ]
    }));
    const view = renderComponent(UnitPreferenceForm, { kind: 'compact', request, writable: true });
    try {
      await flushComponent();
      await trigger(
        view.findAll('MarSelect')[field === 'modelId' ? 0 : 1]!,
        'onUpdate:modelValue',
        null
      );
      const rules = view.findAll('MarForm')[0]!.props.rules as Record<
        string,
        Array<{
          validator: (rule: unknown, value: unknown, done: (error?: Error) => void) => void;
        }>
      >;
      const done = vi.fn();
      rules[field]![0]!.validator({}, null, done);
      expect(done).toHaveBeenCalledWith(
        new Error(
          i18n.global.t(
            field === 'modelId'
              ? 'marAgentModels.compactModelRequired'
              : 'marAgentModels.compactEffortRequired'
          )
        )
      );
      await trigger(
        view.findAll('MarButton').find((button) => button.props.type === 'primary')!,
        'onClick'
      );
      expect(
        view
          .findAll('div')
          .filter((node) => node.props['role'] === 'alert')
          .map(textContent)
      ).toContain(
        i18n.global.t(
          field === 'modelId'
            ? 'marAgentModels.compactModelRequired'
            : 'marAgentModels.compactEffortRequired'
        )
      );
      expect(request.mock.calls.every(([, init]) => init?.method !== 'PUT')).toBe(true);
    } finally {
      view.unmount();
    }
  });

  it('aborts a pending load on unmount without admitting a save', async () => {
    let release!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    const request = vi.fn((_path: string, _init?: RequestInit) => pending);
    const view = renderComponent(UnitPreferenceForm, { kind: 'compact', request, writable: true });
    const signal = request.mock.calls[0]![1]!.signal!;
    await trigger(
      view.findAll('MarButton').find((button) => button.props.type === 'primary')!,
      'onClick'
    );
    expect(request).toHaveBeenCalledTimes(2);
    view.unmount();
    expect(signal.aborted).toBe(true);
    release({ configuration, models: [] });
    await flushComponent();
    expect(request.mock.calls.every(([, init]) => init?.method !== 'PUT')).toBe(true);
  });

  it('keeps a dedicated Compact draft and reports a failed save', async () => {
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith('/models'))
        return {
          models: [
            {
              id: 'coding-compact',
              enabled: true,
              reasoningEfforts: ['high'],
              defaultReasoningEffort: 'high'
            }
          ]
        };
      if (init?.method === 'PUT') throw new Error('write failed');
      return { configuration };
    });
    const view = renderComponent(
      UnitPreferenceForm,
      { kind: 'compact', request, writable: true },
      {},
      {
        validate: vi.fn(async () => true)
      }
    );
    try {
      await flushComponent();
      await trigger(
        view.findAll('input').filter((node) => node.props['role'] === 'switch')[0]!,
        'onChange',
        { currentTarget: { checked: false } }
      );
      await trigger(
        view.findAll('MarButton').find((button) => button.props.type === 'primary')!,
        'onClick'
      );
      expect(request.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);
      expect(
        view.findAll('input').filter((node) => node.props['role'] === 'switch')[0]!.props.checked
      ).toBe(false);
      expect(showMessage).toHaveBeenCalledWith(expect.any(String), 'error', expect.any(Error));
      expect(showMessage).not.toHaveBeenCalledWith(
        commonMessages['zh-CN'].marAgentModels.compactSaved,
        'success'
      );
    } finally {
      view.unmount();
    }
  });

  it('keeps compact model policy outside system configuration', () => {
    const systemPage = readFileSync(
      new URL('../../src/view/settings/SystemConfigurationPage.vue', import.meta.url),
      'utf8'
    );
    expect(systemPage).not.toContain('MarAgentCompact');
    expect(systemPage).not.toContain('compactTab');
  });
});

// @test-covers packages/web-core/src/view/settings/ModelPreferenceForm.vue
// @test-covers packages/web-core/src/service/management-form-service.ts
it.each(['compact', 'prompt'] as const)(
  'does not submit %s validation started before a write freeze',
  async (kind) => {
    const pending = Promise.withResolvers<boolean>();
    const validate = vi.fn(() => pending.promise);
    const request = vi.fn(async (path: string, _init?: RequestInit) =>
      path.endsWith('/models')
        ? {
            models: [{ id: 'current', name: 'Current', enabled: true, reasoningEfforts: ['high'] }]
          }
        : { configuration: { enabled: true, modelId: 'current', reasoningEffort: 'high' } }
    );
    const props = reactive({ kind, request, writable: true });
    const view = renderComponent(UnitPreferenceForm, props, {}, { validate });
    try {
      await flushComponent();
      const save = view.findAll('MarButton').find((node) => node.props.type === 'primary')!;
      const first = trigger(save, 'onClick');
      const second = trigger(save, 'onClick');
      props.writable = false;
      await flushComponent();
      props.writable = true;
      await flushComponent();
      pending.resolve(true);
      await Promise.all([first, second]);
      expect(validate).toHaveBeenCalledOnce();
      expect(request.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
      expect(view.findAll('MarForm')[0]?.props.disabled).toBe(false);
    } finally {
      pending.resolve(false);
      view.unmount();
    }
  }
);

it.each(['compact', 'prompt'] as const)(
  'keeps %s refresh available on read error and while frozen',
  async (kind) => {
    let reads = 0;
    const request = vi.fn(async (path: string, _init?: RequestInit) => {
      if (path.endsWith('/models')) return { models: [] };
      if (++reads === 1) throw new Error('Read failure');
      return { configuration };
    });
    const props = reactive({ kind, request, writable: true });
    const view = renderComponent(UnitPreferenceForm, props);
    try {
      await flushComponent();
      const [save, refresh] = view.findAll('button').slice(-2);
      expect(save?.props.disabled).toBe(true);
      expect(refresh?.props.disabled).toBeUndefined();
      await trigger(refresh!, 'onClick', {});
      expect(reads).toBe(2);
      expect(view.findAll('MarForm')[0]!.props.disabled).toBe(false);
      props.writable = false;
      await flushComponent();
      expect(save?.props.disabled).toBe(true);
      expect(refresh?.props.disabled).toBeUndefined();
      await trigger(refresh!, 'onClick', {});
      expect(reads).toBe(3);
      expect(view.findAll('MarForm')[0]!.props.disabled).toBe(true);
      expect(request.mock.calls.every(([, init]) => !init?.method)).toBe(true);
    } finally {
      view.unmount();
    }
  }
);
