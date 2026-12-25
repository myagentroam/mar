import { createSSRApp, h, type Component, type Ref, type SetupContext } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { MarMessageBox } from '../../src/service/message-box-service.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { workspaceFileTabIdentity } from '../../src/util/workspace-file-tab.js';
import { fileSpecifierParser } from '@myagentroam/code-navigation';
import { filePreviewEnUS, filePreviewZhCN } from '../../src/i18n/file-preview.js';
import { commonMessages } from '../../src/i18n/messages.js';
import { fileEditorPreferenceService } from '../../src/service/file-editor-preference-service.js';
import {
  i18n,
  localePreferenceService,
  translate
} from '../../src/service/locale-preference-service.js';
import {
  createPwaApplicationService,
  PWA_APPLICATION_SERVICE_KEY
} from '../../src/service/pwa-application-service.js';
import WorkspaceFilePage from '../../src/view/workspace/WorkspaceTextFilePage.vue';
import WorkspaceFormatFilePage from '../../src/view/workspace/WorkspaceFormatFilePage.vue';
import GitDiffViewer from '../../src/view/workspace/GitDiffViewer.vue';
import InlineFindBar from '../../src/view/workspace/InlineFindBar.vue';
import FilePreviewLoading from '../../src/view/workspace/FilePreviewLoading.vue';

// Keep the real file icons in SSR without initializing browser preferences.
vi.mock('../../src/service/theme-preference-service.js', () => ({
  themePreferenceService: () => ({ baseTheme: { value: 'dark' } })
}));
vi.mock('../../src/service/icon-theme-preference-service.js', () => ({
  iconThemePreferenceService: () => ({ theme: { value: 'mar' } })
}));

async function render(
  component: Component,
  props: Record<string, unknown>,
  tooltips?: unknown[]
): Promise<string> {
  const app = createSSRApp({ render: () => h(component, props) });
  app.use(i18n);
  app.directive('tooltip', {
    getSSRProps: (binding) => {
      tooltips?.push(binding.value);
      return {};
    }
  });
  return renderToString(app);
}

it.each(['page', 'region'] as const)(
  'keeps an accessible preview wait with the %s visual role',
  async (variant) => {
    const html = await render(FilePreviewLoading, { variant, overlay: true });
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain(
      `aria-label="${translate('generated.filePreviewDialog.loadingPreview')}"`
    );
    expect(html).toContain('mar-busy-indicator');
    expect(html.includes('mar-page-loading-state')).toBe(variant === 'page');
    expect(html.replace(/<[^>]*>/gu, '').trim()).toBe('');
  }
);

it.each(['text', 'image'] as const)(
  'renders %s read failures instead of empty content',
  async (kind) => {
    stubBrowserEnvironment();
    const html = await render(kind === 'text' ? WorkspaceFilePage : WorkspaceFormatFilePage, {
      file: {
        path: kind === 'text' ? 'app.ts' : 'image.png',
        encoding: kind === 'text' ? 'utf-8' : 'base64',
        content: '',
        truncated: false
      },
      kind,
      downloading: false,
      targetLine: undefined,
      contentUrl: undefined,
      loadError: 'File not found.'
    });
    expect(html).toContain('file-preview-state');
    expect(html).toContain('File not found.');
    expect(html).toContain(translate('common.retry'));
    expect(html).not.toContain('cm-content');
    expect(html).not.toContain('<textarea');
    expect(html).not.toContain('<iframe');
  }
);

function buttonTag(html: string, label: string): string {
  const button = html
    .match(/<button\b[^>]*>/gu)
    ?.find((tag) => tag.includes(`aria-label="${label}"`));
  expect(button, label).toBeDefined();
  return button!;
}

it.each(['text', 'video'] as const)(
  'replaces the %s download icon in desktop and mobile actions while busy',
  async (kind) => {
    stubBrowserEnvironment();
    for (const downloading of [false, true]) {
      const html = await render(kind === 'text' ? WorkspaceFilePage : WorkspaceFormatFilePage, {
        file: {
          path: kind === 'text' ? 'app.ts' : 'video.mp4',
          encoding: kind === 'text' ? 'utf-8' : 'base64',
          content: '',
          truncated: false
        },
        kind,
        downloading,
        targetLine: undefined,
        contentUrl: undefined
      });
      const label = translate('generated.filePreviewDialog.downloadFile');
      const buttons = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/gu) ?? [];
      const direct = buttons.filter((button) => button.includes(`aria-label="${label}"`));
      const menuItems = buttons.filter(
        (button) =>
          button.includes('role="menuitem"') && button.replace(/<[^>]*>/gu, '').trim() === label
      );
      expect(direct).toHaveLength(kind === 'text' ? 1 : 2);
      expect(menuItems).toHaveLength(kind === 'text' ? 1 : 0);
      for (const button of [...direct, ...menuItems]) {
        expect(button.match(/data-mar-icon=/gu)).toHaveLength(1);
        expect(button).toContain(`data-mar-icon="${downloading ? 'loading-action' : 'download'}"`);
        expect(/<button\b[^>]*\sdisabled(?:\s|=|>)/u.test(button)).toBe(downloading);
      }
    }
  }
);

