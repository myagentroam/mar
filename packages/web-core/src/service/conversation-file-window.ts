import { computed, nextTick, ref, shallowRef, shallowReactive, type ShallowRef } from 'vue';
import type { ConversationFileProjection } from '@myagentroam/protocol';
import { markdownHeadingLine } from '@myagentroam/markdown-preview/heading';
import type { StandaloneFileWindowService } from './standalone-file-window-service.js';
import type { WorkspaceFilePagePort } from '../model/workspace-file-workbench.js';
import { isMarkdownFile, shouldReadTextFilePreview } from '../util/file-preview.js';
import { fileReference } from '../util/conversation-file-reference.js';
import { createWorkspaceFileTabService } from './workspace-file-tab-service.js';
import { createWorkspaceFileNavigationHistoryService } from './workspace-file-navigation-history-service.js';
import {
  createConversationFilePreviewService,
  projectedFilePath
} from './conversation-file-preview-service.js';

export interface ConversationFileLocation {
  line?: number | undefined;
  column?: number | undefined;
  heading?: string | undefined;
}
export function conversationPreviewUrl(
  nodeId: string,
  file: ConversationFileProjection,
  location: ConversationFileLocation = {},
  render?: 'html' | 'markdown'
) {
  // Only the Node projection can identify a persistent site; keep temporary mounts on their original path.
  const reference =
    render && file.sitePath ? { path: '/workspace/files/' + file.sitePath } : fileReference(file);
  const query = new URLSearchParams({
    standaloneFile: '1',
    source: 'conversation',
    nodeId,
    workspaceId: file.conversationId,
    conversationId: file.conversationId,
    ...(typeof reference === 'string' ? { fileId: reference } : { logicalPath: reference.path }),
    path: projectedFilePath(file),
    mimeType: file.mimeType,
    size: String(file.size)
  });
  if (render) query.set(render + 'Preview', '1');
  if (location.line !== undefined) query.set('line', String(location.line));
  if (location.column !== undefined) query.set('column', String(location.column));
  if (location.heading) query.set('heading', location.heading);
  return '/console?' + query;
}

type PreviewOptions = Parameters<typeof createConversationFilePreviewService>[0];
export interface ConversationFileFrame {
  readonly nodeId: string;
  readonly file: ConversationFileProjection;
  readonly preview: ReturnType<typeof createConversationFilePreviewService>;
  readonly location: ShallowRef<ConversationFileLocation>;
  readonly line: Readonly<{ value: number | undefined }>;
}

/** Tabs own ordering and selection. Each resource owns its read and object URL, not an admitted download. */
export function createConversationFileWindow(
  onDownloadError: NonNullable<PreviewOptions['onDownloadError']>,
  windows: StandaloneFileWindowService
) {
  const tabs = createWorkspaceFileTabService();
  const frames = shallowReactive(new Map<number, ConversationFileFrame>());
  const page = shallowRef<WorkspaceFilePagePort>();
  const suspended = ref(false);
  const history = createWorkspaceFileNavigationHistoryService();
  const current = () => {
    const tabId = tabs.activeTabId.value;
    return tabId === undefined ? undefined : { tabId, ...page.value?.cursorPosition(tabId) };
  };
  function jump(id: number, line?: number, column?: number) {
    void nextTick(() => {
      if (tabs.activeTabId.value !== id || suspended.value) return;
      if (line !== undefined) page.value?.navigateTo(id, line, column);
      else page.value?.focusPage(id);
    });
  }
  function open(
    nodeId: string,
    file: ConversationFileProjection,
    source: PreviewOptions['source'],
    location: ConversationFileLocation = {},
    foreground = true
  ) {
    if (file.conversationId !== source.selectedConversationId.value) return;
    const from = current();
    const path = projectedFilePath(file);
    const tab = tabs.open(
      {
        kind: shouldReadTextFilePreview(path, file.mimeType) ? 'WORKTREE_TEXT' : 'WORKTREE_PREVIEW',
        nodeId,
        workspaceId: file.conversationId,
        conversationFileId: file.id,
        path,
        repositoryPath: '',
        worktreePath: ''
      },
      foreground
    );
    if (foreground || !frames.size) suspended.value = !foreground;
    let frame = frames.get(tab.id);
    if (!frame) {
      const preview = createConversationFilePreviewService({ source, onDownloadError });
      const target = shallowRef(location);
      const line = computed(() => {
        const { line, heading } = target.value;
        const text = preview.content.value;
        return line === undefined &&
          heading &&
          text?.encoding === 'utf-8' &&
          !text.truncated &&
          isMarkdownFile(text.path)
          ? markdownHeadingLine(text.content, heading)
          : line;
      });
      frame = { nodeId, file, preview, line, location: target };
      frames.set(tab.id, frame);
      void preview.openFile(file);
    } else if (foreground) {
      frame.location.value = location;
      jump(tab.id, frame.line.value, location.column);
    }
    if (foreground && (from?.tabId !== tab.id || frame.line.value !== undefined))
      history.record(from, {
        tabId: tab.id,
        ...(frame.line.value === undefined ? {} : { line: frame.line.value }),
        ...(location.column === undefined ? {} : { column: location.column })
      });
    return tab.id;
  }
  function openRenderedPreview(id: number, kind: 'html' | 'markdown') {
    const frame = frames.get(id);
    if (frame) windows.open(conversationPreviewUrl(frame.nodeId, frame.file, {}, kind));
  }
  function activate(id: number) {
    const from = current();
    tabs.activate(id);
    if (id !== from?.tabId) history.record(from, { tabId: id, ...page.value?.cursorPosition(id) });
  }
  function travel(direction: -1 | 1) {
    const target = history.travel(direction, current());
    if (!target) return;
    tabs.activate(target.tabId);
    jump(target.tabId, target.line, target.column);
  }
  function close(id: number) {
    frames.get(id)?.preview.dispose();
    frames.delete(id);
    history.remove(id);
    tabs.remove(id);
    if (!frames.size) suspended.value = false;
  }
  function clear() {
    for (const frame of frames.values()) frame.preview.dispose();
    frames.clear();
    tabs.clear();
    history.clear();
    suspended.value = false;
  }
  return {
    tabs,
    frames,
    page,
    suspended,
    open,
    openRenderedPreview,
    activate,
    travel,
    close,
    clear
  };
}
