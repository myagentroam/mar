<script setup lang="ts">
/// <reference path="./interactive/preview-runtime.d.ts" />
import '@myagentroam/mar-ui/icon.css';
import './text-reveal.css';
import '@myagentroam/mar-ui/code-syntax.css';
import { codeHighlighter } from '@myagentroam/mar-ui/code-highlighter';
import { vMarkdown } from './util/markdown-patch.js';
import { computed, onBeforeUnmount, onMounted, onUpdated, ref, shallowRef, watch } from 'vue';
import { marIconSvg } from '@myagentroam/mar-ui/icon-shapes';
import { loadMarkdownDiagramRenderer } from './util/markdown-diagram.js';
import { contentRevealStyle, revealFirstFrame } from './content-reveal.js';
import { createStaticFencePreviews } from './util/static-fence-previews.js';
import {
  createMarkdownRenderer,
  isLocalMarkdownReference,
  openMarkdownHeadingLink,
  renderMarkdown,
  renderStreamingMarkdown,
  type MarkdownFrame
} from './util/markdown-renderer.js';
import type {
  MarkdownFencePreview,
  MarkdownFileTarget,
  MarkdownImagePreview,
  RichMarkdownLabels,
  MarkdownTooltips
} from './types.js';

// Owns generated HTML and the controls attached to it. The host supplies access, routing and feedback policies.
defineOptions({ inheritAttrs: false });
const props = defineProps<{
  readonly content: string;
  readonly labels: RichMarkdownLabels;
  readonly previewFences?: boolean;
  readonly interactiveFences?: boolean;
  readonly streamingFences?: boolean;
  readonly darkDiagrams?: boolean;
  readonly chartPaletteKey?: string | undefined;
  readonly readOnlyPreview?: boolean;
  readonly imagesAsText?: boolean;
  readonly resolveFile?: ((target: string) => MarkdownFileTarget | undefined) | undefined;
  readonly resolveLink?: ((target: string) => MarkdownFileTarget | undefined) | undefined;
  readonly imageResourceUrl?: ((path: string) => string) | undefined;
  readonly thumbnailUrl?: ((source: string, direct: boolean) => string) | undefined;
  readonly deferImage?: ((source: string) => boolean) | undefined;
  readonly observeImage?:
    | ((
        image: HTMLImageElement,
        source: string,
        setUrl: (url: string) => void,
        unavailable: () => void
      ) => () => void)
    | undefined;
  readonly openUrl?: ((url: string, alternate: boolean) => boolean) | undefined;
  readonly renderCached?: ((render: () => string) => string) | undefined;
  readonly acceptFence?: ((language: string, source: string) => boolean) | undefined;
  readonly tooltips?: MarkdownTooltips | undefined;
}>();
const emit = defineEmits<{
  'open-image': [image: MarkdownImagePreview];
  'open-file': [
    path: string,
    line: number | undefined,
    column: number | undefined,
    external: boolean,
    heading?: string
  ];
  'copy-failed': [];
  'open-fence-preview': [preview: MarkdownFencePreview];
}>();

const renderer = createMarkdownRenderer((source, language) => {
  if (language.length > 0 && codeHighlighter.getLanguage(language))
    return codeHighlighter.highlight(source, { language, ignoreIllegals: true }).value;
  return '';
});

const copyIconSvg = marIconSvg('copy').replace(
  'class="mar-icon"',
  'class="mar-icon agent-markdown-code-icon agent-markdown-code-icon--copy"'
);
const checkIconSvg = marIconSvg('check').replace(
  'class="mar-icon"',
  'class="mar-icon agent-markdown-code-icon agent-markdown-code-icon--check"'
);
const playIconSvg = marIconSvg('play');
const imageIconSvg = marIconSvg('image');

// Keep the native table and its column alignment, but let each cell wrap
// independently of later rows. A wider value must not reflow earlier text.
for (const tag of ['th', 'td']) {
  renderer.renderer.rules[`${tag}_open`] = (tokens, index, options, _env, self) =>
    self.renderToken(tokens, index, options) + '<span class="markdown-cell">';
  renderer.renderer.rules[`${tag}_close`] = (tokens, index, options, _env, self) =>
    '</span>' + self.renderToken(tokens, index, options);
}

