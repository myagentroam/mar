import styles from './preview.css';
import { createSession } from '@myagentroam/streaming-ui';
import * as React from 'react';
import * as ReactDOM from 'react-dom';
import * as ReactDOMClient from 'react-dom/client';
import * as jsx from 'react/jsx-runtime';
import * as jsxDev from 'react/jsx-dev-runtime';
import * as Recharts from 'recharts';
import * as ui from './ui4a-components.js';
import { LaTeX, MathBlock } from './ui4a-visuals.js';
import * as visuals from './ui4a-visuals.js';

const { LaTeX: _latex, MathBlock: _mathBlock, ...charts } = visuals;
const modules = new Map<string, object>([
  ['react', React],
  ['react-dom', ReactDOM],
  ['react-dom/client', ReactDOMClient],
  ['react/jsx-runtime', jsx],
  ['react/jsx-dev-runtime', jsxDev],
  ['recharts', Recharts],
  ['$ui4a/ui', ui],
  ['$ui4a/ui/charts', charts],
  ['$ui4a/ui/katex', { LaTeX, MathBlock }]
]);

function loadModule(name: string): object {
  const dependency = modules.get(name);
  if (dependency === undefined) throw new Error('Unsupported preview module');
  return dependency;
}

// Shadow DOM scopes styles, not script privileges. Only bundled modules are
// available through the resolver passed into each independent session.
const sheet = new CSSStyleSheet();
sheet.replaceSync(styles);

/** One fence owns its renderer, streaming revisions and first-content observers. */
export function mountPreview(holder: HTMLElement, reveal: () => void, fallback: () => void) {
  const shadow = holder.attachShadow({ mode: 'open' });
  shadow.adoptedStyleSheets = [sheet];
  const surface = document.createElement('div');
  surface.id = 'preview';
  surface.setAttribute('role', 'group');
  shadow.append(surface);
  // Cancel navigation before a local handler can stop propagation. Keep React's submit
  // handlers and native dialog dismissal, neither of which needs a page navigation.
  surface.addEventListener(
    'submit',
    (event) => {
      if (!(event.target instanceof HTMLFormElement)) return;
      const method = event.submitter?.getAttribute('formmethod') ?? event.target.method;
      if (method.toLowerCase() !== 'dialog') event.preventDefault();
    },
    { capture: true }
  );

  let committed = false;
  let finished = false;
  let finalRequested = false;
  let ready = false;
  let disposed = false;

  let deadline: ReturnType<typeof setTimeout> | undefined;

  // An empty wrapper can have padding, and deferred content can replace whitespace
  // without resizing. After the first real layout, native flow handles all resizing.
  function checkContent() {
    if (disposed || !committed) return;
    if (!ready) {
      const range = document.createRange();
      range.selectNodeContents(surface);
      if (!Array.from(range.getClientRects()).some(({ width, height }) => width > 0 && height > 0))
        return;
      ready = true;
      size.disconnect();
      mutations.disconnect();
      reveal();
    }
    if (finished) clearTimeout(deadline);
  }
  const size = new ResizeObserver(checkContent);
  const mutations = new MutationObserver(checkContent);
  size.observe(surface);
  mutations.observe(surface, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true
  });

  function dispose() {
    if (disposed) return;
    disposed = true;

    clearTimeout(deadline);
    size.disconnect();
    mutations.disconnect();
    session.dispose();
  }
  function reject() {
    if (disposed) return;
    dispose();
    fallback();
  }
  const session = createSession(surface, {
    resolve: loadModule,
    maxLength: 48_000,
    onCommit(final) {
      committed = true;
      finished = final;
      checkContent();
    },
    onFailure: reject
  });

  return {
    dispose,
    update(source: string, final: boolean, dark: boolean, label: string) {
      if (disposed) return;
      const scheme = dark ? 'dark' : 'light';
      if (surface.style.colorScheme !== scheme) surface.style.colorScheme = scheme;
      if (surface.getAttribute('aria-label') !== label) surface.setAttribute('aria-label', label);
      if (finalRequested) return;
      if (final) {
        finalRequested = true;
        deadline = setTimeout(reject, 12_000);
      }
      session.update(source, final);
    }
  };
}
