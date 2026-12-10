<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue';
import {
  createMarkdownRenderer,
  isLocalMarkdownReference,
  openMarkdownHeadingLink,
  renderMarkdown,
  sanitizeMarkdownDiagram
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
const diagramPrefix = useId();
let mermaidSequence = 0;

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
    const diagrams = element.querySelectorAll<HTMLElement>('code.language-mermaid');
    if (props.active === false || diagrams.length === 0) {
      emit('rendered');
      return;
    }

    try {
      const { default: mermaid } = await import('mermaid');
      if (!isCurrent(sequence, signal)) return;
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', htmlLabels: false });
      for (const code of diagrams) {
        if (!isCurrent(sequence, signal)) return;
        const pre = code.closest('pre');
        if (pre === null) continue;
        const holder = document.createElement('div');
        holder.className = 'markdown-mermaid';
        try {
          const rendered = await mermaid.render(
            `mar-mermaid-${diagramPrefix}-${++mermaidSequence}`,
            code.textContent ?? ''
          );
          if (!isCurrent(sequence, signal)) return;
          holder.innerHTML = sanitizeMarkdownDiagram(rendered.svg);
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
  color: var(--mar-text-primary);
  line-height: 1.75;
  overflow-wrap: anywhere;
}

.markdown-file-preview:not(.markdown-body) :deep(> :first-child) {
  margin-top: 0;
}

.markdown-file-preview:not(.markdown-body) :deep(> :last-child),
.markdown-file-preview:not(.markdown-body) :deep(blockquote > :last-child) {
  margin-bottom: 0;
}

.markdown-file-preview:not(.markdown-body) :deep(h1),
.markdown-file-preview:not(.markdown-body) :deep(h2),
.markdown-file-preview:not(.markdown-body) :deep(h3) {
  margin: 1.2rem 0 0.55rem;
  line-height: 1.3;
}

.markdown-file-preview:not(.markdown-body) :deep(blockquote) {
  margin: 0.8rem 0;
  border-left: 3px solid var(--mar-border-medium);
  border-radius: 0 5px 5px 0;
  background: var(--mar-fill-subtle);
  color: var(--mar-text-primary);
  padding: 0.6rem 0.8rem;
}

.markdown-file-preview:not(.markdown-body) :deep(blockquote > :first-child) {
  margin-top: 0;
}

.markdown-file-preview:not(.markdown-body) :deep(:not(pre) > code) {
  border-radius: 3px;
  background: var(--mar-conversation-code);
  padding: 0.08rem 0.25rem;
  color: var(--mar-text-primary);
  font-size: var(--mar-font-size-meta);
  word-break: normal;
  box-decoration-break: clone;
  -webkit-box-decoration-break: clone;
}

.markdown-file-preview:not(.markdown-body) :deep(a > code) {
  color: inherit;
}

.markdown-file-preview:not(.markdown-body) :deep(pre) {
  overflow: auto;
  margin: 0.8rem 0;
  padding: 0.8rem;
  border: 1px solid var(--mar-border-default);
  border-radius: 6px;
  background: var(--mar-fill-subtle);
  white-space: pre;
  word-break: normal;
}

.markdown-file-preview:not(.markdown-body) :deep(pre code) {
  color: var(--mar-text-primary);
  word-break: normal;
}

.markdown-file-preview:not(.markdown-body) :deep(table) {
  display: block;
  max-width: 100%;
  overflow: auto;
  border-collapse: collapse;
}

.markdown-file-preview:not(.markdown-body) :deep(th),
.markdown-file-preview:not(.markdown-body) :deep(td) {
  border: 1px solid var(--mar-border-default);
  padding: 0.45rem 0.7rem;
  vertical-align: top;
}

.markdown-file-preview:not(.markdown-body) :deep(th) {
  background: var(--mar-fill-muted);
}

.markdown-file-preview:not(.markdown-body) :deep(img),
.markdown-file-preview:not(.markdown-body) :deep(svg) {
  max-width: 100%;
  height: auto;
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
