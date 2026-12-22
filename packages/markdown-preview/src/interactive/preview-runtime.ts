import styles from './preview.css';
import textStyles from '../text-reveal.css';
import { observeStreamingReveal } from './streaming-reveal.js';
import { createSession } from '@myagentroam/streaming-ui';
import * as React from 'react';
import * as ReactDOM from 'react-dom';
import * as ReactDOMClient from 'react-dom/client';
import * as jsx from 'react/jsx-runtime';
import * as jsxDev from 'react/jsx-dev-runtime';
import * as Recharts from 'recharts';
import * as Lucide from 'lucide-react';
import * as katex from 'katex';
import { chartTheme } from './chart-theme.js';

const modules = new Map<string, object>([
  ['react', React],
  ['react-dom', ReactDOM],
  ['react-dom/client', ReactDOMClient],
  ['react/jsx-runtime', jsx],
  ['react/jsx-dev-runtime', jsxDev],
  ['recharts', Recharts],
  ['lucide-react', Lucide],
  ['katex', katex]
]);

function loadModule(name: string): object {
  const dependency = modules.get(name);
  if (dependency === undefined) throw new Error('Unsupported preview module');
  return dependency;
}

// Shadow DOM scopes styles, not script privileges. Only bundled modules are
// available through the resolver passed into each independent session.
const sheet = new CSSStyleSheet();
sheet.replaceSync(styles + textStyles);

/** One fence owns its renderer, streaming revisions and first-content observers. */
export function mountPreview(
  holder: HTMLElement,
  reveal: (revealGroups?: () => boolean) => void,
  fallback: () => void
) {
  const shadow = holder.attachShadow({ mode: 'open' });
  shadow.adoptedStyleSheets = [sheet];
  const surface = document.createElement('div');
  surface.id = 'preview';
  surface.setAttribute('role', 'group');
  shadow.append(surface);
  // Capture native events once per surface; never wrap or replace React nodes.
  function imageSettled(event: Event) {
    const image = event.target;
    // React may add dimensions after decoding, without another load event.
    if (image instanceof HTMLImageElement) image.dataset.marLoaded = event.type;
  }
  surface.addEventListener('load', imageSettled, true);
  surface.addEventListener('error', imageSettled, true);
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

  let additions: ReturnType<typeof observeStreamingReveal> | undefined;
  let finished = false;
  let finalRequested = false;
  let ready = false;
  let disposed = false;

  let deadline: ReturnType<typeof setTimeout> | undefined;

  // The first frame and final frame must independently produce content. A
  // deferred render can replace whitespace without changing the surface size.
  function hasContent() {
    // Avoid materializing every descendant rectangle in a large dashboard.
    const first = surface.firstElementChild?.getBoundingClientRect();
    if (first && first.width > 0 && first.height > 0) return true;
    const range = document.createRange();
    range.selectNodeContents(surface);
    for (const rect of range.getClientRects()) if (rect.width > 0 && rect.height > 0) return true;
    return false;
  }
  function checkContent() {
    if (disposed) return;
    if (!hasContent()) {
      size.observe(surface);
      mutations.observe(surface, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true
      });
      return;
    }
    size.disconnect();
    mutations.disconnect();
    if (!ready) {
      ready = true;
      if (!finalRequested) additions = observeStreamingReveal(surface, holder);
      reveal(additions?.firstFrame);
    }
    if (finished) clearTimeout(deadline);
  }
  const size = new ResizeObserver(checkContent);
  const mutations = new MutationObserver(checkContent);

  function dispose() {
    if (disposed) return;
    disposed = true;

    clearTimeout(deadline);
    size.disconnect();
    mutations.disconnect();
    additions?.dispose();
    session.dispose();
  }
  function reject() {
    if (disposed) return;
    dispose();
    fallback();
  }
  const session = createSession(surface, {
    resolve: loadModule,
    wrap: (element) =>
      React.createElement(Recharts.RechartsThemeProvider, { value: chartTheme }, element),
    maxLength: 48_000,
    onCommit(final) {
      additions?.commit(final);
      finished = final;
      if (!ready || final) checkContent();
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
