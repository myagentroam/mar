# Markdown Preview

Internal Vue workspace package for displaying Markdown without a workbench, server, or file API. Both surfaces share GFM-style rendering and sanitized output with raw HTML disabled.

- `@myagentroam/markdown-preview/document`: `MarkdownPreview` accepts `content` as text, with optional file-link and image-resource resolvers. It emits `open-file` for resolved links and `rendered` when the preview settles. Mermaid loads only for active documents containing a diagram, and pending diagram work is discarded on replacement, abort, or unmount.
- `@myagentroam/markdown-preview/rich`: `RichMarkdownPreview` adds highlighted code and copy controls, image preview intents, and optional hooks for tooltips, image loading, and rendered HTML caching. Supply localized `labels`; when providing a cache, scope it to the content and render policy. The host owns navigation, permissions, and feedback.

Vite hosts of the rich preview install `markdownChartFramePlugin()` from `@myagentroam/markdown-preview/build/chart-frame`. The plugin builds the sandboxed Vega-Lite document and reports its bundled dependency paths for distribution notices. The browser only loads the renderer for completed `vega-lite` fences.

The built-in presentation uses MAR theme tokens. For a document hosted with GitHub Markdown CSS, `standard-style` exposes its `markdown-body` class for that stylesheet.