function expectUnifiedButtonHints(html: string): void {
  const buttons = html.match(/<button\b[^>]*aria-label="[^"]+"[^>]*>/gu) ?? [];
  expect(buttons.length).toBeGreaterThan(0);
  for (const button of buttons) {
    expect(button).not.toMatch(/\stitle="[^"]+"/u);
  }
}

function stubBrowserEnvironment(): {
  readonly storage: Map<string, string>;
  readonly setItem: ReturnType<typeof vi.fn>;
  readonly listeners: Map<
    string,
    (event: { readonly key: string | null; readonly newValue: string | null }) => void
  >;
} {
  const storage = new Map<string, string>();
  const listeners = new Map<
    string,
    (event: { readonly key: string | null; readonly newValue: string | null }) => void
  >();
  const setItem = vi.fn((key: string, value: string) => storage.set(key, value));
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem,
    removeItem: (key: string) => storage.delete(key)
  });
  vi.stubGlobal('window', {
    addEventListener: vi.fn(
      (
        type: string,
        listener: (event: { readonly key: string | null; readonly newValue: string | null }) => void
      ) => listeners.set(type, listener)
    ),
    removeEventListener: vi.fn()
  });
  return { storage, setItem, listeners };
}

async function setupStandaloneWithCachedDraft() {
  stubBrowserEnvironment();
  const closeWindow = vi.fn();
  Object.assign(window, { close: closeWindow });
  const locationUrl = new URL(
    'https://example.invalid/console?standaloneFile=1&nodeId=node-1&workspaceId=workspace-1&path=active.txt'
  );
  vi.stubGlobal('location', locationUrl);
  const draft = {
    tabIdentity: workspaceFileTabIdentity({
      nodeId: 'node-1',
      workspaceId: 'workspace-1',
      kind: 'WORKTREE_TEXT',
      path: 'inactive.txt',
      repositoryPath: '',
      worktreePath: ''
    }),
    path: 'inactive.txt',
    content: 'unsaved draft',
    expectedRevision: 'revision-1'
  };
  const cachedTab = {
    id: 7,
    identity: draft.tabIdentity,
    repositoryPath: '',
    worktreePath: '',
    nodeId: 'node-1',
    workspaceId: 'workspace-1',
    kind: 'WORKTREE_TEXT',
    path: draft.path,
    fileName: draft.path,
    url: `${locationUrl.origin}/console?standaloneFile=1&nodeId=node-1&workspaceId=workspace-1&path=inactive.txt`
  };
  const storage = new Map([
    [
      'mar.standalone-file-tabs.v1',
      JSON.stringify([
        cachedTab,
        { ...cachedTab, id: 8, url: cachedTab.url + '&source=conversation' },
        { ...cachedTab, id: 9, url: cachedTab.url.replace('node-1', 'node-2') }
      ])
    ],
    ['mar.standalone-file-drafts.v1', JSON.stringify([draft])]
  ]);
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key)
  });
  interface Bindings {
    canCloseUnmountedTab(id: number): Promise<boolean>;
    closeStandaloneTab(id: number): void;
    closeStandaloneTabs(): void;
    standaloneTabs: Ref<readonly { id: number }[]>;
    dirtyDrafts: Ref<readonly (typeof draft)[]>;
  }
  const { default: standalone } =
    await import('../../src/view/workspace/StandaloneFilePreviewPage.vue');
  const setup = (standalone as unknown as { setup(props: object, context: SetupContext): Bindings })
    .setup;
  let bindings!: Bindings;
  const app = createSSRApp({
    setup(_props, context) {
      bindings = setup({}, context);
      return () => null;
    }
  });
  app.use(i18n);
  app.provide(PWA_APPLICATION_SERVICE_KEY, createPwaApplicationService(undefined));
  await renderToString(app);
  return { bindings, storage, draft, closeWindow };
}

