import { createTooltipApp as createApp } from './tooltip-app.js';
import { h, ref } from 'vue';
import '../../src/styles.css';
import GitDiffViewer from '../../src/view/workspace/GitDiffViewer.vue';
import WorkspaceTextFilePage from '../../src/view/workspace/WorkspaceTextFilePage.vue';
import WorkspaceFormatFilePage from '../../src/view/workspace/WorkspaceFormatFilePage.vue';
import FilePreviewSurface from '../../src/view/workspace/FilePreviewSurface.vue';
import { i18n, localePreferenceService } from '../../src/service/locale-preference-service.js';
import { themePreferenceService } from '../../src/service/theme-preference-service.js';
import { consoleKeyboardShortcutService } from '../../src/service/console-keyboard-shortcut-service.js';
import type {
  WorkspaceNavigationNotice,
  WorkspaceNavigationTarget
} from '../../src/model/workspace-navigation.js';

localePreferenceService().setLocale('en-US');
const query = new URLSearchParams(location.search);
if (query.has('shortcuts')) {
  window.addEventListener('keydown', (event) => {
    consoleKeyboardShortcutService.handle(event);
  });
}
const navigationNotice = ref<WorkspaceNavigationNotice | undefined>(
  query.get('navigationNotice') === 'LIMITED'
    ? 'LIMITED'
    : query.get('navigationNotice') === 'UNAVAILABLE'
      ? 'UNAVAILABLE'
      : undefined
);
const navigationTargets = ref<WorkspaceNavigationTarget[]>(
  query.has('navigationCandidate')
    ? [
        {
          source: 'DEFINITION',
          path: 'src/target.ts',
          line: 4,
          ...(query.has('longScope')
            ? { scope: 'WorkspaceNavigationResultController'.repeat(3) }
            : {}),
          preview: 'const target = true;'
        }
      ]
    : []
);
if (query.get('navigationCandidate') === 'symbols') {
  navigationTargets.value.push({
    source: 'REFERENCE',
    path: 'src/use.ts',
    line: 17,
    column: 5,
    preview: 'use(target);'
  });
} else if (query.get('navigationCandidate') === 'files') {
  navigationTargets.value = ['src/components', 'test/fixtures'].map((directory) => ({
    source: 'FILE',
    path: `${directory}/target.ts`,
    line: 1
  }));
}
themePreferenceService().setTheme(query.get('theme') === 'light' ? 'daylight' : 'dark');
const longContent = query.has('long');
const handle = ref<{
  selectAll(): boolean;
  openFind(): boolean;
  navigateTo(line: number, column: number): void;
}>();
const restoreDraft = query.has('draft');
function withActions(view: ReturnType<typeof h>) {
  return query.has('shortcuts')
    ? h('div', [
        h('input', {
          'aria-label': 'Outside preview',
          style: 'position: fixed; z-index: 100; left: 0; bottom: 0'
        }),
        h(
          'button',
          {
            style: 'position: fixed; z-index: 100; right: 0; bottom: 0',
            onMousedown: (event: MouseEvent) => event.preventDefault(),
            onClick: () => handle.value?.selectAll()
          },
          'Select preview content'
        ),
        h(
          'button',
          {
            style: 'position: fixed; z-index: 100; right: 160px; bottom: 0',
            onClick: () => handle.value?.openFind()
          },
          'Find preview content'
        ),
        h(
          'button',
          {
            style: 'position:fixed; z-index:100; bottom:0;right:330px',
            onClick: () => handle.value?.navigateTo(201, 4)
          },
          'Return to source location'
        ),
        view
      ])
    : view;
}
const content = longContent
  ? 'Long content '.repeat(30).concat('\n').repeat(100) +
    'Last line of the long file: content must remain readable through the end.'
  : 'Original content';
