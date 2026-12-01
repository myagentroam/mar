import { h, reactive, ref } from 'vue';
import { createTooltipApp } from './tooltip-app.js';
import WorkspaceFileTree from '../../src/view/workspace/WorkspaceFileTree.vue';
import { i18n, localePreferenceService } from '../../src/service/locale-preference-service.js';
import { consoleKeyboardShortcutService } from '../../src/service/console-keyboard-shortcut-service.js';
import type { WorkspaceFileTreeNode } from '../../src/service/workspace-file-tree-service.js';
import '../../src/styles.css';

localePreferenceService().setLocale('en-US');
// Match the product shell: its capture listener runs before the tree menu's own key handler.
document.addEventListener('keydown', consoleKeyboardShortcutService.handle, { capture: true });
const file = reactive({
  path: 'notes.txt',
  name: 'notes.txt',
  kind: 'FILE' as const,
  size: 24,
  children: [],
  expanded: false,
  loaded: true,
  loading: false,
  nextCursor: null,
  placeholder: false
});
const dropTargets = new URLSearchParams(location.search).has('drop-targets');
const compactFolders = new URLSearchParams(location.search).has('compact-folders');
const longCompactPath = new URLSearchParams(location.search).has('long-compact-path');
const compactPathNames = [
  'main',
  'enterprise-workspace',
  'common-infrastructure',
  'application-services',
  'service'
];
function longCompactChain(index: number, parent: string): WorkspaceFileTreeNode[] {
  const name = compactPathNames[index];
  if (name === undefined) return [];
  const path = `${parent}/${name}`;
  return [
    {
      ...file,
      path,
      name,
      kind: 'DIRECTORY',
      expanded: true,
      children: longCompactChain(index + 1, path)
    }
  ];
}
const nested = {
  ...file,
  path: 'src/nested',
  name: 'nested',
  kind: 'DIRECTORY' as const,
  children: compactFolders
    ? [{ ...file, path: 'src/nested/deeper', name: 'deeper', kind: 'DIRECTORY' as const }]
    : []
};
const root = ref<WorkspaceFileTreeNode>({
  ...file,
  path: '.',
  name: 'workspace',
  kind: 'DIRECTORY' as const,
  expanded: true,
  children: [
    file,
    ...['.agents', 'dist', 'src', 'test'].map((name) => ({
      ...file,
      path: name,
      name,
      kind: 'DIRECTORY' as const,
      ...((dropTargets || compactFolders) && name === 'src'
        ? {
            expanded: true,
            children: longCompactPath ? longCompactChain(0, 'src') : [nested]
          }
        : {})
    })),
    ...[
      'button.spec.ts',
      '.gitignore',
      '.gitmodules',
      'firmware.bin',
      'app.exe',
      'codec.dll',
      'notes.ipynb',
      'module.wasm',
      'Dockerfile',
      'main.cpp',
      'widget.hpp',
      'shared.h'
    ].map((name) => ({ ...file, path: name, name })),
    ...Array.from({ length: 40 }, (_, index) => ({
      ...file,
      path: `generated-${index}`,
      name: `Long filename ${index} ${'content'.repeat(10)}.txt`
    }))
  ]
});
if (compactFolders) {
  const sibling = { ...nested, path: 'src/sibling', name: 'sibling', children: [] };
  document.addEventListener('fixture:add-sibling', () => {
    root.value.children.find((node) => node.path === 'src')!.children.push(sibling);
  });
  document.addEventListener('fixture:refresh-tree', () => {
    root.value = {
      ...root.value,
      children: root.value.children.map((node) =>
        node.path === 'src' && !node.children.some(({ path }) => path === sibling.path)
          ? { ...node, children: [...node.children, sibling] }
          : node
      )
    };
  });
}
const state = reactive({
  selectedPath: '',
  disabled: false,
  mutationsEnabled: true,
  mobileViewport: false
});
const dropOutcome = ref('');
const menuOutcome = ref('');
createTooltipApp({
  render: () =>
    h('main', [
      h(
        'button',
        {
          onClick: () => {
            file.name = 'Renamed.ts';
          }
        },
        'Rename'
      ),
      h(
        'button',
        {
          onClick: () => {
            state.selectedPath = file.path;
          }
        },
        'Select'
      ),
      h(
        'button',
        {
          onClick: () => {
            state.disabled = !state.disabled;
          }
        },
        'Toggle disabled'
      ),
      h(
        'button',
        {
          onClick: () => {
            state.mobileViewport = !state.mobileViewport;
          }
        },
        'Toggle mobile'
      ),
      h(
        'button',
        {
          onClick: () => {
            root.value.loading = !root.value.loading;
            root.value.loaded = !root.value.loading;
          }
        },
        'Toggle loading'
      ),
      h(
        'button',
        {
          onClick: () => {
            state.mutationsEnabled = !state.mutationsEnabled;
          }
        },
        'Toggle mutations'
      ),
      h(
        'button',
        {
          onClick: () => {
            root.value.expanded = !root.value.expanded;
          }
        },
        'Toggle directory'
      ),
      h('button', { onClick: () => localePreferenceService().setLocale('zh-CN') }, 'Change locale'),
      h(
        'section',
        {
          style: `width:${longCompactPath ? '100%' : '240px'};height:491px;display:flex;margin-top:12px`
        },
        [
          h(WorkspaceFileTree, {
            root: root.value,
            filter: '',
            viewMode: compactFolders ? 'compact' : 'tree',
            ...state,
            onSelect: (node: WorkspaceFileTreeNode) => (state.selectedPath = node.path),
            onAction: (command: string, node: WorkspaceFileTreeNode) =>
              (menuOutcome.value = `${command}: ${node.path}`),
            onToggle: (node: WorkspaceFileTreeNode) => (node.expanded = !node.expanded),
            onMove: (source: WorkspaceFileTreeNode, target: WorkspaceFileTreeNode) =>
              (dropOutcome.value = `${source.path} → ${target.path}`),
            onDropFiles: (path: string, files: readonly File[]) =>
              (dropOutcome.value = `${files[0]?.name} ⇢ ${path}`),
            onInvalidDrop: (reason: string) => (dropOutcome.value = reason)
          })
        ]
      ),
      dropTargets ? h('output', { 'aria-label': 'Drop outcome' }, dropOutcome.value) : undefined,
      compactFolders ? h('output', { 'aria-label': 'Menu outcome' }, menuOutcome.value) : undefined
    ])
})
  .use(i18n)
  .mount('#app');
