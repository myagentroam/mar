import { refresh } from './refresh-runtime.js';
import * as React from 'react';
import * as ReactDOM from 'react-dom';
import * as ReactDOMClient from 'react-dom/client';
import { isValidElementType } from 'react-is';
import * as jsx from 'react/jsx-runtime';
import * as jsxDev from 'react/jsx-dev-runtime';
import * as Recharts from 'recharts';
import * as ui from './ui4a-components.js';
import { LaTeX, MathBlock } from './ui4a-visuals.js';
import * as visuals from './ui4a-visuals.js';
import { compilePreview } from './preview-compiler.js';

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

/** Compile and execute only in this opaque frame. The port grants no host operations. */
function initialize(event: MessageEvent): void {
  if (event.source !== parent || event.ports.length !== 1) return;
  removeEventListener('message', initialize);
  const port = event.ports[0]!;
  const surface = document.getElementById('preview')!;
  let lastCode: string | undefined;
  let live = false;
  let failed = false;
  let applyingRevision = false;
  let renderError = false;
  let lastHeight = 0;
  let attempt = 0;
  const root = ReactDOMClient.createRoot(surface, {
    onCaughtError: () => {},
    onUncaughtError: fail
  });
  const reportSize = () => {
    const height = Math.ceil(surface.getBoundingClientRect().height);
    if (live && height !== lastHeight) {
      lastHeight = height;
      port.postMessage({ kind: 'size', height });
    }
  };
  const observer = new ResizeObserver(reportSize);
  observer.observe(surface);
  function fail(): void {
    if (failed) return;
    failed = true;
    observer.disconnect();
    port.postMessage({ kind: 'failed' });
    port.close();
  }
  function render(compiled: string, reset = false) {
    const exports: { default?: unknown } = {};
    const registrations = new Map<string, unknown>();
    new Function('require', 'exports', '$RefreshReg$', '$RefreshSig$', compiled)(
      loadModule,
      exports,
      (type: unknown, id: string) => registrations.set(id, type),
      refresh.createSignatureFunctionForTransform
    );
    if (
      (typeof exports.default !== 'function' && typeof exports.default !== 'object') ||
      !isValidElementType(exports.default)
    )
      throw new Error('Expected a React component');
    const App = exports.default as React.ComponentType;
    for (const [id, type] of registrations) if (type !== App) refresh.register(type, id);
    refresh.register(App, 'preview:default');
    if (reset) attempt++;
    renderError = false;
    applyingRevision = true;
    try {
      // Refresh preserves compatible Hook state. A tripped boundary needs a fresh subtree.
      ReactDOM.flushSync(() => {
        refresh.performReactRefresh();
      });
      ReactDOM.flushSync(() => {
        root.render(React.createElement(Boundary, { key: attempt }, React.createElement(App)));
      });
    } finally {
      applyingRevision = false;
    }
    if (renderError) throw new Error('Preview render failed');
  }
  class Boundary extends React.Component<React.PropsWithChildren, { error: boolean }> {
    state = { error: false };
    static getDerivedStateFromError(): { error: boolean } {
      return { error: true };
    }
    componentDidCatch(): void {
      // Only errors reaching our boundary can fail the fence. A source revision can restore
      // its predecessor; a later interaction error has no new revision to roll back.
      if (applyingRevision) renderError = true;
      else fail();
    }
    render() {
      return this.state.error ? null : this.props.children;
    }
  }
  addEventListener('error', fail);
  addEventListener('unhandledrejection', fail);

  const theme = document.documentElement;
  port.onmessage = ({ data }) => {
    if (failed) return;
    if (data?.kind === 'theme') {
      const scheme = data.scheme === 'dark' ? 'dark' : 'light';
      theme.style.colorScheme = scheme;
      theme.dataset.theme = scheme;
      for (const [name, value] of Object.entries(data.tokens)) {
        if (typeof value === 'string') theme.style.setProperty(name, value);
      }
      return;
    }
    if (data?.kind !== 'source' || typeof data.source !== 'string') return;
    try {
      const compiled = compilePreview(data.source, data.final === true);
      if (compiled !== lastCode) {
        render(compiled);
        lastCode = compiled;
      }
      live = true;
      port.postMessage({
        kind: 'rendered',
        height: Math.ceil(surface.getBoundingClientRect().height),
        revision: data.revision
      });
    } catch {
      if (data.final === true) fail();
      else if (renderError && lastCode !== undefined) {
        // Refresh resolves old registered functions to the failed revision too. Re-register
        // the last usable module before remounting the subtree that React discarded.
        try {
          render(lastCode, true);
        } catch {
          fail();
        }
      } else if (renderError) {
        attempt++;
        renderError = false;
      }
    }
  };
  port.postMessage({ kind: 'started' });
}

addEventListener('message', initialize);