const filePreviewMessageKeys = [
  'common.gitDiff',
  'common.save',
  'common.cancel',
  'fileEditor.edit',
  'fileEditor.editing',
  'fileEditor.readOnly',
  'fileEditor.encodingFallback',
  'fileEditor.saved',
  'fileEditor.conflict',
  'fileEditor.saveFailed',
  'fileEditor.unsavedMessage',
  'fileEditor.unsavedTitle',
  'filePreviewContext.copy',
  'filePreviewContext.paste',
  'filePreviewContext.reload',
  'filePreviewContext.clipboardFailed',
  'filePreviewContext.reloadUnsaved',
  'fileEditor.symbols',
  'fileEditor.searchSymbols',
  'fileEditor.noSymbols',
  'markdownPreview.open',
  'htmlPreview.open',
  'markdownPreview.settings',
  'markdownPreview.watermarkRequired',
  'markdownPreview.watermarkEnabled',
  'markdownPreview.watermarkText',
  'markdownPreview.watermarkPlaceholder',
  'inlineFind.label',
  'inlineFind.placeholder',
  'inlineFind.previous',
  'inlineFind.next',
  'inlineFind.close',
  'inlineFind.replacePlaceholder',
  'inlineFind.selectAll',
  'inlineFind.matchCase',
  'inlineFind.regexp',
  'inlineFind.wholeWord',
  'inlineFind.replace',
  'inlineFind.replaceAll',
  'gitDiffViewer.mobileSummary',
  'gitDiffViewer.mobileFileSummary',
  'gitDiffViewer.mobileChangeSummary',
  'filePreviewDialog.collapseToolbar',
  'filePreviewDialog.expandToolbar',
  'filePreviewDialog.moreActions',
  'filePreviewDialog.closeFileWindow',
  'generated.filePreviewDialog.filePreview',
  'generated.filePreviewDialog.downloadFile',
  'generated.filePreviewDialog.closePreview',
  'generated.filePreviewDialog.filePreviewActions',
  'generated.filePreviewDialog.codeEditorPreview',
  'generated.filePreviewDialog.onlyTheFirst512KiBIsShown',
  'generated.filePreviewDialog.thisFileTypeCannotBePreviewedIn',
  'generated.filePreviewDialog.previewFailedDownloadInstead',
  'generated.filePreviewDialog.loadingPreview',
  'generated.filePreviewDialog.filePreviewTabs',
  'generated.gitDiffViewer.gitDiffHasNoDisplayableTextContent',
  'generated.gitDiffViewer.gitDiffLoadFailed',
  'generated.gitDiffViewer.retry',
  'generated.gitDiffViewer.diffToolbar',
  'generated.gitDiffViewer.previousFile',
  'generated.gitDiffViewer.nextFile',
  'generated.gitDiffViewer.previousChange',
  'generated.gitDiffViewer.nextChange',
  'generated.gitDiffViewer.closeDiffPreview',
  'generated.gitDiffViewer.diffPreviewActions',
  'generated.gitDiffViewer.downloadDiff',
  'generated.gitDiffViewer.binaryFilesDoNotSupportDiff',
  'generated.gitDiffViewer.openFilePreview',
  'generated.gitDiffViewer.filePreviewRequiresNewerNode',
  'generated.gitDiffViewer.theCurrentNodeDidNotReturnThe',
  'generated.gitDiffViewer.showingTheFirst512KiB',
  'generated.gitDiffViewer.fullWorkingTreeFile',
  'generated.gitDiffViewer.emptyFile',
  'generated.gitDiffViewer.diffCodeMinimap',
  'generated.standaloneFilePreviewPage.theFilePreviewURLIsInvalid',
  'generated.standaloneFilePreviewPage.unableToReadTheFileCheckYour'
] as const;

const originalLocale = localePreferenceService().locale.value;

afterEach(() => {
  localePreferenceService().setLocale(originalLocale);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllTimers();
});

