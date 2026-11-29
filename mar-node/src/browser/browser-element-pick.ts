import { randomUUID } from 'node:crypto';
import { browserQuoteSnapshotSchema, type BrowserQuoteSnapshot } from '@myagentroam/protocol';
import type { CDPSession } from 'playwright';

export type BrowserPickPoint = { x: number; y: number };
export type BrowserElementCandidate = {
  frameId: string;
  backendNodeId: number;
  url: string;
  rect: BrowserPickPoint & { width: number; height: number };
  snapshot: BrowserQuoteSnapshot;
};

// An icon or span inside a control represents that control. Other hits stay as-is.
const pickTarget = `function () {
  return this.closest('a[href], button, input, textarea, select, label, summary, [role="button"], [role="link"], [contenteditable]:not([contenteditable="false"])') || this;
}`;

// Editable bodies must not enter either snapshot field, even through a containing element.
const readElement = `function () {
  if (!(this instanceof Element) || !this.isConnected) return null;
  const clean = (value, limit) => (value || '').slice(0, limit * 4).replace(/\\s+/gu, ' ').trim().slice(0, limit);
  const tag = this.localName.toLowerCase();
  const attribute = (name, limit) => clean(this.getAttribute(name), limit);
  const editorSelector = 'input, textarea, select, [contenteditable]';
  const isEditor = (element) => element.isContentEditable || element.matches('input, textarea, select');
  const nativeText = (element) => element instanceof HTMLElement ? element.innerText : element.textContent;
  const readBody = (root) => {
    if (isEditor(root)) return '';
    const editorAncestors = new Set();
    let hasRenderedText;
    for (const editor of root.querySelectorAll(editorSelector)) {
      if (!isEditor(editor)) continue;
      // Rendered innerText already omits input and textarea contents. Only rely on it
      // for a rendered HTML root: otherwise the native read could return raw DOM text.
      if ((editor instanceof HTMLInputElement || editor instanceof HTMLTextAreaElement) &&
          (hasRenderedText ??= root instanceof HTMLElement && root.getClientRects().length > 0)) continue;
      for (let parent = editor.parentElement; parent && !editorAncestors.has(parent); parent = parent.parentElement) {
        editorAncestors.add(parent);
        if (parent === root) break;
      }
    }
    if (!editorAncestors.size) return nativeText(root);
    const parts = [];
    const range = document.createRange();
    const collect = (element) => {
      if (isEditor(element)) return;
      const hasBox = element.getClientRects().length > 0;
      const style = getComputedStyle(element);
      // Preserve adjacent inline text; only rendered block boundaries and line breaks separate it.
      const separatesText = hasBox && (element.localName === 'br' || !style.display.startsWith('inline'));
      if (separatesText) parts.push(' ');
      // Keep native rendered text for branches without editors. Do not call innerText on
      // layout-less children, where it could fall back to unrendered DOM text.
      if (!editorAncestors.has(element) && element instanceof HTMLElement && hasBox) {
        parts.push(element.innerText);
      } else {
        for (const node of element.childNodes) {
          if (node instanceof Element) {
            collect(node);
          } else if (node instanceof Text && style.visibility === 'visible' && style.webkitTextSecurity === 'none') {
            // Direct text in a mixed branch has no element-level innerText of its own.
            range.selectNode(node);
            if (range.getClientRects().length) parts.push(node.data);
          }
        }
      }
      if (separatesText) parts.push(' ');
    };
    collect(root);
    return parts.join('');
  };
  const text = clean(readBody(this), 380);
  const label = attribute('aria-label', 120) || text.slice(0, 120) || '<' + tag + '>';
  const hint = (name, prefix) => {
    const value = attribute(name, 140);
    return /^[a-zA-Z_][a-zA-Z0-9_-]{0,79}$/u.test(value) ? prefix + CSS.escape(value) : '';
  };
  const role = attribute('role', 40);
  const testId = hint('data-testid', '');
  return {
    pageTitle: clean(document.title, 160), url: location.href, tag, label,
    text: [role && /^[a-z-]+$/u.test(role) ? '<' + tag + '> (' + role + ')' : '<' + tag + '>',
      text || (label.startsWith('<') ? '' : label)].filter(Boolean).join(' — '),
    locatorHint: hint('id', '#') || testId && '[data-testid="' + testId + '"]'
  };
}`;