const defaultFenceRenderer = renderer.renderer.rules.fence ?? (() => '');
const interactiveFence = /^ui\/tsx(?:\s|$)/iu;
renderer.renderer.rules.fence = (tokens, index, options, environment, self) => {
  const token = tokens[index]!;
  const info = renderer.utils.unescapeAll(token.info).trim();
  if (props.acceptFence?.(info, token.content)) {
    const source = renderer.utils.escapeHtml(token.content);
    return `<div data-custom-fence="${source}"></div>\n`;
  }
  const rendered = defaultFenceRenderer(tokens, index, options, environment, self);
  const label = renderer.utils.escapeHtml(props.labels.copyCode);
  const declaredLanguage = info.split(/\s+/u)[0];
  const language = declaredLanguage || props.labels.codeBlock;
  const kind = declaredLanguage?.toLowerCase() ?? '';
  const plainText = !kind || kind === 'text' || kind === 'plaintext' || kind === 'txt';
  const previewKind =
    kind === 'mermaid' || kind === 'math'
      ? kind
      : interactiveFence.test(kind)
        ? 'interactive'
        : undefined;
  // A callback can end halfway through the opening language. Do not mount
  // a copyable code card that will disappear as soon as the label completes.
  if (
    props.streamingFences &&
    props.previewFences &&
    !previewKind &&
    !token.content &&
    token.map &&
    token.map[1] === token.map[0] + 1 &&
    !/[\r\n]$/u.test(props.content) &&
    props.content
      .slice(Math.max(props.content.lastIndexOf('\n'), props.content.lastIndexOf('\r')) + 1)
      .endsWith(token.markup + token.info) &&
    ['ui/tsx', 'mermaid', 'math'].some((name) => name.startsWith(info.toLowerCase()))
  )
    return '';
  // Keep cached HTML independent of the reply phase; the host and renderer own visibility.
  let previewAttrs = '';
  if (previewKind && token.map) {
    const [start, end] = token.map;
    // Markdown-it keeps source lines in the body but excludes an explicit closing marker.
    const bodyLines =
      token.content.split('\n').length - Number(token.content.endsWith('\n') || !token.content);
    const closed = end - start > 1 + bodyLines;
    previewAttrs = ` data-fence-preview="${previewKind}" data-fence-key="${start}:${kind}:${token.markup}"${closed ? ' data-fence-closed' : ''}`;
    // Markdown-it includes a partial closing line in the body until the last
    // marker arrives. Keep the original code for copying, not for execution.
    if (previewKind === 'interactive' && !closed) {
      const tail = token.content.slice(token.content.lastIndexOf('\n') + 1);
      const marker = tail.replace(/^ {0,3}/, '');
      if (marker && marker.length < token.markup.length && token.markup.startsWith(marker))
        previewAttrs += ` data-fence-pending="${end - 1}"`;
    }
  }
  // Keep both button nodes stable when a streamed closing marker makes Play available.
  const openPreview =
    props.labels.openFencePreview && (previewKind === 'mermaid' || previewKind === 'interactive')
      ? `<button type="button" class="agent-markdown-code-action mar-icon-button mar-icon-action" data-code-preview aria-label="${renderer.utils.escapeHtml(props.labels.openFencePreview)}">${playIconSvg}</button>`
      : '';
  return `<div class="agent-markdown-code" data-code-block${plainText ? ' data-plain-text' : ''}${previewAttrs}><div class="agent-markdown-code-header"><span class="agent-markdown-code-language">${renderer.utils.escapeHtml(language)}</span><div class="agent-markdown-code-actions">${openPreview}<button type="button" class="agent-markdown-code-copy agent-markdown-code-action mar-icon-button mar-icon-action" data-code-copy aria-label="${label}">${copyIconSvg}${checkIconSvg}</button></div></div>${rendered}</div>`;
};

