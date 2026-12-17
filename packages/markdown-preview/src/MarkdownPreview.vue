<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { loadMarkdownDiagramRenderer, mermaidCodeSelector } from './util/markdown-diagram.js';
import {
  createMarkdownRenderer,
  isLocalMarkdownReference,
  openMarkdownHeadingLink,
  renderMarkdown
} from './util/markdown-renderer.js';

// Renders supplied text and owns diagram tasks. The host owns resource resolution and its lifetime.
const props = withDefaults(
  defineProps<{
    readonly content: string;
    readonly resolveLink?: ((target: string) => string | undefined) | undefined;
    readonly resolveResource?: ((target: string) => string | undefined) | undefined;
    readonly standardStyle?: boolean;
    readonly active?: boolean;
    readonly signal?: AbortSignal | undefined;
  }>(),
  { active: true }
);
const emit = defineEmits<{
  rendered: [];
  'open-file': [path: string, external: boolean];
}>();
const root = ref<HTMLElement>();
let renderSequence = 0;

const renderer = createMarkdownRenderer();
renderer.renderer.rules.link_open = (tokens, index, options, environment, self) => {
  const token = tokens[index]!;
  const target = String(token.attrGet('href') ?? '');
  // A bare fragment addresses this document, not the host file resolver.
  if (target === '' || target.startsWith('#')) return self.renderToken(tokens, index, options);
  const path = props.resolveLink?.(target);
  if (path !== undefined) {
    token.attrSet('href', '#');
    token.attrSet('data-workspace-file', path);
  } else if (props.resolveLink && isLocalMarkdownReference(target)) {
    const hrefIndex = token.attrIndex('href');
    if (hrefIndex >= 0) token.attrs?.splice(hrefIndex, 1);
  } else token.attrSet('target', '_blank');
  token.attrSet('rel', 'noopener noreferrer');
  return self.renderToken(tokens, index, options);
};
renderer.renderer.rules.image = (tokens, index, options, environment, self) => {
  const token = tokens[index]!;
  const target = String(token.attrGet('src') ?? '');
  const resource = props.resolveResource?.(target);
  if (resource !== undefined) token.attrSet('src', resource);
  else if (!isExternalMarkdownImageUrl(target)) token.attrSet('src', '');
  return self.renderToken(tokens, index, options);
};

const html = computed(() => renderMarkdown(renderer, props.content, ['data-workspace-file'], true));

function isExternalMarkdownImageUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

function isCurrent(sequence: number, signal: AbortSignal | undefined): boolean {
  return sequence === renderSequence && signal?.aborted !== true && props.signal === signal;
}

watch(
  [html, () => props.signal, () => props.active],
  async ([, signal], _previous, onCleanup) => {
    const sequence = ++renderSequence;
    const invalidate = () => {
      if (sequence === renderSequence) renderSequence += 1;
    };
    signal?.addEventListener('abort', invalidate, { once: true });
    onCleanup(() => {
      signal?.removeEventListener('abort', invalidate);
      invalidate();
    });

    await nextTick();
    if (!isCurrent(sequence, signal)) return;
    const element = root.value;
    if (element === undefined) return;
    const diagrams = element.querySelectorAll<HTMLElement>(mermaidCodeSelector);
    if (props.active === false || diagrams.length === 0) {
      emit('rendered');
      return;
    }

    try {
      const renderDiagram = await loadMarkdownDiagramRenderer();
      if (!isCurrent(sequence, signal)) return;
      for (const code of diagrams) {
        if (!isCurrent(sequence, signal)) return;
        const pre = code.closest('pre');
        if (pre === null) continue;
        const holder = document.createElement('div');
        holder.className = 'markdown-mermaid';
        try {
          const diagram = await renderDiagram(code.textContent ?? '');
          if (!isCurrent(sequence, signal)) return;
          holder.append(diagram);
        } catch {
          if (!isCurrent(sequence, signal)) return;
          holder.classList.add('markdown-mermaid-error');
          holder.textContent = code.textContent ?? '';
        }
        if (!isCurrent(sequence, signal) || !element.contains(pre)) return;
        pre.replaceWith(holder);
      }
      if (isCurrent(sequence, signal)) emit('rendered');
    } catch {
      // Mermaid is optional; its source fences are already readable.
      if (isCurrent(sequence, signal)) emit('rendered');
    }
  },
  { immediate: true, flush: 'sync' }
);

function onClick(event: MouseEvent): void {
  if (openMarkdownHeadingLink(event, root.value)) return;
  const link =
    event.target instanceof Element
      ? event.target.closest<HTMLAnchorElement>('a[data-workspace-file]')
      : null;
  const path = link?.dataset.workspaceFile;
  if (path === undefined || props.signal?.aborted) return;
  event.preventDefault();
  emit('open-file', path, event.ctrlKey || event.metaKey);
}
</script>

<template>
  <article
    ref="root"
    class="markdown-file-preview"
    :class="{ 'markdown-body': standardStyle }"
    v-html="html"
    @click="onClick"
  />
</template>

