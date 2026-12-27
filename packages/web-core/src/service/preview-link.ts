import { isComposerAttachmentResourcePath } from '@myagentroam/protocol';
import { readCsrfToken, cacheCsrfToken } from './csrf-token-storage.js';
import { createScopedHttpService } from './scoped-http-service.js';
import { translate } from './locale-preference-service.js';
import { showMessage } from './message-feedback-service.js';

/** Only persistent rendered files have a site. Attachments, shares and Git keep their own identity. */
export function previewTarget(url: URL) {
  const q = url.searchParams;
  const node = q.get('nodeId'),
    id = q.get('workspaceId');
  const chat = q.get('source') === 'conversation';
  const logical = q.get('logicalPath');
  const path = chat
    ? logical?.startsWith('/workspace/files/')
      ? logical.slice('/workspace/files/'.length)
      : undefined
    : q.get('path');
  if (
    q.get('standaloneFile') !== '1' ||
    !node ||
    !id ||
    [node, id].some((value) => value === '.' || value === '..') ||
    !path ||
    q.has('repositoryPath') ||
    q.has('worktreePath') ||
    q.has('fileId') ||
    isComposerAttachmentResourcePath(path) ||
    (chat && q.get('conversationId') !== id)
  )
    return;
  const html = q.get('htmlPreview') === '1';
  if (
    html === (q.get('markdownPreview') === '1') ||
    !(html ? /\.html?$/iu : /\.(md|markdown)$/iu).test(path)
  )
    return;
  if (!chat && /^(?:[\\/]|[a-z]:|\.mar\/temp-files\/)/iu.test(path)) return;
  const base = `/api/nodes/${encodeURIComponent(node)}/${chat ? 'conversations' : 'workspaces'}/${encodeURIComponent(id)}`;
  return { base, path, html, chat };
}

const http = createScopedHttpService({
  csrfToken: readCsrfToken,
  renewCsrfToken: async () => {
    const { csrfToken } = await createScopedHttpService().request<{ csrfToken: string }>(
      '/api/auth/csrf',
      { method: 'POST', body: '{}' }
    );
    cacheCsrfToken(csrfToken);
    return csrfToken;
  }
});

// Reserve a blank window during user activation. Never navigate a reused or closed window on a late response.
const pending = new WeakMap<Window, AbortController>();
export function navigatePreview(
  popup: Window,
  url: URL,
  target: { base: string; path: string },
  site = false
) {
  pending.get(popup)?.abort();
  const task = new AbortController();
  pending.set(popup, task);
  void http
    .request<{ ticket: string }>(target.base + '/preview-links', {
      method: 'POST',
      body: JSON.stringify({ path: target.path }),
      signal: task.signal
    })
    .then(({ ticket }) => {
      if (popup.closed || task.signal.aborted) return;
      if (!/^[a-f0-9]{64}$/u.test(ticket)) throw new Error('FILE_PREVIEW_UNAVAILABLE');
      if (site) url.searchParams.set('__mar_preview', ticket);
      else {
        url.searchParams.delete('write');
        url.hash = 'preview=' + ticket;
      }
      popup.location.replace(url.href);
    })
    .catch(() => {
      if (task.signal.aborted || popup.closed) return;
      if (popup.location.href === 'about:blank') popup.close();
      showMessage(
        translate('generated.standaloneFilePreviewPage.unableToReadTheFileCheckYour'),
        'error'
      );
    })
    .finally(() => {
      if (pending.get(popup) === task) pending.delete(popup);
    });
}

export function openSitePreview(url: URL) {
  const popup = window.open('', '_blank');
  if (!popup) return showMessage(translate('htmlPreview.unavailable'), 'error');
  popup.opener = null;
  const boundary = url.pathname.indexOf('/html-preview/');
  const base = url.pathname.slice(0, boundary);
  const path = decodeURIComponent(url.pathname.slice(boundary + '/html-preview/'.length));
  if (url.searchParams.has('__mar_preview')) popup.location.replace(url.href);
  else navigatePreview(popup, url, { base, path }, true);
}

/** A copied link never falls through to the recipient's own session. */
export function linkedPreview(url: URL) {
  if (!url.hash.startsWith('#preview=')) return;
  const target = previewTarget(url);
  const ticket = url.hash.slice('#preview='.length);
  if (!target || !/^[a-f0-9]{64}$/u.test(ticket)) return null;
  return {
    ...target,
    resource(path: string) {
      if (target.chat && path.startsWith('/workspace/files/'))
        path = path.slice('/workspace/files/'.length);
      return `${target.base}/${target.html ? 'html' : 'markdown'}-preview/${path.split('/').map(encodeURIComponent).join('/')}?__mar_preview=${ticket}`;
    }
  };
}
