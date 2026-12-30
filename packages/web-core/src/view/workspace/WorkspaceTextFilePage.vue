<script setup lang="ts">
import { previewShare } from '../../service/preview-file-share.js';
import { canShareFile } from '../../service/mobile-file-transfer.js';
import { useScrollPosition } from './FileReadingScope.js';
// Owns file-body selection and preview commands; CodeFileEditor owns editing.
// WorkspacePreviewContextMenu renders commands; Composer retains draft ownership.
import { useMessageBoxSignal } from '../../service/message-box-lifetime.js';
import { useSelectionTouch } from '../../service/selection-touch-service.js';
import { MarDialog } from '@myagentroam/mar-ui/dialog';
import { MarForm, MarFormItem } from '@myagentroam/mar-ui/form';
import { MarSwitch } from '@myagentroam/mar-ui/switch';
import { MarInput } from '@myagentroam/mar-ui/input';
import { MarButton } from '@myagentroam/mar-ui/button';
import { MarDropdown, MarDropdownItem, MarDropdownMenu } from '@myagentroam/mar-ui/dropdown';
import '@myagentroam/mar-ui/code-syntax.css';
import '@myagentroam/mar-ui/surface-chrome.css';
import './file-preview.css';
import QuoteAnnotations from '../composer/QuoteAnnotations.vue';
import type { SourceQuote, QuoteGitLocation } from '../../model/composer-quote.js';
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
  shallowRef,
  watch,
  useId
} from 'vue';
import { currentLocale, translate } from '../../service/locale-preference-service.js';
import { createFilePreviewWindowInteractionService } from '../../service/file-preview-window-interaction-service.js';
import {
  consoleKeyboardShortcutService,
  type ConsoleShortcutBinding
} from '../../service/console-keyboard-shortcut-service.js';
import { markdownPreviewPreferenceService } from '../../service/markdown-preview-preference-service.js';
import { fileEditorPreferenceService } from '../../service/file-editor-preference-service.js';
import { createMobilePreviewPinchZoom } from '../../util/mobile-preview-pinch-zoom.js';
import { errorCode } from '../../util/api-error.js';
import { isSupportContextMenu, preventNativeContextMenu } from '../../util/context-menu.js';
import {
  canUseCodeEditor,
  highlightCodeLines,
  type FilePreviewKind
} from '../../util/file-preview.js';
import { createRenderedFileFind } from './rendered-file-find.js';
import { fileSizeLabel } from '../../util/file-presentation.js';
import type { EditorSymbol, FileNavigationRequest } from '@myagentroam/code-editor/navigation';
import type { WorkspaceNavigationNotice } from '../../model/workspace-navigation.js';
import type { DirtyTextDraft } from '../../model/workspace-file-workbench.js';
import InlineFindBar from './InlineFindBar.vue';
import WorkspaceFilePageFrame from './WorkspaceFilePageFrame.vue';
import WorkspacePreviewContextMenu from './WorkspacePreviewContextMenu.vue';
import { fileQuoteColumns, locateFileQuote } from '../../util/quote-location.js';
import WorkspacePreviewQuoteButton from './WorkspacePreviewQuoteButton.vue';