<style scoped>
.markdown-file-preview:not(.markdown-body) {
  min-width: 0;
  max-inline-size: 52em;
  margin-inline: auto;
  color: var(--mar-text-primary);
  font-size: 0.9375rem;
  line-height: 1.75;
  overflow-wrap: anywhere;
}

.markdown-file-preview:not(.markdown-body) :deep(:is(h1, h2, h3, h4, h5, h6)) {
  margin: 1.5em 0 0.625em;
  font-weight: 600;
  line-height: 1.35;
  text-wrap: balance;
}

.markdown-file-preview:not(.markdown-body) :deep(h1) {
  font-size: 1.625em;
}

.markdown-file-preview:not(.markdown-body) :deep(h2) {
  font-size: 1.25em;
}

.markdown-file-preview:not(.markdown-body) :deep(h3) {
  font-size: 1.125em;
}

.markdown-file-preview:not(.markdown-body) :deep(:is(p, ul, ol)) {
  margin-block: 0.75em;
}

.markdown-file-preview:not(.markdown-body) :deep(:is(ul, ol)) {
  padding-inline-start: 1.6em;
}

.markdown-file-preview:not(.markdown-body) :deep(li > :is(ul, ol)) {
  margin-block: 0;
}

.markdown-file-preview:not(.markdown-body) :deep(> :first-child) {
  margin-top: 0;
}

.markdown-file-preview:not(.markdown-body) :deep(> :last-child),
.markdown-file-preview:not(.markdown-body) :deep(blockquote > :last-child) {
  margin-bottom: 0;
}

.markdown-file-preview:not(.markdown-body) :deep(blockquote) {
  margin: 0.8rem 0;
  border-inline-start: 3px solid var(--mar-border-default);
  color: var(--mar-text-secondary);
  padding-inline-start: 1em;
}

.markdown-file-preview:not(.markdown-body) :deep(blockquote > :first-child) {
  margin-top: 0;
}

.markdown-file-preview:not(.markdown-body) :deep(:not(pre) > code) {
  border-radius: var(--mar-radius-marker);
  background: var(--mar-conversation-code);
  padding: 0.08rem 0.25rem;
  color: var(--mar-text-primary);
  font: 0.9em var(--mar-font-mono);
  word-break: normal;
  box-decoration-break: clone;
  -webkit-box-decoration-break: clone;
}

.markdown-file-preview:not(.markdown-body) :deep(a > code) {
  color: inherit;
}

.markdown-file-preview:not(.markdown-body) :deep(pre) {
  overflow: auto;
  min-height: 0;
  margin: 1em 0;
  padding: 1em 1.125em;
  border: 1px solid var(--mar-border-subtle);
  border-radius: var(--mar-radius-control);
  background: var(--mar-conversation-code);
  box-shadow: none;
  font: 0.9em/1.6 var(--mar-font-mono);
  white-space: pre;
  word-break: normal;
}

.markdown-file-preview:not(.markdown-body) :deep(pre code) {
  font: inherit;
  color: var(--mar-text-primary);
  word-break: normal;
}

.markdown-file-preview:not(.markdown-body) :deep(table) {
  display: block;
  width: fit-content;
  max-width: 100%;
  margin-block: 1em;
  overflow: auto;
  overflow-wrap: normal;
  border-collapse: collapse;
  font-size: 0.9375em;
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
}

.markdown-file-preview:not(.markdown-body) :deep(th),
.markdown-file-preview:not(.markdown-body) :deep(td) {
  border-block-end: 1px solid var(--mar-border-subtle);
  padding: 0.55em clamp(0.5em, 2vw, 1em);
  vertical-align: top;
}

.markdown-file-preview:not(.markdown-body) :deep(th) {
  background: var(--mar-fill-muted);
  font-weight: 600;
  text-align: start;
}

.markdown-file-preview:not(.markdown-body) :deep(img),
.markdown-file-preview:not(.markdown-body) :deep(svg) {
  max-width: 100%;
  height: auto;
}

.markdown-file-preview:not(.markdown-body) :deep(.task-list-item) {
  list-style: none;
}

.markdown-file-preview:not(.markdown-body) :deep(.task-list-item-checkbox) {
  font: inherit;
  inline-size: 1em;
  block-size: 1em;
  margin: 0;
  margin-inline: -1.5em 0.25em;
  vertical-align: -0.1em;
}

.markdown-file-preview :deep(.task-list-item-checkbox) {
  accent-color: var(--mar-reply-emphasis, var(--mar-link-text));
}

.markdown-file-preview :deep(.task-list-item label) {
  display: inline;
  color: inherit;
  font: inherit;
}

.markdown-file-preview.markdown-body :deep(code) {
  color: inherit;
}

.markdown-file-preview :deep(.markdown-mermaid) {
  overflow: auto;
  padding: 0.75rem 0;
  text-align: center;
}
.markdown-file-preview :deep(.markdown-mermaid-error) {
  white-space: pre-wrap;
  text-align: left;
  color: var(--mar-color-danger-text);
}
</style>
