<script setup lang="ts">
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarForm, MarFormItem } from '@myagentroam/mar-ui/form';
import { MarSwitch } from '@myagentroam/mar-ui/switch';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDropdownItem } from '@myagentroam/mar-ui/dropdown';
import '../../styles/code-syntax-theme.css';
import './file-preview.css';
import type { ComposerQuoteTarget } from '../../model/composer-quote.js';
import {
  mountMobileDialogReturn,
  unmountMobileDialogReturn
} from '../../service/mobile-dialog-return-service.js';
import { errorMessage } from '../../util/error-presentation.js';
import { showMessage } from '../../service/message-feedback-service.js';
import { PWA_APPLICATION_SERVICE_KEY } from '../../service/pwa-application-service.js';
import {
  closeAllTabsKeys,
  fileKeys,
  shortcutTooltip,
  workspaceKeys
} from '../../service/console-shortcut-keys.js';

import { marIcon } from '@myagentroam/mar-ui/icons';
import { MarIcon } from '@myagentroam/mar-ui/icons';
import MarBusyIndicator from '@myagentroam/mar-ui/busy-indicator';
import { MarMessageBox } from '../../service/message-box-service.js';
import { confirmDiscardFileDraft } from '../../service/file-draft-confirm-service.js';
import {
  computed,
  defineAsyncComponent,
  inject,
  nextTick,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  watch
} from 'vue';
import { translate } from '../../service/locale-preference-service.js';
import { createFilePreviewWindowInteractionService } from '../../service/file-preview-window-interaction-service.js';
import {
  consoleKeyboardShortcutService,
  type ConsoleShortcutBinding
} from '../../service/console-keyboard-shortcut-service.js';
import { markdownPreviewPreferenceService } from '../../service/markdown-preview-preference-service.js';
import { fileEditorPreferenceService } from '../../service/file-editor-preference-service.js';
import { createMobilePreviewPinchZoom } from '../../util/mobile-preview-pinch-zoom.js';
import { errorCode } from '../../util/api-error.js';
import {
  canUseCodeEditor,
  highlightCodeLines,
  type FilePreviewKind
} from '../../util/file-preview.js';
import { fileSizeLabel } from '../../util/file-presentation.js';
import type { EditorSymbol, FileNavigationRequest } from './CodeFileEditor.vue';
import type { WorkspaceNavigationNotice } from '../../model/workspace-navigation.js';
import type { DirtyTextDraft } from '../../model/workspace-file-workbench.js';
import InlineFindBar from './InlineFindBar.vue';
import WorkspaceFilePageFrame from './WorkspaceFilePageFrame.vue';
import WorkspacePreviewContextMenu from './WorkspacePreviewContextMenu.vue';

const CodeFileEditor = defineAsyncComponent(() => import('./CodeFileEditor.vue'));
const MarkdownFilePreview = defineAsyncComponent(() => import('./MarkdownFilePreview.vue'));

interface FileContent {
  readonly path: string;
  readonly size?: number;
  readonly encoding: 'utf-8' | 'base64';
  readonly previewEncoding?: string;
  readonly content: string;
  readonly truncated: boolean;
  readonly revision?: string;
}
interface NavigationTarget {
  readonly source: 'DEFINITION' | 'REFERENCE' | 'FILE';
  readonly path: string;
  readonly line: number;
  readonly column?: number | undefined;
  readonly kind?: string | undefined;
  readonly scope?: string | undefined;
  readonly preview?: string | undefined;
}
interface EditorTabState {
  readonly content: string;
  readonly savedContent: string;
  readonly revision: string | undefined;
  readonly editing: boolean;
}
const props = withDefaults(
  defineProps<{
    readonly file: FileContent;
    readonly quoteTarget?: ComposerQuoteTarget | undefined;
    readonly quoteOrigin?: 'WORKING_TREE' | 'HISTORY';
    readonly quoteRevision?: string | undefined;
    readonly kind: FilePreviewKind;
    readonly loading?: boolean;
    readonly loadError?: string | undefined;
    readonly fullscreen?: boolean;
    readonly contained?: boolean;
    readonly downloading: boolean;
    readonly targetLine: number | undefined;
    readonly targetColumn?: number | undefined;
    readonly markdown?: boolean;
    readonly html?: boolean;
    readonly renderMarkdown?: boolean;
    readonly markdownResourceUrl?: (path: string) => string;
    readonly writeEnabled?: boolean;
    readonly saveFile?: (content: string, expectedRevision: string) => Promise<string>;
    readonly codeNavigationEnabled?: boolean;
    readonly active?: boolean;
    readonly navigationLoading?: boolean;
    readonly navigationTargets?: readonly NavigationTarget[];
    readonly navigationNoDefinition?: boolean;
    readonly navigationNotice?: WorkspaceNavigationNotice | undefined;
    readonly editorIdentity?: string | number | undefined;
    readonly tabIdentity?: string | undefined;
    readonly initialDirtyDraft?: DirtyTextDraft | undefined;
  }>(),
  { active: true }
);

const emit = defineEmits<{
  viewed: [range: { startLine: number; endLine: number }];
  close: [];
  quoted: [];
  download: [];
  'open-markdown-preview': [];
  'open-html-preview': [];
  'open-markdown-file': [path: string, external: boolean];
  'navigate-symbol': [symbol: string];
  'navigate-file': [request: FileNavigationRequest];
  'dismiss-navigation': [event: PointerEvent];
  'open-navigation-target': [target: NavigationTarget];
  reload: [];
  'dirty-draft-applied': [tabIdentity: string];
}>();
const codeEditor = ref<{
  goTo(position: number): void;
  scrollToLine(line: number, column?: number, moveFocus?: boolean): void;
  cursorPosition(): { readonly line: number; readonly column: number } | undefined;
  positionAt(offset: number): { readonly line: number; readonly column: number } | undefined;
  selectedText(): string;
  selectionSnapshot(): { text: string; startLine: number; endLine: number } | undefined;
  insertText(text: string): void;
  openFind(): void;
  isFindOpen(): boolean;
  closeFind(): void;
  focus(): void;
  selectAll(): boolean;
  isFocused(): boolean;
}>();
const previewRoot = ref<{ readonly root: HTMLElement | undefined }>();
const fallbackTextArea = ref<HTMLTextAreaElement>();
const contextMenu = ref<{ open(event: MouseEvent): Promise<void>; close(): void }>();
const quoteAction = ref<() => void>();
let copiedSelection = '';