describe('standalone cached-draft close confirmation', () => {
  it('preserves inactive drafts on cancellation and clears them only after confirmed window close', async () => {
    const state = await setupStandaloneWithCachedDraft();
    const confirm = vi
      .spyOn(MarMessageBox, 'confirm')
      .mockRejectedValueOnce('cancel')
      .mockResolvedValueOnce('confirm');
    await expect(state.bindings.canCloseUnmountedTab(7)).resolves.toBe(false);
    expect(state.bindings.dirtyDrafts.value).toEqual([state.draft]);
    expect(state.storage.get('mar.standalone-file-drafts.v1')).toBe(JSON.stringify([state.draft]));
    expect(state.closeWindow).not.toHaveBeenCalled();
    await expect(state.bindings.canCloseUnmountedTab(7)).resolves.toBe(true);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(state.bindings.dirtyDrafts.value).toEqual([state.draft]);
    state.bindings.closeStandaloneTabs();
    expect(state.bindings.standaloneTabs.value).toEqual([]);
    expect(state.storage.has('mar.standalone-file-drafts.v1')).toBe(false);
    expect(state.closeWindow).toHaveBeenCalledOnce();
  });

  it('does not prompt for clean tabs and removes only the individually closed draft', async () => {
    const state = await setupStandaloneWithCachedDraft();
    const confirm = vi.spyOn(MarMessageBox, 'confirm').mockResolvedValueOnce('confirm');
    expect(state.bindings.standaloneTabs.value.map((tab) => tab.id)).toEqual([7, 8]);
    const cleanId = state.bindings.standaloneTabs.value.find((tab) => tab.id !== 7)!.id;
    await expect(state.bindings.canCloseUnmountedTab(cleanId)).resolves.toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    await expect(state.bindings.canCloseUnmountedTab(7)).resolves.toBe(true);
    state.bindings.closeStandaloneTab(7);
    expect(state.bindings.standaloneTabs.value).toHaveLength(1);
    expect(state.bindings.dirtyDrafts.value).toEqual([]);
    expect(state.storage.get('mar.standalone-file-drafts.v1')).toBe('[]');
    expect(state.closeWindow).not.toHaveBeenCalled();
  });
});

