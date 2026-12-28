import { createFileAccessFixture } from '../support/file-access-fixture.js';
import { dismissMarDialogs } from '@myagentroam/mar-ui/dialog';
import { h, nextTick, ref } from 'vue';
import { createTooltipApp } from './tooltip-app.js';
import Tabs from '../../src/view/workspace/WorkspaceFileTabs.vue';
import Frame from '../../src/view/workspace/WorkspaceFilePageFrame.vue';
import WorkspaceFileWorkbench from '../../src/view/workspace/WorkspaceFileWorkbench.vue';
import WorkspaceGitChanges from '../../src/view/workspace/WorkspaceGitChanges.vue';
import { createWorkspaceGitService } from '../../src/service/workspace-git-service.js';
import { standaloneFileOpenIntent } from '../../src/service/standalone-file-window-service.js';
import { adjacentChange } from '../../src/util/workspace-git.js';
import type { ChangeEntry } from '../../src/model/workspace-git.js';
import { createWorkspaceFileWorkbenchController } from '../../src/service/workspace-file-workbench-controller.js';
import { createScopedHttpService } from '../../src/service/scoped-http-service.js';
import type {
  WorkspaceFilePagePort,
  WorkspaceFileWorkbenchSnapshot
} from '../../src/model/workspace-file-workbench.js';
import TextFilePage from '../../src/view/workspace/WorkspaceTextFilePage.vue';
import FormatFilePage from '../../src/view/workspace/WorkspaceFormatFilePage.vue';
import WorkspaceHtmlBrowser from '../../src/view/workspace/WorkspaceHtmlBrowser.vue';
import { consoleKeyboardShortcutService } from '../../src/service/console-keyboard-shortcut-service.js';
import type { WorkspaceFileTab } from '../../src/util/workspace-file-tab.js';
import { i18n, localePreferenceService } from '../../src/service/locale-preference-service.js';
import { themePreferenceService } from '../../src/service/theme-preference-service.js';
import '../../src/styles.css';

localePreferenceService().setLocale('en-US');
const query = new URLSearchParams(window.location.search);
if (query.has('toolbar-loading') || query.has('tab-style-preview')) {
  themePreferenceService().setTheme(query.get('theme') === 'daylight' ? 'daylight' : 'dark');
}
const presentation = query.get('presentation') === 'window' ? 'window' : 'overlay';
const previewKind = query.get('kind') as WorkspaceFileTab['kind'] | null;
document.documentElement.dataset.fileTabsBaseHistoryState = JSON.stringify(
  window.history.state ?? null
);
document.documentElement.dataset.fileTabsBaseHistoryLength = String(window.history.length);
document.documentElement.dataset.fileTabsCloseAllowed = 'true';
document.addEventListener('keydown', consoleKeyboardShortcutService.handle, { capture: true });

function createPageHandle() {
  return {
    focus: () => {},
    openFind: () => false,
    selectAll: () => false,
    toggleEdit: () => 'UNAVAILABLE' as const,
    canClose: async () => document.documentElement.dataset.fileTabsCloseAllowed !== 'false'
  };
}

const pageHandles = new Map<number, ReturnType<typeof createPageHandle>>();

function pageHandleFor(id: number): ReturnType<typeof createPageHandle> {
  let handle = pageHandles.get(id);
  if (handle === undefined) {
    handle = createPageHandle();
    pageHandles.set(id, handle);
  }
  return handle;
}

function createTabs(): WorkspaceFileTab[] {
  return Array.from({ length: query.has('tab-style-preview') ? 3 : 12 }, (_, index) => ({
    id: index + 1,
    identity: String(index),
    kind: previewKind ?? 'WORKTREE_TEXT',
    nodeId: 'node',
    workspaceId: 'workspace',
    path: `/workspace/file-${index + 1}.txt`,
    fileName: `Long project file-${index + 1}.txt`,
    repositoryPath: '',
    worktreePath: ''
  }));
}