function openPreviewMenu(event: MouseEvent): void {
  const textarea = fallbackTextArea.value;
  const from = textarea?.selectionStart ?? 0;
  const to = textarea?.selectionEnd ?? 0;
  const selected = codeEditorEnabled.value
    ? codeEditor.value?.selectionSnapshot()
    : textarea && from !== to
      ? {
          text: textarea.value.slice(from, to),
          startLine: textarea.value.slice(0, from).split('\n').length,
          endLine: textarea.value.slice(0, Math.max(from, to - 1)).split('\n').length
        }
      : undefined;
  copiedSelection = selected?.text ?? '';
  const receive = props.quoteTarget?.capture();
  const file = props.file;
  const snapshot = selected
    ? {
        type: 'quote' as const,
        source: 'file' as const,
        label: `${file.path.split('/').at(-1)}:${selected.startLine}–${selected.endLine}`,
        path: file.path,
        origin: props.quoteOrigin ?? ('WORKING_TREE' as const),
        ...((props.quoteRevision ?? revision.value)
          ? { revision: props.quoteRevision ?? revision.value }
          : {}),
        unsaved: dirty.value,
        ...selected
      }
    : undefined;
  quoteAction.value =
    receive && snapshot?.text.trim()
      ? () => {
          const added = props.active !== false && props.file === file && receive(snapshot);
          quoteAction.value = undefined;
          if (added) emit('quoted');
        }
      : undefined;
  void contextMenu.value?.open(event);
}

function selectAllFromMenu(): void {
  if (codeEditorEnabled.value) {
    codeEditor.value?.focus();
    codeEditor.value?.selectAll();
  } else if (fallbackTextArea.value) {
    fallbackTextArea.value.focus();
    fallbackTextArea.value.select();
  }
}
watch(
  () => props.active,
  (active) => {
    if (active === false) contextMenu.value?.close();
  }
);
const fallbackFindBar = ref<InstanceType<typeof InlineFindBar>>();
const fallbackFindOpen = ref(false);
const fallbackFindQuery = ref('');
const fallbackFindIndex = ref(0);
const editorPreference = fileEditorPreferenceService();
const editorContent = ref(props.file.content);
const savedContent = ref(props.file.content);
const revision = ref(props.file.revision);
const appliedDirtyDrafts = new Set<string>();
let confirmedClose = false;
let activePath = editorStateKey(props.file.path);
const editorTabStates = new Map<string, EditorTabState>();
const codeEditorEnabled = computed(
  () => !props.loadError && props.kind === 'text' && canUseCodeEditor(props.file)
);
const fallbackTextEnabled = computed(
  () => !props.loadError && props.kind === 'text' && !codeEditorEnabled.value
);
const fallbackFindMatches = computed(() => {
  const query = fallbackFindQuery.value;
  if (query.length === 0) return [];
  const expression = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  const matches: { readonly from: number; readonly to: number }[] = [];
  for (const match of editorContent.value.matchAll(expression)) {
    if (match.index === undefined) continue;
    matches.push({ from: match.index, to: match.index + match[0].length });
    if (matches.length >= 5_000) break;
  }
  return matches;
});
const fallbackFindNumber = computed(() =>
  fallbackFindMatches.value.length === 0 ? 0 : fallbackFindIndex.value + 1
);
const canWrite = computed(
  () =>
    codeEditorEnabled.value &&
    props.writeEnabled === true &&
    props.file.previewEncoding === undefined &&
    props.saveFile !== undefined &&
    revision.value !== undefined
);
const editing = ref(canWrite.value && editorPreference.mode.value === 'edit');
const saving = ref(false);

function saveActiveEditorTabState(): void {
  editorTabStates.set(activePath, {
    content: editorContent.value,
    savedContent: savedContent.value,
    revision: revision.value,
    editing: editing.value
  });
}

function editorStateKey(
  path: string,
  identity: string | number | undefined = props.editorIdentity
): string {
  return `${identity ?? ''}\u0000${path}`;
}

function restoreEditorTabState(file: FileContent): void {
  const state = editorTabStates.get(editorStateKey(file.path));
  if (state === undefined) {
    editorContent.value = file.content;
    savedContent.value = file.content;
    revision.value = file.revision;
    editing.value = canWrite.value && editorPreference.mode.value === 'edit';
    return;
  }
  editorContent.value = state.content;
  savedContent.value = state.savedContent;
  revision.value = state.revision;
  editing.value = state.editing && canWrite.value;
}

watch([() => props.file, () => props.editorIdentity], ([file]) => {
  const nextPath = editorStateKey(file.path);
  if (nextPath !== activePath) {
    saveActiveEditorTabState();
    activePath = nextPath;
    restoreEditorTabState(file);
  } else if (!saving.value && editorContent.value === savedContent.value) {
    editorContent.value = file.content;
    savedContent.value = file.content;
    revision.value = file.revision;
    editing.value = canWrite.value && editorPreference.mode.value === 'edit';
  }
});
watch([editorContent, savedContent, revision, editing], saveActiveEditorTabState);
const confirmingClose = ref(false);
const symbols = ref<readonly EditorSymbol[]>([]);
const symbolQuery = ref('');
const symbolsOpen = ref(false);
const symbolInput = ref<{ focus(): void }>();
const symbolList = ref<HTMLElement>();
const symbolDropdown = ref<HTMLElement>();
const navigationDropdown = ref<HTMLElement>();
const definitionTargets = computed(
  () => props.navigationTargets?.filter((target) => target.source === 'DEFINITION') ?? []
);
const referenceTargets = computed(
  () => props.navigationTargets?.filter((target) => target.source === 'REFERENCE') ?? []
);
const fileTargets = computed(
  () => props.navigationTargets?.filter((target) => target.source === 'FILE') ?? []
);