describe.each(['zh-CN', 'en-US'] as const)('public file preview components (%s)', (locale) => {
  it('omits embedded page close buttons but keeps standalone preview exits', async () => {
    stubBrowserEnvironment();
    localePreferenceService().setLocale(locale);
    const file = { path: 'sample.txt', encoding: 'utf-8', content: 'sample', truncated: false };
    const base = {
      file,
      kind: 'text',
      writeEnabled: false,
      downloading: false,
      targetLine: undefined,
      contentUrl: undefined
    };
    for (const component of [WorkspaceFilePage, WorkspaceFormatFilePage]) {
      const embedded = await render(component, base);
      expectUnifiedButtonHints(embedded);
      expect(embedded).toContain('role="region"');
      expect(embedded).not.toContain('aria-modal="true"');
      expect(embedded).not.toContain(
        `aria-label="${i18n.global.t('generated.filePreviewDialog.closePreview')}"`
      );
      const tooltips: unknown[] = [];
      const standalone = await render(component, { ...base, fullscreen: true }, tooltips);
      expectUnifiedButtonHints(standalone);
      for (const labelKey of [
        'generated.filePreviewDialog.closePreview',
        'generated.filePreviewDialog.closePreview2'
      ]) {
        const label = translate(labelKey);
        expect(tooltips).toContain(
          translate('keyboardShortcuts.actionHint', {
            label,
            keys: 'Alt+Shift+W / Ctrl+Shift+W / Esc'
          })
        );
      }
      expect(standalone).toContain(
        `aria-label="${i18n.global.t('generated.filePreviewDialog.closePreview')}"`
      );
    }
    for (const kind of [
      'text',
      'image',
      'video',
      'audio',
      'pdf',
      'document',
      'spreadsheet',
      'presentation',
      'unsupported'
    ]) {
      const contained = await render(
        kind === 'text' ? WorkspaceFilePage : WorkspaceFormatFilePage,
        {
          ...base,
          kind,
          fullscreen: true,
          contained: true
        }
      );
      expect(contained).toContain('role="region"');
      expect(contained).not.toContain('aria-modal="true"');
      expect(contained).not.toContain('is-fullscreen');
      expect(contained).not.toContain(
        `aria-label="${i18n.global.t('generated.filePreviewDialog.closePreview')}"`
      );
    }
    const diffProps = {
      path: 'sample.txt',
      paths: ['sample.txt'],
      diff: undefined,
      previewEnabled: true,
      loading: true
    };
    const embeddedDiff = await render(GitDiffViewer, { ...diffProps, embedded: true });
    expect(embeddedDiff).not.toContain(
      `aria-label="${i18n.global.t('generated.gitDiffViewer.closeDiffPreview')}"`
    );
    const standaloneDiff = await render(GitDiffViewer, diffProps);
    expect(standaloneDiff).toContain(
      `aria-label="${i18n.global.t('generated.gitDiffViewer.closeDiffPreview')}"`
    );
  });

  function navValue(parserPath: string, source: string, position: number): string | undefined {
    const result = fileSpecifierParser(parserPath)?.find(source, position);
    return result?.outcome === 'reference' ? result.reference.value : undefined;
  }

  it('registers file-navigation specifier handlers by source suffix', () => {
    expect(navValue('src/main.ts', 'import x from "./x.js";', 17)).toBe('./x.js');
    expect(navValue('src/Main.java', 'import com.example.Service;', 15)).toBe(
      'com.example.Service'
    );
    expect(navValue('src/main.py', 'from package.module import value', 10)).toBe('package.module');
    expect(navValue('src/main.cpp', '#include "hal/ZOSHalMisc.h"', 17)).toBe('hal/ZOSHalMisc.h');
    expect(navValue('src/lib.rs', 'pub mod child;', 10)).toBe('child');
    expect(navValue('src/main.go', 'import "example.test/project/internal/feature"', 15)).toBe(
      'example.test/project/internal/feature'
    );
    expect(navValue('src/Program.cs', 'using Company.Project.Models;', 12)).toBe(
      'Company.Project.Models'
    );
    expect(navValue('styles/main.css', '@import "./theme.css";', 10)).toBe('./theme.css');
    expect(navValue('styles/main.scss', '@use "palette";', 7)).toBe('palette');
    expect(
      navValue('components/App.vue', '<template><img src="../assets/logo.svg"></template>', 26)
    ).toBe('../assets/logo.svg');
  });

  it('registers complete preview, editor, Diff, and find messages in the public locale catalog', () => {
    localePreferenceService().setLocale(locale);
    const source = locale === 'en-US' ? filePreviewEnUS : filePreviewZhCN;

    expect(source).toBeDefined();
    expect(commonMessages[locale]).toBeDefined();
    for (const key of filePreviewMessageKeys) {
      expect(i18n.global.te(key, locale), key).toBe(true);
      expect(i18n.global.t(key, { value0: 'sample', value1: 2 })).not.toBe(key);
    }
  });

  it('renders the inline find bar with localized labels, a truncated count, and enabled navigation', async () => {
    localePreferenceService().setLocale(locale);
    const tooltips: unknown[] = [];
    const html = await render(
      InlineFindBar,
      { modelValue: 'needle', current: 2, total: 7, truncated: true },
      tooltips
    );

    expect(html).toContain('role="search"');
    expect(html).toContain(i18n.global.t('inlineFind.label'));
    expect(html).toContain(i18n.global.t('inlineFind.placeholder'));
    expect(html).toContain('2 / 7+');
    expectUnifiedButtonHints(html);
    expect(html).toContain(`aria-label="${i18n.global.t('inlineFind.previous')}"`);
    expect(html).toContain(`aria-label="${i18n.global.t('inlineFind.next')}"`);
    for (const key of ['inlineFind.previous', 'inlineFind.next']) {
      expect(buttonTag(html, i18n.global.t(key))).not.toMatch(/\sdisabled(?:\s|=|>)/u);
    }
    expect(tooltips.filter(Boolean)).toEqual(
      ['inlineFind.previous', 'inlineFind.next', 'inlineFind.close'].map((key) =>
        i18n.global.t(key)
      )
    );
    expect(html).not.toMatch(/(?:inlineFind|generated)\./u);
  });

  it('disables inline find navigation when no match exists while keeping the close action available', async () => {
    localePreferenceService().setLocale(locale);
    const html = await render(InlineFindBar, {
      modelValue: '',
      current: 0,
      total: 0,
      truncated: false
    });

    expect(html).toContain('0 / 0');
    expectUnifiedButtonHints(html);
    for (const key of ['inlineFind.previous', 'inlineFind.next']) {
      expect(buttonTag(html, i18n.global.t(key))).toMatch(/\sdisabled(?:\s|=|>)/u);
    }
    expect(buttonTag(html, i18n.global.t('inlineFind.close'))).not.toMatch(/\sdisabled(?:\s|=|>)/u);
  });

  it('renders a binary Diff as a read-only fallback with an escaped path title during SSR', async () => {
    localePreferenceService().setLocale(locale);
    const path = 'assets/<logo>.png';
    const html = await render(GitDiffViewer, {
      path,
      diff: {
        binary: true,
        summary: 'Binary files differ',
        afterText: 'must not become searchable or visible'
      },
      paths: [path],
      loading: false,
      source: 'WORKING_TREE',
      previewEnabled: false
    });

    expectUnifiedButtonHints(html);

    expect(html).toContain('role="dialog"');
    expect(html).toContain(`aria-description="assets/&lt;logo&gt;.png"`);
    expect(html).toContain(i18n.global.t('common.gitDiff'));
    expect(html).toContain(i18n.global.t('generated.gitDiffViewer.binaryFilesDoNotSupportDiff'));
    expect(html).toContain(i18n.global.t('generated.gitDiffViewer.openFilePreview'));
    expect(html).toContain(i18n.global.t('generated.gitDiffViewer.filePreviewRequiresNewerNode'));
    expect(html).toContain('disabled');
    expect(html).not.toContain('unified-diff-code');
    expect(html).not.toContain('diff-minimap');
    expect(html).not.toContain('must not become searchable or visible');
    expect(html).not.toMatch(/(?:gitDiffViewer|generated)\./u);
  });

  it('renders mutually exclusive Git Diff loading, failure, fallback, history, and empty states', async () => {
    localePreferenceService().setLocale(locale);
    const base = {
      path: 'src/example.ts',
      paths: ['src/example.ts'],
      previewEnabled: true
    };
    const loading = await render(GitDiffViewer, {
      ...base,
      diff: undefined,
      loading: true,
      source: 'WORKING_TREE'
    });
    expect(loading).toContain(i18n.global.t('generated.filePreviewDialog.loadingPreview'));
    expect(loading).toContain('file-preview-loading');
    expect(loading).not.toContain(
      i18n.global.t('generated.gitDiffViewer.theCurrentNodeDidNotReturnThe')
    );
    expect(loading).not.toContain(
      i18n.global.t('generated.gitDiffViewer.gitDiffHasNoDisplayableTextContent')
    );
    expect(loading).not.toContain('diff-minimap');
    expect(loading).not.toContain(i18n.global.t('generated.gitDiffViewer.gitDiffLoadFailed'));

    const loadingFailed = await render(GitDiffViewer, {
      ...base,
      diff: undefined,
      loading: true,
      loadFailed: true,
      source: 'WORKING_TREE'
    });
    expect(loadingFailed).toContain(i18n.global.t('generated.filePreviewDialog.loadingPreview'));
    expect(loadingFailed).not.toContain(i18n.global.t('generated.gitDiffViewer.gitDiffLoadFailed'));
    expect(loadingFailed).not.toContain(i18n.global.t('generated.gitDiffViewer.retry'));

    const failed = await render(GitDiffViewer, {
      ...base,
      diff: undefined,
      loading: false,
      loadFailed: true,
      source: 'WORKING_TREE'
    });
    expect(failed).toContain(i18n.global.t('generated.gitDiffViewer.gitDiffLoadFailed'));
    expect(failed).toContain(i18n.global.t('generated.gitDiffViewer.retry'));
    expect(failed).not.toContain(
      i18n.global.t('generated.gitDiffViewer.gitDiffHasNoDisplayableTextContent')
    );
    expect(failed).not.toContain('diff-minimap');

    const deletedLastLine = await render(GitDiffViewer, {
      ...base,
      diff: { text: '@@ -1,1 +0,0 @@\n-old', afterText: '' },
      loading: false,
      source: 'WORKING_TREE'
    });
    expect(deletedLastLine).toContain('unified-diff-code');
    expect(deletedLastLine).toContain('unified-diff-line is-deleted');
    expect(deletedLastLine).toContain('>old<');
    expect(deletedLastLine).not.toContain(i18n.global.t('generated.gitDiffViewer.emptyFile'));
    expect(deletedLastLine).not.toContain(
      i18n.global.t('generated.gitDiffViewer.theCurrentNodeDidNotReturnThe')
    );

    const emptyFile = await render(GitDiffViewer, {
      ...base,
      diff: { afterText: '' },
      loading: false,
      source: 'WORKING_TREE'
    });
    expect(emptyFile).toContain('unified-diff-code');
    expect(emptyFile).toContain(i18n.global.t('generated.gitDiffViewer.emptyFile'));

    const unifiedText = '@@ -1 +1 @@\n-old\n+new';
    const fallback = await render(GitDiffViewer, {
      ...base,
      diff: { text: unifiedText },
      loading: false,
      source: 'WORKING_TREE'
    });
    expect(
      fallback.match(
        new RegExp(i18n.global.t('generated.gitDiffViewer.theCurrentNodeDidNotReturnThe'), 'gu')
      )
    ).toHaveLength(1);
    expect(fallback).toContain('+new');

    const history = await render(GitDiffViewer, {
      ...base,
      diff: { text: unifiedText },
      loading: false,
      source: 'HISTORY'
    });
    expect(history).toContain('+new');
    expect(history).not.toContain(
      i18n.global.t('generated.gitDiffViewer.theCurrentNodeDidNotReturnThe')
    );

    const empty = await render(GitDiffViewer, {
      ...base,
      diff: {},
      loading: false,
      source: 'WORKING_TREE'
    });
    expect(
      empty.match(
        new RegExp(
          i18n.global.t('generated.gitDiffViewer.gitDiffHasNoDisplayableTextContent'),
          'gu'
        )
      )
    ).toHaveLength(1);
    expect(empty).not.toContain(
      i18n.global.t('generated.gitDiffViewer.theCurrentNodeDidNotReturnThe')
    );
  });

  it('renders an oversized text file as a lightweight read-only preview during SSR', async () => {
    stubBrowserEnvironment();
    localePreferenceService().setLocale(locale);
    const html = await render(WorkspaceFilePage, {
      file: {
        path: 'notes/<draft>.txt',
        size: 709_830,
        encoding: 'utf-8',
        content: 'Original <content>',
        truncated: false
      },
      contentUrl: undefined,
      kind: 'text',
      downloading: false,
      targetLine: undefined,
      writeEnabled: false
    });

    expect(html).toContain('role="region"');
    expect(html).not.toContain('aria-modal="true"');
    expect(html).toContain(`aria-description="notes/&lt;draft&gt;.txt"`);
    expect(html).toContain(i18n.global.t('fileEditor.readOnly'));
    expect(html).toContain('693.19 KB');
    expect(html).toContain('file-text-preview');
    expectUnifiedButtonHints(html);
    expect(html).toContain(i18n.global.t('generated.filePreviewDialog.onlyTheFirst512KiBIsShown'));
    expect(html).not.toContain('code-file-editor');
    // Decorative icons are hidden, but the preview and its controls must remain exposed.
    const withoutDecorations = html
      .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gu, '')
      .replace(/<span class="file-type-icon [^"]*"[^>]*><\/span>/gu, '')
      .replace(/<span class="mar-ui-button__icon"[^>]*><\/span>/gu, '');
    expect(withoutDecorations).not.toContain('aria-hidden="true"');
    expect(html).not.toContain('inert');
    expect(html).not.toContain(i18n.global.t('fileEditor.editing'));
    expect(html).not.toMatch(/(?:fileEditor|filePreviewDialog|generated)\./u);
  });

  it('renders code navigation preparation, no-result and multiple-definition states without exposing implementation details', async () => {
    stubBrowserEnvironment();
    localePreferenceService().setLocale(locale);
    const base = {
      file: {
        path: 'src/current.ts',
        size: 42,
        encoding: 'utf-8' as const,
        content: 'example()',
        truncated: false
      },
      contentUrl: undefined,
      kind: 'text' as const,
      downloading: false,
      targetLine: undefined
    };

    const searching = await render(WorkspaceFilePage, { ...base, navigationLoading: true });
    expect(searching).toContain(i18n.global.t('fileEditor.searchingNavigation'));

    const noDefinition = await render(WorkspaceFilePage, {
      ...base,
      navigationEmpty: 'SYMBOL'
    });
    expect(noDefinition).toContain(i18n.global.t('fileEditor.noSymbolMatch'));
    expect(noDefinition).toContain('role="status"');

    const noFileTarget = await render(WorkspaceFilePage, { ...base, navigationEmpty: 'FILE' });
    expect(noFileTarget).toContain(i18n.global.t('fileEditor.noFileTarget'));
    expect(noFileTarget).not.toContain(i18n.global.t('fileEditor.noSymbolMatch'));

    for (const notice of ['LIMITED', 'UNAVAILABLE'] as const) {
      const html = await render(WorkspaceFilePage, { ...base, navigationNotice: notice });
      expect(html).toContain(
        i18n.global.t(
          notice === 'LIMITED' ? 'fileEditor.navigationLimited' : 'fileEditor.navigationUnavailable'
        )
      );
      expect(html).toContain('role="status"');
      expect(html).not.toContain('role="alert"');
      expect(html).not.toContain(i18n.global.t('fileEditor.noSymbolMatch'));
      expect(html).not.toContain('SYMBOL_INDEX_');
    }

    const multiple = await render(WorkspaceFilePage, {
      ...base,
      tabs: [
        { id: 1, path: 'src/current.ts' },
        { id: 2, path: 'src/a.ts' }
      ],
      activeTabId: 2,
      navigationTargets: [
        {
          source: 'DEFINITION',
          path: 'src/a.ts',
          line: 3,
          kind: 'f',
          preview: 'export function alpha() { return 1; }'
        },
        {
          source: 'REFERENCE',
          path: 'src/b.ts',
          line: 8,
          column: 4,
          preview: 'alpha()'
        },
        { source: 'FILE', path: 'src/module.ts', line: 1, kind: 'file', preview: 'export {}' }
      ]
    });
    expect(multiple).toContain(i18n.global.t('fileEditor.definitions'));
    expect(multiple).toContain(i18n.global.t('fileEditor.references'));
    expect(multiple).toContain(i18n.global.t('fileEditor.files'));
    expect(multiple).toContain('src/a.ts');
    expect(multiple).toContain('src/b.ts');
    expect(multiple).toContain('src/module.ts');
    expect(multiple).toContain('hljs-keyword');
    expect(multiple).toContain('hljs-title function_');
  });

  it('falls back to read-only preview when an editable file is not text-previewable', async () => {
    stubBrowserEnvironment();
    localePreferenceService().setLocale(locale);
    const html = await render(WorkspaceFormatFilePage, {
      file: {
        path: 'runtime-credential-hmac.key',
        size: 32,
        encoding: 'base64',
        content: '',
        truncated: false,
        revision: 'revision-1'
      },
      contentUrl: undefined,
      kind: 'unsupported',
      downloading: false,
      targetLine: undefined,
      writeEnabled: true,
      saveFile: async () => 'revision-2'
    });

    expect(html).not.toContain(i18n.global.t('fileEditor.editing'));
    expect(html).toContain(
      i18n.global.t('generated.filePreviewDialog.thisFileTypeCannotBePreviewedIn')
    );
    expect(html).not.toContain('code-file-editor');
  });

  it('keeps fallback-decoded source read-only even on a writable Node', async () => {
    stubBrowserEnvironment();
    localePreferenceService().setLocale(locale);
    const preference = fileEditorPreferenceService();
    const previousMode = preference.mode.value;
    preference.setMode('edit');
    const html = await render(WorkspaceFilePage, {
      file: {
        path: 'DisplayBoard.c',
        encoding: 'utf-8',
        previewEncoding: 'gb18030',
        content: '// 中文',
        revision: 'revision-1',
        truncated: false
      },
      kind: 'text',
      downloading: false,
      targetLine: undefined,
      writeEnabled: true,
      saveFile: async () => 'revision-2'
    }).finally(() => preference.setMode(previousMode));
    expect(html).toContain('GB18030');
    expect(html).toContain(i18n.global.t('fileEditor.readOnly'));
    expect(html).not.toContain(i18n.global.t('fileEditor.editing'));
    expect(html).not.toContain(`aria-label="${i18n.global.t('fileEditor.edit')}"`);
  });
});