const tabs = ref<WorkspaceFileTab[]>(query.has('start-closed') ? [] : createTabs());
const active = ref(1);
const loading = ref(true);
let filePage: WorkspaceFilePagePort | undefined;
const http = createScopedHttpService({
  csrfToken: () => 'fixture-csrf',
  renewCsrfToken: async () => 'fixture-csrf'
});
const workspaceTarget = { nodeId: 'node', workspaceId: 'workspace' };
const git = createWorkspaceGitService({
  http,
  target: () => workspaceTarget,
  gitEnabled: () => true,
  historyEnabled: () => false,
  workspacePath: () => '/workspace',
  onFailure: () => {},
  onWorkspace: () => {},
  onBranch: () => {}
});
const changesOpen = ref(false);
const fixtureFileAccess = createFileAccessFixture({ http, transfers: () => ({}) });
const fileWorkbench: ReturnType<typeof createWorkspaceFileWorkbenchController> =
  createWorkspaceFileWorkbenchController({
    externalTarget: () => ({ nodeId: 'node', workspaceId: 'workspace' }),
    fileWriteEnabled: () => query.has('submodule-source'),
    onPopupBlocked: () => {},
    target: () => ({ nodeId: 'node', workspaceId: 'workspace' }),
    prewarmEnabled: () => false,
    resolveRepositoryPath: git.resolveRepositoryPathForOpen,
    reveal: async () => {},
    onOpenFailure: () => {},
    onRevealFailure: () => {},
    comparison: git.comparison,
    page: () => filePage,
    access(target) {
      const access = fixtureFileAccess(target);
      // This browser fixture exercises the preview, not transport. Adapt its routed file data
      // to the byte/object ports now required by the preview service.
      return {
        ...access,
        async readPreviewRange(file, limit, _identity, signal) {
          const mocked = (await access.read(file, limit, signal)) as {
            file: { content: string; size: number; revision: string; nextOffset: number | null };
          };
          const bytes = new TextEncoder().encode(mocked.file.content);
          const size = mocked.file.nextOffset === null ? bytes.length : mocked.file.size;
          return {
            bytes,
            size,
            revision: mocked.file.revision,
            offset: 0,
            nextOffset: mocked.file.nextOffset
          };
        },
        async readPreviewObject(file, signal) {
          const response = await access.fetchFile(file, { signal });
          if (!response.ok) throw new Error('FILE_PREVIEW_FIXTURE_READ_FAILED');
          const blob = await response.blob();
          return { size: blob.size, revision: 'fixture-object', url: URL.createObjectURL(blob) };
        }
      };
    },
    preview: { onWritten: () => {} },
    navigation: {
      http,
      onFailure: () => {},
      onFileTarget: (target, pageId) => fileWorkbench.openNavigationTarget(target, pageId)
    }
  });