renderer.core.ruler.after('linkify', 'workspace-file-locations', (state) => {
  if (props.resolveFile === undefined) return false;
  for (const token of state.tokens) {
    if (token.type !== 'inline' || token.children === null) continue;
    const children = [];
    let insideLink = false;
    for (const child of token.children) {
      if (child.type === 'link_open') insideLink = true;
      if (child.type !== 'text' || insideLink) {
        children.push(child);
        if (child.type === 'link_close') insideLink = false;
        continue;
      }
      const pattern =
        /(^|[\s(])((?:(?:[\p{L}\p{N}_$@.-]+\/)+[\p{L}\p{N}_$.-]+|[\p{L}\p{N}_$@-]*\.[\p{L}\p{N}_$@.-]+):[1-9]\d*(?::[1-9]\d*)?)/gu;
      let cursor = 0;
      for (const match of child.content.matchAll(pattern)) {
        const index = match.index ?? 0;
        const prefix = match[1] ?? '';
        const location = match[2] ?? '';
        if (index > cursor) {
          const text = new state.Token('text', '', 0);
          text.content = child.content.slice(cursor, index);
          children.push(text);
        }
        if (prefix.length > 0) {
          const text = new state.Token('text', '', 0);
          text.content = prefix;
          children.push(text);
        }
        const open = new state.Token('link_open', 'a', 1);
        open.attrSet('href', location);
        const text = new state.Token('text', '', 0);
        text.content = location;
        children.push(open, text, new state.Token('link_close', 'a', -1));
        cursor = index + match[0].length;
      }
      if (cursor === 0) {
        children.push(child);
        continue;
      }
      if (cursor < child.content.length) {
        const text = new state.Token('text', '', 0);
        text.content = child.content.slice(cursor);
        children.push(text);
      }
    }
    token.children = children;
  }
  return false;
});

renderer.renderer.rules.link_open = (tokens, index, options, environment, self) => {
  const token = tokens[index]!;
  const href = String(token.attrGet('href') ?? '');
  if (!props.readOnlyPreview && (href === '' || href.startsWith('#')))
    return self.renderToken(tokens, index, options);
  const fileTarget = (props.resolveLink ?? props.resolveFile)?.(href);
  if (
    props.readOnlyPreview &&
    (fileTarget !== undefined || !/^(?:https?:\/\/|mailto:)/iu.test(href))
  ) {
    // Without a host file action, retain the label but don't expose a focusable link.
    const hrefIndex = token.attrIndex('href');
    if (hrefIndex >= 0) token.attrs?.splice(hrefIndex, 1);
  } else if (fileTarget !== undefined) {
    token.attrSet('href', '#');
    token.attrSet('data-workspace-file', fileTarget.path);
    if (fileTarget.line !== undefined)
      token.attrSet('data-workspace-line', String(fileTarget.line));
    if (fileTarget.column !== undefined)
      token.attrSet('data-workspace-column', String(fileTarget.column));
    if (fileTarget.heading !== undefined)
      token.attrSet('data-workspace-heading', fileTarget.heading);
  } else if (props.resolveLink && isLocalMarkdownReference(href)) {
    // An unresolved local path is not a browser route (often an API JSON error page).
    const hrefIndex = token.attrIndex('href');
    if (hrefIndex >= 0) token.attrs?.splice(hrefIndex, 1);
  } else if (/^sandbox:/iu.test(href)) {
    token.attrSet('href', '#');
  } else {
    token.attrSet('target', '_blank');
    token.attrSet('rel', 'noopener noreferrer');
  }
  return self.renderToken(tokens, index, options);
};
const defaultImageRenderer = renderer.renderer.rules.image;
renderer.renderer.rules.image = (tokens, index, options, environment, self) => {
  const token = tokens[index]!;
  const source = String(token.attrGet('src') ?? '');
  const label = self.renderInlineAsText(token.children ?? [], options, environment);
  if (props.imagesAsText) return renderer.utils.escapeHtml(label || source);
  const renderImage = (direct = false) => {
    const fullSource = String(token.attrGet('src') ?? '');
    if (direct && props.observeImage && props.deferImage?.(fullSource)) {
      token.attrs?.splice(token.attrIndex('src'), 1);
      token.attrSet('data-image-deferred', 'true');
    } else token.attrSet('src', props.thumbnailUrl?.(fullSource, direct) ?? fullSource);
    token.attrSet('data-image-source', fullSource);
    if (direct) token.attrSet('data-image-direct', 'true');
    token.attrSet('loading', 'lazy');
    const image = defaultImageRenderer?.(tokens, index, options, environment, self) ?? '';
    if (props.readOnlyPreview) return image;
    // Preserve explicit image links rather than nesting a button inside an anchor.
    for (let previous = index - 1; previous >= 0; previous -= 1) {
      if (tokens[previous]!.type === 'link_close') break;
      if (tokens[previous]!.type === 'link_open') return image;
    }
    const name = label || props.labels.imageAttachment;
    const accessibleLabel = renderer.utils.escapeHtml(props.labels.enlarge(name));
    return `<button type="button" class="agent-markdown-image" data-image-preview aria-label="${accessibleLabel}">${image}${imageIconSvg}</button>`;
  };
  if (/^(?:https?:\/\/|data:image\/)/iu.test(source)) return renderImage();
  if (props.readOnlyPreview) return renderer.utils.escapeHtml(label || source);
  const fileTarget = props.resolveFile?.(source);
  if (props.imageResourceUrl !== undefined) {
    if (fileTarget === undefined) return renderer.utils.escapeHtml(label || source);
    const resourceUrl = props.imageResourceUrl(fileTarget.path);
    if (!resourceUrl) return renderer.utils.escapeHtml(label || source);
    token.attrSet('src', resourceUrl);
    return renderImage(/\.gif$/iu.test(fileTarget.path));
  }
  if (fileTarget === undefined) {
    if (!/^sandbox:/iu.test(source)) return renderImage();
    return renderer.utils.escapeHtml(label || source);
  }
  if (!/^sandbox:/iu.test(source)) return renderImage();
  const lineAttribute =
    fileTarget.line === undefined
      ? ''
      : ` data-workspace-line="${renderer.utils.escapeHtml(String(fileTarget.line))}"`;
  const columnAttribute =
    fileTarget.column === undefined
      ? ''
      : ` data-workspace-column="${renderer.utils.escapeHtml(String(fileTarget.column))}"`;
  return `<a href="#" data-workspace-file="${renderer.utils.escapeHtml(fileTarget.path)}"${lineAttribute}${columnAttribute}>${renderer.utils.escapeHtml(label || fileTarget.path)}</a>`;
};

const markdownRoot = ref<HTMLElement>();
let codeActionButtons = new Set<HTMLButtonElement>();
let tooltipOwner: MarkdownTooltips | undefined;
const copyResetTimers = new Map<HTMLButtonElement, ReturnType<typeof setTimeout>>();
const gifThumbnails = new Map<HTMLImageElement, () => void>();
let imageObserver: typeof props.observeImage;

function imageStatus(event: Event) {
  const image = event.target;
  if (image instanceof HTMLImageElement && image.hasAttribute('data-image-source'))
    image.dataset.imageState = event.type === 'load' ? 'ready' : 'failed';
}

// Each binding belongs to its rendered node and the adapter that started it.
function syncGifThumbnails(): void {
  const nextObserver = props.observeImage;
  const images = new Set(
    markdownRoot.value?.querySelectorAll<HTMLImageElement>('img[data-image-deferred]') ?? []
  );
  for (const [image, release] of gifThumbnails) {
    if (imageObserver === nextObserver && images.has(image)) continue;
    release();
    gifThumbnails.delete(image);
    if (images.has(image)) {
      image.removeAttribute('src');
      delete image.dataset.imageState;
    }
  }
  imageObserver = nextObserver;
  if (!nextObserver) return;
  for (const image of images) {
    const source = image.dataset.imageSource;
    if (!source || gifThumbnails.has(image)) continue;
    let active = true;
    const release = nextObserver(
      image,
      source,
      (url) => {
        if (active) image.src = url;
      },
      () => {
        if (active) image.dataset.imageState = 'failed';
      }
    );
    gifThumbnails.set(image, () => {
      active = false;
      release();
    });
  }
}

// v-html buttons cannot use Vue directives; register only this rendered markdown's controls.
function syncCodeTooltips(): void {
  const nextOwner = props.tooltips;
  const nextButtons = new Set(
    markdownRoot.value?.querySelectorAll<HTMLButtonElement>(
      '[data-code-copy], [data-code-preview]'
    ) ?? []
  );
  for (const button of codeActionButtons) {
    if (tooltipOwner !== nextOwner || !nextButtons.has(button)) tooltipOwner?.remove(button);
    if (nextButtons.has(button)) continue;
    const timer = copyResetTimers.get(button);
    if (timer !== undefined) clearTimeout(timer);
    copyResetTimers.delete(button);
  }
  codeActionButtons = nextButtons;
  tooltipOwner = nextOwner;
  for (const button of codeActionButtons)
    tooltipOwner?.update(button, button.getAttribute('aria-label'));
}

onMounted(syncCodeTooltips);
onUpdated(syncCodeTooltips);
onMounted(syncGifThumbnails);
onUpdated(syncGifThumbnails);

const customFences = shallowRef<readonly { node: HTMLElement; key: number }[]>([]);
const fenceBindings = new WeakMap<HTMLElement, { node: HTMLElement; key: number }>();
let nextFenceKey = 0;
function syncCustomFences(): void {
  if (!props.acceptFence && customFences.value.length === 0) return;
  const nodes = [
    ...(markdownRoot.value?.querySelectorAll<HTMLElement>('[data-custom-fence]') ?? [])
  ];
  if (
    nodes.length === customFences.value.length &&
    nodes.every((node, i) => node === customFences.value[i]?.node)
  )
    return;
  // Replaced v-html nodes own new Teleports; never reuse a card mounted into detached HTML.
  customFences.value = nodes.map((node) => {
    const existing = fenceBindings.get(node);
    if (existing) return existing;
    const binding = { node, key: nextFenceKey++ };
    fenceBindings.set(node, binding);
    return binding;
  });
}
onMounted(syncCustomFences);
onUpdated(syncCustomFences);
onBeforeUnmount(() => {
  for (const release of gifThumbnails.values()) release();
  gifThumbnails.clear();
  for (const button of codeActionButtons) tooltipOwner?.remove(button);
  codeActionButtons.clear();
  for (const timer of copyResetTimers.values()) clearTimeout(timer);
  copyResetTimers.clear();
});

const attributes = [
  'data-code-block',
  'data-code-copy',
  'data-code-preview',
  'data-fence-preview',
  'data-fence-key',
  'data-fence-closed',
  'data-fence-pending',
  'data-custom-fence',
  'data-image-preview',
  'data-image-source',
  'data-image-direct',
  'data-image-deferred',
  'data-workspace-file',
  'data-workspace-line',
  'data-workspace-column',
  'data-workspace-heading'
];
const frame = computed<MarkdownFrame>((previous) => {
  if (props.streamingFences)
    return renderStreamingMarkdown(
      renderer,
      props.content,
      attributes,
      !props.readOnlyPreview,
      previous
    );
  const render = () => renderMarkdown(renderer, props.content, attributes, !props.readOnlyPreview);
  return { html: props.renderCached ? props.renderCached(render) : render() };
});
const html = computed(() => frame.value.html);

const diagrams = createStaticFencePreviews(
  'mermaid',
  () => props.labels.diagramPreview,
  async () => {
    const render = await loadMarkdownDiagramRenderer();
    return (source, root) => render(source, props.darkDiagrams, root);
  }
);
const formulas = createStaticFencePreviews(
  'math',
  () => props.labels.mathPreview,
  async () => {
    const { renderMarkdownMath } = await import('./util/markdown-math.js');
    return renderMarkdownMath;
  }
);
watch(
  [
    markdownRoot,
    html,
    () => props.previewFences,
    () => props.streamingFences,
    () => props.darkDiagrams,
    () => props.chartPaletteKey
  ],
  ([root, , enabled, streaming, dark, palette]) => {
    const target = enabled ? root : undefined;
    diagrams.sync(target, streaming === true, `${dark}:${palette ?? ''}`);
    formulas.sync(target, streaming === true);
  },
  { flush: 'post' }
);
onBeforeUnmount(() => {
  diagrams.dispose();
  formulas.dispose();
});

type InteractiveView = ReturnType<
  (typeof import('virtual:mar-interactive-preview-runtime'))['mountPreview']
>;
const interactivePreviews = new Map<
  HTMLElement,
  {
    source: string;
    phase: 'open' | 'closed' | 'incomplete';
    pending?: { line: number; prefix: string };
    view?: InteractiveView;
  }
>();
// Once loaded, dispatch replacement and final updates in this Vue flush.
// Awaiting another import would let an obsolete Blob factory run first.
let mount: (typeof import('virtual:mar-interactive-preview-runtime'))['mountPreview'] | undefined;
let interactiveSync = 0;
function clearInteractive() {
  interactiveSync++;
  for (const [block, { view }] of interactivePreviews) {
    view?.dispose();
    block.querySelector('.markdown-interactive')?.remove();
    delete block.dataset.fenceReady;
    delete block.dataset.fenceFailed;
    block.querySelector('pre')?.removeAttribute('hidden');
  }
  interactivePreviews.clear();
}
onBeforeUnmount(clearInteractive);
watch(
  [
    markdownRoot,
    html,
    () => props.previewFences,
    () => props.streamingFences,
    () => props.darkDiagrams,
    () => props.labels.chartPreview,
    () => props.interactiveFences,
    () => props.readOnlyPreview
  ],
  async ([root, , enabled, streaming, dark]) => {
    if (!root || !enabled || props.interactiveFences === false || props.readOnlyPreview) {
      clearInteractive();
      return;
    }
    const sync = ++interactiveSync;
    const blocks = [...root.querySelectorAll<HTMLElement>('[data-fence-preview="interactive"]')];
    for (const [block, { view }] of interactivePreviews) {
      if (blocks.includes(block)) continue;
      view?.dispose();
      interactivePreviews.delete(block);
    }
    // Compare the pending line only: preceding prose is not part of this session.
    let lines: string[] | undefined;
    const lineAt = (index: number) => (lines ??= props.content.split(/\r\n?|\n/))[index] ?? '';
    for (const block of blocks) {
      const body = block.querySelector('pre');
      if (!body) continue;
      const code = body.querySelector('code')?.textContent ?? '';
      const phase = block.hasAttribute('data-fence-closed')
        ? 'closed'
        : streaming
          ? 'open'
          : 'incomplete';
      const line = block.dataset.fencePending;
      const pending = phase === 'open' && line !== undefined;
      const source = pending ? code.slice(0, code.lastIndexOf('\n') + 1) : code;
      const previous = interactivePreviews.get(block);
      // A closed snapshot terminates its session. Only label and theme
      // changes may reuse it; edits and reopening own a fresh React root.
      const extendsSource =
        previous &&
        (previous.phase === 'open'
          ? source.startsWith(previous.source) &&
            (!previous.pending || lineAt(previous.pending.line).startsWith(previous.pending.prefix))
          : phase === previous.phase && source === previous.source);
      let view = previous?.view;
      if (previous && !extendsSource) {
        // A replacement may suspend on its first import. A reverted snapshot
        // must not reuse the fallback record whose DOM flags we just reset.
        interactivePreviews.delete(block);
        view?.dispose();
        block.querySelector('.markdown-interactive')?.remove();
        delete block.dataset.fenceReady;
        delete block.dataset.fenceFailed;
        body.hidden = false;
        view = undefined;
      } else if (previous && !view && source === previous.source && phase === previous.phase)
        continue;
      function fallback() {
        const failed = interactivePreviews.get(block);
        if (failed) delete failed.view;
        block.querySelector('.markdown-interactive')?.remove();
        delete block.dataset.fenceReady;
        block.dataset.fenceFailed = '';
        block.querySelector('pre')?.removeAttribute('hidden');
      }
      if (phase === 'incomplete' || (phase === 'closed' && !source.trim())) {
        interactivePreviews.set(block, { source, phase });
        view?.dispose();
        fallback();
        continue;
      }
      if (!source.trim()) continue;
      // Empty and incomplete history must not wait for the React bundle.
      if (!mount) {
        try {
          ({ mountPreview: mount } = await import('virtual:mar-interactive-preview-runtime'));
        } catch {
          if (sync === interactiveSync)
            for (const target of blocks) target.dataset.fenceFailed = '';
          return;
        }
        if (sync !== interactiveSync) return;
      }
      delete block.dataset.fenceFailed;
      if (!view) {
        const holder = document.createElement('div');
        holder.className = 'markdown-interactive';
        holder.dataset.fenceView = '';
        block.append(holder);
        view = mount(
          holder,
          (revealGroups) => {
            block.dataset.fenceReady = '';
            block.querySelector('pre')?.setAttribute('hidden', '');
            if (streaming) revealFirstFrame(holder, revealGroups);
          },
          fallback
        );
      }
      interactivePreviews.set(block, {
        source,
        phase,
        view,
        ...(pending ? { pending: { line: Number(line), prefix: lineAt(Number(line)) } } : {})
      });
      view.update(source, phase === 'closed', dark === true, props.labels.chartPreview);
    }
  },
  { flush: 'post' }
);

async function onCopyClick(event: MouseEvent): Promise<void> {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const button = target.closest<HTMLButtonElement>('[data-code-copy]');
  if (button === null) return;
  event.preventDefault();
  const code = button.closest('[data-code-block]')?.querySelector('pre code');
  const text = code?.textContent ?? '';
  try {
    if (navigator.clipboard?.writeText === undefined) throw new Error('CLIPBOARD_UNAVAILABLE');
    await navigator.clipboard.writeText(text);
    if (!codeActionButtons.has(button)) return;
    const previous = copyResetTimers.get(button);
    if (previous !== undefined) clearTimeout(previous);
    button.dataset.copied = 'true';
    button.setAttribute('aria-label', props.labels.copiedCode);
    tooltipOwner?.update(button, props.labels.copiedCode);
    copyResetTimers.set(
      button,
      setTimeout(() => {
        delete button.dataset.copied;
        button.setAttribute('aria-label', props.labels.copyCode);
        tooltipOwner?.update(button, props.labels.copyCode);
        copyResetTimers.delete(button);
      }, 500)
    );
  } catch {
    emit('copy-failed');
  }
}

function onMarkdownClick(event: MouseEvent): void {
  if (openMarkdownHeadingLink(event, markdownRoot.value)) return;
  if (event.target instanceof Element) {
    const preview = event.target
      .closest('[data-code-preview]')
      ?.closest<HTMLElement>('[data-code-block]');
    if (preview) {
      const kind = preview.dataset.fencePreview;
      const closed = preview.hasAttribute('data-fence-closed');
      const source = preview.querySelector('pre code')?.textContent;
      if (
        props.previewFences &&
        !props.readOnlyPreview &&
        closed &&
        (kind === 'mermaid' || (kind === 'interactive' && props.interactiveFences !== false)) &&
        source !== null &&
        source !== undefined
      )
        emit('open-fence-preview', { kind, source });
      return;
    }
    const image = event.target.closest('[data-image-preview]')?.querySelector('img');
    const source = image?.getAttribute('data-image-source');
    if (source) {
      event.preventDefault();
      emit('open-image', {
        name: image?.alt || props.labels.imageAttachment,
        previewUrl: source,
        direct: image?.getAttribute('data-image-direct') === 'true'
      });
      return;
    }
  }
  onLinkClick(event);
  void onCopyClick(event);
}

function onLinkClick(event: MouseEvent): void {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const link = target.closest<HTMLAnchorElement>('a[data-workspace-file]');
  const path = link?.dataset.workspaceFile;
  if (path === undefined) {
    const href = target.closest<HTMLAnchorElement>('a[href]')?.getAttribute('href');
    if (
      !event.defaultPrevented &&
      event.button === 0 &&
      href &&
      /^https?:\/\//iu.test(href) &&
      props.openUrl?.(href, event.ctrlKey || event.metaKey)
    )
      event.preventDefault();
    return;
  }
  event.preventDefault();
  const parsedLine = Number(link?.dataset.workspaceLine);
  const parsedColumn = Number(link?.dataset.workspaceColumn);
  emit(
    'open-file',
    path,
    Number.isSafeInteger(parsedLine) && parsedLine > 0 ? parsedLine : undefined,
    Number.isSafeInteger(parsedColumn) && parsedColumn > 0 ? parsedColumn : undefined,
    event.ctrlKey || event.metaKey,
    link?.dataset.workspaceHeading
  );
}
</script>

<template>
  <div
    ref="markdownRoot"
    class="agent-markdown mar-code-syntax"
    :style="contentRevealStyle"
    :data-fence-previews="previewFences ? '' : undefined"
    :data-streaming-fences="streamingFences ? '' : undefined"
    :data-interactive-disabled="interactiveFences === false || readOnlyPreview ? '' : undefined"
    :data-fence-page-enabled="previewFences && !readOnlyPreview ? '' : undefined"
    v-bind="$attrs"
    v-markdown="frame"
    @load.capture="imageStatus"
    @error.capture="imageStatus"
    @click="onMarkdownClick"
  ></div>
  <Teleport v-for="fence in customFences" :key="fence.key" :to="fence.node">
    <slot name="fence" :source="fence.node.dataset.customFence ?? ''" />
  </Teleport>
</template>

<style scoped>
/* The conversation owns the reading width; prose must fill the available row. */
.agent-markdown {
  --markdown-copy-size: var(--mar-utility-control-size, 1.5rem);
  min-width: 0;
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-body);
  line-height: 1.75;
  overflow-wrap: anywhere;
}

