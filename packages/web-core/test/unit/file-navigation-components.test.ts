import { readFileSync } from 'node:fs';
import { createRenderer, createSSRApp, h, ssrContextKey, type Component } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, localePreferenceService } from '../../src/service/locale-preference-service.js';
import type { WorkspaceFileTreeNode } from '../../src/service/workspace-file-tree-service.js';
import ComposerReferencePicker from '../../src/view/composer/ComposerReferencePicker.vue';
import QuickOpenDialog from '../../src/view/workspace/QuickOpenDialog.vue';
import {
  quickOpenScore,
  sortQuickOpenCandidates,
  type QuickOpenCandidate
} from '../../src/service/quick-open-service.js';
import WorkspaceFileTree from '../../src/view/workspace/WorkspaceFileTree.vue';
import InteractiveWorkspaceFileTree from '../../src/view/workspace/WorkspaceFileTree.vue?unit-render';
import { consoleKeyboardShortcutService } from '../../src/service/console-keyboard-shortcut-service.js';
import { ICON_THEME_STORAGE_KEY } from '../../src/service/icon-theme-preference-service.js';
import { renderComponent, trigger } from './support/component-renderer.js';

async function render(component: Component, props: Record<string, unknown>): Promise<string> {
  const app = createSSRApp({ render: () => h(component, props) });
  app.use(i18n);
  app.directive('tooltip', { getSSRProps: () => ({}) });
  return renderToString(app);
}

function fileTreeNode(
  path: string,
  name: string,
  kind: 'FILE' | 'DIRECTORY',
  options: Partial<WorkspaceFileTreeNode> = {}
): WorkspaceFileTreeNode {
  return {
    path,
    name,
    kind,
    size: kind === 'FILE' ? 24 : null,
    children: [],
    expanded: false,
    loaded: true,
    loading: false,
    nextCursor: null,
    placeholder: false,
    ...options
  };
}

class TestHostNode {
  constructor(readonly type: string) {}
}

function createTestRenderer() {
  return createRenderer<TestHostNode, TestHostNode>({
    patchProp() {},
    insert() {},
    remove() {},
    createElement: (type) => new TestHostNode(type),
    createText: () => new TestHostNode('#text'),
    createComment: () => new TestHostNode('#comment'),
    setText() {},
    setElementText() {},
    parentNode: () => null,
    nextSibling: () => null
  });
}

function stubBrowserEnvironment(): {
  readonly storage: Map<string, string>;
  readonly getItem: ReturnType<typeof vi.fn>;
  readonly setItem: ReturnType<typeof vi.fn>;
} {
  const storage = new Map<string, string>();
  const classes = new Set<string>();
  const attributes = new Map<string, string>();
  const getItem = vi.fn((key: string) => storage.get(key) ?? null);
  const setItem = vi.fn((key: string, value: string) => storage.set(key, value));
  vi.stubGlobal('localStorage', {
    getItem,
    setItem,
    removeItem: (key: string) => storage.delete(key)
  });
  vi.stubGlobal('document', {
    documentElement: {
      lang: '',
      style: { setProperty: vi.fn(), removeProperty: vi.fn() },
      classList: {
        add: (name: string) => classes.add(name),
        remove: (name: string) => classes.delete(name),
        contains: (name: string) => classes.has(name)
      },
      setAttribute: (name: string, value: string) => attributes.set(name, value),
      removeAttribute: (name: string) => attributes.delete(name),
      getAttribute: (name: string) => attributes.get(name) ?? null
    }
  });
  return { storage, getItem, setItem };
}

function colorFromIconMarkup(html: string): string | undefined {
  return /style="color:([^;"]+)/u.exec(html)?.[1];
}

async function renderFileTypeIcon(surfaceTheme: 'daylight' | 'dark'): Promise<string> {
  vi.resetModules();
  const { default: FileTypeIcon } = await import('../../src/view/workspace/FileTypeIcon.vue');
  const { iconThemePreferenceService } =
    await import('../../src/service/icon-theme-preference-service.js');
  const { themePreferenceService } = await import('../../src/service/theme-preference-service.js');
  iconThemePreferenceService().setTheme('mar');
  themePreferenceService().setTheme(surfaceTheme);
  return render(FileTypeIcon, { name: 'unrecognized.fixture' });
}