function fileView(standaloneFileMode = false) {
  return h(WorkspaceFileWorkbench, {
    controller: fileWorkbench,
    registerPage: (page: WorkspaceFilePagePort | undefined) => {
      filePage = page;
      if (page) fileWorkbench.pageReady();
    },
    adjacentDiff: (tab: WorkspaceFileTab, direction: -1 | 1) => {
      const entries = git.visibleChanges.value.filter((entry) => entry.diffAvailable);
      const entry = adjacentChange(entries, tab, direction);
      return entry === undefined ? undefined : git.changeIntent(entry);
    },
    loadDiff: git.loadDiff,
    openExternal: () => {},
    nodeId: 'node',
    workspaceId: 'workspace',
    enabled: true,
    mobileViewport: window.innerWidth < 768,
    codeNavigationEnabled: query.has('submodule-navigation') || query.has('navigation-ownership'),
    fileWriteEnabled: true,
    onNotice: (message: string) => {
      document.documentElement.dataset['fileNotice'] = message;
    },
    standaloneFileMode,
    htmlAvailable: query.has('html-handoff'),
    onOpenHtmlPreview: (path: string) => {
      htmlPath.value = path;
    }
  });
}
const dismissal = ref('');
const htmlPath = ref<string>();
const showInspector = ref(true);
let savedInspectorSnapshot: WorkspaceFileWorkbenchSnapshot | undefined;
const completedOpens = ref(0);
const formatOpens = ref(0);
const toolbarDownload = ref<string>();
let finishToolbarSave: (() => void) | undefined;
createTooltipApp({
  render: () => {
    if (query.has('navigation-ownership'))
      return h('div', [
        h(
          'button',
          {
            onClick: async () => {
              await fileWorkbench.openFile('background.ts');
              await fileWorkbench.openFile('source.ts');
            }
          },
          'Open navigation fixture tabs'
        ),
        ...(query.has('navigation-any-file')
          ? [
              h(
                'button',
                {
                  id: 'open-navigation-path',
                  onClick: () => void fileWorkbench.openFile(query.get('navigation-any-file')!)
                },
                'Open navigation path'
              )
            ]
          : []),
        fileView(true)
      ]);
    if (query.has('standalone-submodule'))
      return h('div', [
        h(
          'button',
          {
            id: 'open-standalone-submodule',
            onClick: () => {
              const intent = standaloneFileOpenIntent(window.location.href);
              if (intent) void fileWorkbench.openStandalone(intent);
            }
          },
          'Open standalone submodule source'
        ),
        query.has('submodule-navigation') &&
          h(
            'button',
            { id: 'open-other-source', onClick: () => void fileWorkbench.openFile('other.ts') },
            'Open another source file'
          ),
        fileView(true)
      ]);
    if (query.has('toolbar-loading'))
      return h('div', [
        h(
          'button',
          { id: 'finish-toolbar-download', onClick: () => (toolbarDownload.value = undefined) },
          'Finish download'
        ),
        h(
          'button',
          { id: 'finish-toolbar-save', onClick: () => finishToolbarSave?.() },
          'Finish save'
        ),
        ...(['text', 'video'] as const)
          .filter((kind) => query.get('toolbar-loading') === kind)
          .map((kind) =>
            h('div', { id: `toolbar-${kind}` }, [
              h(kind === 'text' ? TextFilePage : FormatFilePage, {
                file: {
                  path: kind === 'text' ? 'app.ts' : 'video.mp4',
                  encoding: kind === 'text' ? 'utf-8' : 'base64',
                  content: 'const ready = true;',
                  truncated: false,
                  revision: 'revision-1'
                },
                kind,
                downloading: toolbarDownload.value === kind,
                targetLine: undefined,
                writeEnabled: true,
                saveFile: () =>
                  new Promise<string>((resolve) => {
                    finishToolbarSave = () => resolve('revision-2');
                  }),
                onDownload: () => (toolbarDownload.value = kind)
              })
            ])
          )
      ]);
    if (query.has('preview-preflight'))
      return h('div', [
        h('button', { onClick: () => void fileWorkbench.openFile('report.md') }, 'Preview report'),
        h('button', { onClick: () => void fileWorkbench.openFile('chart.png') }, 'Preview chart'),
        h(
          'button',
          { onClick: () => void fileWorkbench.openComparison('comparison.ts', 2) },
          'Open comparison'
        ),
        h(
          'button',
          {
            onClick: () => {
              void fileWorkbench.openFile('background.ts');
              void fileWorkbench.openComparison('comparison.ts', 2);
            }
          },
          'Load both files'
        ),
        h(
          'button',
          { onClick: () => void fileWorkbench.openComparison('.mar/temp-files/test/temp.ts') },
          'Open temporary file'
        ),
        fileView()
      ]);
    if (query.has('html-handoff'))
      return h('div', [
        h(
          'button',
          {
            id: 'external-navigation',
            onClick: async () => {
              dismissal.value = await dismissMarDialogs(document, () => true);
            }
          },
          'External navigation'
        ),
        h('output', { id: 'dismiss-result' }, dismissal.value),
        h(
          'button',
          { id: 'open-html-source', onClick: () => void fileWorkbench.openFile('index.html') },
          'Open HTML source'
        ),
        h(
          'button',
          {
            id: 'snapshot-html-source',
            onClick: () => {
              savedInspectorSnapshot = fileWorkbench.snapshot();
            }
          },
          'Snapshot source'
        ),
        h(
          'button',
          {
            id: 'restore-html-source',
            onClick: () => savedInspectorSnapshot && fileWorkbench.restore(savedInspectorSnapshot)
          },
          'Restore source snapshot'
        ),
        h(
          'button',
          {
            id: 'remount-html-source',
            onClick: async () => {
              showInspector.value = false;
              await nextTick();
              showInspector.value = true;
              await nextTick();
              if (savedInspectorSnapshot) fileWorkbench.restore(savedInspectorSnapshot);
            }
          },
          'Remount source snapshot'
        ),
        h(
          'button',
          {
            id: 'resume-html-source',
            onClick: () => void fileWorkbench.openWorkspaceFile('index.html')
          },
          'Resume source directly'
        ),
        showInspector.value && fileView(query.has('source-window')),
        htmlPath.value &&
          h(WorkspaceHtmlBrowser, {
            nodeId: 'node',
            workspaceId: 'workspace',
            path: htmlPath.value,
            csrfToken: 'fixture-csrf',
            renewCsrfToken: async () => 'fixture-csrf'
          })
      ]);
    if (query.has('text-shortcuts'))
      return h('div', [
        h('button', { id: 'outside-text-preview' }, 'Outside preview'),
        h('span', { id: 'format-opens' }, String(formatOpens.value)),
        h(TextFilePage, {
          file: {
            path: 'README.md',
            size: 4,
            encoding: 'utf-8',
            content: 'text',
            truncated: false
          },
          kind: 'text',
          downloading: false,
          targetLine: undefined,
          externalMarkdown: true,
          onOpenMarkdownPreview: () => {
            formatOpens.value += 1;
          }
        })
      ]);
    const formatFocusLauncher = query.get('format-focus-launcher');
    if (formatFocusLauncher !== null)
      return h(
        'button',
        {
          id: 'open-format-focus-window',
          type: 'button',
          onClick: () => {
            const destination = new URL(window.location.href);
            destination.searchParams.delete('format-focus-launcher');
            destination.searchParams.set('format-focus', formatFocusLauncher);
            window.open(destination.toString(), '_blank');
          }
        },
        'Open Git format preview window'
      );
    if (query.has('diff-navigation') || query.has('format-focus')) {
      const view = fileView(query.has('format-focus'));
      if (!query.has('format-focus'))
        return h('div', [
          h(
            'button',
            {
              role: 'tab',
              onClick: () => {
                changesOpen.value = true;
                void git.loadChanges(true);
              }
            },
            'Git Changes'
          ),
          query.has('submodule-source') &&
            h(
              'button',
              {
                id: 'open-workspace-source',
                onClick: () => void fileWorkbench.openFile('packages/child/src/main.ts')
              },
              'Open source through Files'
            ),
          changesOpen.value &&
            h(WorkspaceGitChanges, {
              service: git,
              target: workspaceTarget,
              onOpen: (entry: ChangeEntry) => {
                const intent = git.changeIntent(entry);
                if (intent) void fileWorkbench.openTab(intent);
              }
            }),
          view
        ]);
      return h('div', [
        h(
          'button',
          {
            id: 'git-format-source',
            style: { position: 'fixed', top: '8px', right: '8px', zIndex: 3000 },
            'data-completed-opens': completedOpens.value,
            onClick: async () => {
              await fileWorkbench.openTab({
                kind: query.get('format-focus') === 'history' ? 'HISTORY_TEXT' : 'WORKTREE_DIFF',
                nodeId: 'node',
                workspaceId: 'workspace',
                path: 'diagram.svg',
                repositoryPath: '',
                worktreePath: '',
                ...(query.get('format-focus') === 'history'
                  ? { commit: 'b'.repeat(40), refs: ['refs/heads/main'] }
                  : {})
              });
              completedOpens.value += 1;
            }
          },
          'Open Git format file'
        ),
        view
      ]);
    }
    return h('div', [
      h(
        'button',
        { id: 'file-tabs-background-action', type: 'button' },
        'Workspace background action'
      ),
      tabs.value.length
        ? h(
            Tabs,
            {
              tabs: query.has('chat-preview') ? tabs.value.slice(0, 1) : tabs.value,
              presentation,
              activeTabId: active.value,
              onActivate: (id: number) => {
                active.value = id;
              },
              onClose: (id: number) => {
                tabs.value = tabs.value.filter((tab) => tab.id !== id);
                pageHandles.delete(id);
                if (active.value === id) active.value = tabs.value[0]?.id ?? 0;
              },
              onCloseAll: () => {
                tabs.value = [];
                pageHandles.clear();
              }
            },
            {
              default: ({
                tab,
                active: isActive,
                registerPageHandle
              }: {
                tab: WorkspaceFileTab;
                active: boolean;
                registerPageHandle(handle: unknown): void;
              }) => {
                registerPageHandle(pageHandleFor(tab.id));
                if (query.has('tab-style-preview'))
                  return h(TextFilePage, {
                    file: {
                      path: tab.path,
                      encoding: 'utf-8',
                      content: [
                        '# Workspace verification',
                        '',
                        'Shared tabs keep the working surface calm and readable.',
                        '',
                        '## Checks',
                        '',
                        '- Cached sessions restore immediately.',
                        '- Selected tabs use the shared theme palette.',
                        '- Keyboard focus stays independently visible.'
                      ].join('\n'),
                      size: 286,
                      revision: 'revision-1',
                      truncated: false
                    },
                    active: isActive,
                    style: isActive ? undefined : 'display: none',
                    kind: 'text',
                    downloading: false,
                    targetLine: undefined,
                    writeEnabled: true,
                    saveFile: async () => 'revision-2'
                  });
                return h(
                  Frame,
                  {
                    fileName: tab.fileName,
                    path: tab.path,
                    style: isActive ? undefined : 'display: none',
                    loading: loading.value
                  },
                  {
                    default: () => h('p', `Content of ${tab.fileName}`),
                    'primary-actions': () =>
                      h(
                        'button',
                        {
                          onClick: () => {
                            loading.value = false;
                          }
                        },
                        'Finish loading'
                      )
                  }
                );
              }
            }
          )
        : h('div', [
            h('p', 'Files closed'),
            h(
              'button',
              {
                id: 'reopen-file-tabs',
                type: 'button',
                onClick: () => {
                  tabs.value = createTabs();
                  active.value = 1;
                  loading.value = true;
                }
              },
              'Reopen file previews'
            )
          ])
    ]);
  }
})
  .use(i18n)
  .mount('#app');