const CodeFileEditor = defineAsyncComponent(() => import('@myagentroam/code-editor/editor'));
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
interface FileSelectionSnapshot {
  readonly epoch: number;
  readonly mode: 'code' | 'textarea';
  readonly text: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly from: number;
  readonly to: number;
}
type FileSelectionIdentity = Pick<FileSelectionSnapshot, 'mode' | 'text' | 'from' | 'to'>;
interface FilePasteRequest {
  readonly editor: {
    isInsertionTargetValid(target: unknown): boolean;
    insertTextAtTarget(target: unknown, text: string): boolean;
  };
  readonly target: unknown;
}
const props = withDefaults(
  defineProps<{
    readonly file: FileContent;
    readonly quoteGit?: QuoteGitLocation;
    readonly quoteTarget?: ComposerQuoteTarget | undefined;
    readonly quoteOrigin?: 'WORKING_TREE' | 'HISTORY';
    readonly quoteRevision?: string | undefined;
    readonly kind: FilePreviewKind;
    readonly loading?: boolean;
    readonly loadError?: string | undefined;
    readonly fullscreen?: boolean;
    readonly contained?: boolean;
    readonly shareEnabled?: boolean;
    readonly downloading: boolean;
    readonly targetLine: number | undefined;
    readonly targetColumn?: number | undefined;
    readonly externalMarkdown?: boolean;
    readonly html?: boolean;
    readonly renderMarkdown?: boolean;
    readonly markdownResolvePath?: (currentPath: string, target: string) => string | undefined;
    readonly markdownResourceUrl?: (path: string) => string;
    readonly writeEnabled?: boolean;
    readonly saveFile?: (content: string, expectedRevision: string) => Promise<string>;
    readonly codeNavigationEnabled?: boolean;
    readonly active?: boolean;
    readonly navigationLoading?: boolean;
    readonly navigationTargets?: readonly NavigationTarget[];
    readonly navigationEmpty?: 'SYMBOL' | 'FILE' | undefined;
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
  download: [share?: boolean];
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
const dialogSignal = useMessageBoxSignal(() => props.tabIdentity);
const codeEditor = ref<{
  visibleRange(from: number, to: number): Range | undefined;
  scrollElement(): HTMLElement | undefined;
  goTo(position: number): void;
  scrollToLine(line: number, column?: number, moveFocus?: boolean): void;
  cursorPosition(): { readonly line: number; readonly column: number } | undefined;
  positionAt(offset: number): { readonly line: number; readonly column: number } | undefined;
  selectedText(): string;
  hasMultipleSelections(): boolean;
  selectionSnapshot(): { text: string; startLine: number; endLine: number } | undefined;
  selectionOffsets(): { readonly from: number; readonly to: number } | undefined;
  insertText(text: string): void;
  captureInsertionTarget(): unknown;
  isInsertionTargetValid(target: unknown): boolean;
  insertTextAtTarget(target: unknown, text: string): boolean;
  openFind(): void;
  isFindOpen(): boolean;
  closeFind(): void;
  focus(): void;
  selectAll(): boolean;
  isFocused(): boolean;
}>();
const previewRoot = ref<{ readonly root: HTMLElement | undefined }>();
const fallbackTextArea = ref<HTMLTextAreaElement>();
const contextMenu = ref<{
  openAt(
    anchor: { readonly clientX: number; readonly clientY: number },
    origin: HTMLElement
  ): Promise<void>;
  close(): void;
}>();
const quoteReceiver = computed(() => props.quoteTarget?.capture());
const noting = ref(false);
const noteRange = shallowRef<Range>();
const quoteAction = ref<(note?: string) => void>();
const copiedSelection = ref('');
const contextMenuOpen = ref(false);
const quoteBubbleVisible = ref(false);
const bubbleCopyEnabled = ref(false);
let reopenTouchMenu: (() => void) | undefined;
const quoteBubbleAnchor = shallowRef<DOMRect>();
const activePasteRequest = shallowRef<FilePasteRequest>();
let dismissedSelection: FileSelectionIdentity | undefined;
let selectionPointer: number | undefined;
let selectionFrame: number | undefined;
let interactionEpoch = 0;
let disposed = false;

function fileTextSurfaceReady(): boolean {
  return (
    !disposed &&
    props.active !== false &&
    props.loading !== true &&
    props.loadError === undefined &&
    props.kind === 'text' &&
    markdownPreview.value === undefined &&
    (codeEditorEnabled.value || fallbackTextEnabled.value)
  );
}

function clipboardReadAvailable(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.clipboard?.readText === 'function';
}

function clipboardWriteAvailable(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function';
}

function sourceIsCurrent(epoch: number): boolean {
  return !disposed && props.active !== false && epoch === interactionEpoch;
}

function fileContextTarget(target: EventTarget | null): HTMLElement | undefined {
  const root = previewRoot.value?.root;
  if (target instanceof HTMLTextAreaElement && target === fallbackTextArea.value) return target;
  if (!(target instanceof Element)) return undefined;
  if (target.closest('a,button,input,select,[role="button"]')) return undefined;
  const content = target.closest<HTMLElement>('.cm-content');
  return content && root?.contains(content) ? content : undefined;
}

function selectedFileText(): FileSelectionSnapshot | undefined {
  if (!fileTextSurfaceReady()) return undefined;
  const textarea = fallbackTextArea.value;
  if (textarea !== undefined) {
    const { selectionStart: from, selectionEnd: to } = textarea;
    if (from === to) return undefined;
    const text = textarea.value.slice(from, to);
    return {
      epoch: interactionEpoch,
      mode: 'textarea',
      text,
      from,
      to,
      startLine: textarea.value.slice(0, from).split('\n').length,
      endLine: textarea.value.slice(0, Math.max(from, to - 1)).split('\n').length
    };
  }
  const selected = codeEditor.value?.selectionSnapshot();
  const offsets = codeEditor.value?.selectionOffsets();
  if (!selected || !offsets) return undefined;
  return { epoch: interactionEpoch, mode: 'code', ...selected, ...offsets };
}

function selectedFileTextIsCurrent(selected: FileSelectionSnapshot): boolean {
  if (!fileTextSurfaceReady() || !sourceIsCurrent(selected.epoch)) return false;
  if (selected.mode === 'textarea') {
    const textarea = fallbackTextArea.value;
    return (
      textarea !== undefined &&
      textarea.selectionStart === selected.from &&
      textarea.selectionEnd === selected.to &&
      textarea.value.slice(selected.from, selected.to) === selected.text
    );
  }
  const current = codeEditor.value?.selectionSnapshot();
  const offsets = codeEditor.value?.selectionOffsets();
  return (
    current?.text === selected.text &&
    current?.startLine === selected.startLine &&
    current?.endLine === selected.endLine &&
    offsets?.from === selected.from &&
    offsets?.to === selected.to
  );
}

// Git preview paths are relative to their repository, including the empty root key.
const quoteRepository = computed(() =>
  props.quoteGit?.gitFile
    ? props.quoteGit.repositoryPath
    : props.quoteGit?.repositoryPath || undefined
);
function quoteActionFor(
  selected: FileSelectionSnapshot,
  receive: ReturnType<ComposerQuoteTarget['capture']>
): ((note?: string) => void) | undefined {
  if (!receive || !selected.text.trim()) return undefined;
  const path = props.file.path;
  const epoch = selected.epoch;
  const quote = {
    type: 'quote' as const,
    repositoryPath: quoteRepository.value,
    worktreePath: props.quoteGit?.worktreePath || undefined,
    source: 'file' as const,
    label: `${path.split('/').at(-1)}:${selected.startLine}–${selected.endLine}`,
    path,
    origin: props.quoteOrigin ?? ('WORKING_TREE' as const),
    ...((props.quoteRevision ?? revision.value)
      ? { revision: props.quoteRevision ?? revision.value }
      : {}),
    unsaved: dirty.value,
    text: selected.text,
    ...fileQuoteColumns(editorContent.value, selected.from, selected.to),
    startLine: selected.startLine,
    endLine: selected.endLine
  };
  return (note) => {
    if (
      sourceIsCurrent(epoch) &&
      selectedFileTextIsCurrent(selected) &&
      !receive({ ...quote, note: note || undefined })
    )
      return;
    quoteAction.value = undefined;
    hideQuoteBubble(true);
  };
}

function currentFileSelectionRange(): Range | undefined {
  if (!codeEditorEnabled.value) return undefined;
  const content = previewRoot.value?.root?.querySelector<HTMLElement>('.cm-content');
  const selection = window.getSelection();
  if (!content || !selection || selection.isCollapsed || selection.rangeCount !== 1)
    return undefined;
  const range = selection.getRangeAt(0);
  if (!content.contains(range.startContainer) || !content.contains(range.endContainer))
    return undefined;
  for (const control of content.querySelectorAll(
    'a,button,input,textarea,select,img,[role="button"]'
  ))
    if (range.intersectsNode(control)) return undefined;
  return range.cloneRange();
}

function sameFileSelection(
  left: FileSelectionIdentity | undefined,
  right: FileSelectionSnapshot
): boolean {
  return (
    left !== undefined &&
    left.mode === right.mode &&
    left.text === right.text &&
    left.from === right.from &&
    left.to === right.to
  );
}

function hideQuoteBubble(dismissCurrent = false): void {
  noting.value = false;
  noteRange.value = undefined;
  if (dismissCurrent) {
    const selected = selectedFileText();
    if (selected) dismissedSelection = selected;
  }
  quoteBubbleVisible.value = false;
  quoteBubbleAnchor.value = undefined;
}

const touch = useSelectionTouch(() => previewRoot.value?.root, refreshQuoteBubble);
function refreshQuoteBubble(): void {
  if (touch.active) return;
  if (contextMenuOpen.value || !fileTextSurfaceReady()) {
    hideQuoteBubble();
    return;
  }
  const selected = selectedFileText();
  if (!selected) {
    // A later selection of the same offsets is a new interaction.
    dismissedSelection = undefined;
    hideQuoteBubble();
    return;
  }
  if (dismissedSelection !== undefined) {
    if (sameFileSelection(dismissedSelection, selected)) {
      hideQuoteBubble();
      return;
    }
    dismissedSelection = undefined;
  }
  const action = quoteActionFor(selected, quoteReceiver.value);
  // Native handle adjustments need not deliver a second contextmenu. Keep Copy
  // available independently of whether there is a writable quote destination.
  bubbleCopyEnabled.value =
    clipboardWriteAvailable() && window.matchMedia('(pointer: coarse)').matches;
  if (!action && !bubbleCopyEnabled.value) {
    quoteAction.value = undefined;
    hideQuoteBubble();
    return;
  }
  const rect =
    selected.mode === 'textarea'
      ? fallbackTextArea.value?.getBoundingClientRect()
      : currentFileSelectionRange()?.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) {
    quoteAction.value = undefined;
    hideQuoteBubble();
    return;
  }
  noteRange.value = currentFileSelectionRange()?.cloneRange();
  quoteAction.value = action;
  // A textarea exposes selection offsets but no DOM Range; anchor above its first line without mirroring native handles.
  quoteBubbleAnchor.value =
    selected.mode === 'textarea'
      ? new DOMRect(rect.left + 8, rect.top, 1, 1)
      : new DOMRect(rect.x, rect.y, rect.width, rect.height);
  quoteBubbleVisible.value = true;
}

function selectionPointerDown(event: PointerEvent): void {
  if (props.active === false || event.button !== 0 || !(event.target instanceof Node)) return;
  if (
    event.target instanceof Element &&
    event.target.closest('[data-workspace-preview-quote-actions], .preview-context-actions')
  )
    return;
  hideQuoteBubble(true);
  selectionPointer = undefined;
  if (previewRoot.value?.root?.contains(event.target)) selectionPointer = event.pointerId;
}

const quoteButton = ref<InstanceType<typeof WorkspacePreviewQuoteButton>>();
function finishSelectionPointer(event: PointerEvent): void {
  if (event.pointerId !== selectionPointer) return;
  selectionPointer = undefined;
  refreshQuoteBubble();
  // In edit mode, typing must still replace the selected source text.
  if (
    !editing.value &&
    event.type === 'pointerup' &&
    event.pointerType === 'mouse' &&
    quoteBubbleVisible.value
  ) {
    const text = window.getSelection()?.toString();
    void nextTick(() => quoteButton.value?.focus(text));
  }
}

function selectionChanged(): void {
  if (noting.value) return;
  if (selectionPointer !== undefined || props.active === false) return;
  if (!codeEditorEnabled.value || window.getSelection()?.isCollapsed) {
    refreshQuoteBubble();
    return;
  }
  // The document event may reach us before the editor imports native handle
  // changes. Read the settled model once per frame, not the previous offsets.
  if (selectionFrame !== undefined) return;
  selectionFrame = requestAnimationFrame(() => {
    selectionFrame = undefined;
    if (selectionPointer === undefined) refreshQuoteBubble();
  });
}

function windowBlurred(): void {
  touch.cancel();
  if (props.active !== false) hideQuoteBubble(true);
}

function previewMenuTarget(target: EventTarget | null): HTMLElement | undefined {
  // The preview menu works on one range; keep multi-range clipboard behavior with the editor.
  if (
    !fileTextSurfaceReady() ||
    !isSupportContextMenu() ||
    !clipboardWriteAvailable() ||
    (editing.value && !clipboardReadAvailable()) ||
    codeEditor.value?.hasMultipleSelections() ||
    !contextMenu.value
  )
    return undefined;
  return fileContextTarget(target);
}

function preserveEditorCaret(event: PointerEvent): void {
  // A secondary press can move the caret before contextmenu. Only intervene for our own menu.
  if (editing.value && event.button === 2 && !event.shiftKey && previewMenuTarget(event.target))
    event.preventDefault();
}

function openPreviewMenu(event: MouseEvent): void {
  const origin = previewMenuTarget(event.target);
  const menu = contextMenu.value;
  if (!origin || !menu || !preventNativeContextMenu(event)) {
    if (contextMenuOpen.value) {
      contextMenuOpen.value = false;
      contextMenu.value?.close();
    }
    return;
  }
  const point = { clientX: event.clientX, clientY: event.clientY };
  const receive = quoteReceiver.value;
  const epoch = interactionEpoch;
  const fromTouch =
    touch.active ||
    ('pointerType' in event
      ? event.pointerType === 'touch'
      : window.matchMedia('(pointer: coarse)').matches);
  const showMenu = () => {
    if (!sourceIsCurrent(epoch) || !origin.isConnected || !previewMenuTarget(origin)) return;
    reopenTouchMenu = fromTouch ? showMenu : undefined;
    hideQuoteBubble(true);
    const selected = selectedFileText();
    copiedSelection.value = selected?.text ?? '';
    // Check availability, but keep the receiver bound to the original draft.
    quoteAction.value =
      selected && quoteReceiver.value ? quoteActionFor(selected, receive) : undefined;
    contextMenuOpen.value = true;
    void menu.openAt(point, origin);
  };
  touch.open(showMenu);
}

function contextMenuVisibilityChanged(visible: boolean): void {
  contextMenuOpen.value = visible;
  if (!visible) {
    reopenTouchMenu = undefined;
    void nextTick(refreshQuoteBubble);
  }
}

function invalidatePreviewInteraction(): void {
  touch.cancel();
  if (selectionFrame !== undefined) cancelAnimationFrame(selectionFrame);
  selectionFrame = undefined;
  reopenTouchMenu = undefined;
  interactionEpoch += 1;
  // The previous source no longer owns Paste, even if the browser is still reading.
  activePasteRequest.value = undefined;
  contextMenuOpen.value = false;
  contextMenu.value?.close();
  copiedSelection.value = '';
  quoteAction.value = undefined;
  hideQuoteBubble();
  dismissedSelection = undefined;
  selectionPointer = undefined;
}

function selectAllFromMenu(): void {
  const reopen = reopenTouchMenu;
  if (codeEditorEnabled.value) {
    codeEditor.value?.focus();
    codeEditor.value?.selectAll();
  } else if (fallbackTextArea.value) {
    fallbackTextArea.value.focus();
    fallbackTextArea.value.select();
  }
  // Dropdown commands run before dismissal. Reopen only after that close, with
  // the full model selection and the original menu's draft and anchor.
  if (reopen && (codeEditor.value?.selectionOffsets() || fallbackTextArea.value?.value.length))
    void nextTick(reopen);
}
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
const previewBody = ref<HTMLElement>();

const fallbackFindMatches = computed(() => {
  if (markdownPreview.value) return renderedMatches.value;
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
function startInEditor(): boolean {
  return (
    canWrite.value &&
    editorPreference.mode.value === 'edit' &&
    !(props.renderMarkdown && props.targetLine !== undefined)
  );
}
const editing = ref(startInEditor());
const saving = ref(false);
// A source location is a navigation intent, not a persistent change to the user's edit preference.
const sourceLocation = ref(props.targetLine !== undefined);
watch([() => props.targetLine, () => props.targetColumn], ([line]) => {
  sourceLocation.value = line !== undefined;
});
const markdownPreview = computed(() => {
  const resourceUrl = props.markdownResourceUrl;
  if (
    sourceLocation.value ||
    props.renderMarkdown !== true ||
    resourceUrl === undefined ||
    editing.value ||
    !codeEditorEnabled.value
  )
    return undefined;
  return { resourceUrl };
});
const sourceScroll = useScrollPosition('source');
const markdownScroll = useScrollPosition('markdown');
watch(
  () => props.loading,
  (loading) => {
    if (loading) {
      sourceScroll.detach();
      markdownScroll.detach();
      // Keep keyboard commands scoped to this page when reload disables the focused action.
      const root = previewRoot.value?.root;
      if (root?.querySelector('[data-file-reload]:focus')) root.focus({ preventScroll: true });
    }
  },
  { flush: 'sync' }
);
watch(
  [codeEditor, fallbackTextArea],
  ([editor, fallback]) => {
    const element = editor?.scrollElement?.() ?? fallback;
    if (element) sourceScroll.attach(element);
  },
  { flush: 'post' }
);
const renderedMatches = createRenderedFileFind(
  () =>
    markdownPreview.value && fallbackFindOpen.value && props.active ? previewBody.value : undefined,
  fallbackFindQuery,
  fallbackFindIndex
);
const reloadCommandEnabled = computed(
  () => props.active !== false && props.loading !== true && !saving.value
);

function pasteCommandEnabled(): boolean {
  return (
    props.active !== false &&
    props.loading !== true &&
    props.loadError === undefined &&
    editing.value &&
    codeEditorEnabled.value &&
    clipboardReadAvailable() &&
    activePasteRequest.value === undefined
  );
}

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
    editing.value = startInEditor();
    return;
  }
  editorContent.value = state.content;
  savedContent.value = state.savedContent;
  revision.value = state.revision;
  editing.value = state.editing && canWrite.value;
}

// The temporary loading record has no revision. It must not reset a tab's mode.
watch([() => props.file, () => props.editorIdentity, () => props.loading], ([file]) => {
  const nextPath = editorStateKey(file.path);
  if (nextPath !== activePath) {
    saveActiveEditorTabState();
    activePath = nextPath;
    restoreEditorTabState(file);
  } else if (!props.loading && !saving.value && editorContent.value === savedContent.value) {
    const initialRead = revision.value === undefined;
    editorContent.value = file.content;
    savedContent.value = file.content;
    revision.value = file.revision;
    if (initialRead) editing.value = startInEditor();
  }
});
watch(
  () =>
    [
      props.active,
      props.file.path,
      props.file.content,
      props.file.revision,
      props.editorIdentity,
      props.tabIdentity,
      props.kind,
      props.loading,
      props.loadError,
      markdownPreview.value,
      editorContent.value,
      savedContent.value,
      revision.value,
      editing.value
    ] as const,
  invalidatePreviewInteraction,
  { flush: 'sync' }
);
watch(
  quoteReceiver,
  (receive) => {
    if (!receive) {
      quoteAction.value = undefined;
    }
    refreshQuoteBubble();
  },
  { flush: 'sync' }
);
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
watch(markdownPreview, (preview, previous) => {
  // The Markdown viewport becomes a non-scrolling editor shell on the next patch.
  if (previous && !preview) markdownScroll.detach();
  if (!previous && preview) sourceScroll.detach();
  fallbackFindOpen.value = false;
  symbolsOpen.value = false;
});
const selectedSymbolIndex = ref(0);
const dirty = computed(() => editorContent.value !== savedContent.value);
const pwaApplication = inject(PWA_APPLICATION_SERVICE_KEY, undefined);
watch([canWrite, () => props.loading], ([available, loading]) => {
  if (!loading && !available) editing.value = false;
});
const visibleSymbols = computed(() => {
  const query = symbolQuery.value.trim().toLocaleLowerCase();
  return query === ''
    ? symbols.value
    : symbols.value.filter((symbol) => symbol.name.toLocaleLowerCase().includes(query));
});
const previewPinchZoom = createMobilePreviewPinchZoom();
const compactMarkdown = ref(false);
watch(
  () => props.externalMarkdown && previewRoot.value?.root,
  (root, _, cleanup) => {
    compactMarkdown.value = false;
    if (!root || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) compactMarkdown.value = entry.contentRect.width < 940;
    });
    observer.observe(root);
    cleanup(() => observer.disconnect());
  }
);
const settingsOpen = ref(false);
const settingsFormId = useId();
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
  // A drag can dispatch a click after focus has moved to the note or context menu.
  if (noting.value || contextMenuOpen.value) return;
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