.agent-markdown :deep(> :first-child) {
  margin-top: 0;
}

.agent-markdown :deep(:is(img, svg)) {
  max-width: 100%;
  height: auto;
}

.agent-markdown :deep(.agent-markdown-image) {
  display: inline-flex;
  max-width: min(160px, 100%);
  max-height: 120px;
  padding: 0;
  overflow: hidden;
  border: 0;
  border-radius: 6px;
  background: transparent;
  vertical-align: middle;
  cursor: pointer;
}

.agent-markdown :deep(img) {
  display: inline-block;
  box-sizing: border-box;
  width: auto;
  height: auto;
  max-width: min(160px, 100%);
  max-height: 120px;
  border-radius: 6px;
  object-fit: contain;
}

.agent-markdown :deep(.agent-markdown-image > svg) {
  display: none;
}

.agent-markdown :deep(.agent-markdown-image > img[data-image-state='failed']) {
  display: none;
}

.agent-markdown :deep(.agent-markdown-image > img[data-image-state='failed'] + svg) {
  display: block;
  width: 1.25rem;
  height: 1.25rem;
  color: var(--mar-text-secondary);
}

.agent-markdown :deep(> :last-child),
.agent-markdown[data-fence-previews]:not([data-interactive-disabled])
  :deep(> :has(+ [data-fence-preview]:last-child:not([data-fence-ready], [data-fence-failed]))),