const FILE_NAVIGATION_SOURCES = [
  '../../src/view/workspace/QuickOpenDialog.vue',
  '../../src/view/workspace/WorkspaceFileTree.vue',
  '../../src/view/composer/ComposerReferencePicker.vue'
] as const;

const requiredFileNavigationMessageKeys = [
  'settings.iconThemeMar',
  'generated.quickOpenDialog.quickOpen',
  'generated.quickOpenDialog.resultTypes',
  'generated.quickOpenDialog.all',
  'generated.quickOpenDialog.workspace',
  'generated.quickOpenDialog.session',
  'generated.quickOpenDialog.conversation',
  'generated.quickOpenDialog.file',
  'generated.quickOpenDialog.enterANameOrPath',
  'generated.quickOpenDialog.searching',
  'generated.quickOpenDialog.noMatches',
  'generated.workspaceFileTree.fileTree',
  'generated.workspaceFileTree.moreActionsFor',
  'generated.workspaceFileTree.loadMore',
  'generated.workspaceFileTree.loading',
  'generated.composerFileReferencePicker.referenceAFileOrFolder',
  'generated.composerFileReferencePicker.searchingFilesAndFolders',
  'generated.composerFileReferencePicker.folder',
  'generated.composerFileReferencePicker.file',
  'generated.composerFileReferencePicker.noMatchingPaths',
  'workspaceDisplayFilter.empty'
] as const;

beforeEach(() => vi.stubGlobal('fetch', vi.fn()));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('Quick Open candidate ranking', () => {
  const candidates: QuickOpenCandidate[] = [
    {
      kind: 'FILE',
      key: 'file',
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      path: 'src/agent.ts',
      name: 'agent.ts',
      stableIndex: 0
    },
    {
      kind: 'CONVERSATION',
      key: 'conversation',
      nodeId: 'node-1',
      id: 'chat',
      title: 'agent',
      titleSource: 'CUSTOM',
      project: 'Linux',
      stableIndex: 0
    },
    {
      kind: 'SESSION',
      key: 'session',
      sessionId: 'session-1',
      title: 'Agent session',
      runner: 'codex',
      stableIndex: 0
    },
    {
      kind: 'WORKSPACE',
      key: 'closed-workspace',
      nodeId: 'node-1',
      nodeLabel: 'Linux',
      workspaceId: 'workspace-2',
      workspaceLabel: 'Agent tools',
      path: '/work/agent-tools',
      stableIndex: 2
    },
    {
      kind: 'WORKSPACE',
      key: 'open-workspace',
      nodeId: 'node-1',
      nodeLabel: 'Linux',
      workspaceId: 'workspace-1',
      workspaceLabel: 'Main project',
      path: '/work/main',
      openTabIndex: 0,
      stableIndex: 1
    }
  ];

  it('scores exact, prefix, substring and subsequence matches in descending strength', () => {
    expect(quickOpenScore(['agent'], 'agent')).toBeGreaterThan(
      quickOpenScore(['agent-tools'], 'agent') ?? 0
    );
    expect(quickOpenScore(['my-agent-tools'], 'agent')).toBeGreaterThan(
      quickOpenScore(['an-example-new-tool'], 'agent') ?? 0
    );
    expect(quickOpenScore(['agent'], 'missing')).toBeUndefined();
  });

  it('uses current mode priority for tied scores', () => {
    expect(sortQuickOpenCandidates(candidates, '').map((entry) => entry.key)).toEqual([
      'open-workspace',
      'closed-workspace',
      'session',
      'file',
      'conversation'
    ]);
  });

  it('prioritizes conversations only on ties in conversation mode', () => {
    expect(sortQuickOpenCandidates(candidates, '', '', true)[0]?.key).toBe('conversation');
  });
  it.each([true, false])(
    'ranks a full title above higher multi-term scores (conversation mode: %s)',
    (chat) => {
      const hits: QuickOpenCandidate[] = [
        { ...candidates.find((c) => c.kind === 'WORKSPACE')!, workspaceLabel: 'MAR Agent Tools' },
        { ...candidates.find((c) => c.kind === 'SESSION')!, title: 'MAR Agent Guide', score: 1200 },
        { ...candidates.find((c) => c.kind === 'CONVERSATION')!, title: 'MAR Agent', score: 1000 }
      ];
      expect(
        sortQuickOpenCandidates(hits, '  mar AGENT  ', undefined, chat).map((c) => c.key)
      ).toEqual(['conversation', 'closed-workspace', 'session']);
    }
  );

  it.each(['agent.ts', 'src/agent.ts'])(
    'uses the full file name or path without line coordinates: %s',
    (query) => {
      const file = candidates.find((c) => c.kind === 'FILE')!;
      const session = {
        ...candidates.find((c) => c.kind === 'SESSION')!,
        title: query,
        score: 1200
      };
      expect(sortQuickOpenCandidates([session, file], query + ':12:3', query)[0]).toBe(file);
    }
  );

  it('uses relevance before result type priority', () => {
    expect(sortQuickOpenCandidates(candidates, 'agent.ts').map((entry) => entry.key)).toEqual([
      'file'
    ]);
    expect(sortQuickOpenCandidates(candidates, 'agent').map((entry) => entry.key)).toEqual([
      'conversation',
      'closed-workspace',
      'session',
      'file'
    ]);
  });

  it('matches Workspaces by display name only', () => {
    expect(sortQuickOpenCandidates(candidates, 'linux')).toEqual([]);
    expect(sortQuickOpenCandidates(candidates, '/work/main')).toEqual([]);
    expect(sortQuickOpenCandidates(candidates, 'main project').map((entry) => entry.key)).toEqual([
      'open-workspace'
    ]);
  });

  it('uses the file query only for file candidates, including files without a Node score', () => {
    expect(
      sortQuickOpenCandidates(candidates, 'agent:12:3', 'agent').map((entry) => entry.key)
    ).toEqual(['file']);
  });
});

