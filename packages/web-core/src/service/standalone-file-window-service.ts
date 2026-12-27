import { navigatePreview, previewTarget } from './preview-link.js';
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
  type Startup = { popup: Window; pending: string[] };
  let chatStartup: Startup | undefined;
  function deliver(popup: Window, url: string) {
    return !popup.dispatchEvent(
      new CustomEvent(STANDALONE_FILE_OPEN_EVENT, { cancelable: true, detail: { url } })
    );
  }
  function isChatPage(popup: Window) {
    const { origin, pathname, search } = popup.location;
    return (
      origin === window.location.origin &&
      pathname === '/console' &&
      new URLSearchParams(search).get('source') === 'conversation'
    );
  }
  function flushChat(startup: Startup) {
    if (chatStartup !== startup) return;
    const { popup, pending } = startup;
    try {
      // A listener installed on the initial document would disappear at commit.
      // Only bridge that gap when there are clicks waiting for the new document.
      if (!popup.closed && popup.location.href === 'about:blank') {
        window.setTimeout(() => flushChat(startup), 50);
        return;
      }
      if (!popup.closed && isChatPage(popup)) {
        while (pending.length) {
          if (!deliver(popup, pending[0]!)) {
            // A reload keeps the WindowProxy but replaces the document and its listeners.
            const cancel = () => {
              if (chatStartup === startup) chatStartup = undefined;
            };
            popup.addEventListener('pagehide', cancel, { once: true });
            popup.addEventListener(
              CHAT_FILES_READY,
              () => {
                popup.removeEventListener('pagehide', cancel);
                flushChat(startup);
              },
              { once: true }
            );
            return;
          }
          pending.shift();
        }
      }
    } catch {
      // The original window navigated away from this origin. Drop its intents.
    }
    chatStartup = undefined;
  }
  function deliverOrQueue(popup: Window, url: string, chat: boolean) {
    try {
      if (
        chat &&
        (isChatPage(popup) ||
          (chatStartup?.popup === popup && popup.location.href === 'about:blank'))
      ) {
        const startup = (chatStartup ??= { popup, pending: [] });
        if (startup.pending.push(url) === 1) flushChat(startup);
        return true;
      }
      return deliver(popup, url);
    } catch {
      // A previously reused named window may currently be cross-origin.
      return false;
    }
  }
  function rendered(url: string) {
    if (context !== 'workbench' || typeof location === 'undefined') return;
    const parsed = new URL(url, location.href);
    if (parsed.origin !== location.origin) return;
    const target = previewTarget(parsed);
    if (target) return { parsed, target };
  }
  // Never reuse a local attachment window for a transferable preview: the
  // desktop host handles only the initial navigation, and issuance is async.
  const previews = new Map<string, Window>();
  return {
    openNew(url) {
      if (standaloneFileContext(url) !== context) return undefined;
      const opener =
        openWindow ?? (typeof window === 'undefined' ? undefined : window.open.bind(window));
      const link = rendered(url);
      const popup = opener?.(link ? '' : url, '_blank');
      if (popup == null) return undefined;
      popup.opener = null;
      if (link) navigatePreview(popup, link.parsed, link.target);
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
      const chat =
        context === 'workbench' &&
        query.get('source') === 'conversation' &&
        !htmlPreview &&
        !markdownPreview;
      const link = rendered(url);
      const previewName =
        htmlPreview || markdownPreview
          ? `mar-${htmlPreview ? 'html' : 'markdown'}-preview${link ? ':linked' : context === 'workbench' ? '' : ':' + context}`
          : undefined;
      const existing = previewName ? previews.get(previewName) : chat ? chatWindow : fileWindow;
      const isNew = existing === undefined || existing.closed;
      if (chat && isNew) chatStartup = undefined;
      const standalone =
        !link &&
        isNew &&
        typeof window !== 'undefined' &&
        window.matchMedia?.('(display-mode: standalone)').matches === true;
      const popup =
        existing !== undefined && !existing.closed
          ? existing
          : opener(
              standalone ? url : '',
              previewName ??
                (chat
                  ? 'mar-chat-file-preview'
                  : `mar-file-preview${context === 'workbench' ? '' : ':' + context}`)
            );
      if (popup === null) return undefined;
      if (previewName) previews.set(previewName, popup);
      else if (chat) chatWindow = popup;
      else fileWindow = popup;
      if (link) {
        popup.opener = null;
        navigatePreview(popup, link.parsed, link.target);
        popup.focus();
        return popup;
      }
      if (standalone) {
        if (chat) chatStartup = { popup, pending: [] };
        popup.opener = null;
        popup.focus();
        return popup;
      }
      const handled = deliverOrQueue(popup, url, chat && !isNew);
      popup.opener = null;
      if (!handled) {
        if (chat) chatStartup = { popup, pending: [] };
        popup.location.replace(url);
      }
      popup.focus();
      return popup;
    }
  };
}
