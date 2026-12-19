# Markdown Preview

Internal Vue workspace package for displaying Markdown without a workbench, server, or file API. Both surfaces share GFM-style rendering and sanitized output with raw HTML disabled.

- `@myagentroam/markdown-preview/document`: `MarkdownPreview` accepts `content` as text, with optional file-link and image-resource resolvers. It emits `open-file` for resolved links and `rendered` when the preview settles. Mermaid loads only for active documents containing a diagram, and pending diagram work is discarded on replacement, abort, or unmount.
- `@myagentroam/markdown-preview/rich`: `RichMarkdownPreview` adds highlighted code and copy controls, image preview intents, and optional hooks for tooltips, image loading, and rendered HTML caching. Supply localized `labels`; when providing a cache, scope it to the content and render policy. The host owns navigation, permissions, and feedback.

Vite hosts install `markdownPreviewRuntimePlugin()` from `@myagentroam/markdown-preview/build/preview-runtime`. It bundles pinned dependencies for lazy loading and reports them for distribution notices. Work, shared sessions, Chat and standalone previews assume **both the Web environment and model replies are trusted**. Every eligible `ui/tsx` fence uses the same page runtime to avoid per-frame startup and messaging. Each has its own React root and state. Shadow DOM scopes styles, not script privileges: generated code runs with the permissions of the current page.

Use native HTML controls, CSS, SVG and a default-exported React component. Import from `react`, `recharts`, `lucide-react` or `katex`. Lucide loads separately when the compiled preview first needs it. Unused bindings and type-only imports do not trigger a download. Use a definite height for responsive charts. Recharts receives a default theme via its provider; explicit chart options take precedence. No other fence name enables React rendering.

A preview can also supply its entry with `render(<App />)` and use `React` without an import. These names are local to the compiled module; explicit bindings and default exports take precedence. Plain `tsx` and `jsx` fences remain code examples.

The built-in presentation uses MAR theme tokens. For a document hosted with GitHub Markdown CSS, `standard-style` exposes its `markdown-body` class for that stylesheet.
