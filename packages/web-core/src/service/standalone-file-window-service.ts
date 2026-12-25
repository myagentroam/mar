import type { WorkspaceFileOpenIntent } from '../util/workspace-file-tab.js';

export interface StandaloneFileWindowService {
  open(url: string): Window | undefined;
  openNew(url: string): Window | undefined;
}

export const CHAT_FILES_READY = 'mar-chat-files-ready';
export const STANDALONE_FILE_OPEN_EVENT = 'mar-open-standalone-file';
export function standaloneFileContext(url: string): string {
  const parsed = new URL(
    url,
    typeof location === 'undefined' ? 'http://localhost' : location.origin
  );
  const match = /^[/]share[/]([A-Za-z0-9_-]{1,128})$/u.exec(parsed.pathname);
  return match === null ? 'workbench' : `share:${match[1]}`;
}

export interface StandaloneFileOpenIntent {
  readonly nodeId: string;
  readonly workspaceId: string;
  readonly path: string;
  readonly worktreePath?: string;
  readonly repositoryPath?: string;
  readonly line?: number;
  readonly column?: number;
  readonly heading?: string;
  readonly tab?: WorkspaceFileOpenIntent;
}

export function standaloneFileOpenIntent(url: string): StandaloneFileOpenIntent | undefined {
  const parsed = new URL(
    url,
    typeof location === 'undefined' ? 'http://localhost' : location.origin
  );
  if (
    standaloneFileContext(url) !== 'workbench' ||
    parsed.searchParams.get('standaloneFile') !== '1' ||
    parsed.searchParams.get('markdownPreview') === '1' ||
    parsed.searchParams.get('htmlPreview') === '1' ||
    parsed.searchParams.get('source') === 'conversation'
  )
    return undefined;
  const nodeId = parsed.searchParams.get('nodeId');
  const workspaceId = parsed.searchParams.get('workspaceId');
  const path = parsed.searchParams.get('path');
  if (nodeId === null || workspaceId === null || path === null) return undefined;
  const worktreePath = parsed.searchParams.get('worktreePath');
  const line = Number(parsed.searchParams.get('line'));
  const column = Number(parsed.searchParams.get('column'));
  const heading = parsed.searchParams.get('heading');
  const tabKind = parsed.searchParams.get('fileTabKind');
  let tab: WorkspaceFileOpenIntent | undefined;
  if (tabKind !== null) {
    if (tabKind !== 'WORKTREE_DIFF' && tabKind !== 'HISTORY_DIFF') return undefined;
    const repositoryPath = parsed.searchParams.get('repositoryPath') ?? '';
    const commit = parsed.searchParams.get('commit');
    if (tabKind === 'HISTORY_DIFF' && commit === null) return undefined;
    const previousPath = parsed.searchParams.get('previousPath');
    const refs = parsed.searchParams.getAll('refs');
    const paths = parsed.searchParams.getAll('paths');
    tab = {
      kind: tabKind,
      ...(parsed.searchParams.get('gitFile') === '1' ? { gitFile: true } : {}),
      nodeId,
      workspaceId,
      path,
      repositoryPath,
      worktreePath: worktreePath ?? '',
      ...(commit === null ? {} : { commit }),
      ...(previousPath === null ? {} : { previousPath }),
      ...(refs.length === 0 ? {} : { refs }),
      paths: paths.length === 0 ? [path] : paths
    };
  }
  return {
    nodeId,
    workspaceId,
    path,
    ...(worktreePath === null ? {} : { worktreePath }),
    ...(tab === undefined && parsed.searchParams.has('repositoryPath')
      ? { repositoryPath: parsed.searchParams.get('repositoryPath')! }
      : {}),
    ...(line > 0 ? { line } : {}),
    ...(column > 0 ? { column } : {}),
    ...(line <= 0 && heading ? { heading } : {}),
    ...(tab === undefined ? {} : { tab })
  };
}

export function createStandaloneFileWindowService(
  openWindow?: (url?: string, target?: string) => Window | null,
  context = 'workbench'
): StandaloneFileWindowService {
  let fileWindow: Window | undefined;
  let chatWindow: Window | undefined;
  const pendingChat: string[] = [];
  function deliver(popup: Window, url: string) {
    return !popup.dispatchEvent(
      new CustomEvent(STANDALONE_FILE_OPEN_EVENT, { cancelable: true, detail: { url } })
    );
  }
  function deliverOrQueue(popup: Window, url: string, waitForChat: boolean) {
    try {
      if (deliver(popup, url)) return true;
      if (
        !waitForChat ||
        popup.location.origin !== window.location.origin ||
        popup.location.pathname !== '/console' ||
        new URLSearchParams(popup.location.search).get('source') !== 'conversation'
      )
        return false;
      // The preview bundle may still be loading. Replacing the URL now would lose the first file.
      if (!pendingChat.length)
        popup.addEventListener(
          CHAT_FILES_READY,
          () => {
            for (const target of pendingChat.splice(0)) deliver(popup, target);
          },
          { once: true }
        );
      pendingChat.push(url);
      return true;
    } catch {
      // A previously reused named window may currently be cross-origin.
      return false;
    }
  }
  let markdownWindow: Window | undefined;
  let htmlWindow: Window | undefined;
  return {
    openNew(url) {
      if (standaloneFileContext(url) !== context) return undefined;
      const opener =
        openWindow ?? (typeof window === 'undefined' ? undefined : window.open.bind(window));
      const popup = opener?.(url, '_blank');
      if (popup == null) return undefined;
      popup.opener = null;
      popup.focus();
      return popup;
    },
    open(url) {
      if (standaloneFileContext(url) !== context) return undefined;
      const opener =
        openWindow ?? (typeof window === 'undefined' ? undefined : window.open.bind(window));
      if (opener === undefined) return undefined;
      const query = new URL(url, 'http://localhost').searchParams;
      const markdownPreview = query.get('markdownPreview') === '1';
      const htmlPreview = query.get('htmlPreview') === '1';
      const chat = context === 'workbench' && query.get('source') === 'conversation';
      const existing = htmlPreview
        ? htmlWindow
        : markdownPreview
          ? markdownWindow
          : chat
            ? chatWindow
            : fileWindow;
      const isNew = existing === undefined || existing.closed;
      const standalone =
        isNew &&
        typeof window !== 'undefined' &&
        window.matchMedia?.('(display-mode: standalone)').matches === true;
      const popup =
        existing !== undefined && !existing.closed
          ? existing
          : opener(
              standalone ? url : '',
              htmlPreview
                ? `mar-html-preview${context === 'workbench' ? '' : ':' + context}`
                : markdownPreview
                  ? `mar-markdown-preview${context === 'workbench' ? '' : ':' + context}`
                  : chat
                    ? 'mar-chat-file-preview'
                    : `mar-file-preview${context === 'workbench' ? '' : ':' + context}`
            );
      if (popup === null) return undefined;
      if (htmlPreview) htmlWindow = popup;
      else if (markdownPreview) markdownWindow = popup;
      else if (chat) chatWindow = popup;
      else fileWindow = popup;
      if (chat && !htmlPreview && !markdownPreview && isNew) pendingChat.length = 0;
      if (standalone) {
        popup.opener = null;
        popup.focus();
        return popup;
      }
      const handled = deliverOrQueue(
        popup,
        url,
        chat && !htmlPreview && !markdownPreview && !isNew
      );
      popup.opener = null;
      if (!handled) popup.location.replace(url);
      popup.focus();
      return popup;
    }
  };
}