describe('public file preview preferences', () => {
  it('persists editor mode and exposes the same reactive state through every service accessor', async () => {
    const browser = stubBrowserEnvironment();
    vi.resetModules();

    const { fileEditorPreferenceService } =
      await import('../../src/service/file-editor-preference-service.js');

    const first = fileEditorPreferenceService();
    const second = fileEditorPreferenceService();
    expect(first.mode.value).toBe('read-only');

    first.setMode('edit');
    expect(second.mode.value).toBe('edit');
    expect(browser.storage.get('mar.file-editor.default-mode')).toBe('edit');

    vi.resetModules();
    const { fileEditorPreferenceService: restoredEditorPreferenceService } =
      await import('../../src/service/file-editor-preference-service.js');
    expect(restoredEditorPreferenceService().mode.value).toBe('edit');
  });

  it('normalizes saved Markdown preferences and applies storage events to the current service', async () => {
    const browser = stubBrowserEnvironment();
    vi.resetModules();

    const { createMarkdownPreviewPreferenceService } =
      await import('../../src/service/markdown-preview-preference-service.js');
    const service = createMarkdownPreviewPreferenceService();
    expect(service.preference.value).toEqual({
      watermarkEnabled: false,
      watermarkText: ''
    });

    service.save({
      watermarkEnabled: true,
      watermarkText: '  Internal use  '
    });
    expect(service.preference.value).toEqual({
      watermarkEnabled: true,
      watermarkText: 'Internal use'
    });
    expect(browser.setItem).toHaveBeenLastCalledWith(
      'mar.markdown-preview',
      JSON.stringify({
        watermarkEnabled: true,
        watermarkText: 'Internal use'
      })
    );

    browser.listeners.get('storage')?.({
      key: 'mar.markdown-preview',
      newValue: JSON.stringify({
        watermarkEnabled: false,
        watermarkText: 'Shared value'
      })
    });
    expect(service.preference.value).toEqual({
      watermarkEnabled: false,
      watermarkText: 'Shared value'
    });
    browser.listeners.get('storage')?.({ key: 'other-preference', newValue: null });
    expect(service.preference.value.watermarkText).toBe('Shared value');
    browser.listeners.get('storage')?.({ key: 'mar.markdown-preview', newValue: null });
    expect(service.preference.value).toEqual({
      watermarkEnabled: false,
      watermarkText: ''
    });
  });
});