.agent-markdown[data-fence-previews][data-interactive-disabled]
  :deep(
    > :has(
      + [data-fence-preview]:last-child:not(
          [data-fence-preview='interactive'],
          [data-fence-ready],
          [data-fence-failed]
        )
    )
  ) {
  margin-bottom: 0;
}

.agent-markdown :deep(p) {
  margin: 0 0 0.65rem;
}

.agent-markdown :deep(> p:has(+ :is(ul, ol))) {
  margin-block-end: 0.35rem;
}

.agent-markdown :deep(strong) {
  font-weight: 700;
  font-synthesis: weight;
}

.agent-markdown[data-reply] {
  --reply-detail-size: calc(var(--mar-font-size-body) * 13 / 14);
}

/* Accent prose only; headings and links keep their own hierarchy. */
.agent-markdown[data-reply] :deep(:is(p, li, .task-list-item label) > strong) {
  color: var(--mar-reply-emphasis);
  font-weight: 600;
}

.agent-markdown[data-reply] :deep(:is(h1, h2, h3, h4, h5, h6)) {
  color: var(--mar-reply-heading);
}

.agent-markdown[data-reply] :deep(.agent-markdown-code[data-plain-text]) {
  background: var(--mar-reply-code-bg);
}

.agent-markdown :deep(:is(h1, h2, h3, h4, h5, h6)) {
  margin: 1.25rem 0 0.5rem;
  color: var(--mar-text-primary);
  font-weight: 700;
  font-synthesis: weight;
  line-height: 1.45;
  text-wrap: balance;
}

