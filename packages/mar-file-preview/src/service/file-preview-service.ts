import { shallowReadonly, shallowRef, type Component } from 'vue';
import { resolvePreviewKind, type PreviewKind, type PreviewMetadata } from '../formats.js';
import { builtInProviders } from '../providers/built-in-providers.js';
import type { PreviewSource, PreviewStatus, ResolvedPreviewContent } from '../types.js';

interface RendererSession {
  readonly id: number;
  readonly kind: PreviewKind;
  readonly name: string;
  readonly component: Component;
  readonly content: ResolvedPreviewContent;
  readonly signal: AbortSignal;
}

interface PreviewState {
  readonly status: PreviewStatus;
  readonly renderer?: RendererSession;
}

function metadataFor(
  source: PreviewSource,
  metadata?: PreviewMetadata
): PreviewMetadata | undefined {
  if (metadata !== undefined) return metadata;
  if (typeof File !== 'undefined' && source instanceof File)
    return { name: source.name, mimeType: source.type };
}

/** Owns one view's render session, not its source authorization, transport or window. */
export function createFilePreviewService() {
  const state = shallowRef<PreviewState>({ status: 'idle' });
  let id = 0;
  let lifetime: AbortController | undefined;
  let ownUrl: string | undefined;
  let requested: { source: PreviewSource; metadata: PreviewMetadata | undefined } | undefined;

  function release(): void {
    lifetime?.abort();
    lifetime = undefined;
    if (ownUrl !== undefined) URL.revokeObjectURL(ownUrl);
    ownUrl = undefined;
  }

  function close(): void {
    release();
    requested = undefined;
    state.value = { status: 'idle' };
  }

  async function open(source: PreviewSource, metadata?: PreviewMetadata): Promise<void> {
    requested = { source, metadata };
    const file = metadataFor(source, metadata);
    const kind = file && resolvePreviewKind(file);
    const renderer = state.value.renderer;
    if (
      kind === 'markdown' &&
      renderer?.kind === kind &&
      file?.name === renderer.name &&
      typeof source === 'object' &&
      !(source instanceof Blob) &&
      source.type === 'markdown'
    ) {
      // Source/preview can share live text without replacing the mounted reading surface.
      state.value = { ...state.value, renderer: { ...renderer, content: source } };
      return;
    }
    release();
    if (!file || !kind) {
      state.value = { status: 'unsupported' };
      return;
    }
    const run = ++id;
    const signal = (lifetime = new AbortController()).signal;
    state.value = { status: 'loading' };
    try {
      const [component, input] = await Promise.all([
        builtInProviders[kind].load(),
        typeof source === 'function' ? source(signal) : source
      ]);
      if (signal.aborted) return;
      let content: ResolvedPreviewContent;
      if (input instanceof Blob) {
        if (kind === 'markdown') {
          const text = await input.text();
          if (signal.aborted) return;
          content = { type: 'markdown', text };
        } else {
          ownUrl = URL.createObjectURL(input);
          content = { type: 'url', url: ownUrl };
        }
      } else {
        if ((input.type === 'markdown') !== (kind === 'markdown')) {
          fail(run);
          return;
        }
        content = input;
      }
      state.value = {
        status: 'loading',
        renderer: { id: run, kind, name: file.name, component, content, signal }
      };
    } catch {
      if (!signal.aborted) fail(run);
    }
  }

  function ready(run: number): void {
    if (state.value.renderer?.id === run && state.value.status === 'loading') {
      state.value = { ...state.value, status: 'ready' };
    }
  }

  function fail(run: number): void {
    if (id !== run || lifetime === undefined) return;
    release();
    state.value = { status: 'error' };
  }

  function retry(): void {
    if (state.value.status === 'error' && requested)
      void open(requested.source, requested.metadata);
  }

  return { state: shallowReadonly(state), open, close, ready, fail, retry };
}