createApp({
  setup: () => () => {
    const state = query.get('preview-state');
    const format = {
      unsupported: { path: 'archive.bin', kind: 'unsupported', url: undefined },
      'remote-image': {
        path: 'photo.png',
        kind: 'image',
        url: '/api/workspaces/demo/files/content?path=photo.png&nodeId=node'
      },
      'render-failed': { path: 'broken.png', kind: 'image', url: 'data:image/png;base64,invalid' },
      video: { path: 'clip.webm', kind: 'video', url: '/preview-fixture.webm' },
      pdf: { path: 'sample.pdf', kind: 'pdf', url: '/preview-fixture.pdf' }
    } as const;
    const preview = format[state as keyof typeof format];
    if (preview) {
      return h(
        FilePreviewSurface,
        { overlay: true, label: 'File preview' },
        {
          default: () =>
            h(WorkspaceFormatFilePage, {
              file: {
                path: preview.path,
                encoding: 'base64',
                content: '',
                truncated: false
              },
              kind: preview.kind,
              contentUrl: preview.url,
              downloading: false,
              onDownload: () => {
                document.documentElement.dataset.stateAction = 'download';
              }
            })
        }
      );
    }
    const image = query.get('image');
    if (image) {
      const [width, height] =
        image === 'landscape' ? [1600, 900] : image === 'portrait' ? [200, 2000] : [40, 40];
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="steelblue"/></svg>`;
      return h(
        FilePreviewSurface,
        { overlay: true, dialogClose: true, label: 'File image preview' },
        {
          default: () =>
            h(WorkspaceFormatFilePage, {
              file: {
                path: 'sample.svg',
                encoding: 'base64',
                content: '',
                size: svg.length,
                truncated: false
              },
              contentUrl: `data:image/svg+xml,${encodeURIComponent(svg)}`,
              kind: 'image',
              downloading: false,
              fullscreen: true,
              contained: true
            })
        }
      );
    }
    const textMode = query.get('text');
    if (textMode === 'code' || textMode === 'fallback' || textMode === 'markdown')
      return withActions(
        h(WorkspaceTextFilePage, {
          ref: handle,
          style: 'height: 100dvh',
          file: {
            path: textMode === 'markdown' ? '/workspace/example.md' : '/workspace/example.txt',
            encoding: 'utf-8',
            content: textMode === 'markdown' ? content.replaceAll('\n', '\n\n') : content,
            revision: 'current-revision',
            size: textMode === 'fallback' ? 709830 : content.length,
            truncated: false
          },
          kind: 'text',
          ...(textMode === 'markdown' && {
            externalMarkdown: true,
            renderMarkdown: !query.has('source'),
            markdownResourceUrl: (path: string) => path
          }),
          tabIdentity: 'draft-tab',
          initialDirtyDraft: restoreDraft
            ? {
                tabIdentity: 'draft-tab',
                path: '/workspace/example.txt',
                content: 'Recovered unsaved content',
                expectedRevision: 'draft-revision'
              }
            : undefined,
          onDirtyDraftApplied: (identity: string) => {
            document.documentElement.dataset.appliedDraft = identity;
          },
          writeEnabled: restoreDraft,
          saveFile: async (value: string, revision: string) => {
            document.documentElement.dataset.savedDraft = JSON.stringify({ value, revision });
            return 'saved-revision';
          },
          downloading: false,
          navigationNotice: navigationNotice.value,
          navigationTargets: navigationTargets.value,
          onOpenNavigationTarget: (target: { readonly path: string }) => {
            document.documentElement.dataset.openedNavigationTarget = target.path;
          },
          onDismissNavigation: () => {
            navigationNotice.value = undefined;
            navigationTargets.value = [];
          },
          targetLine: query.has('line') ? 1 : undefined
        })
      );
    const source = query.get('diff');
    if (source === 'HISTORY' || source === 'TOOL_CHANGE' || source === 'WORKING_TREE') {
      const diffState = query.get('diff-state');
      const code = query.has('diff-code');
      const patch =
        code && source === 'HISTORY'
          ? [
              'diff --git a/example.ts b/example.ts',
              '--- a/example.ts',
              '+++ b/example.ts',
              '@@ -1,5 +1,6 @@',
              ' export function createPreview() {',
              '   return {',
              "-    title: 'Document',",
              "+    title: 'File preview',",
              "+    mode: 'read-only',",
              '   };',
              ' }',
              ...(query.has('multi-hunk')
                ? [
                    '@@ -20,42 +21,42 @@',
                    ...Array(40).fill(' // context'),
                    '-old',
                    '+updated',
                    ' end'
                  ]
                : []),
              ''
            ].join('\n')
          : '--- a/example.txt\n+++ b/example.txt\n@@ -1 +1 @@\n-old\n+new\n';
      const path = query.has('long-name')
        ? `/workspace/${'feature-'.repeat(20)}notes.txt`
        : code
          ? '/workspace/example.ts'
          : '/workspace/example.txt';
      return withActions(
        h(GitDiffViewer, {
          ref: handle,
          active: !query.has('inactive'),
          style: 'height: 100dvh',
          path,
          paths: query.has('shortcuts') ? [path, '/workspace/other.txt'] : [path],
          onMoveFile: (direction: number) => {
            document.documentElement.dataset.movedFile = String(direction);
          },
          source,
          diff: {
            binary: diffState === 'binary' || diffState === 'binary-with-text',
            afterTruncated: query.has('diff-truncated'),
            afterText:
              source === 'WORKING_TREE'
                ? code
                  ? 'const preview = true;\n// unchanged context'
                  : content
                : undefined,
            ...(diffState === 'binary' || diffState === 'summary'
              ? { summary: `binary diff sha256=${'a'.repeat(64)} bytes=123` }
              : {
                  text:
                    diffState === 'empty'
                      ? undefined
                      : diffState === 'blank'
                        ? '   '
                        : patch + (longContent ? content : '')
                })
          },
          loading: false,
          loadFailed: query.has('load-failed'),
          loadErrorMessage: query.has('load-failed')
            ? i18n.global.t('errors.FILE_NOT_FOUND')
            : undefined,
          onPreview: () => {
            document.documentElement.dataset.stateAction = 'preview';
          },
          onRetry: () => {
            document.documentElement.dataset.diffRetries = String(
              Number(document.documentElement.dataset.diffRetries ?? '0') + 1
            );
          },
          previewEnabled: true
        })
      );
    }
  }
})
  .use(i18n)
  .mount('#app');