.agent-markdown :deep(:is(h1, h2, h3, h4, h5, h6) + :is(table, .agent-markdown-code, ol, ul)) {
  margin-top: 0.4rem;
}

.agent-markdown :deep(h1) {
  margin-block: 1.35rem 0.6rem;
  font-size: calc(var(--mar-markdown-heading-base, 1rem) * 1.125);
}

.agent-markdown :deep(h2) {
  font-size: var(--mar-markdown-heading-base, 1rem);
}

.agent-markdown :deep(h3) {
  margin-block: 1.05rem 0.35rem;
  font-weight: 600;
  font-size: calc(var(--mar-markdown-heading-base, 1rem) * 0.9375);
}

.agent-markdown :deep(h4),
.agent-markdown :deep(h5),
.agent-markdown :deep(h6) {
  margin-block: 0.85rem 0.25rem;
  font-weight: 600;
  font-size: inherit;
}

.agent-markdown :deep(ul),
.agent-markdown :deep(ol) {
  margin: 0.45rem 0 0.6rem;
  padding-left: 1.35rem;
}

.agent-markdown :deep(li > :is(ol, ul)) {
  margin-top: 0.25em;
}

.agent-markdown :deep(li + li) {
  margin-top: 0.35em;
}

.agent-markdown :deep(li::marker) {
  color: var(--mar-text-secondary);
}

.agent-markdown :deep(li > :last-child) {
  margin-bottom: 0;
}

.agent-markdown :deep(.task-list-item) {
  list-style: none;
}

.agent-markdown :deep(.task-list-item-checkbox) {
  font: inherit;
  inline-size: 1em;
  block-size: 1em;
  margin: 0;
  margin-inline: -1.5em 0.25em;
  accent-color: var(--mar-reply-emphasis, var(--mar-link-text));
  vertical-align: -0.1em;
  pointer-events: none;
}

.agent-markdown :deep(blockquote) {
  margin: 0.6rem 0;
  font-size: var(--reply-detail-size, inherit);
  border-inline-start: 2px solid var(--mar-border-medium);
  color: var(--mar-text-secondary);
  padding: 0.1rem 0.6rem;
}

.agent-markdown :deep(blockquote > :first-child) {
  margin-top: 0;
}

.agent-markdown :deep(blockquote > :last-child) {
  margin-bottom: 0;
}

