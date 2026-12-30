import { MarMessageBox } from '../../src/service/message-box-service.js';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSSRApp, effectScope, h, reactive, ref } from 'vue';
import { renderToString } from 'vue/server-renderer';
import SkillPage from '../../src/view/skill/SkillSourceManagementPage.vue?unit-render';
import McpPage from '../../src/view/skill/McpSourceManagementPage.vue?unit-render';
import { i18n } from '../../src/service/locale-preference-service.js';
import { commonMessages } from '../../src/i18n/messages.js';
import { createCatalogUpdateService } from '../../src/service/catalog-update-service.js';
import {
  flushComponent,
  renderComponent,
  textContent,
  trigger
} from './support/component-renderer.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Public source discovery and catalog management', () => {
  it('keeps only the newest check when a row returns to its original version', async () => {
    const owner = effectScope();
    const row = { id: 'entry', version: '1' };
    const rows = ref([row]);
    const first = Promise.withResolvers<string>();
    const second = Promise.withResolvers<string>();
    const last = Promise.withResolvers<string>();
    const read = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(last.promise);
    const updates = owner.run(() =>
      createCatalogUpdateService(rows, (item) => item.version, read)
    )!;
    try {
      const original = updates.check(row);
      rows.value = [{ ...row, version: '2' }];
      const changed = updates.check(rows.value[0]!);
      rows.value = [row];
      const current = updates.check(row);
      first.resolve('2');
      second.reject(new Error('Obsolete failure'));
      await Promise.all([original, changed]);
      expect(updates.latest(row)).toBeUndefined();
      expect(updates.checking(row)).toBe(true);
      last.resolve('3');
      await current;
      expect(updates.latest(row)).toBe('3');
      expect(updates.checking(row)).toBe(false);
    } finally {
      last.resolve('3');
      owner.stop();
    }
  });

  it.each(['en-US', 'zh-CN'] as const)(
    'renders both public entry points with complete messages in %s',
    async (locale) => {
      vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
      i18n.global.locale.value = locale;
      for (const [name, component] of [
        ['SkillSourceManagementPage', SkillPage],
        ['McpSourceManagementPage', McpPage]
      ] as const) {
        const source = readFileSync(
          new URL(`../../src/view/skill/${name}.vue`, import.meta.url),
          'utf8'
        );
        for (const match of source.matchAll(/translate\(\s*['"]([^'"]+)['"]/gu)) {
          let value: unknown = commonMessages[locale];
          for (const key of match[1]!.split('.')) value = (value as Record<string, unknown>)?.[key];
          expect(value, `${name}: ${match[1]}`).toBeTypeOf('string');
        }
        const request = vi.fn(async <T>() => ({}) as T);
        const app = createSSRApp({ render: () => h(component, { request, writable: false }) });
        app.use(i18n);
        app.directive('tooltip', { getSSRProps: () => ({}) });
        const html = await renderToString(app);
        expect(html).toContain('mar-management-page');
        expect(html).not.toMatch(/organization|enterprise|组织|企业/iu);
        expect(request).not.toHaveBeenCalled();
      }
    }
  );

  it.each([
    ['Skill', SkillPage, '/api/skill-sources', '/api/skill-favorites'],
    ['MCP', McpPage, '/api/mcp-sources', '/api/mcp-catalog']
  ] as const)(
    'initializes %s source controls and host extension even if the catalog read fails',
    async (name, component, sourcePath, catalogPath) => {
      vi.stubGlobal('window', {
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
      });
      vi.stubGlobal('Document', class {});
      vi.stubGlobal('ShadowRoot', class {});
      i18n.global.locale.value = 'en-US';
      feedback.error.mockClear();
      const loadExtension = vi.fn(async () => {});
      let offline = true;
      const request = vi.fn(async (path: string) => {
        if (path === sourcePath)
          return {
            sources: [
              {
                id: 'source',
                name: 'Complete source',
                locator: 'https://example.com/source',
                scope: 'PERSONAL',
                enabled: true,
                kind: 'REPOSITORY',
                manageable: true
              }
            ]
          };
        if (path === `${sourcePath}/source/skills`) return { skills: [] };
        if (path.startsWith(`${catalogPath}?`)) {
          if (offline) throw new Error('Catalog unavailable');
          return { entries: [], favorites: [], page: 1, pageSize: 20, total: 0, hasMore: false };
        }
        throw new Error(`Unexpected GET ${path}`);
      });
      const view = renderComponent(component, { request, writable: true, loadExtension });
      try {
        const addLabel =
          name === 'Skill'
            ? i18n.global.t('generated.skillSourceManagementPage.addSkillSource')
            : i18n.global.t('generated.mcpSourceManagementPage.addMCPSource');
        const add = view.findAll('MarButton').find((node) => textContent(node).trim() === addLabel);
        expect(add?.props.disabled).toBe(false);
        await flushComponent();
        expect(loadExtension).toHaveBeenCalledOnce();
        if (name === 'Skill') expect(request).toHaveBeenCalledWith(`${sourcePath}/source/skills`);
        const search = view
          .findAll('MarButton')
          .find((node) => textContent(node).trim() === 'Search');
        expect(search?.props.disabled).toBe(false);
        expect(feedback.error).not.toHaveBeenCalled();
        await trigger(view.findAll('MarTabs')[0]!, 'onUpdate:modelValue', 'catalog');
        expect(textContent(view.root)).toContain('Failed to load');
        const retry = view
          .findAll('MarButton')
          .find((node) => textContent(node).trim() === 'Retry')!;
        offline = false;
        await trigger(retry, 'onClick');
        const queries = request.mock.calls
          .map(([url]) => url)
          .filter((url) => url.startsWith(`${catalogPath}?`));
        expect(queries).toHaveLength(2);
        expect(queries[1]).toBe(queries[0]);
        expect(textContent(view.root)).not.toContain('Failed to load');
        expect(feedback.error).not.toHaveBeenCalled();
      } finally {
        view.unmount();
      }
    }
  );

  it.each([
    ['Skill', SkillPage, '/api/skill-sources', '/api/skill-favorites'],
    ['MCP', McpPage, '/api/mcp-sources', '/api/mcp-catalog']
  ] as const)(
    'rejects overlapping %s submissions and invalidates a pending import on rediscovery',
    async (name, component, sourcePath, catalogPath) => {
      vi.stubGlobal('window', {
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
      });
      vi.stubGlobal('Document', class {});
      vi.stubGlobal('ShadowRoot', class {});
      i18n.global.locale.value = 'en-US';
      const validation = Promise.withResolvers<boolean>();
      const validate = vi.fn(() => validation.promise);
      const source = {
        id: 'source',
        name: 'Example',
        kind: 'REPOSITORY',
        enabled: true,
        scope: 'PERSONAL',
        locator: 'https://example.test'
      };
      const item = {
        id: 'item',
        name: 'Example',
        serverName: 'example',
        displayName: 'Example',
        description: 'Sample candidate',
        version: '1',
        runtime: { transport: 'STDIO' },
        skillPath: null,
        installs: null
      };
      const request = vi.fn(async (path: string, init?: RequestInit) => {
        if (init?.method) throw new Error('Unexpected write');
        if (path === sourcePath) return { sources: [source] };
        if (path.startsWith(catalogPath))
          return { entries: [], favorites: [], page: 1, pageSize: 20, total: 0, hasMore: false };
        if (path.startsWith(`${sourcePath}/`))
          return { skills: [{ ...item }], servers: [{ ...item }] };
        throw new Error(`Unexpected GET ${path}`);
      });
      const props = { request, writable: true };
      const view = renderComponent(component, props, {}, { validate });
      const button = (label: string) =>
        view.findAll('MarButton').find((node) => textContent(node).trim() === label)!;
      try {
        await flushComponent();
        if (name === 'MCP') await trigger(button('Search'), 'onClick');
        await trigger(button('Add to catalog'), 'onClick');
        const confirm = button(name === 'Skill' ? 'Add' : 'Confirm');
        const first = trigger(confirm, 'onClick');
        const duplicate = trigger(confirm, 'onClick');
        await flushComponent();
        expect(validate).toHaveBeenCalledOnce();
        await trigger(button('Search'), 'onClick');
        expect(
          request.mock.calls.filter(([path]) => path.startsWith(`${sourcePath}/`))
        ).toHaveLength(2);
        validation.resolve(true);
        await Promise.all([first, duplicate]);
        expect(request.mock.calls.filter(([, init]) => init?.method)).toHaveLength(0);
      } finally {
        validation.resolve(false);
        view.unmount();
      }
    }
  );

  it.each([
    ['Skill', SkillPage, '/api/skill-sources'],
    ['MCP', McpPage, '/api/mcp-sources']
  ] as const)(
    'discards %s source confirmations on permission loss or page disposal',
    async (_name, component, sourcePath) => {
      vi.stubGlobal('window', {
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
      });
      vi.stubGlobal('Document', class {});
      vi.stubGlobal('ShadowRoot', class {});
      i18n.global.locale.value = 'en-US';
      const confirm = vi.spyOn(MarMessageBox, 'confirm');
      const request = vi.fn(async (path: string, init?: RequestInit) => {
        if (init?.method) throw new Error('Unexpected write');
        if (path === sourcePath)
          return {
            sources: [
              {
                id: 'source',
                name: 'Source',
                kind: 'SKILLS_SH',
                enabled: true,
                manageable: true,
                builtIn: false,
                scope: 'PERSONAL',
                locator: 'https://example.test'
              }
            ]
          };
        return { entries: [], favorites: [], page: 1, pageSize: 20, total: 0, hasMore: false };
      });
      const props = reactive({ request, writable: true });
      const view = renderComponent(component, props);
      let mounted = true;
      try {
        await flushComponent();
        for (const label of ['Disable', 'Delete']) {
          const answer = Promise.withResolvers<'confirm'>();
          confirm.mockReturnValueOnce(answer.promise);
          const button = view
            .findAll('MarButton')
            .find((node) => textContent(node).trim() === label)!;
          const operation = trigger(button, 'onClick');
          await flushComponent();
          const signal = confirm.mock.lastCall?.[2]?.signal;
          if (label === 'Disable') {
            props.writable = false;
            await flushComponent();
            props.writable = true;
            await flushComponent();
          } else {
            view.unmount();
            mounted = false;
          }
          answer.resolve('confirm');
          await operation;
          expect(request.mock.calls.filter(([, init]) => init?.method)).toHaveLength(0);
          expect(signal?.aborted).toBe(true);
        }
      } finally {
        if (mounted) view.unmount();
      }
    }
  );

  it.each([
    ['Skill', SkillPage, '/api/skill-sources', '/api/skill-favorites'],
    ['MCP', McpPage, '/api/mcp-sources', '/api/mcp-catalog']
  ] as const)(
    'renders %s source extensions and requires confirmation before disabling a source',
    async (_name, component, sourcePath, catalogPath) => {
      vi.stubGlobal('window', {
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
      });
      vi.stubGlobal('Document', class {});
      vi.stubGlobal('ShadowRoot', class {});
      i18n.global.locale.value = 'en-US';

      const confirm = vi
        .spyOn(MarMessageBox, 'confirm')
        .mockRejectedValueOnce('cancel')
        .mockImplementation(async (_message, _title, options) => {
          await options?.submit?.(new AbortController().signal);
          return 'confirm' as const;
        });
      const source = {
        id: 'source/id',
        name: 'Complete source',
        locator: 'https://example.com/source',
        scope: 'PERSONAL',
        enabled: true,
        builtIn: false,
        kind: 'REPOSITORY',
        status: 'READY',
        manageable: true
      };
      const candidate = {
        id: 'candidate',
        name: 'Candidate skill',
        serverName: 'candidate-mcp',
        displayName: 'Candidate MCP',
        version: '1.0.0',
        description: 'Visible candidate description',
        source: 'source/id',
        skillPath: 'skills/candidate',
        installs: null,
        runtime: { transport: 'stdio', command: 'fixture-mcp' }
      };
      const request = vi.fn(async (path: string, init?: RequestInit) => {
        if (path === sourcePath) return { sources: [source] };
        if (path === `${sourcePath}/source%2Fid`) {
          source.enabled = false;
          return {};
        }
        if (path.startsWith(catalogPath))
          return { favorites: [], entries: [], page: 1, pageSize: 20, total: 0, hasMore: false };
        if (path.startsWith(`${sourcePath}/source%2Fid/`))
          return { skills: [candidate], servers: [candidate] };
        throw new Error(`Unexpected ${init?.method ?? 'GET'} ${path}`);
      });
      const view = renderComponent(
        component,
        { request, writable: true },
        {
          'source-ownership': () => h('p', 'Host source ownership'),
          'catalog-ownership': () => h('p', 'Host catalog ownership')
        }
      );
      const button = (label: string) =>
        view
          .findAll('MarButton')
          .find((node) => textContent(node).trim().toLowerCase() === label.toLowerCase())!;
      try {
        await flushComponent();
        await trigger(button(_name === 'Skill' ? 'Add skill source' : 'Add MCP source'), 'onClick');
        expect(textContent(view.root)).toContain('Host source ownership');
        const sourceDialog = view.findAll('MarDialog')[0]!;
        await trigger(sourceDialog, 'onUpdate:modelValue', false);
        if (_name === 'MCP') await trigger(button('Search'), 'onClick');
        expect(textContent(view.root)).toContain('Visible candidate description');
        const add = view
          .findAll('MarButton')
          .find((node) => /Add to (?:catalog|MCP)/iu.test(textContent(node)))!;
        await trigger(add, 'onClick');
        expect(textContent(view.root)).toContain('Host catalog ownership');
        await trigger(view.findAll('MarDialog')[0]!, 'onUpdate:modelValue', false);
        await trigger(button('Disable'), 'onClick');
        expect(confirm).toHaveBeenCalledOnce();
        expect(request.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(0);
        await trigger(button('Disable'), 'onClick');
        expect(request).toHaveBeenCalledWith(
          `${sourcePath}/source%2Fid`,
          expect.objectContaining({
            method: 'PATCH',
            body: JSON.stringify({ enabled: false })
          })
        );
      } finally {
        view.unmount();
      }
    }
  );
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
