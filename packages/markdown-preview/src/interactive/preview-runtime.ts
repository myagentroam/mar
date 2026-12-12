import styles from './preview.css';
import { GenUIRenderer } from 'partial-react';
import * as React from 'react';
import * as ReactDOM from 'react-dom';
import * as ReactDOMClient from 'react-dom/client';
import * as jsx from 'react/jsx-runtime';
import * as jsxDev from 'react/jsx-dev-runtime';
import * as Recharts from 'recharts';
import * as ui from './ui4a-components.js';
import { LaTeX, MathBlock } from './ui4a-visuals.js';
import * as visuals from './ui4a-visuals.js';
import { createPreviewCompiler } from './preview-compiler.js';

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

// Work, shared sessions, Chat and standalone previews all trust the Web environment and
// model replies. Share the heavy runtime once per page. Shadow DOM scopes styles, not
// script privileges; the Blob modules use this lookup only for bundled dependencies.
Object.defineProperty(globalThis, Symbol.for('mar.preview.module'), {
  value: loadModule,
  configurable: true
});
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

  let renderer: GenUIRenderer | undefined;
  let latest: { source: string; final: boolean; id: number } | undefined;
  let committed: number | undefined;
  let ready = false;
  let disposed = false;
  let pending: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;

  // An empty wrapper can have padding, and deferred content can replace whitespace
  // without resizing. After the first real layout, native flow handles all resizing.
  function checkContent() {
    if (disposed || committed === undefined) return;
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
    if (latest?.id === committed) clearTimeout(deadline);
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
    clearTimeout(pending);
    clearTimeout(deadline);
    size.disconnect();
    mutations.disconnect();
    renderer?.detach();
  }
  function reject() {
    if (disposed) return;
    dispose();
    fallback();
  }
  function apply() {
    pending = undefined;
    if (!renderer || !latest || disposed) return;
    const { source, final, id } = latest;
    if (final) {
      deadline = setTimeout(reject, 12_000);
      renderer.finish(source, id);
    } else {
      // Markdown-it adds a synthetic newline at the end of an open fence.
      const prefix = source.trimEnd();
      if (!prefix.startsWith(renderer.getCurrentBuffer()))
        renderer.clear({ preserveVisualState: true });
      renderer.pushCode(prefix.slice(renderer.getCurrentBuffer().length), id);
    }
  }
  void GenUIRenderer.create(surface, {
    compiler: createPreviewCompiler(),
    sourceMap: false,
    synthesizeDefaultExport: false,
    preserveStateOnUpdate: true,
    callbacks: {
      onRendered(_component, _source, id) {
        committed = id;
        checkContent();
      },
      onError(_error, phase, id) {
        // Never unmount a React root from within its own commit, or handle errors
        // from the page or another fence as if they belonged to this one.
        queueMicrotask(() => {
          if (phase === 'interaction' || (latest?.final && latest.id === id)) reject();
        });
      }
    }
  })
    .then((instance) => {
      if (disposed) return instance.detach();
      renderer = instance;
      apply();
    })
    .catch(reject);

  return {
    dispose,
    update(source: string, final: boolean, dark: boolean, label: string) {
      if (disposed) return;
      const scheme = dark ? 'dark' : 'light';
      if (surface.style.colorScheme !== scheme) surface.style.colorScheme = scheme;
      if (surface.getAttribute('aria-label') !== label) surface.setAttribute('aria-label', label);
      if (source === latest?.source && latest.final === final) return;
      if (source.length > 48_000) {
        if (final) reject();
        return;
      }
      clearTimeout(deadline);
      latest = { source, final, id: (latest?.id ?? 0) + 1 };
      if (!renderer) return;
      if (final) {
        clearTimeout(pending);
        apply();
      } else pending ??= setTimeout(apply, 160);
    }
  };
}