.agent-markdown :deep(table) {
  --table-rule: 1px solid color-mix(in srgb, var(--mar-conversation-table-border) 70%, transparent);
  display: block;
  width: max-content;
  max-width: 100%;
  overflow-x: auto;
  margin: 0.8rem 0;
  font-size: var(--reply-detail-size, calc(1em * 13 / 14));
  line-height: 1.6;
  border: var(--table-rule);
  border-radius: 6px;
  border-spacing: 0;
  border-collapse: separate;
}

.agent-markdown :deep(th),
.agent-markdown :deep(td) {
  min-width: 6.25em;
  border-bottom: var(--table-rule);
  padding: 6px 12px;
  text-align: left;
  vertical-align: top;
  /* Tables own horizontal overflow; do not split identifiers to fit the row. */
  overflow-wrap: normal;
}

.agent-markdown :deep(.markdown-cell) {
  /* Let the cell align the whole wrapping box, without baseline space below it. */
  display: inline-block;
  vertical-align: top;
  width: max-content;
  min-width: min-content;
  max-width: min(24em, 65vw);
}

.agent-markdown :deep(th) {
  background: color-mix(in srgb, var(--mar-conversation-table-header), var(--mar-link-text) 4%);
  color: var(--mar-text-primary);
  font-weight: 600;
}

.agent-markdown :deep(tr:last-child td) {
  border-bottom: 0;
}

.agent-markdown :deep(:not(pre) > code) {
  font-family: inherit;
  border-radius: var(--mar-radius-marker);
  background: color-mix(in srgb, var(--mar-conversation-code), var(--mar-text-primary) 8%);
  padding: 0.04em 0.22em;
  color: var(--mar-text-primary);
  font-size: var(--reply-detail-size, 0.94em);
  word-break: normal;
  box-decoration-break: clone;
  -webkit-box-decoration-break: clone;
}

.agent-markdown :deep(table code) {
  font-size: inherit;
}

.agent-markdown :deep(table code),
.agent-markdown :deep(a[href] > code) {
  background: transparent;
  padding: 0;
  color: inherit;
}

.agent-markdown :deep(pre) {
  margin: 0.8rem 0;
  font-size: inherit;
  border: 1px solid var(--mar-border-default);
  border-radius: 6px;
  background: var(--mar-fill-subtle);
  padding: 0.75rem 0.85rem;
  overflow: auto;
  white-space: pre;
  word-break: normal;
}

.agent-markdown :deep(pre code) {
  display: block;
  padding: 0;
  background: transparent;
  color: var(--mar-text-primary);
  font-size: var(--reply-detail-size, 0.94em);
  line-height: 1.6;
  word-break: normal;
}

.agent-markdown :deep(hr) {
  margin: 1rem 0;
  border: 0;
  border-top: 1px solid var(--mar-conversation-process-border);
}

.agent-markdown :deep(a[href]) {
  color: var(--mar-link-text);
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}

@media (hover: hover) {
  .agent-markdown :deep(a[href]:hover) {
    color: var(--mar-link-hover);
  }
}

.agent-markdown :deep(.task-list-item label) {
  display: inline;
  color: inherit;
  font: inherit;
}

.agent-markdown :deep(s) {
  text-decoration-color: var(--mar-text-secondary);
}

.agent-markdown :deep(.agent-markdown-code) {
  --markdown-code-radius: 8px;
  margin: 0.8rem 0;
  min-width: 0;
  border: 1px solid var(--mar-conversation-process-border);
  border-radius: var(--markdown-code-radius);
  background: var(--mar-fill-subtle);
}

.agent-markdown :deep(.agent-markdown-code-header) {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 2px 0.5rem 2px 0.75rem;
  border-radius: calc(var(--markdown-code-radius) - 1px) calc(var(--markdown-code-radius) - 1px) 0 0;
  background: color-mix(in srgb, var(--mar-text-primary) 2%, transparent);
  color: var(--mar-text-secondary);
  font-size: var(--mar-font-size-meta);
  line-height: 1.5;
}

.agent-markdown :deep([data-plain-text] > .agent-markdown-code-header) {
  background: transparent;
}

