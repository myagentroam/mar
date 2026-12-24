---
title: Create a workbench theme
lastUpdated: 2026-12-24
---

# Create a workbench theme

Use a CSS extension for a palette or background without JavaScript. As with all [extensions](extension.md), trust the source before enabling. Package the following manifest, `theme.css` and the `assets` directory together.

```json
{ "name": "Sky", "extension": { "entry": "theme.css" } }
```

```css
html.console-ui:root {
  --sky: url('./assets/day.webp');
  --mar-ui-bg-page: #ecf6ff;
}
html.console-ui:root[data-theme='dark'] {
  --sky: url('./assets/night.webp');
  --mar-ui-bg-page: #121830;
}
html.console-ui .console-shell:not(.console-shell--gate) {
  background: var(--mar-bg-page) var(--sky) center / cover no-repeat;
}
html.console-ui .console-shell .workbench {
  background: transparent;
}
html.console-ui .console-shell :is(.conversation-main, .conversation-panel) {
  background: color-mix(in srgb, var(--mar-bg-page) 86%, transparent);
}
```

Switch schemes in **Settings → Appearance**. Check text, code, focus and dialogs on desktop and mobile. Apply transparency to the background, not the text. Panel selectors can change; [inspect](workbench.md) the current page. If the page becomes unusable, open `/console?extensions=off` and turn the extension off.

Use `--mar-ui-bg-panel` and `--mar-ui-message-surface` for solid panels and menus, `--mar-ui-border-subtle` for dividers and `--mar-ui-fill-soft` for disabled controls. Check `--mar-conversation-surface` and `--mar-conversation-code` separately. Keep `--mar-ui-font-sans` readable at the current `--mar-font-size-body` and preserve semantic warning colors.