function navigationPreviewHtml(target: NavigationTarget): string | undefined {
  if (target.preview === undefined) return undefined;
  return highlightCodeLines(target.preview, target.path)[0] ?? target.preview;
}
const selectedSymbolIndex = ref(0);
const dirty = computed(() => editorContent.value !== savedContent.value);
const pwaApplication = inject(PWA_APPLICATION_SERVICE_KEY, undefined);
watch(canWrite, (available) => {
  if (!available) editing.value = false;
});
const visibleSymbols = computed(() => {
  const query = symbolQuery.value.trim().toLocaleLowerCase();
  return query === ''
    ? symbols.value
    : symbols.value.filter((symbol) => symbol.name.toLocaleLowerCase().includes(query));
});
const previewPinchZoom = createMobilePreviewPinchZoom();
const settingsOpen = ref(false);
const form = ref();
const preferenceService = markdownPreviewPreferenceService();
const watermarkForm = reactive({
  watermarkEnabled: false,
  watermarkText: ''
});
function openSettings(): void {
  watermarkForm.watermarkEnabled = preferenceService.preference.value.watermarkEnabled;
  watermarkForm.watermarkText = preferenceService.preference.value.watermarkText;
  settingsOpen.value = true;
}
async function saveSettings(): Promise<void> {
  const valid = await form.value?.validate().catch(() => false);
  if (!valid) return;
  preferenceService.save(watermarkForm);
  settingsOpen.value = false;
}
function dismissFloatingPanels(event: PointerEvent): void {
  if (props.active === false) return;
  const target = event.target;
  if (!(target instanceof Element)) return;
  // A pointer dismissal must not focus the editor before the clicked action is dispatched.
  if (!target.closest('[data-file-symbol-toggle]') && !symbolDropdown.value?.contains(target))
    symbolsOpen.value = false;
  if (!navigationDropdown.value?.contains(target)) emit('dismiss-navigation', event);
}

function focus(): void {
  previewRoot.value?.root?.focus();
}

function focusPreviewContent(event: MouseEvent): void {
  if (
    !editing.value &&
    event.currentTarget instanceof HTMLElement &&
    !event.currentTarget.contains(document.activeElement)
  ) {
    focus();
  }
}

function cursorPosition(): { readonly line: number; readonly column: number } | undefined {
  if (codeEditorEnabled.value) return codeEditor.value?.cursorPosition();
  const textarea = fallbackTextArea.value;
  if (textarea === undefined) return undefined;
  const prefix = textarea.value.slice(0, textarea.selectionStart);
  const parts = prefix.split('\n');
  return { line: parts.length, column: (parts.at(-1)?.length ?? 0) + 1 };
}

function navigateTo(line: number, column?: number, moveFocus = true): void {
  if (codeEditorEnabled.value) {
    codeEditor.value?.scrollToLine(line, column, moveFocus);
    return;
  }
  const textarea = fallbackTextArea.value;
  if (textarea === undefined || line < 1) return;
  const lines = textarea.value.split('\n');
  const offset = lines.slice(0, line - 1).reduce((sum, part) => sum + part.length + 1, 0);
  const position = Math.min(textarea.value.length, offset + Math.max(0, (column ?? 1) - 1));
  textarea.setSelectionRange(position, position);
  if (moveFocus) textarea.focus();
}

function openFind(): boolean {
  if (codeEditorEnabled.value && codeEditor.value !== undefined) {
    codeEditor.value.openFind();
    return true;
  }
  if (!fallbackTextEnabled.value) return false;
  fallbackFindOpen.value = true;
  void nextTick(() => fallbackFindBar.value?.focus());
  return true;
}

function selectAll(): boolean {
  if (codeEditorEnabled.value && codeEditor.value?.isFocused() === true)
    return codeEditor.value.selectAll();
  const textArea = fallbackTextArea.value;
  if (!fallbackTextEnabled.value || document.activeElement !== textArea) return false;
  textArea.setSelectionRange(0, textArea.value.length);
  return true;
}

function moveFallbackFind(direction: -1 | 1): void {
  const count = fallbackFindMatches.value.length;
  if (count === 0) return;
  fallbackFindIndex.value = (fallbackFindIndex.value + direction + count) % count;
  selectFallbackFindMatch();
}

function selectFallbackFindMatch(): void {
  const match = fallbackFindMatches.value[fallbackFindIndex.value];
  const textArea = fallbackTextArea.value;
  if (match === undefined || textArea === undefined) return;
  textArea.focus();
  textArea.setSelectionRange(match.from, match.to);
}

function closeFallbackFind(): void {
  fallbackFindOpen.value = false;
  fallbackTextArea.value?.focus();
}

function toggleEdit(): 'CHANGED' | 'UNAVAILABLE' {
  if (!codeEditorEnabled.value || !canWrite.value) return 'UNAVAILABLE';
  editing.value = !editing.value;
  return 'CHANGED';
}

const shortcutOwner = () => previewRoot.value?.root;
const fileActive = (): boolean => props.active !== false;
const editableFileActive = (): boolean =>
  fileActive() && props.kind === 'text' && !settingsOpen.value;
const fileShortcuts: readonly ConsoleShortcutBinding[] = [
  {
    command: 'filePreview.dismissPanel',
    priority: 120,
    scope: 'file-preview',
    owner: shortcutOwner,
    keys: fileKeys.dismiss,
    when: (event) =>
      fileActive() &&
      !windowInteraction.isEscapeBlocked(event) &&
      (fallbackFindOpen.value ||
        codeEditor.value?.isFindOpen() === true ||
        (props.kind === 'text' && symbolsOpen.value)),
    execute: () => {
      if (fallbackFindOpen.value) closeFallbackFind();
      else if (codeEditor.value?.isFindOpen()) codeEditor.value.closeFind();
      else closeSymbols();
      return 'HANDLED';
    }
  },
  {
    command: 'filePreview.openFormat',
    priority: 120,
    scope: 'file-preview',
    owner: shortcutOwner,
    keys: workspaceKeys.preview,
    when: () => editableFileActive() && (props.markdown === true || props.html === true),
    execute: () => {
      if (props.html) emit('open-html-preview');
      else emit('open-markdown-preview');
      return 'HANDLED';
    }
  },
  {
    command: 'filePreview.replace',
    priority: 120,
    scope: 'file-preview',
    owner: shortcutOwner,
    keys: fileKeys.replace,
    when: () => editableFileActive() && editing.value,
    execute: () => {
      codeEditor.value?.openFind();
      return 'HANDLED';
    }
  },
  {
    command: 'filePreview.save',
    priority: 120,
    scope: 'file-preview',
    owner: shortcutOwner,
    keys: fileKeys.save,
    when: () => editableFileActive() && editing.value && canWrite.value,
    execute: () => {
      void save();
      return 'HANDLED';
    }
  },
  {
    command: 'filePreview.symbols',
    priority: 120,
    scope: 'file-preview',
    owner: shortcutOwner,
    keys: fileKeys.symbols,
    when: editableFileActive,
    execute: () => {
      if (symbolsOpen.value) closeSymbols();
      else void openSymbols();
      return 'HANDLED';
    }
  },
  {
    command: 'filePreview.selectSymbol',
    priority: 130,
    scope: 'file-preview',
    owner: () => symbolDropdown.value?.querySelector('input') ?? undefined,
    keys: fileKeys.choose,
    when: () =>
      editableFileActive() &&
      symbolsOpen.value &&
      visibleSymbols.value[selectedSymbolIndex.value] !== undefined,
    execute: () => {
      selectSymbol(visibleSymbols.value[selectedSymbolIndex.value]!);
      return 'HANDLED';
    }
  }
];
let unregisterFileShortcuts: (() => void) | undefined;