.agent-markdown :deep(.agent-markdown-code-language) {
  font-family: var(--mar-font-mono);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.agent-markdown :deep(.agent-markdown-code-actions) {
  display: flex;
  gap: 0.125rem;
}

.agent-markdown:not([data-fence-page-enabled]) :deep([data-code-preview]),
.agent-markdown :deep([data-code-block]:not([data-fence-closed]) [data-code-preview]),
.agent-markdown[data-interactive-disabled]
  :deep([data-fence-preview='interactive'] [data-code-preview]) {
  display: none;
}

.agent-markdown :deep(.agent-markdown-code > pre) {
  margin: 0;
  padding: 0.5rem 0.75rem;
  border: 0;
  border-radius: 0 0 calc(var(--markdown-code-radius) - 1px) calc(var(--markdown-code-radius) - 1px);
  background: transparent;
}

.agent-markdown[data-fence-previews]
  :deep(
    [data-fence-preview]:not(
      [data-fence-preview='interactive'],
      [data-fence-ready],
      [data-fence-failed]
    )
  ),
.agent-markdown[data-fence-previews]:not([data-interactive-disabled])
  :deep([data-fence-preview='interactive']:not([data-fence-ready], [data-fence-failed])) {
  /* Keep the preview measurable at the intended width without displaying an empty block. */
  block-size: 0;
  margin: 0;
  border: 0;
  overflow: hidden;
  visibility: hidden;

  & > :is(pre, .agent-markdown-code-header) {
    display: none;
  }
}

.agent-markdown :deep(.agent-markdown-code:has(> pre[hidden])) {
  position: relative;
  border: 0;
  background: transparent;
}

.agent-markdown :deep(.agent-markdown-code:has(> pre[hidden]) > .agent-markdown-code-header) {
  /* Always-visible actions stay in flow so they cannot cover the preview. */
  justify-content: flex-end;
  padding: 0;
  border: 0;
  background: transparent;
  pointer-events: none;
}

.agent-markdown :deep(.agent-markdown-code:has(> pre[hidden]) .agent-markdown-code-language) {
  display: none;
}

.agent-markdown :deep(.agent-markdown-code:has(> pre[hidden]) .agent-markdown-code-action) {
  pointer-events: auto;
}

.agent-markdown :deep(.agent-markdown-code:has(> pre[hidden]) > pre) {
  display: none;
}

@media (hover: hover) and (pointer: fine) {
  .agent-markdown :deep(.agent-markdown-code:has(> pre[hidden]) > .agent-markdown-code-header) {
    position: absolute;
    inset-block-start: 0;
    inset-inline-end: 0;
    z-index: 1;
  }

  .agent-markdown :deep([data-fence-ready] > .markdown-interactive) {
    /* Keep the overlaid actions outside the chart's interactive surface. */
    padding-block-start: var(--markdown-copy-size);
  }

  .agent-markdown
    :deep(
      .agent-markdown-code:has(> pre[hidden]):not(:hover, :focus-within) .agent-markdown-code-action
    ) {
    opacity: 0;
    pointer-events: none;
  }
}

.agent-markdown
  :deep(.agent-markdown-code > :is(.markdown-mermaid, .markdown-math, .markdown-interactive)) {
  overflow: auto;
}

@keyframes agent-markdown-fence-reveal {
  from {
    opacity: var(--mar-content-start);
  }

  to {
    opacity: 1;
  }
}

@media (prefers-reduced-motion: no-preference) {
  .agent-markdown :deep([data-fence-ready] > [data-streaming-reveal]) {
    animation: agent-markdown-fence-reveal var(--mar-content-motion) both;
  }
  .agent-markdown
    :deep([data-fence-ready] > :is(.markdown-math, .markdown-mermaid)[data-streaming-reveal]) {
    animation-duration: 560ms;
  }
}

.agent-markdown :deep(.agent-markdown-code > .markdown-mermaid) {
  text-align: center;
}

.agent-markdown :deep(.markdown-mermaid > svg) {
  max-width: 100%;
  height: auto;
}

/* Open prefixes keep their natural scale. Closing the fence activates the soft
   height budget; fitting the reading column always takes precedence. */
.agent-markdown[data-reply]:not([data-streaming-fences]) :deep(.markdown-mermaid > svg),
.agent-markdown[data-reply] :deep([data-fence-closed] > .markdown-mermaid > svg) {
  width: min(
    100%,
    clamp(
      var(--diagram-width) * 0.8,
      var(--mar-reply-viewport-height, 100dvh) * 0.65 * var(--diagram-ratio),
      var(--diagram-width)
    )
  );
}

.agent-markdown[data-reply] :deep(.markdown-interactive) {
  max-inline-size: 720px;
  margin-inline: auto;
  --mar-interactive-max-height: none;
}

.agent-markdown :deep(.markdown-math > .katex-display) {
  /* Center short formulas without clipping the start of a wide formula on narrow screens. */
  inline-size: max-content;
  min-inline-size: 100%;
}

/* Standalone hosts may not load the shared icon button reset. */
.agent-markdown :deep(:where(.agent-markdown-code-action)) {
  background: transparent;
  border: 0;
}

.agent-markdown :deep(.agent-markdown-code-action) {
  display: inline-flex;
  flex: none;
  width: var(--markdown-copy-size);
  height: var(--markdown-copy-size);
  align-items: center;
  justify-content: center;
  padding: 0;
  border-radius: var(--mar-radius-control);
  transition: color 0.12s ease;
}

@media (prefers-reduced-motion: reduce) {
  .agent-markdown :deep(.agent-markdown-code-action) {
    transition: none;
  }
}

.agent-markdown :deep(.agent-markdown-code-icon) {
  width: 1em;
  height: 1em;
}

.agent-markdown :deep(.agent-markdown-code-icon--check),
.agent-markdown
  :deep(.agent-markdown-code-copy[data-copied='true'] .agent-markdown-code-icon--copy) {
  display: none;
}

.agent-markdown
  :deep(.agent-markdown-code-copy[data-copied='true'] .agent-markdown-code-icon--check) {
  display: block;
}

.agent-markdown
  :deep(pre code :is(.hljs-keyword, .hljs-name, .hljs-selector-tag, .hljs-meta .hljs-keyword)) {
  color: var(--mar-editor-keyword);
}

.agent-markdown :deep(pre code :is(.hljs-variable, .hljs-template-variable)) {
  color: var(--mar-editor-variable);
}

.agent-markdown :deep(pre code :is(.hljs-attr, .hljs-attribute, .hljs-property)) {
  color: var(--mar-editor-property);
}

.agent-markdown :deep(pre code :is(.hljs-title, .hljs-title.function_)) {
  color: var(--mar-editor-function);
}

.agent-markdown :deep(pre code :is(.hljs-type, .hljs-built_in, .hljs-title.class_)) {
  color: var(--mar-editor-type);
}

.agent-markdown :deep(pre code :is(.hljs-string, .hljs-meta .hljs-string)) {
  color: var(--mar-editor-string);
}

.agent-markdown :deep(pre code :is(.hljs-number, .hljs-literal, .hljs-symbol, .hljs-bullet)) {
  color: var(--mar-editor-number);
}

.agent-markdown :deep(pre code :is(.hljs-comment, .hljs-quote, .hljs-doctag)) {
  color: var(--mar-editor-comment);
}

.agent-markdown :deep(pre code .hljs-regexp) {
  color: var(--mar-editor-regexp);
}

.agent-markdown :deep(pre code :is(.hljs-operator, .hljs-punctuation, .hljs-subst)) {
  color: var(--mar-editor-operator);
}

.agent-markdown :deep(pre code .hljs-section) {
  color: var(--mar-editor-heading);
}

.agent-markdown :deep(pre code .hljs-link) {
  color: var(--mar-editor-link);
}

.agent-markdown :deep(pre code .hljs-emphasis) {
  font-style: italic;
}

.agent-markdown :deep(pre code .hljs-strong) {
  font-weight: 600;
}
</style>
