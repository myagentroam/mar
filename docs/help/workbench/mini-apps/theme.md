---
title: 制作工作台主题
lastUpdated: 2026-12-24
---

# 制作工作台主题

只改配色或背景时使用 CSS 扩展，不用 JavaScript。和其他[扩展](extension.md)一样，只启用可信来源。把下面的清单、`theme.css` 和 `assets` 目录一起打包。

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

在「设置 → 外观」切换明暗模式，检查桌面、手机、正文、代码、焦点与弹窗对比度。只降低底色不透明度，不要淡化文字。面板选择器可能随界面调整，用[调试命令](workbench.md)检查实际样式。遇到界面不可用时用 `/console?extensions=off` 打开后停用。

用 `--mar-ui-bg-panel` 和 `--mar-ui-message-surface` 设置实色面板与菜单，用 `--mar-ui-border-subtle` 设置分隔线，用 `--mar-ui-fill-soft` 设置禁用控件底色。分别检查 `--mar-conversation-surface` 和 `--mar-conversation-code`。确保 `--mar-ui-font-sans` 在当前 `--mar-font-size-body` 下可读，保留警告色的含义。