describe('public file navigation components', () => {
  describe('icon theme preference and file type rendering', () => {
    it('reads browser preferences only when the shared icon theme service is first requested', async () => {
      const browser = stubBrowserEnvironment();
      browser.storage.set(ICON_THEME_STORAGE_KEY, 'seti');
      vi.resetModules();

      const { iconThemePreferenceService } =
        await import('../../src/service/icon-theme-preference-service.js');

      expect(browser.getItem).not.toHaveBeenCalled();

      const shared = iconThemePreferenceService();
      expect(browser.getItem).toHaveBeenCalledTimes(1);
      expect(shared.theme.value).toBe('mar');
      expect(iconThemePreferenceService()).toBe(shared);

      expect(browser.getItem).toHaveBeenCalledTimes(1);
    });

    it('renders MAR icons consistently for both console surface themes', async () => {
      const daylightBrowser = stubBrowserEnvironment();
      const daylight = await renderFileTypeIcon('daylight');
      expect(daylight).toContain('mar-file-icon');
      expect(colorFromIconMarkup(daylight)).toBeDefined();

      vi.unstubAllGlobals();
      const darkBrowser = stubBrowserEnvironment();
      const dark = await renderFileTypeIcon('dark');
      expect(dark).toContain('mar-file-icon');
      expect(colorFromIconMarkup(dark)).toBeDefined();
      expect(colorFromIconMarkup(dark)).not.toBe(colorFromIconMarkup(daylight));
      expect(darkBrowser.storage.get(ICON_THEME_STORAGE_KEY)).toBe('mar');
      expect(daylightBrowser.storage.get(ICON_THEME_STORAGE_KEY)).toBe('mar');
    });
  });

  describe.each(['zh-CN', 'en-US'] as const)('file navigation messages and SSR (%s)', (locale) => {
    beforeEach(() => {
      stubBrowserEnvironment();
      localePreferenceService().setLocale(locale);
    });

    it('registers every navigation message used by public components in the common catalog', () => {
      const componentKeys = FILE_NAVIGATION_SOURCES.flatMap((path) => {
        const source = readFileSync(new URL(path, import.meta.url), 'utf8');
        return [...source.matchAll(/'((?:generated|workspaceDisplayFilter)\.[\w.-]+)'/gu)].map(
          (match) => match[1]!
        );
      });
      const keys = [...new Set([...requiredFileNavigationMessageKeys, ...componentKeys])];

      for (const key of keys) expect(i18n.global.te(key, locale), key).toBe(true);
    });

    it('renders the quick-open dialog shell without issuing an SSR file search', async () => {
      const html = await render(QuickOpenDialog, {
        open: true,
        nodeId: 'node-1',
        workspaceId: 'workspace-1',
        filesReady: true,
        nodes: [],
        sessions: [],
        sessionTitle: () => 'Session',
        workspaceTabs: []
      });

      expect(html).toContain('role="dialog"');
      expect(html).toContain(i18n.global.t('generated.quickOpenDialog.quickOpen'));
      expect(html).not.toContain('generated.quickOpenDialog.');
      expect(fetch).not.toHaveBeenCalled();
    });

    it('renders file-reference candidates, loading and empty states while preserving file names as text', async () => {
      const candidates = await render(ComposerReferencePicker, {
        open: true,
        candidates: [
          {
            type: 'file',
            key: 'file:docs/<guide>.md',
            entry: { path: 'docs/<guide>.md', name: '<guide>.md', kind: 'FILE' }
          },
          {
            type: 'file',
            key: 'file:docs',
            entry: { path: 'docs', name: 'docs', kind: 'DIRECTORY' }
          }
        ],
        activeIndex: 1,
        loading: false,
        query: 'doc'
      });
      const loading = await render(ComposerReferencePicker, {
        open: true,
        candidates: [],
        activeIndex: 0,
        loading: true,
        query: 'doc'
      });
      const empty = await render(ComposerReferencePicker, {
        open: true,
        candidates: [],
        activeIndex: 0,
        loading: false,
        query: 'missing'
      });

      expect(candidates).toContain('&lt;guide&gt;.md');
      expect(candidates).toContain('docs/&lt;guide&gt;.md');
      expect(candidates).toMatch(/aria-selected="true"/u);
      expect(candidates).toContain('entry-kind');
      expect(loading).toContain('file-reference-picker');
      expect(loading).toContain(
        i18n.global.t('generated.composerFileReferencePicker.searchingFilesAndFolders')
      );
      expect(loading).not.toContain('role="option"');
      expect(empty).toContain('file-reference-picker');
      expect(empty).toContain(
        i18n.global.t('generated.composerFileReferencePicker.noMatchingPaths')
      );
      expect(empty).not.toContain('role="option"');
      expect(loading).not.toMatch(/generated\.|composerFileReferencePicker\./u);
      expect(empty).not.toMatch(/generated\.|composerFileReferencePicker\./u);
    });

    it('renders session matches first without tabs or session IDs', async () => {
      const html = await render(ComposerReferencePicker, {
        open: true,
        candidates: [
          {
            type: 'session',
            key: 'session:hidden-session-id',
            session: {
              id: 'hidden-session-id',
              customTitle: 'Session name',
              runner: 'mar-agent',
              lastActivityAt: 1700000000000
            }
          },
          {
            type: 'file',
            key: 'file:guide.md',
            entry: { path: 'guide.md', name: 'guide.md', kind: 'FILE' }
          }
        ],
        activeIndex: 0,
        loading: false,
        query: 'guide',
        sessionEnabled: true
      });
      expect(html).not.toContain('reference-filters');
      expect(html).not.toContain('hidden-session-id');
      expect(html).toContain('candidate-meta');
      expect(html).toContain('MAR Agent');
      expect(html.indexOf('Session name')).toBeLessThan(html.indexOf('guide.md'));
    });

    it('preserves file-only reference feedback in the shared conversation', async () => {
      const source = readFileSync(
        new URL('../../src/view/conversation/SessionShareConversation.vue', import.meta.url),
        'utf8'
      );
      expect(source).toContain(':file-error="fileReferences.fileError.value"');
      expect(source).toContain(':file-more="fileReferences.fileMore.value"');

      const props = {
        open: true,
        candidates: [],
        activeIndex: 0,
        loading: false,
        query: 'doc'
      };
      const failed = await render(ComposerReferencePicker, { ...props, fileError: true });
      expect(failed).toContain(i18n.global.t('composerReference.fileError'));
      expect(failed).not.toContain(
        i18n.global.t('generated.composerFileReferencePicker.noMatchingPaths')
      );

      const limited = await render(ComposerReferencePicker, {
        ...props,
        candidates: [
          {
            type: 'file',
            key: 'file:docs/guide.md',
            entry: { path: 'docs/guide.md', name: 'guide.md', kind: 'FILE' }
          }
        ],
        fileMore: true
      });
      expect(limited).toContain('guide.md');
      expect(limited).toContain(i18n.global.t('composerReference.refine'));
      const clippedEmpty = await render(ComposerReferencePicker, { ...props, fileMore: true });
      expect(clippedEmpty).toContain(i18n.global.t('composerReference.refine'));
      expect(clippedEmpty).not.toContain(
        i18n.global.t('generated.composerFileReferencePicker.noMatchingPaths')
      );
      for (const html of [failed, limited]) {
        expect(html).toContain(
          `aria-label="${i18n.global.t('generated.composerFileReferencePicker.referenceAFileOrFolder')}"`
        );
        expect(html).not.toContain('reference-filters');
        expect(html).not.toContain(i18n.global.t('composerReference.session'));
      }
    });

    it('does not report no sessions when the session search was truncated', async () => {
      const props = {
        open: true,
        candidates: [],
        activeIndex: 0,
        loading: false,
        query: 'missing',
        sessionEnabled: true,
        sessionReady: true,
        sessionOnly: true
      };
      const empty = await render(ComposerReferencePicker, props);
      const clipped = await render(ComposerReferencePicker, { ...props, sessionMore: true });
      expect(empty).toContain(i18n.global.t('composerReference.noSessions'));
      expect(clipped).not.toContain(i18n.global.t('composerReference.noSessions'));
      expect(clipped).toContain(i18n.global.t('composerReference.refine'));
    });

    it('keeps selected and disabled file rows within the virtual window and preserves directory/file semantics', async () => {
      const guide = fileTreeNode('docs/guide.md', 'guide.md', 'FILE');
      const docs = fileTreeNode('docs', 'docs', 'DIRECTORY', {
        expanded: true,
        children: [guide]
      });
      const root = fileTreeNode('.', 'workspace', 'DIRECTORY', {
        expanded: true,
        nextCursor: 'next-root-page',
        children: [
          docs,
          ...Array.from({ length: 32 }, (_, index) =>
            fileTreeNode(`generated/file-${index}.txt`, `file-${index}.txt`, 'FILE')
          )
        ]
      });
      const html = await render(WorkspaceFileTree, {
        root,
        filter: '',
        selectedPath: 'docs/guide.md',
        disabled: true,
        mutationsEnabled: false,
        mobileViewport: false
      });

      expect(html).toContain('role="tree"');
      expect(html).toContain('data-file-path="docs"');
      expect(html).toContain('data-file-path="docs/guide.md"');
      expect(html).toContain('aria-expanded="true"');
      expect(html).toContain('aria-selected="true"');
      expect(html).toContain('disabled');
      expect(html).toContain('aria-label="docs/guide.md"');
      expect(html).not.toContain('title="docs/guide.md"');
      expect(html).not.toContain('file-31.txt');
      expect(html).not.toMatch(/generated\.|workspaceFileTree\./u);
      expect(html).not.toContain('class="mar-ui-dropdown"');
      const empty = await render(WorkspaceFileTree, {
        root,
        filter: 'no-file-matches-this-query',
        selectedPath: undefined,
        disabled: false,
        mutationsEnabled: false,
        mobileViewport: false
      });
      expect(empty).toContain(i18n.global.t('workspaceDisplayFilter.empty'));
      expect(empty).not.toContain('workspaceDisplayFilter.empty');
    });
  });

  describe('file tree action menu', () => {
    it('emits the local file manager action for eligible file rows', () => {
      vi.stubGlobal(
        'ResizeObserver',
        class {
          disconnect(): void {}
        }
      );
      vi.stubGlobal('HTMLElement', TestHostNode);
      vi.stubGlobal('Node', TestHostNode);
      const root = fileTreeNode('.', 'workspace', 'DIRECTORY', {
        expanded: true,
        children: [fileTreeNode('notes.txt', 'notes.txt', 'FILE')]
      });
      const action = vi.fn();
      let setupState: Record<string, unknown> | undefined;
      const app = createTestRenderer().createApp({
        render: () =>
          h(WorkspaceFileTree, {
            root,
            filter: '',
            selectedPath: undefined,
            disabled: false,
            mutationsEnabled: false,
            localFileManagerEnabled: true,
            mobileViewport: false,
            onAction: action,
            onVnodeMounted: (vnode) => {
              setupState = (
                vnode.component as unknown as {
                  readonly setupState: Record<string, unknown>;
                } | null
              )?.setupState;
            }
          })
      });
      app.provide(ssrContextKey, { modules: new Set<string>() });
      app.config.warnHandler = () => {};
      app.mount(new TestHostNode('container'));
      try {
        const command = setupState?.['action'] as (
          action: string,
          node: WorkspaceFileTreeNode
        ) => void;
        command('REVEAL_LOCAL', root.children![0]!);
        expect(action).toHaveBeenCalledWith('REVEAL_LOCAL', root.children![0]!);
      } finally {
        app.unmount();
      }
    });

    it('keeps the active context menu mounted and ignores another menu closing', () => {
      vi.stubGlobal(
        'ResizeObserver',
        class {
          disconnect(): void {}
        }
      );
      vi.stubGlobal('HTMLElement', TestHostNode);
      vi.stubGlobal('Node', TestHostNode);
      const root = fileTreeNode('.', 'workspace', 'DIRECTORY', {
        expanded: true,
        children: [fileTreeNode('notes.txt', 'notes.txt', 'FILE')]
      });
      let setupState: Record<string, unknown> | undefined;
      const app = createTestRenderer().createApp({
        render: () =>
          h(WorkspaceFileTree, {
            root,
            filter: '',
            selectedPath: undefined,
            disabled: false,
            mutationsEnabled: true,
            mobileViewport: false,
            onVnodeMounted: (vnode) => {
              setupState = (
                vnode.component as unknown as {
                  readonly setupState: Record<string, unknown>;
                } | null
              )?.setupState;
            }
          })
      });
      app.provide(ssrContextKey, { modules: new Set<string>() });
      app.config.warnHandler = () => {};
      app.mount(new TestHostNode('container'));

      try {
        const isVisible = setupState?.['nodeActionsVisible'] as (path: string) => boolean;
        const setVisible = setupState?.['setActionMenuVisible'] as (
          visible: boolean,
          path: string
        ) => void;
        expect(isVisible('notes.txt')).toBe(false);
        setVisible(true, 'notes.txt');
        expect(isVisible('notes.txt')).toBe(true);
        setVisible(false, '.');
        expect(isVisible('notes.txt')).toBe(true);
        setVisible(false, 'notes.txt');
        expect(isVisible('notes.txt')).toBe(false);
      } finally {
        app.unmount();
      }
    });

    it('registers and unregisters the file tree menu shortcut with the component', () => {
      vi.stubGlobal(
        'ResizeObserver',
        class {
          observe(): void {}
          disconnect(): void {}
        }
      );
      vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '24px' }));
      const unregister = vi.fn();
      const register = vi
        .spyOn(consoleKeyboardShortcutService, 'register')
        .mockReturnValue(unregister);
      const root = fileTreeNode('.', 'workspace', 'DIRECTORY');
      const view = renderComponent(InteractiveWorkspaceFileTree, {
        root,
        filter: '',
        selectedPath: undefined,
        disabled: false,
        mutationsEnabled: true,
        mobileViewport: true
      });
      try {
        expect(register).toHaveBeenCalledWith(
          expect.objectContaining({ command: 'workspaceFileTree.dismissMenu', scope: 'overlay' })
        );
      } finally {
        view.unmount();
        register.mockRestore();
      }
      expect(unregister).toHaveBeenCalledOnce();
    });
  });

  describe('file tree drag expansion', () => {
    beforeEach(() => {
      stubBrowserEnvironment();
      vi.stubGlobal(
        'ResizeObserver',
        class {
          observe(): void {}
          disconnect(): void {}
        }
      );
      vi.stubGlobal('getComputedStyle', () => ({
        paddingTop: '0px',
        getPropertyValue: () => '24px'
      }));
      vi.stubGlobal('HTMLElement', TestHostNode);
      vi.stubGlobal('Node', TestHostNode);
    });

    function mountDragTree(root: WorkspaceFileTreeNode, mutationsEnabled: boolean) {
      const toggled = vi.fn();
      const view = renderComponent(InteractiveWorkspaceFileTree, {
        root,
        filter: '',
        selectedPath: undefined,
        disabled: false,
        mutationsEnabled,
        mobileViewport: false,
        onToggle: toggled
      });
      const row = (path: string) =>
        view.findAll('button').find((node) => node.props['data-file-path'] === path)!;
      return { ...view, row, toggled };
    }

    it.each([true, false])(
      'only accepts root-area file drops when rows are visible (hidden=%s)',
      async (hideRows) => {
        const onDropFiles = vi.fn();
        const view = renderComponent(InteractiveWorkspaceFileTree, {
          root: fileTreeNode('.', 'workspace', 'DIRECTORY'),
          filter: '',
          selectedPath: undefined,
          disabled: false,
          mutationsEnabled: true,
          mobileViewport: false,
          hideRows,
          onDropFiles
        });
        try {
          const file = new File(['data'], 'notes.txt');
          const preventDefault = vi.fn();
          const event = {
            dataTransfer: { types: ['Files'], items: [{ kind: 'file' }], files: [file] },
            preventDefault
          };
          const scrollRoot = view.findAll('div')[0]!;
          await trigger(scrollRoot, 'onDragenter', event);
          await trigger(scrollRoot, 'onDragover', event);
          await trigger(scrollRoot, 'onDrop', event);
          if (hideRows) {
            expect(preventDefault).not.toHaveBeenCalled();
            expect(onDropFiles).not.toHaveBeenCalled();
          } else {
            expect(preventDefault).toHaveBeenCalledTimes(3);
            expect(onDropFiles).toHaveBeenCalledExactlyOnceWith('.', [file]);
          }
        } finally {
          view.unmount();
        }
      }
    );

    it('waits 500ms over upload targets, cancels on leave, and does not restart for repeated enter events', async () => {
      vi.useFakeTimers();
      const directory = fileTreeNode('docs', 'docs', 'DIRECTORY');
      const root = fileTreeNode('.', 'workspace', 'DIRECTORY', {
        expanded: true,
        children: [directory]
      });
      const view = mountDragTree(root, false);
      const { toggled } = view;

      try {
        const shell = view.row('docs').parent!;
        const enter = shell.props['onDragenter'] as (event: DragEvent) => void;
        const leave = shell.props['onDragleave'] as (event: DragEvent) => void;
        const uploadTransfer = {
          types: ['Files'],
          items: [{ kind: 'file' }]
        } as unknown as DataTransfer;
        const enterEvent = {
          dataTransfer: uploadTransfer,
          stopPropagation: vi.fn(),
          preventDefault: vi.fn()
        } as unknown as DragEvent;

        enter(enterEvent);
        await vi.advanceTimersByTimeAsync(200);
        leave({
          currentTarget: new TestHostNode('row'),
          relatedTarget: null,
          stopPropagation: vi.fn()
        } as unknown as DragEvent);
        await vi.advanceTimersByTimeAsync(500);
        expect(toggled).not.toHaveBeenCalled();

        enter(enterEvent);
        await vi.advanceTimersByTimeAsync(499);
        expect(toggled).not.toHaveBeenCalled();
        enter(enterEvent);
        await vi.advanceTimersByTimeAsync(1);
        expect(toggled).toHaveBeenCalledTimes(1);
        expect(toggled).toHaveBeenCalledWith(directory);
      } finally {
        view.unmount();
      }
    });

    it('keeps internal file moves expanding a collapsed directory immediately', () => {
      const source = fileTreeNode('notes.txt', 'notes.txt', 'FILE');
      const directory = fileTreeNode('docs', 'docs', 'DIRECTORY');
      const root = fileTreeNode('.', 'workspace', 'DIRECTORY', {
        expanded: true,
        children: [source, directory]
      });
      const view = mountDragTree(root, true);
      const { toggled } = view;

      try {
        const start = view.row('notes.txt').props['onDragstart'] as (event: DragEvent) => void;
        const enter = view.row('docs').parent!.props['onDragenter'] as (event: DragEvent) => void;
        start({
          dataTransfer: { setData: vi.fn(), effectAllowed: 'none' }
        } as unknown as DragEvent);
        enter({
          dataTransfer: { types: ['application/x-mar-workspace-path'], items: [] },
          stopPropagation: vi.fn(),
          preventDefault: vi.fn()
        } as unknown as DragEvent);

        expect(toggled).toHaveBeenCalledTimes(1);
        expect(toggled).toHaveBeenCalledWith(directory);
      } finally {
        view.unmount();
      }
    });
  });
});