/** Hit-tests the painted CSS viewport in Chromium; attachment owns candidate lifetime. */
export async function pickBrowserElement(
  session: CDPSession,
  point: BrowserPickPoint
): Promise<BrowserElementCandidate | 'unsupported' | undefined> {
  const [{ cssVisualViewport: view }, { frameTree }] = await Promise.all([
    session.send('Page.getLayoutMetrics'),
    session.send('Page.getFrameTree')
  ]);
  if (point.x >= view.clientWidth * view.scale || point.y >= view.clientHeight * view.scale) return;
  // CDP hits at document CSS coordinates, while its box is relative to the layout viewport.
  const hit = await session
    .send('DOM.getNodeForLocation', {
      x: Math.floor(view.pageX + point.x / view.scale),
      y: Math.floor(view.pageY + point.y / view.scale)
    })
    .catch((error: unknown) => {
      if (error instanceof Error && error.message.includes('No node found at given location'))
        return;
      throw error;
    });
  if (!hit) return;
  if (hit.frameId !== frameTree.frame.id) return 'unsupported';
  const { node } = await session.send('DOM.describeNode', { backendNodeId: hit.backendNodeId });
  if (['IFRAME', 'FRAME', 'CANVAS'].includes(node.nodeName.toUpperCase())) return 'unsupported';
  if (node.nodeType !== 1) return;

  const { executionContextId } = await session.send('Page.createIsolatedWorld', {
    frameId: hit.frameId,
    worldName: 'mar-element-pick'
  });
  const objectGroup = randomUUID();
  try {
    const { object } = await session.send('DOM.resolveNode', {
      backendNodeId: hit.backendNodeId,
      executionContextId,
      objectGroup
    });
    if (!object.objectId) return;
    const { result: target } = await session.send('Runtime.callFunctionOn', {
      objectId: object.objectId,
      functionDeclaration: pickTarget,
      objectGroup,
      silent: true
    });
    const objectId = target.objectId;
    if (!objectId) return;
    const [{ model }, { node: selected }, { result: summary }] = await Promise.all([
      session.send('DOM.getBoxModel', { objectId }),
      session.send('DOM.describeNode', { objectId }),
      session.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: readElement,
        returnByValue: true,
        silent: true
      })
    ]);
    const data = summary.value as
      | {
          tag: string;
          url: string;
          pageTitle: string;
          label: string;
          text: string;
          locatorHint: string;
        }
      | null
      | undefined;
    if (!data) return;
    const { border } = model;
    const xs = [border[0]!, border[2]!, border[4]!, border[6]!];
    const ys = [border[1]!, border[3]!, border[5]!, border[7]!];
    const left = Math.max(0, (Math.min(...xs) - view.offsetX) * view.scale);
    const top = Math.max(0, (Math.min(...ys) - view.offsetY) * view.scale);
    const right = Math.min(
      view.clientWidth * view.scale,
      (Math.max(...xs) - view.offsetX) * view.scale
    );
    const bottom = Math.min(
      view.clientHeight * view.scale,
      (Math.max(...ys) - view.offsetY) * view.scale
    );
    if (
      !(right > left && bottom > top) ||
      point.x < left ||
      point.x >= right ||
      point.y < top ||
      point.y >= bottom
    )
      return;
    const url = URL.parse(data.url);
    const snapshot = browserQuoteSnapshotSchema.safeParse({
      label: data.label,
      text: data.text,
      element: data.tag,
      ...(data.pageTitle && { pageTitle: data.pageTitle }),
      ...(url && ['http:', 'https:'].includes(url.protocol) && { origin: url.origin }),
      ...(data.locatorHint && { locatorHint: data.locatorHint })
    });
    if (!snapshot.success) return;
    return {
      frameId: hit.frameId,
      backendNodeId: selected.backendNodeId,
      url: data.url,
      rect: { x: left, y: top, width: right - left, height: bottom - top },
      snapshot: snapshot.data
    };
  } finally {
    await session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
  }
}

export function sameBrowserElement(
  a: BrowserElementCandidate,
  b: BrowserElementCandidate
): boolean {
  return (
    a.frameId === b.frameId &&
    a.backendNodeId === b.backendNodeId &&
    a.url === b.url &&
    a.snapshot.text === b.snapshot.text &&
    a.snapshot.label === b.snapshot.label &&
    a.snapshot.locatorHint === b.snapshot.locatorHint &&
    Math.abs(a.rect.x - b.rect.x) < 1 &&
    Math.abs(a.rect.y - b.rect.y) < 1 &&
    Math.abs(a.rect.width - b.rect.width) < 1 &&
    Math.abs(a.rect.height - b.rect.height) < 1
  );
}