watch(fallbackFindQuery, () => {
  fallbackFindIndex.value = 0;
  void nextTick(selectFallbackFindMatch);
});

async function openSymbols(): Promise<void> {
  if (!codeEditorEnabled.value) return;
  symbolsOpen.value = true;
  selectedSymbolIndex.value = 0;
  await nextTick();
  symbolInput.value?.focus();
  scrollSelectedSymbolIntoView();
}

function closeSymbols(): void {
  symbolsOpen.value = false;
  codeEditor.value?.focus();
}

function scrollSelectedSymbolIntoView(): void {
  void nextTick(() => {
    symbolList.value
      ?.querySelector<HTMLElement>(`[data-symbol-index="${selectedSymbolIndex.value}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  });
}

function moveSymbolSelection(direction: -1 | 1): void {
  const count = visibleSymbols.value.length;
  if (count === 0) return;
  selectedSymbolIndex.value = (selectedSymbolIndex.value + direction + count) % count;
  scrollSelectedSymbolIntoView();
}

function onSymbolKeydown(event: KeyboardEvent): void {
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    event.stopPropagation();
    moveSymbolSelection(event.key === 'ArrowDown' ? 1 : -1);
    return;
  }
}

watch(
  [() => props.file.path, () => props.initialDirtyDraft],
  () => {
    const draft = props.initialDirtyDraft;
    if (
      draft !== undefined &&
      draft.tabIdentity === props.tabIdentity &&
      !appliedDirtyDrafts.has(draft.tabIdentity)
    ) {
      editorContent.value = draft.content;
      revision.value = draft.expectedRevision;
      editing.value = false;
      appliedDirtyDrafts.add(draft.tabIdentity);
      emit('dirty-draft-applied', draft.tabIdentity);
    }
    symbolsOpen.value = false;
    symbolQuery.value = '';
    selectedSymbolIndex.value = 0;
  },
  { immediate: true }
);

watch([symbolQuery, visibleSymbols], () => {
  selectedSymbolIndex.value = 0;
  scrollSelectedSymbolIntoView();
});

async function save(): Promise<void> {
  if (
    saving.value ||
    !editing.value ||
    !dirty.value ||
    !canWrite.value ||
    revision.value === undefined
  )
    return;
  const submittedPath = activePath;
  const submittedContent = editorContent.value;
  saving.value = true;
  try {
    const savedRevision = await props.saveFile!(submittedContent, revision.value);
    if (activePath === submittedPath) {
      revision.value = savedRevision;
      savedContent.value = submittedContent;
    } else {
      const state = editorTabStates.get(submittedPath);
      if (state !== undefined)
        editorTabStates.set(submittedPath, {
          ...state,
          savedContent: submittedContent,
          revision: savedRevision
        });
    }
    showMessage(translate('fileEditor.saved'), 'success');
  } catch (error) {
    showMessage(
      errorMessage(
        error,
        errorCode(error) === 'FILE_WRITE_CONFLICT'
          ? translate('fileEditor.conflict')
          : translate('fileEditor.saveFailed')
      ),
      'error',
      error
    );
  } finally {
    saving.value = false;
  }
}

async function canClose(): Promise<boolean> {
  if (confirmingClose.value) return false;
  if (dirty.value) {
    confirmingClose.value = true;
    try {
      return await confirmDiscardFileDraft();
    } finally {
      confirmingClose.value = false;
    }
  }
  return true;
}

async function requestClose(): Promise<void> {
  emit('close');
}

async function closeFullscreenPreview(): Promise<boolean> {
  if (!(await canClose())) return false;
  prepareForConfirmedClose();
  emit('close');
  return true;
}

const windowInteraction = createFilePreviewWindowInteractionService({
  isOpen: () => props.fullscreen === true && props.active !== false,
  root: () => previewRoot.value?.root,
  closeWindow: closeFullscreenPreview,
  closeTab: closeFullscreenPreview
});

async function copySelection(): Promise<void> {
  const text = copiedSelection;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    showMessage(translate('filePreviewContext.clipboardFailed'), 'error');
  }
}

async function pasteSelection(): Promise<void> {
  if (!editing.value || !codeEditorEnabled.value) return;
  try {
    codeEditor.value?.insertText(await navigator.clipboard.readText());
  } catch {
    showMessage(translate('filePreviewContext.clipboardFailed'), 'error');
  }
}

async function reloadContent(): Promise<void> {
  if (dirty.value) {
    try {
      await MarMessageBox.confirm(
        translate('filePreviewContext.reloadUnsaved'),
        translate('fileEditor.unsavedTitle'),
        { icon: marIcon('warning'), type: 'warning' }
      );
    } catch {
      return;
    }
    editorContent.value = savedContent.value;
  }
  emit('reload');
}

function captureDirtyDrafts(): readonly DirtyTextDraft[] {
  saveActiveEditorTabState();
  if (props.kind !== 'text') return [];
  return [...editorTabStates.entries()].flatMap(([key, state]) => {
    if (state.content === state.savedContent || state.revision === undefined) return [];
    const separator = key.indexOf('\u0000');
    const stateIdentity = key.slice(0, separator);
    const tabIdentity =
      stateIdentity === String(props.editorIdentity ?? '')
        ? (props.tabIdentity ?? stateIdentity)
        : stateIdentity;
    const path = key.slice(separator + 1);
    return tabIdentity === '' || path === ''
      ? []
      : [{ tabIdentity, path, content: state.content, expectedRevision: state.revision }];
  });
}

function prepareForConfirmedClose(): void {
  confirmedClose = true;
}

function selectSymbol(symbol: EditorSymbol): void {
  symbolsOpen.value = false;
  const position = codeEditor.value?.positionAt(symbol.from);
  if (position !== undefined)
    emit('open-navigation-target', {
      source: 'DEFINITION',
      path: props.file.path,
      ...position
    });
  codeEditor.value?.goTo(symbol.from);
}

function beforeUnload(event: BeforeUnloadEvent): void {
  if (pwaApplication?.isReloadingForUpdate()) return;
  if (!dirty.value || confirmedClose) return;
  event.preventDefault();
  event.returnValue = '';
}
onMounted(() => {
  const unregister = fileShortcuts.map((binding) =>
    consoleKeyboardShortcutService.register(binding)
  );
  unregisterFileShortcuts = () => unregister.forEach((release) => release());
  if (props.fullscreen) windowInteraction.mount();
});
onMounted(() => document.addEventListener('pointerdown', dismissFloatingPanels));
onMounted(() => window.addEventListener('beforeunload', beforeUnload));
onBeforeUnmount(() => {
  windowInteraction.dispose();
  unregisterFileShortcuts?.();
  document.removeEventListener('pointerdown', dismissFloatingPanels);
  window.removeEventListener('beforeunload', beforeUnload);
});
defineExpose({
  focus,
  cursorPosition,
  navigateTo,
  openFind,
  selectAll,
  toggleEdit,
  canClose,
  captureDirtyDrafts,
  isSaving: () => saving.value,
  prepareForConfirmedClose
});
</script>

<template>
  <WorkspaceFilePageFrame
    ref="previewRoot"
    :file-name="file.path.split('/').at(-1) ?? file.path"
    :path="file.path"
    :loading="loading"
    :load-error="loadError"
    @retry="emit('reload')"
    :fullscreen="fullscreen"
    :contained="contained"
    :aria-hidden="active === false || undefined"
    :inert="active === false"
    :aria-label="translate('generated.filePreviewDialog.filePreview', { value0: file.path })"
  >
    <template #metadata>
      {{ editing ? translate('fileEditor.editing') : translate('fileEditor.readOnly') }}
      <span
        v-if="file.previewEncoding !== undefined"
        v-tooltip="
          translate('fileEditor.encodingFallback', {
            encoding: file.previewEncoding.toUpperCase()
          })
        "
        >· {{ file.previewEncoding.toUpperCase() }}</span
      >
      <span v-if="file.size !== undefined" class="file-preview-size"
        >· {{ fileSizeLabel(file.size) }}</span
      >
    </template>
    <template #primary-actions>
      <MarButton
        class="file-toolbar-control"
        v-tooltip="shortcutTooltip(translate('inlineFind.label'), contained ? [] : fileKeys.find)"
        v-if="props.kind === 'text'"
        circle
        :aria-label="translate('inlineFind.label')"
        @click="openFind"
      >
        <MarIcon name="search" />
      </MarButton>
      <template v-if="codeEditorEnabled">
        <MarButton
          class="file-toolbar-control"
          v-tooltip="shortcutTooltip(translate('fileEditor.symbols'), fileKeys.symbols)"
          data-file-symbol-toggle
          circle
          :aria-label="translate('fileEditor.symbols')"
          @click="symbolsOpen ? closeSymbols() : openSymbols()"
        >
          <MarIcon name="symbols" />
        </MarButton>
        <MarButton
          class="file-toolbar-control"
          v-tooltip="
            shortcutTooltip(
              editing ? translate('fileEditor.readOnly') : translate('fileEditor.edit'),
              fileKeys.toggleEdit
            )
          "
          v-if="canWrite"
          circle
          :aria-label="editing ? translate('fileEditor.readOnly') : translate('fileEditor.edit')"
          @click="editing = !editing"
        >
          <MarIcon name="lock" v-if="editing" />
          <MarIcon name="edit" v-else />
        </MarButton>
        <MarButton
          class="file-toolbar-control"
          v-tooltip="
            shortcutTooltip(translate('common.save'), dirty && !saving ? fileKeys.save : [])
          "
          v-if="editing"
          circle
          :disabled="!dirty"
          :loading="saving"
          :icon="marIcon('document-save')"
          :aria-label="translate('common.save')"
          @click="save"
        />
      </template>
      <template v-if="html">
        <MarButton
          class="file-toolbar-control"
          v-tooltip="
            [
              shortcutTooltip(translate('htmlPreview.open'), workspaceKeys.preview),
              dirty ? translate('htmlPreview.savedVersion') : undefined
            ]
              .filter(Boolean)
              .join('\n')
          "
          circle
          :aria-label="translate('htmlPreview.open')"
          @click="emit('open-html-preview')"
          ><MarIcon name="view"
        /></MarButton>
      </template>
      <template v-if="markdown && !renderMarkdown">
        <MarButton
          class="file-toolbar-control"
          v-tooltip="shortcutTooltip(translate('markdownPreview.open'), workspaceKeys.preview)"
          circle
          :aria-label="translate('markdownPreview.open')"
          @click="emit('open-markdown-preview')"
          ><MarIcon name="view"
        /></MarButton>
        <MarButton
          class="file-toolbar-control"
          v-tooltip="translate('markdownPreview.settings')"
          circle
          :aria-label="translate('markdownPreview.settings')"
          @click="openSettings"
          ><MarIcon name="settings"
        /></MarButton>
      </template>
    </template>
    <template #secondary-actions>
      <MarButton
        class="file-toolbar-control"
        v-tooltip="translate('generated.filePreviewDialog.downloadFile')"
        :loading="downloading"
        :icon="marIcon('download')"
        :aria-label="translate('generated.filePreviewDialog.downloadFile')"
        circle
        @click="emit('download')"
      />
      <MarButton
        class="file-toolbar-control"
        v-tooltip="
          shortcutTooltip(translate('generated.filePreviewDialog.closePreview'), [
            ...closeAllTabsKeys,
            ...fileKeys.dismiss
          ])
        "
        v-if="fullscreen"
        :aria-label="translate('generated.filePreviewDialog.closePreview')"
        circle
        @click="requestClose"
      >
        <MarIcon name="close" />
      </MarButton>
    </template>
    <template #mobile-actions>
      <MarButton
        v-tooltip="shortcutTooltip(translate('inlineFind.label'), contained ? [] : fileKeys.find)"
        v-if="props.kind === 'text'"
        circle
        :aria-label="translate('inlineFind.label')"
        @click="openFind"
        ><MarIcon name="search"
      /></MarButton>
      <MarButton
        v-tooltip="
          shortcutTooltip(
            editing ? translate('fileEditor.readOnly') : translate('fileEditor.edit'),
            fileKeys.toggleEdit
          )
        "
        v-if="canWrite"
        circle
        :aria-label="editing ? translate('fileEditor.readOnly') : translate('fileEditor.edit')"
        @click="editing = !editing"
        ><MarIcon name="lock" v-if="editing" /> <MarIcon name="edit" v-else
      /></MarButton>
      <MarButton
        v-tooltip="shortcutTooltip(translate('common.save'), dirty && !saving ? fileKeys.save : [])"
        v-if="editing"
        circle
        :disabled="!dirty"
        :loading="saving"
        :icon="marIcon('document-save')"
        :aria-label="translate('common.save')"
        @click="save"
      />
    </template>
    <template #mobile-menu>
      <MarDropdownItem
        v-if="codeEditorEnabled"
        data-file-symbol-toggle
        icon="symbols"
        @click="symbolsOpen ? closeSymbols() : openSymbols()"
      >
        {{ translate('fileEditor.symbols') }}
      </MarDropdownItem>
      <MarDropdownItem v-if="html" icon="view" @click="emit('open-html-preview')">
        {{ translate('htmlPreview.open') }}
        <template v-if="dirty"> · {{ translate('htmlPreview.savedVersion') }} </template>
      </MarDropdownItem>
      <template v-if="markdown && !renderMarkdown">
        <MarDropdownItem icon="view" @click="emit('open-markdown-preview')">
          {{ translate('markdownPreview.open') }}
        </MarDropdownItem>
        <MarDropdownItem icon="settings" @click="openSettings">
          {{ translate('markdownPreview.settings') }}
        </MarDropdownItem>
      </template>
      <MarDropdownItem
        :icon="downloading ? 'loading-action' : 'download'"
        :disabled="downloading"
        :aria-busy="downloading || undefined"
        @click="emit('download')"
      >
        {{ translate('generated.filePreviewDialog.downloadFile') }}
      </MarDropdownItem>
    </template>
    <template v-if="fullscreen" #mobile-header-actions>
      <MarButton
        class="mar-icon-action"
        v-tooltip="
          shortcutTooltip(translate('generated.filePreviewDialog.closePreview'), [
            ...closeAllTabsKeys,
            ...fileKeys.dismiss
          ])
        "
        :aria-label="translate('generated.filePreviewDialog.closePreview')"
        icon="close"
        text
        @click="requestClose"
      />
    </template>
    <div
      v-if="symbolsOpen && codeEditorEnabled"
      ref="symbolDropdown"
      class="file-symbol-dropdown"
      @pointerdown.stop
    >
      <MarInput
        ref="symbolInput"
        v-model="symbolQuery"
        clearable
        :placeholder="translate('fileEditor.searchSymbols')"
        :aria-controls="'file-symbol-list'"
        :aria-activedescendant="
          visibleSymbols.length === 0 ? undefined : `file-symbol-${selectedSymbolIndex}`
        "
        @keydown="onSymbolKeydown"
        :clear-icon="marIcon('clear-input')"
      />
      <div id="file-symbol-list" ref="symbolList" class="file-symbol-list" role="listbox">
        <button
          v-for="(symbol, index) in visibleSymbols"
          :id="`file-symbol-${index}`"
          :key="`${symbol.from}:${symbol.name}`"
          type="button"
          role="option"
          :aria-selected="index === selectedSymbolIndex"
          :class="{ 'is-selected': index === selectedSymbolIndex }"
          :data-symbol-index="index"
          :style="{ paddingInlineStart: `${0.65 + Math.min(symbol.depth, 4) * 0.75}rem` }"
          @mousemove="selectedSymbolIndex = index"
          @click="selectSymbol(symbol)"
        >
          <span>{{ symbol.name }}</span
          ><small>{{ symbol.kind }}</small>
        </button>
        <p v-if="visibleSymbols.length === 0">{{ translate('fileEditor.noSymbols') }}</p>
      </div>
    </div>
    <div
      v-if="
        navigationLoading ||
        navigationNotice ||
        navigationNoDefinition ||
        (navigationTargets?.length ?? 0) > 0
      "
      ref="navigationDropdown"
      class="file-symbol-dropdown file-navigation-dropdown"
      @pointerdown.stop
    >
      <p v-if="navigationLoading" class="file-navigation-loading" role="status">
        <MarIcon name="loading-action" />
        {{ translate('fileEditor.preparingNavigation') }}
      </p>
      <template v-else>
        <p v-if="navigationNotice" class="file-navigation-loading" role="status">
          {{
            translate(
              navigationNotice === 'LIMITED'
                ? 'fileEditor.navigationLimited'
                : 'fileEditor.navigationUnavailable'
            )
          }}
        </p>
        <p v-else-if="navigationNoDefinition" class="file-navigation-loading">
          {{ translate('fileEditor.noDefinition') }}
        </p>
        <template v-if="(navigationTargets?.length ?? 0) > 0">
          <p class="file-navigation-title">{{ translate('fileEditor.navigationResults') }}</p>
          <section v-if="definitionTargets.length > 0" class="file-navigation-group is-definition">
            <p class="file-navigation-group-title">{{ translate('fileEditor.definitions') }}</p>
            <div class="file-symbol-list" role="listbox">
              <button
                v-for="target in definitionTargets"
                :key="`${target.source}:${target.path}:${target.line}:${target.kind ?? ''}:${target.scope ?? ''}`"
                class="file-navigation-option"
                type="button"
                role="option"
                @click="emit('open-navigation-target', target)"
              >
                <span class="file-navigation-path">{{ target.path }}</span
                ><small
                  >{{ target.line }}<template v-if="target.kind"> · {{ target.kind }}</template
                  ><template v-if="target.scope"> · {{ target.scope }}</template></small
                >
                <code
                  v-if="navigationPreviewHtml(target)"
                  class="file-navigation-preview mar-code-syntax hljs"
                  v-html="navigationPreviewHtml(target)"
                />
              </button>
            </div>
          </section>
          <section v-if="referenceTargets.length > 0" class="file-navigation-group is-reference">
            <p class="file-navigation-group-title">{{ translate('fileEditor.references') }}</p>
            <div class="file-symbol-list" role="listbox">
              <button
                v-for="target in referenceTargets"
                :key="`${target.source}:${target.path}:${target.line}:${target.column ?? 0}`"
                class="file-navigation-option"
                type="button"
                role="option"
                @click="emit('open-navigation-target', target)"
              >
                <span class="file-navigation-path">{{ target.path }}</span
                ><small>{{ target.line }} · {{ target.column }}</small>
                <code
                  v-if="navigationPreviewHtml(target)"
                  class="file-navigation-preview mar-code-syntax hljs"
                  v-html="navigationPreviewHtml(target)"
                />
              </button>
            </div>
          </section>
          <section v-if="fileTargets.length > 0" class="file-navigation-group is-file">
            <p class="file-navigation-group-title">{{ translate('fileEditor.files') }}</p>
            <div class="file-symbol-list" role="listbox">
              <button
                v-for="target in fileTargets"
                :key="`${target.source}:${target.path}`"
                class="file-navigation-option"
                type="button"
                role="option"
                @click="emit('open-navigation-target', target)"
              >
                <span class="file-navigation-path">{{ target.path }}</span
                ><small
                  >{{ target.line }}<template v-if="target.kind"> · {{ target.kind }}</template
                  ><template v-if="target.scope"> · {{ target.scope }}</template></small
                >
                <code
                  v-if="navigationPreviewHtml(target)"
                  class="file-navigation-preview mar-code-syntax hljs"
                  v-html="navigationPreviewHtml(target)"
                />
              </button>
            </div>
          </section>
        </template>
      </template>
    </div>
    <InlineFindBar
      v-if="fallbackFindOpen && fallbackTextEnabled"
      ref="fallbackFindBar"
      v-model="fallbackFindQuery"
      :current="fallbackFindNumber"
      :total="fallbackFindMatches.length"
      :truncated="fallbackFindMatches.length >= 5_000"
      @previous="moveFallbackFind(-1)"
      @next="moveFallbackFind(1)"
      @close="closeFallbackFind"
    />
    <main
      class="mar-file-preview-content"
      :class="{
        'file-preview-content-code':
          codeEditorEnabled && !(markdown && renderMarkdown && markdownResourceUrl && !editing),
        'file-preview-content-fallback': !codeEditorEnabled
      }"
      @click="focusPreviewContent"
    >
      <template v-if="!loading">
        <MarkdownFilePreview
          v-if="markdown && renderMarkdown && markdownResourceUrl && !editing && codeEditorEnabled"
          :content="editorContent"
          :path="file.path"
          :resource-url="markdownResourceUrl"
          @open-file="(path, external) => emit('open-markdown-file', path, external)"
        />
        <CodeFileEditor
          v-else-if="codeEditorEnabled"
          ref="codeEditor"
          v-model="editorContent"
          :accessible-label="translate('generated.filePreviewDialog.codeEditorPreview')"
          :path="file.path"
          :read-only="!editing"
          :target-line="targetLine"
          :target-column="targetColumn"
          :code-navigation-enabled="codeNavigationEnabled"
          :style="previewPinchZoom.style.value"
          @pointerdown="previewPinchZoom.pointerDown"
          @pointermove="previewPinchZoom.pointerMove"
          @pointerup="previewPinchZoom.pointerEnd"
          @pointercancel="previewPinchZoom.pointerEnd"
          @symbols="symbols = $event"
          @viewed="!editing && emit('viewed', $event)"
          @navigate-symbol="emit('navigate-symbol', $event)"
          @navigate-file="emit('navigate-file', $event)"
          @contextmenu="openPreviewMenu"
        />
        <template v-else>
          <p class="mar-empty">
            {{ translate('generated.filePreviewDialog.onlyTheFirst512KiBIsShown') }}
          </p>
          <textarea
            ref="fallbackTextArea"
            class="file-text-preview"
            :value="editorContent"
            :aria-label="translate('generated.filePreviewDialog.codeEditorPreview')"
            readonly
            spellcheck="false"
            @contextmenu="openPreviewMenu"
          />
        </template>
      </template>
    </main>
    <WorkspacePreviewContextMenu
      ref="contextMenu"
      :paste-enabled="editing && codeEditorEnabled"
      :select-all-enabled="codeEditorEnabled || fallbackTextEnabled"
      :quote-enabled="quoteAction !== undefined"
      @select-all="selectAllFromMenu"
      @quote="quoteAction?.()"
      @copy="copySelection"
      @paste="pasteSelection"
      @reload="reloadContent"
    />
    <MarDialog
      @vue:mounted="mountMobileDialogReturn"
      @vue:before-unmount="unmountMobileDialogReturn"
      v-if="settingsOpen"
      v-model="settingsOpen"
      :title="translate('markdownPreview.settings')"
      width="min(28rem, calc(100vw - 2rem))"
    >
      <MarForm
        ref="form"
        :model="watermarkForm"
        label-position="top"
        :rules="{
          watermarkText: [
            {
              validator: (_rule: unknown, value: string, callback: (error?: Error) => void) =>
                watermarkForm.watermarkEnabled && value.trim() === ''
                  ? callback(new Error(translate('markdownPreview.watermarkRequired')))
                  : callback(),
              trigger: 'blur'
            }
          ]
        }"
      >
        <MarFormItem :label="translate('markdownPreview.watermarkEnabled')"
          ><MarSwitch v-model="watermarkForm.watermarkEnabled"
        /></MarFormItem>
        <MarFormItem :label="translate('markdownPreview.watermarkText')" prop="watermarkText"
          ><MarInput
            v-model="watermarkForm.watermarkText"
            :placeholder="translate('markdownPreview.watermarkPlaceholder')"
            maxlength="80"
            show-word-limit
        /></MarFormItem>
      </MarForm>
      <template #footer
        ><MarButton @click="settingsOpen = false">{{ translate('common.cancel') }}</MarButton
        ><MarButton type="primary" @click="saveSettings">{{
          translate('common.save')
        }}</MarButton></template
      >
    </MarDialog>
  </WorkspaceFilePageFrame>
</template>

<style scoped>
.file-preview-size {
  font-variant-numeric: tabular-nums;
}

.mar-file-preview-content {
  flex: 1;
  padding-block-end: calc(1rem + var(--file-preview-action-clearance, 0px));
}

.file-preview-content-code {
  overflow: hidden;
  padding: 0;
}

.file-preview-content-fallback {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: 0;
}

.file-preview-content-fallback > .mar-empty {
  order: 1;
  margin: 0;
  padding: 0.65rem 0.75rem;
}

.file-symbol-list {
  max-height: min(22rem, 50vh);
  margin-top: 0.5rem;
  overflow-x: hidden;
  overflow-y: auto;
}

.file-symbol-dropdown {
  position: absolute;
  z-index: 8;
  top: 3.5rem;
  right: 0.75rem;
  width: min(22rem, calc(100vw - 1.5rem));
  padding: 0.6rem;
  border: 1px solid var(--mar-border-medium);
  border-radius: 4px;
  background: var(--mar-bg-panel);
  box-shadow: var(--mar-control-shadow-light);
}

.file-navigation-dropdown {
  max-height: min(42rem, calc(100vh - 5rem));
  overflow-x: hidden;
  overflow-y: auto;
}

.file-navigation-dropdown .file-symbol-list {
  max-height: none;
  overflow: visible;
}

.file-navigation-group {
  margin: 0.45rem -0.6rem 0;
  padding: 0.45rem 0.6rem 0;
  border-top: 1px solid var(--mar-border-subtle);
}

.file-navigation-group:first-of-type {
  margin-top: 0.2rem;
}

.file-navigation-group-title {
  margin: 0 0 0.2rem;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  font-weight: 600;
  letter-spacing: 0.05em;
  text-transform: uppercase;
}

.file-navigation-group.is-definition .file-navigation-option {
  border-inline-start: 2px solid var(--mar-border-medium);
}

.file-navigation-group.is-reference .file-navigation-option {
  border-inline-start: 2px solid var(--mar-text-secondary);
}

.file-navigation-group.is-file .file-navigation-option {
  border-inline-start: 2px solid var(--mar-border-medium);
}

.file-symbol-list button {
  display: flex;
  width: 100%;
  min-width: 0;
  min-height: 2rem;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  border: 0;
  background: transparent;
  color: var(--mar-text-primary);
  cursor: pointer;
  text-align: left;
}

.file-symbol-list button > span {
  min-width: 0;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.file-symbol-list button:hover {
  background: var(--mar-fill-row-hover);
}

.file-symbol-list button.is-selected {
  background: var(--mar-fill-selection);
}

.file-navigation-option {
  display: grid !important;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: start !important;
  column-gap: 0.5rem;
  padding: 0.4rem 0.45rem;
}

.file-navigation-path {
  min-width: 0;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.file-navigation-option small {
  padding-top: 0.05rem;
  white-space: nowrap;
}

.file-navigation-preview {
  grid-column: 1 / -1;
  min-width: 0;
  margin-top: 0.2rem;
  color: var(--mar-text-secondary);
  font-family: var(--mar-font-mono);
  font-size: var(--mar-font-size-meta);
  line-height: 1.45;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
  word-break: break-word;
}

.file-symbol-list small,
.file-symbol-list p {
  color: var(--mar-text-secondary);
}

.file-binary-preview {
  display: block;
  width: 100%;
  min-height: 0;
  height: 100%;
  border: 1px solid var(--mar-border-medium);
  border-radius: 4px;
  background: var(--mar-bg-panel);
  object-fit: contain;
}

.file-audio-preview {
  display: block;
  width: min(680px, 100%);
  margin: min(18vh, 10rem) auto 0;
}

.file-pdf-preview {
  position: relative;
  height: 100%;
  min-height: 0;
}

.file-office-preview {
  position: relative;
  height: 100%;
  min-height: 0;
  box-sizing: border-box;
  overflow: auto;
  border: 1px solid var(--mar-border-medium);
  border-radius: 4px;
  background: var(--mar-bg-panel);
}

.file-office-preview.is-spreadsheet {
  overflow: hidden;
}

.file-office-preview.is-presentation {
  container-type: size;
  overflow: hidden;
}

.file-spreadsheet-renderer,
.file-spreadsheet-renderer :deep(.vue-office-excel-main) {
  height: 100%;
  min-height: 0;
}

.file-presentation-renderer {
  width: min(100%, calc(100cqh * 16 / 9));
  height: 100%;
  margin: 0 auto;
}

.file-text-preview {
  display: block;
  width: 100%;
  flex: 1;
  min-height: 0;
  box-sizing: border-box;
  margin: 0;
  overflow: auto;
  padding: 0.75rem;
  background: var(--mar-bg-panel);
  color: var(--mar-text-primary);
  font-family: var(--mar-font-mono);
  font-size: 0.8125rem;
  line-height: 1.5;
  border: 0;
  border-radius: 0;
  outline-offset: -2px;
  resize: none;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
  word-break: break-word;
}

@media (max-width: 767px) {
  .file-preview-content-fallback > .mar-empty {
    /* Keep the truncation notice outside both the scroll area and the overlay. */
    order: 0;
  }

  .file-text-preview {
    padding-block-end: calc(0.75rem + var(--file-preview-action-clearance, 0px));
  }

  .file-preview-content-code :deep(.cm-scroller) {
    scroll-padding-bottom: var(--file-preview-action-clearance, 0px);
  }

  .file-preview-content-code :deep(.cm-content) {
    padding-block-end: calc(4px + var(--file-preview-action-clearance, 0px));
  }
}
</style>
