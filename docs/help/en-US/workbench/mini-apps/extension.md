---
title: Build a workbench extension
lastUpdated: 2026-12-24
---

# Build a workbench extension

Extensions run inside your signed-in workbench. They can read content, call APIs as you and send data to third parties. Only run code you trust. Choose an [app or widget](../mini-app-development.md) for an isolated page.

Place `app.json` and the entry file at the root of the ZIP. This example needs no HTML:

```json
{ "name": "Page marker", "extension": { "entry": "extension.js" } }
```

```js
export default function activate({ signal, workbench }) {
  const marker = document.createElement('small');
  marker.style.cssText = 'position:fixed;bottom:1rem;right:1rem;pointer-events:none';
  const render = (state) => {
    marker.textContent = state.page;
  };
  render(workbench.getState());
  workbench.subscribe(render, { signal });
  document.body.append(marker);
  return () => marker.remove();
}
```

On a delivered Chat card, choose **Preview extension** and confirm the risk. Change pages to check the label. Choose **Exit preview** at the top right to remove it. Use relative imports and `new URL('./file.png', import.meta.url)`. Extensions do not receive `mar.app`. On exit the signal aborts; use the returned cleanup function to remove elements and timers. Exiting cannot undo requests already sent.

See [themes](theme.md), [debugging](workbench.md) and [runtime API](api.md).
