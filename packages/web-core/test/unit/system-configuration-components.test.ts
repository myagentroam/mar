import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSSRApp, h, reactive } from 'vue';
import { renderToString } from 'vue/server-renderer';
import Page from '../../src/view/settings/SystemConfigurationPage.vue?unit-render';
import { createSystemConfigurationService } from '../../src/service/system-configuration-service.js';
import { i18n } from '../../src/service/locale-preference-service.js';
import { commonMessages } from '../../src/i18n/messages.js';
import {
  flushComponent,
  renderComponent,
  textContent,
  trigger
} from './support/component-renderer.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
describe('Public system configuration page', () => {
  it('exposes only the supported public system settings', () => {
    const service = createSystemConfigurationService(vi.fn() as never);
    expect(service.settings.map(({ key }) => key)).toEqual([
      'mar-agent-resource-input',
      'mail-smtp',
      'web-push',
      'html-preview-origin',
      'searxng'
    ]);
  });
  it.each(['zh-CN', 'en-US'] as const)(
    'renders the public page with independent messages in %s',
    async (locale) => {
      vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
      i18n.global.locale.value = locale;
      const service = createSystemConfigurationService(vi.fn() as never);
      const keys = service.settings.flatMap(({ nameKey, descriptionKey }) => [
        nameKey,
        descriptionKey
      ]);
      const source = readFileSync(
        new URL('../../src/view/settings/SystemConfigurationPage.vue', import.meta.url),
        'utf8'
      );
      keys.push(
        ...[...source.matchAll(/translate\(\s*['"]([^'"]+)['"]/gu)].map((match) => match[1]!)
      );
      for (const key of keys) {
        let value: unknown = commonMessages[locale];
        for (const part of key.split('.')) value = (value as Record<string, unknown>)?.[part];
        expect(value, key).toBeTypeOf('string');
      }
      const request = vi.fn(async <T>() => ({}) as T);
      const app = createSSRApp({ render: () => h(Page, { request, writable: false }) });
      app.use(i18n);
      const html = await renderToString(app);
      expect(html).toContain(commonMessages[locale].generated.systemConfigurationPage.refresh);
      expect(html).not.toContain('audit-retention');
      expect(html).not.toContain('management-key');
      expect(html).not.toContain(locale === 'zh-CN' ? '运维管理密钥' : 'Operations management key');
      expect(request).not.toHaveBeenCalled();
    }
  );

  it.each(['zh-CN', 'en-US'] as const)(
    'does not render a Skill TLS setting or alert for a stale snapshot (%s)',
    async (locale) => {
      i18n.global.locale.value = locale;
      const request = vi.fn().mockResolvedValue({ skillTlsVerificationDisabled: true });
      const view = renderComponent(Page, { request, writable: false });
      try {
        await flushComponent();
        const rows = view.findAll('MarTable')[0]?.props['data'] as { key: string }[];
        expect(rows.map(({ key }) => key)).not.toContain('skill-tls');
        expect(view.findAll('MarAlert')).toHaveLength(0);
        expect(request).toHaveBeenCalledExactlyOnceWith('/api/system-settings');
      } finally {
        view.unmount();
      }
    }
  );

  it('renders the complete configuration and never persists its snapshot in browser storage', async () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    const storage = {
      getItem: vi.fn().mockReturnValue('stale-browser-fixture'),
      setItem: vi.fn(),
      removeItem: vi.fn()
    };
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('sessionStorage', storage);
    const settings = Array.from({ length: 25 }, (_, index) => ({
      key: `extension-${index}`,
      field: `field-${index}`,
      payloadField: 'enabled',
      nameKey: 'common.save',
      descriptionKey: 'common.cancel',
      type: 'boolean' as const,
      initialValue: false
    }));
    const request = vi.fn().mockResolvedValue({
      smtpConfiguration: '{}',
      htmlPreviewOrigin: 'https://preview.example.com',
      webPushEnabled: true,
      ...Object.fromEntries(settings.map(({ field }) => [field, true]))
    });
    const view = renderComponent(Page, { request, writable: false, settings });
    try {
      await flushComponent();
      const tableRows = view.findAll('MarTable')[0]?.props['data'] as { key: string }[];
      expect(tableRows.map(({ key }) => key)).toEqual([
        ...settings.map(({ key }) => key),
        'mar-agent-resource-input',
        'mail-smtp',
        'web-push',
        'html-preview-origin',
        'searxng'
      ]);
      expect(textContent(view.root)).toContain('https://preview.example.com');
      expect(view.findAll('MarPagination')).toHaveLength(0);
      expect(request).toHaveBeenCalledWith('/api/system-settings');
      expect(storage.getItem).not.toHaveBeenCalled();
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(storage.removeItem).not.toHaveBeenCalled();
    } finally {
      view.unmount();
    }
  });
  // @test-covers packages/web-core/src/service/management-form-service.ts
  // @test-covers packages/web-core/src/view/settings/MailTemplateManagement.vue
  it.each(['mail-smtp', 'html-preview-origin', 'test-email'] as const)(
    'invalidates pending %s validation when write access is lost and restored',
    async (target) => {
      i18n.global.locale.value = 'en-US';
      const request = vi.fn(async (path: string, _init?: RequestInit) => {
        if (path === '/api/mail/templates') return [{ kind: 'TEST', id: 'test', name: 'English' }];
        if (path === '/api/mail/templates/preview')
          return { subject: 'Test', text: 'Message', html: '' };
        return {
          smtpConfiguration: JSON.stringify({
            host: 'smtp.example.com',
            from: 'sender@example.com'
          }),
          htmlPreviewOrigin: 'https://preview.example.com'
        };
      });
      const pending = Promise.withResolvers<boolean>();
      const validate = vi.fn(() => pending.promise);
      const props = reactive({ request, writable: true });
      const view = renderComponent(Page, props, {}, { validate });
      const buttons = (label: string) =>
        view.findAll('MarButton').filter((node) => textContent(node).trim() === label);
      try {
        await flushComponent();
        const rows = view.findAll('MarTable')[0]!.props['data'] as { key: string }[];
        const key = target === 'test-email' ? 'mail-smtp' : target;
        await trigger(buttons('Edit')[rows.findIndex((row) => row.key === key)]!, 'onClick');
        if (target === 'test-email') {
          await trigger(buttons('View email templates')[0]!, 'onClick');
          await trigger(buttons('Send test email')[0]!, 'onClick');
        }
        const save = buttons(target === 'test-email' ? 'Send test' : 'Save')[0]!;
        const first = trigger(save, 'onClick');
        const second = trigger(save, 'onClick');
        await flushComponent();
        expect(validate).toHaveBeenCalledOnce();
        props.writable = false;
        await flushComponent();
        props.writable = true;
        await flushComponent();
        pending.resolve(true);
        await Promise.all([first, second]);
        expect(
          request.mock.calls.filter(
            ([path, init]) => init?.method === 'PATCH' || path === '/api/mail/test'
          )
        ).toEqual([]);
        expect(view.findAll('MarForm').at(-1)?.props.disabled).toBe(false);
      } finally {
        pending.resolve(false);
        view.unmount();
      }
    }
  );
  it.each(['success', 'failure'] as const)(
    'ignores a late settings write after leaving the page (%s)',
    async (outcome) => {
      i18n.global.locale.value = 'en-US';
      const write = Promise.withResolvers<unknown>();
      const snapshot = { smtpConfiguration: '{}', useResourceUrl: true };
      const request = vi.fn().mockResolvedValueOnce(snapshot).mockReturnValueOnce(write.promise);
      const view = renderComponent(Page, { request, writable: true });
      const button = (label: string) =>
        view.findAll('MarButton').find((node) => textContent(node).trim() === label)!;
      await flushComponent();
      await trigger(button('Edit'), 'onClick');
      const submission = trigger(button('Save'), 'onClick');
      await flushComponent();
      view.unmount();
      expect(request).toHaveBeenCalledTimes(2);
      if (outcome === 'success') write.resolve(snapshot);
      else write.reject(new Error('Late settings failure'));
      await submission;
      expect(feedback.success).not.toHaveBeenCalled();
      expect(feedback.error).not.toHaveBeenCalled();
    }
  );

  it('cancels without writing and retains failed drafts before applying the authoritative saved snapshot', async () => {
    i18n.global.locale.value = 'en-US';
    const storage = {
      getItem: vi.fn().mockReturnValue('stale-browser-fixture'),
      setItem: vi.fn(),
      removeItem: vi.fn()
    };
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('sessionStorage', storage);

    const error = feedback.error;
    let failSave = true;
    const snapshot = {
      smtpConfiguration: '{}',
      extensionValue: true,
      webPushEnabled: false,
      htmlPreviewOrigin: ''
    };
    const request = vi.fn(async (_path: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') {
        if (failSave) throw new Error('Fixture save unavailable');
        return { ...snapshot, extensionValue: false };
      }
      return snapshot;
    });
    const settings = [
      {
        key: 'extension/setting',
        field: 'extensionValue',
        payloadField: 'value',
        nameKey: 'common.save',
        descriptionKey: 'common.cancel',
        type: 'boolean' as const,
        initialValue: false
      }
    ];
    const view = renderComponent(Page, { request, writable: true, settings });
    const button = (label: string) =>
      view.findAll('MarButton').find((node) => textContent(node).trim() === label)!;
    const toggle = () => view.findAll('input').find((node) => node.props['role'] === 'switch')!;
    try {
      await flushComponent();
      await trigger(button('Edit'), 'onClick');
      await trigger(toggle(), 'onChange', { currentTarget: { checked: false } });
      await trigger(button('Cancel'), 'onClick');
      expect(request).toHaveBeenCalledTimes(1);
      expect(toggle().props['checked']).toBe(true);
      await trigger(button('Edit'), 'onClick');
      await trigger(toggle(), 'onChange', { currentTarget: { checked: false } });
      await trigger(button('Save'), 'onClick');
      expect(error).toHaveBeenCalledOnce();
      expect(toggle().props['checked']).toBe(false);
      failSave = false;
      await trigger(button('Save'), 'onClick');
      expect(request).toHaveBeenLastCalledWith('/api/system-settings/extension%2Fsetting', {
        method: 'PATCH',
        body: JSON.stringify({ value: false })
      });
      expect(view.findAll('MarButton').some((node) => textContent(node).trim() === 'Save')).toBe(
        false
      );
      expect(toggle().props['checked']).toBe(false);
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

it('opens global search options on demand and discards a cancelled draft', async () => {
  i18n.global.locale.value = 'en-US';
  const request = vi.fn(async (path: string) =>
    path.endsWith('/options')
      ? { engines: ['example'], languages: ['en'] }
      : { searxngConfiguration: '{}' }
  );
  const view = renderComponent(Page, { request, writable: true });
  const button = (label: string) =>
    view.findAll('MarButton').find((n) => textContent(n).trim() === label)!;
  try {
    await flushComponent();
    expect(request).toHaveBeenCalledTimes(1);
    await trigger(button('Configure'), 'onClick');
    await flushComponent();
    expect(request.mock.calls[1]?.[0]).toBe('/api/system-settings/searxng/options');
    expect(view.findAll('MarDialog')).toHaveLength(1);
    await trigger(button('Cancel'), 'onClick');
    await flushComponent();
    expect(request).toHaveBeenCalledTimes(2);
    expect(view.findAll('MarDialog')).toHaveLength(0);
  } finally {
    view.unmount();
  }
});

it('retries a failed catalog lookup and closes the SearXNG draft on loss of write access', async () => {
  i18n.global.locale.value = 'zh-CN';
  const request = vi
    .fn()
    .mockResolvedValueOnce({ searxngConfiguration: '{}' })
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValueOnce({ engines: ['one'], languages: ['zh'] });
  const props = reactive({ request, writable: true });
  const view = renderComponent(Page, props);
  const button = (label: string) =>
    view.findAll('MarButton').find((n) => textContent(n).trim() === label)!;
  try {
    await flushComponent();
    await trigger(button('配置'), 'onClick');
    await flushComponent();
    expect(button('保存')).toBeUndefined();
    await trigger(button('重试'), 'onClick');
    await flushComponent();
    expect(button('保存')).toBeDefined();
    props.writable = false;
    await flushComponent();
    expect(view.findAll('MarDialog')).toHaveLength(0);
    expect(request).toHaveBeenCalledTimes(3);
  } finally {
    view.unmount();
  }
});

it('discards the search draft when access changes while a rejected save is pending', async () => {
  i18n.global.locale.value = 'en-US';
  const write = Promise.withResolvers<unknown>();
  const request = vi
    .fn()
    .mockResolvedValueOnce({ searxngConfiguration: '{"language":"en"}' })
    .mockResolvedValueOnce({ engines: ['one'], languages: ['en'] })
    .mockReturnValueOnce(write.promise);
  const props = reactive({ request, writable: true });
  const view = renderComponent(Page, props);
  const button = (label: string) =>
    view.findAll('MarButton').find((node) => textContent(node).trim() === label)!;
  try {
    await flushComponent();
    await trigger(button('Configure'), 'onClick');
    await flushComponent();
    await trigger(button('Restore defaults'), 'onClick');
    await trigger(button('Save'), 'onClick');
    await flushComponent();
    expect(request).toHaveBeenCalledTimes(3);
    props.writable = false;
    await flushComponent();
    expect(view.findAll('MarDialog')).toHaveLength(0);
    props.writable = true;
    await flushComponent();
    write.reject(new Error('Denied'));
    await flushComponent();
    expect(view.findAll('MarDialog')).toHaveLength(0);
    expect(button('Configure').props['disabled']).toBe(false);
  } finally {
    view.unmount();
  }
});

it('retains the search draft for retry after an ordinary save failure', async () => {
  i18n.global.locale.value = 'en-US';
  const request = vi
    .fn()
    .mockResolvedValueOnce({ searxngConfiguration: '{"language":"en"}' })
    .mockResolvedValueOnce({ engines: ['one'], languages: ['en'] })
    .mockRejectedValueOnce(new Error('Temporary failure'))
    .mockResolvedValueOnce({ searxngConfiguration: '{}' });
  const view = renderComponent(Page, { request, writable: true });
  const button = (label: string) =>
    view.findAll('MarButton').find((node) => textContent(node).trim() === label)!;
  try {
    await flushComponent();
    await trigger(button('Configure'), 'onClick');
    await flushComponent();
    await trigger(button('Restore defaults'), 'onClick');
    await trigger(button('Save'), 'onClick');
    await flushComponent();
    expect(view.findAll('MarDialog')).toHaveLength(1);
    await trigger(button('Save'), 'onClick');
    await flushComponent();
    expect(request).toHaveBeenCalledTimes(4);
    expect(request.mock.calls[3]).toEqual([
      '/api/system-settings/searxng',
      { method: 'PATCH', body: JSON.stringify({ config: '{}' }) }
    ]);
    expect(view.findAll('MarDialog')).toHaveLength(0);
  } finally {
    view.unmount();
  }
});

it.each(['null', '{"engines":["retired"]}'])(
  'allows an explicit reset of %s when discovery fails, without saving on reset',
  async (stored) => {
    i18n.global.locale.value = 'en-US';
    const request = vi
      .fn()
      .mockResolvedValueOnce({ searxngConfiguration: stored })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ searxngConfiguration: '{}' });
    const view = renderComponent(Page, { request, writable: true });
    const button = (label: string) =>
      view.findAll('MarButton').find((node) => textContent(node).trim() === label)!;
    try {
      await flushComponent();
      await trigger(button('Configure'), 'onClick');
      await flushComponent();
      expect(button('Save')).toBeUndefined();
      expect(button('Restore defaults')).toBeDefined();
      await trigger(button('Restore defaults'), 'onClick');
      await flushComponent();
      expect(request).toHaveBeenCalledTimes(2);
      await trigger(button('Save'), 'onClick');
      await flushComponent();
      expect(request.mock.calls[2]).toEqual([
        '/api/system-settings/searxng',
        { method: 'PATCH', body: JSON.stringify({ config: '{}' }) }
      ]);
    } finally {
      view.unmount();
    }
  }
);

it('recovers incompatible search settings without an implicit write', async () => {
  i18n.global.locale.value = 'en-US';
  const request = vi
    .fn()
    .mockResolvedValueOnce({ searxngConfiguration: 'null' })
    .mockResolvedValueOnce({ engines: ['one'], languages: ['en'] })
    .mockResolvedValueOnce({ searxngConfiguration: '{}' });
  const view = renderComponent(Page, { request, writable: true });
  const button = (label: string) =>
    view.findAll('MarButton').find((node) => textContent(node).trim() === label)!;
  try {
    await flushComponent();
    await trigger(button('Configure'), 'onClick');
    await flushComponent();
    expect(request).toHaveBeenCalledTimes(2);
    expect(
      view
        .findAll('MarAlert')
        .some((node) => String(node.props.title).includes('could not be read'))
    ).toBe(true);
    await trigger(button('Save'), 'onClick');
    await flushComponent();
    expect(request.mock.calls[2]).toEqual([
      '/api/system-settings/searxng',
      { method: 'PATCH', body: JSON.stringify({ config: '{}' }) }
    ]);
    expect(view.findAll('MarDialog')).toHaveLength(0);
  } finally {
    view.unmount();
  }
});
