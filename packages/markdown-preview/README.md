# Markdown Preview

Internal Vue workspace package for displaying Markdown without a workbench, server, or file API. Both surfaces share GFM-style rendering and sanitized output with raw HTML disabled.

- `@myagentroam/markdown-preview/document`: `MarkdownPreview` accepts `content` as text, with optional file-link and image-resource resolvers. It emits `open-file` for resolved links and `rendered` when the preview settles. Mermaid loads only for active documents containing a diagram, and pending diagram work is discarded on replacement, abort, or unmount.
- `@myagentroam/markdown-preview/rich`: `RichMarkdownPreview` adds highlighted code and copy controls, image preview intents, and optional hooks for tooltips, image loading, and rendered HTML caching. Supply localized `labels`; when providing a cache, scope it to the content and render policy. The host owns navigation, permissions, and feedback.

Vite hosts of the rich preview install `markdownPreviewFramePlugin()` from `@myagentroam/markdown-preview/build/preview-frame`. The sandbox and its pinned dependencies load only for `ui4a/tsx` and `ui/tsx` reply fences. The plugin reports embedded dependencies for distribution notices. Interactive previews do not expose workspace or conversation operations.

The built-in presentation uses MAR theme tokens. For a document hosted with GitHub Markdown CSS, `standard-style` exposes its `markdown-body` class for that stylesheet.