// Navigation history can supply a position without changing targetLine. The async editor
// must first replace the rendered document; keep only the latest jump for this page.
let pendingJump: { line: number; column: number | undefined; moveFocus: boolean } | undefined;
watch(
  codeEditor,
  (editor) => {
    if (!editor || !pendingJump) return;
    const { line, column, moveFocus } = pendingJump;
    pendingJump = undefined;
    editor.scrollToLine(line, column, moveFocus);
  },
  { flush: 'post' }
);
watch([() => props.active, () => props.file.path, () => props.editorIdentity, editing], () => {
  pendingJump = undefined;
});

function navigateTo(line: number, column?: number, moveFocus = true): void {
  sourceScroll.discardPosition();
  // A repeated jump may target the same line after the user switched back to reading.
  if (markdownPreview.value) sourceLocation.value = true;
  if (codeEditorEnabled.value) {
    if (codeEditor.value) codeEditor.value.scrollToLine(line, column, moveFocus);
    else if (props.renderMarkdown) pendingJump = { line, column, moveFocus };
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
  if (codeEditorEnabled.value && codeEditor.value) {
    codeEditor.value.openFind();
    return true;
  }
  if (!fallbackTextEnabled.value && !markdownPreview.value) return false;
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
  if (match === undefined || textArea === undefined || !('from' in match)) return;
  textArea.focus();
  textArea.setSelectionRange(match.from, match.to);
}

function closeFallbackFind(): void {
  fallbackFindOpen.value = false;
  if (markdownPreview.value) focus();
  else fallbackTextArea.value?.focus();
}

function toggleEdit(): 'CHANGED' | 'UNAVAILABLE' {
  if (props.loading || !codeEditorEnabled.value || !canWrite.value) return 'UNAVAILABLE';
  sourceLocation.value = false;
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
    when: (event) =>
      editableFileActive() &&
      (props.externalMarkdown === true || props.html === true) &&
      // Preserve paste in find/replace fields, without changing the source editor's command.
      (event.target === fallbackTextArea.value ||
        !(event.target instanceof Element && event.target.matches('input, textarea'))),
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
    when: () => editableFileActive() && !markdownPreview.value,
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
    props.loading ||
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
      return await confirmDiscardFileDraft(dialogSignal());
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

function copyBubbleSelection(): void {
  const selected = selectedFileText();
  if (!selected) return;
  hideQuoteBubble(true);
  void copySelection(selected.text);
}

async function copySelection(text: string): Promise<void> {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    showMessage(translate('filePreviewContext.clipboardFailed'), 'error');
  }
}

function pasteRequestIsCurrent(request: FilePasteRequest): boolean {
  return (
    activePasteRequest.value === request &&
    request.editor === codeEditor.value &&
    editing.value &&
    codeEditorEnabled.value &&
    request.editor.isInsertionTargetValid(request.target)
  );
}

async function pasteSelection(): Promise<void> {
  const editor = codeEditor.value;
  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
  if (!pasteCommandEnabled() || editor === undefined || typeof clipboard?.readText !== 'function')
    return;
  const target = editor.captureInsertionTarget();
  if (target === undefined) return;
  const request: FilePasteRequest = { editor, target };
  activePasteRequest.value = request;
  try {
    const text = await clipboard.readText();
    if (text.length === 0 || !pasteRequestIsCurrent(request)) return;
    request.editor.insertTextAtTarget(request.target, text);
  } catch {
    if (pasteRequestIsCurrent(request))
      showMessage(translate('filePreviewContext.clipboardFailed'), 'error');
  } finally {
    if (activePasteRequest.value === request) activePasteRequest.value = undefined;
  }
}

async function reloadContent(): Promise<void> {
  if (!reloadCommandEnabled.value || disposed) return;
  const epoch = interactionEpoch;
  const draft = editorContent.value;
  const saved = savedContent.value;
  const expectedRevision = revision.value;
  const wasDirty = dirty.value;
  if (wasDirty) {
    try {
      await MarMessageBox.confirm(
        translate('filePreviewContext.reloadUnsaved'),
        translate('fileEditor.unsavedTitle'),
        {
          type: 'danger',
          signal: dialogSignal(),
          confirmButtonText: translate('filePreviewContext.discardAndReload')
        }
      );
    } catch {
      return;
    }
    if (
      !sourceIsCurrent(epoch) ||
      props.loading === true ||
      saving.value ||
      editorContent.value !== draft ||
      savedContent.value !== saved ||
      revision.value !== expectedRevision ||
      dirty.value !== wasDirty
    )
      return;
    editorContent.value = savedContent.value;
    emit('reload');
    return;
  }
  if (!sourceIsCurrent(epoch) || props.loading === true || saving.value) return;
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
onMounted(() => {
  document.addEventListener('selectionchange', selectionChanged);
  document.addEventListener('pointerdown', selectionPointerDown, true);
  document.addEventListener('pointerup', finishSelectionPointer, true);
  document.addEventListener('pointercancel', finishSelectionPointer, true);
  window.addEventListener('blur', windowBlurred);
  window.addEventListener('focus', refreshQuoteBubble);
});
onMounted(() => window.addEventListener('beforeunload', beforeUnload));
onBeforeUnmount(() => {
  disposed = true;
  invalidatePreviewInteraction();
  windowInteraction.dispose();
  unregisterFileShortcuts?.();
  document.removeEventListener('pointerdown', dismissFloatingPanels);
  document.removeEventListener('selectionchange', selectionChanged);
  document.removeEventListener('pointerdown', selectionPointerDown, true);
  document.removeEventListener('pointerup', finishSelectionPointer, true);
  document.removeEventListener('pointercancel', finishSelectionPointer, true);
  window.removeEventListener('blur', windowBlurred);
  window.removeEventListener('focus', refreshQuoteBubble);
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
// Re-evaluate model offsets only when the document or its draft changes, not on scroll.
const filePositions = computed(() => {
  const positions = new Map<string, number>();
  if (!fileTextSurfaceReady()) return positions;
  let content: string | undefined;
  for (const quote of props.quoteTarget?.references?.() ?? []) {
    if (
      quote.type !== 'quote' ||
      quote.source !== 'file' ||
      quote.path !== props.file.path ||
      quote.repositoryPath !== quoteRepository.value ||
      quote.worktreePath !== (props.quoteGit?.worktreePath || undefined) ||
      quote.origin !== (props.quoteOrigin ?? 'WORKING_TREE')
    )
      continue;
    if (quote.origin === 'HISTORY' && quote.revision !== (props.quoteRevision ?? revision.value))
      continue;
    content ??= editorContent.value.replace(/\r\n?/gu, '\n');
    const offset = locateFileQuote(content, quote);
    if (offset !== undefined) positions.set(quote.id, offset);
  }
  return positions;
});
const resolveFile = computed(() => {
  const positions = filePositions.value;
  return (quote: SourceQuote) => {
    const from = positions.get(quote.id);
    if (from === undefined) return;
    const textarea = fallbackTextArea.value;
    if (textarea) {
      const style = getComputedStyle(textarea);
      const height = parseFloat(style.lineHeight);
      const lines = textarea.value.slice(0, from).split('\n').length - 1;
      return {
        top:
          textarea.getBoundingClientRect().top +
          parseFloat(style.paddingTop) +
          lines * height -
          textarea.scrollTop
      };
    }
    const range = codeEditor.value?.visibleRange(from, from + quote.text.length);
    const rect = range?.getClientRects()[0];
    if (rect) return { range, top: rect.top };
  };
});
</script>

<template>
  <WorkspaceFilePageFrame
    :active="props.active !== false"
    ref="previewRoot"
    :file-name="file.path.split('/').at(-1) ?? file.path"
    :path="file.path"
    :loading="loading"
    :load-error="loadError"
    @retry="reloadContent"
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
        v-tooltip="translate('filePreviewContext.reload')"
        text
        :disabled="!reloadCommandEnabled"
        :aria-label="translate('filePreviewContext.reload')"
        icon="refresh"
        data-file-reload
        @click="reloadContent"
        >{{ translate('filePreviewDialog.tools.reload') }}</MarButton
      >
      <MarButton
        class="file-toolbar-control"
        v-tooltip="shortcutTooltip(translate('inlineFind.label'), contained ? [] : fileKeys.find)"
        v-if="props.kind === 'text'"
        text
        :aria-label="translate('inlineFind.label')"
        icon="search"
        @click="openFind"
        >{{ translate('filePreviewDialog.tools.find') }}</MarButton
      >
      <template v-if="codeEditorEnabled">
        <MarButton
          class="file-toolbar-control"
          v-tooltip="shortcutTooltip(translate('fileEditor.symbols'), fileKeys.symbols)"
          v-if="!markdownPreview"
          data-file-symbol-toggle
          text
          :aria-label="translate('fileEditor.symbols')"
          icon="queue"
          @click="symbolsOpen ? closeSymbols() : openSymbols()"
          >{{ translate('filePreviewDialog.tools.symbols') }}</MarButton
        >
        <MarButton
          class="file-toolbar-control"
          v-tooltip="
            shortcutTooltip(
              editing ? translate('fileEditor.readOnly') : translate('fileEditor.edit'),
              fileKeys.toggleEdit
            )
          "
          v-if="canWrite"
          text
          :aria-label="editing ? translate('fileEditor.readOnly') : translate('fileEditor.edit')"
          :icon="editing ? 'lock' : 'edit'"
          @click="toggleEdit"
          >{{
            translate(editing ? 'filePreviewDialog.tools.readOnly' : 'filePreviewDialog.tools.edit')
          }}</MarButton
        >
        <MarButton
          class="file-toolbar-control"
          v-tooltip="
            shortcutTooltip(translate('common.save'), dirty && !saving ? fileKeys.save : [])
          "
          v-if="editing"
          text
          :disabled="!dirty"
          :loading="saving"
          :icon="marIcon('document-save')"
          :aria-label="translate('common.save')"
          @click="save"
          >{{ translate('common.save') }}</MarButton
        >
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
          text
          :aria-label="translate('htmlPreview.open')"
          icon="view"
          @click="emit('open-html-preview')"
          >{{ translate('filePreviewDialog.tools.preview') }}</MarButton
        >
      </template>
      <template v-if="externalMarkdown">
        <MarButton
          class="file-toolbar-control"
          v-tooltip="
            [
              shortcutTooltip(translate('markdownPreview.open'), workspaceKeys.preview),
              dirty ? translate('htmlPreview.savedVersion') : undefined
            ]
              .filter(Boolean)
              .join('\n')
          "
          text
          :aria-label="translate('markdownPreview.open')"
          icon="view"
          @click="emit('open-markdown-preview')"
          >{{ translate('filePreviewDialog.tools.preview') }}</MarButton
        >
      </template>
    </template>
    <template #secondary-actions>
      <MarButton
        class="file-toolbar-control"
        v-if="!compactMarkdown"
        v-tooltip="translate('generated.filePreviewDialog.downloadFile')"
        :loading="downloading && !previewShare"
        :icon="marIcon('download')"
        :aria-label="translate('generated.filePreviewDialog.downloadFile')"
        text
        @click="emit('download')"
        >{{ translate('filePreviewDialog.tools.download') }}</MarButton
      >
      <MarDropdown v-if="externalMarkdown" placement="bottom-end">
        <MarButton
          class="file-toolbar-control"
          text
          icon="more"
          :aria-label="translate('filePreviewDialog.moreActions')"
          >{{ translate('filePreviewDialog.tools.more') }}</MarButton
        >
        <template #dropdown
          ><MarDropdownMenu :aria-label="translate('filePreviewDialog.moreActions')">
            <MarDropdownItem
              v-if="compactMarkdown"
              :icon="downloading && !previewShare ? 'loading-action' : 'download'"
              :disabled="downloading"
              :aria-busy="downloading || undefined"
              @click="emit('download')"
              >{{ translate('generated.filePreviewDialog.downloadFile') }}</MarDropdownItem
            >
            <MarDropdownItem icon="settings" @click="openSettings">{{
              translate('markdownPreview.settings')
            }}</MarDropdownItem>
          </MarDropdownMenu></template
        >
      </MarDropdown>
      <MarButton
        class="file-toolbar-control"
        v-tooltip="
          shortcutTooltip(translate('generated.filePreviewDialog.closePreview'), [
            ...closeAllTabsKeys,
            ...fileKeys.dismiss
          ])
        "
        v-if="fullscreen && !contained"
        :aria-label="translate('generated.filePreviewDialog.closePreview')"
        text
        icon="close"
        @click="requestClose"
        >{{ translate('filePreviewDialog.tools.close') }}</MarButton
      >
    </template>
    <template #mobile-actions>
      <MarButton
        v-tooltip="translate('filePreviewContext.reload')"
        circle
        :disabled="!reloadCommandEnabled"
        :aria-label="translate('filePreviewContext.reload')"
        data-file-reload
        @click="reloadContent"
        ><MarIcon name="refresh" />
      </MarButton>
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
        @click="toggleEdit"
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
        v-if="codeEditorEnabled && !markdownPreview"
        data-file-symbol-toggle
        icon="queue"
        @click="symbolsOpen ? closeSymbols() : openSymbols()"
      >
        {{ translate('fileEditor.symbols') }}
      </MarDropdownItem>
      <MarDropdownItem v-if="html" icon="view" @click="emit('open-html-preview')">
        {{ translate('htmlPreview.open') }}
        <template v-if="dirty"> · {{ translate('htmlPreview.savedVersion') }} </template>
      </MarDropdownItem>
      <template v-if="externalMarkdown">
        <MarDropdownItem icon="view" @click="emit('open-markdown-preview')">
          {{ translate('markdownPreview.open') }}
          <template v-if="dirty"> · {{ translate('htmlPreview.savedVersion') }}</template>
        </MarDropdownItem>
        <MarDropdownItem icon="settings" @click="openSettings">
          {{ translate('markdownPreview.settings') }}
        </MarDropdownItem>
      </template>
      <MarDropdownItem
        v-if="shareEnabled && canShareFile(file.path, file.size)"
        icon="share"
        :disabled="downloading"
        @click="emit('download', true)"
        >{{ translate('activityCenter.share') }}</MarDropdownItem
      >
      <MarDropdownItem
        :icon="downloading && !previewShare ? 'loading-action' : 'download'"
        :disabled="downloading"
        :aria-busy="downloading || undefined"
        @click="emit('download')"
      >
        {{ translate('generated.filePreviewDialog.downloadFile') }}
      </MarDropdownItem>
    </template>
    <template v-if="fullscreen && !contained" #mobile-header-actions>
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
      class="mar-compact-overlay file-symbol-dropdown"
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
          :style="{
            paddingInlineStart: `calc(var(--mar-ui-menu-row-padding) + ${Math.min(symbol.depth, 4) * 0.75}rem)`
          }"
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
        navigationEmpty !== undefined ||
        (navigationTargets?.length ?? 0) > 0
      "
      ref="navigationDropdown"
      class="mar-compact-overlay file-symbol-dropdown file-navigation-dropdown"
      @pointerdown.stop
    >
      <!-- Keep one live region mounted as a query moves from waiting to a result. -->
      <div role="status">
        <p v-if="navigationNotice" class="file-navigation-loading">
          {{
            translate(
              navigationNotice === 'LIMITED'
                ? 'fileEditor.navigationLimited'
                : navigationNotice === 'UNAVAILABLE'
                  ? 'fileEditor.navigationUnavailable'
                  : 'fileEditor.navigationIncomplete'
            )
          }}
        </p>
        <p v-else-if="navigationLoading" class="file-navigation-loading">
          <MarIcon name="loading-action" />
          {{ translate('fileEditor.searchingNavigation') }}
        </p>
        <p v-else-if="navigationEmpty !== undefined" class="file-navigation-loading">
          {{
            translate(
              navigationEmpty === 'FILE' ? 'fileEditor.noFileTarget' : 'fileEditor.noSymbolMatch'
            )
          }}
        </p>
      </div>
      <template v-if="(navigationTargets?.length ?? 0) > 0">
        <p class="file-navigation-title">{{ translate('fileEditor.navigationResults') }}</p>
        <section v-if="definitionTargets.length > 0" class="file-navigation-group is-definition">
          <p class="file-navigation-group-title">{{ translate('fileEditor.definitions') }}</p>
          <div
            class="file-symbol-list"
            role="listbox"
            :aria-label="translate('fileEditor.definitions')"
          >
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
          <div
            class="file-symbol-list"
            role="listbox"
            :aria-label="translate('fileEditor.references')"
          >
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
          <div class="file-symbol-list" role="listbox" :aria-label="translate('fileEditor.files')">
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
    </div>
    <InlineFindBar
      v-if="fallbackFindOpen && (fallbackTextEnabled || markdownPreview)"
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
      ref="previewBody"
      class="mar-file-preview-content"
      :class="{
        'file-preview-content-code': codeEditorEnabled && !markdownPreview,
        'file-preview-content-fallback': !codeEditorEnabled
      }"
      @click="focusPreviewContent"
    >
      <template v-if="!loading">
        <MarkdownFilePreview
          v-if="markdownPreview"
          @ready="markdownScroll.attach(previewBody)"
          :content="editorContent"
          :path="file.path"
          :resource-url="markdownPreview.resourceUrl"
          :resolve-path="markdownResolvePath"
          @open-file="(path, external) => emit('open-markdown-file', path, external)"
        />
        <CodeFileEditor
          v-else-if="codeEditorEnabled"
          ref="codeEditor"
          v-model="editorContent"
          :accessible-label="translate('generated.filePreviewDialog.codeEditorPreview')"
          :locale="currentLocale()"
          :path="file.path"
          :read-only="!editing"
          :target-line="targetLine"
          :target-column="targetColumn"
          :code-navigation-enabled="codeNavigationEnabled"
          :style="previewPinchZoom.style.value"
          @pointerdown.capture="preserveEditorCaret"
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
            @select="refreshQuoteBubble"
            @contextmenu="openPreviewMenu"
          />
        </template>
      </template>
    </main>
    <QuoteAnnotations
      source="file"
      :selection="noting ? noteRange : undefined"
      v-if="active !== false && !markdownPreview"
      :target="quoteTarget"
      :root="previewBody"
      :resolve="resolveFile"
    />
    <WorkspacePreviewQuoteButton
      ref="quoteButton"
      :visible="quoteBubbleVisible"
      :anchor="quoteBubbleAnchor"
      :copy-enabled="bubbleCopyEnabled"
      :quote-enabled="quoteAction !== undefined"
      @copy="copyBubbleSelection"
      @focus="noting = true"
      @cancel="hideQuoteBubble(true)"
      @quote="quoteAction?.($event)"
    />
    <WorkspacePreviewContextMenu
      ref="contextMenu"
      :copy-enabled="copiedSelection.length > 0 && clipboardWriteAvailable()"
      :paste-enabled="pasteCommandEnabled()"
      :select-all-enabled="codeEditorEnabled || fallbackTextEnabled"
      :quote-enabled="quoteAction !== undefined"
      :reload-enabled="reloadCommandEnabled"
      @visible-change="contextMenuVisibilityChanged"
      @select-all="selectAllFromMenu"
      @quote="quoteAction?.()"
      @copy="copySelection(copiedSelection)"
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
        :id="settingsFormId"
        @submit.prevent="saveSettings"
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
        ><MarButton type="primary" :form="settingsFormId" native-type="submit">{{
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

:global(::highlight(mar-file-find)) {
  background-color: var(--mar-color-warning-bg);
  color: var(--mar-color-warning-text);
  text-decoration: underline;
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
  box-sizing: border-box;
  max-inline-size: calc(100% - 1.5rem);
  padding: var(--mar-ui-menu-inset);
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
  margin: 0.45rem 0 0;
  padding: 0.45rem 0 0;
  border-top: 1px solid var(--mar-border-subtle);
}

.file-navigation-group:first-of-type {
  margin-top: 0.2rem;
}

.file-navigation-title,
.file-navigation-loading,
.file-symbol-list p {
  margin: 0;
  padding: 0.25rem var(--mar-ui-menu-row-padding);
  font-size: var(--mar-ui-font-size-control);
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.file-navigation-title {
  font-weight: 600;
}
.file-navigation-loading {
  color: var(--mar-text-secondary);
}
.file-navigation-group-title {
  padding-inline: var(--mar-ui-menu-row-padding);
  margin: 0 0 0.2rem;
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  font-weight: 600;
  letter-spacing: 0.05em;
  text-transform: uppercase;
}

.file-symbol-list button {
  display: flex;
  width: 100%;
  min-width: 0;
  min-height: var(--mar-ui-menu-row-height);
  align-items: center;
  justify-content: space-between;
  gap: var(--mar-ui-menu-row-gap);
  padding: 0.25rem var(--mar-ui-menu-row-padding);
  border-radius: var(--mar-ui-menu-row-radius);
  font: inherit;
  font-size: var(--mar-ui-font-size-control);
  outline-offset: -2px;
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

@media (hover: hover) {
  .file-symbol-list button:hover {
    background: var(--mar-ui-overlay-row-hover, var(--mar-fill-row-hover));
  }
}

.file-symbol-list button.is-selected {
  background: var(--mar-fill-selection);
}

.file-symbol-list .file-navigation-option {
  display: grid;
  grid-template-columns: minmax(0, 1fr) fit-content(45%);
  align-items: start;
  row-gap: 4px;
  padding-block: 0.4rem;
}

.file-navigation-path {
  min-width: 0;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.file-navigation-option small {
  padding-top: 0.05rem;
  overflow-wrap: anywhere;
}

.file-navigation-option .file-navigation-preview.mar-code-syntax {
  background: transparent;
  grid-column: 1 / -1;
  min-width: 0;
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

@container file-header (width < 940px) {
  .file-preview-size {
    display: none;
  }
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

  /* The bottom panel replaces the last line as the surface under the floating tools. */
  .file-preview-content-code :deep(.cm-panels-bottom) {
    padding-block-end: var(--file-preview-action-clearance, 0px);
  }

  .file-preview-content-code :deep(.cm-editor:has(> .cm-panels-bottom) > .cm-scroller) {
    --file-preview-action-clearance: 0px;
  }
}
@media (forced-colors: active) {
  .file-symbol-list button.is-selected:is(:not(:focus-visible), [data-mar-quiet-focus]) {
    outline: 1px solid Highlight;
    outline-offset: -2px;
  }
}
</style>
