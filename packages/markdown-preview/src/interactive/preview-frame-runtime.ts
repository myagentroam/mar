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
import { previewCompiler } from './preview-compiler.js';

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

// Blob modules import dependencies through this local allowlist, never through the host or network.
Object.defineProperty(globalThis, '__marPreviewModule', { value: loadModule });

/** Compile and execute only in this opaque frame. The port grants no host operations. */
async function initialize(event: MessageEvent): Promise<void> {
  if (event.source !== parent || event.ports.length !== 1) return;
  removeEventListener('message', initialize);
  const port = event.ports[0]!;
  const surface = document.getElementById('preview')!;
  let requested: { id: number; final: boolean } | undefined;
  let revision: number | undefined;
  let reportedRevision: number | undefined;
  let failed = false;
  let lastHeight = 0;
  const reportSize = () => {
    if (failed || revision === undefined) return;
    // Measure actual boxes on first reveal, not the space left by an empty wrapper's margin.
    if (reportedRevision === undefined) {
      if (surface.getBoundingClientRect().height <= 0) return;
      const content = document.createRange();
      content.selectNodeContents(surface);
      if (
        !Array.from(content.getClientRects()).some(({ width, height }) => width > 0 && height > 0)
      )
        return;
      firstFrameObserver.disconnect();
    }
    const height = Math.ceil(document.body.getBoundingClientRect().height);
    if (reportedRevision !== revision) {
      reportedRevision = revision;
      lastHeight = height;
      port.postMessage({ kind: 'rendered', height, revision });
    } else if (height !== lastHeight) {
      lastHeight = height;
      port.postMessage({ kind: 'size', height });
    }
  };
  const observer = new ResizeObserver(reportSize);
  observer.observe(surface);
  // An internal React update can replace whitespace with content without changing the frame size.
  const firstFrameObserver = new MutationObserver(reportSize);
  firstFrameObserver.observe(surface, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true
  });
  function fail(): void {
    if (failed) return;
    failed = true;
    observer.disconnect();
    firstFrameObserver.disconnect();
    port.postMessage({ kind: 'failed' });
    port.close();
  }
  const renderer = await GenUIRenderer.create(surface, {
    compiler: previewCompiler,
    sourceMap: false,
    synthesizeDefaultExport: false,
    preserveStateOnUpdate: true,
    callbacks: {
      onRendered(_component, _source, id) {
        if (failed || id === undefined) return;
        revision = id;
        reportSize();
      },
      onError(_error, phase, id) {
        // Interactions belong to the displayed component, even if a newer source failed to apply.
        if (phase === 'interaction' || (requested?.final && requested.id === id)) fail();
      }
    }
  });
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
    requested = { id: data.revision, final: data.final === true };
    if (requested.final) {
      renderer.finish(data.source, requested.id);
    } else {
      // Markdown-it supplies a newline at the end of each open snapshot. Feed only
      // the actual appended text to the renderer, not a synthetic line per update.
      const source = data.source.trimEnd();
      const previous = renderer.getCurrentBuffer();
      if (!source.startsWith(previous)) renderer.clear({ preserveVisualState: true });
      renderer.pushCode(source.slice(renderer.getCurrentBuffer().length), requested.id);
    }
  };
  port.postMessage({ kind: 'started' });
}

addEventListener('message', initialize);
