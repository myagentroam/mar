---
title: Authorize workbench debugging
lastUpdated: 2026-12-25
---

# Authorize workbench debugging

Only authorize an Agent you trust. It can read and repeatedly capture the visible workbench, execute JavaScript, operate controls and load unpublished code. It can change or transmit real data as you.

1. In Work, open a MAR Agent session. In Chat, open the conversation you want to authorize.
2. Click the session title above the messages and choose **Allow workbench debugging**. Check the title and confirm.
3. Send another message in that session. Access covers the entire tab. Even after you switch workspaces, chats, management pages or apps, the Agent can use the visible interface, including reading other sessions and sending messages.

A highlighted border and the session name at the top right indicate activity. Click **Revoke access** to stop further actions by that session. This does not undo previous actions. You can also choose **Revoke debugging access** from the session title menu or review and revoke access under **Settings → Developer mode → Workbench debugging**. Clearing site data removes saved access in this browser.

Several sessions can take turns using the same tab. On `OPERATOR_BUSY`, wait for the current command to finish and check the page again. A session can control only one tab. To switch tabs, close the original tab and choose **Bind to this tab** in the new tab’s debugging settings. After a reload or brief disconnect, the running Agent can continue when the original tab reconnects. If you move control to a different tab, send a new message in the original session. On `OPERATOR_UNAVAILABLE`, check access and connection status in settings. If the outcome is unclear, check the page before sending anything again.

```sh
mar-workbench --help
mar-workbench describe
mar-workbench snapshot
mar-workbench inspect --selector 'main' --styles color,background-color
mar-workbench extension preview APP_ID --snapshot SNAPSHOT_ID
mar-workbench describe
mar-workbench extension stop APP_ID --instance INSTANCE_ID
```

Run these inside the Agent environment. Replace uppercase placeholders with the app and snapshot IDs from upload and the instance ID returned by preview. In Chat use `marapp` to upload; in Work use an existing draft you can manage. Upload a changed snapshot and preview it without publishing. After a timeout check `describe` before retrying; refresh stale references with `snapshot`.

Each app has one extension preview per workbench tab, shared by you and the authorized Agent. The same snapshot reuses the instance. A different snapshot replaces it. Agent updates need no further clicks or confirmation. Ending debugging or revoking access leaves the preview running.

For one preview, choose **Exit preview** at the top right. For multiple previews, open the **Previewing** list and choose **Exit preview** next to the app. **Exit all** stops every app preview. The Agent must use the current instance ID to stop a preview. On `PREVIEW_CHANGED`, check `describe` and leave the replacement running.

`evaluate` reads an async function body from stdin. `console` and `network` cover only some events during debugging.

## Capture a visible region

The Agent can save screenshots of this workbench tab without another prompt or a tab picker. Prefer the smallest relevant region. Choose one of the following commands and a new PNG file in the workspace:

```sh
mar-workbench screenshot --selector '.composer' -o composer.png
mar-workbench screenshot --ref e12 -o element.png
mar-workbench screenshot --clip 100,200,600,400 -o region.png
mar-workbench screenshot -o viewport.png
```

Use a CSS selector for the first match, replace `e12` with a reference from the latest `snapshot`, or pass `x,y,width,height` in CSS pixels from the top left of the viewport. Without a region, the command captures the viewport. It never scrolls. Only the visible intersection is captured, including overlapping panels. If the target is outside the viewport, bring it into view first.

Rendering from the page DOM is approximate. Embedded pages, videos, external images and protected canvases may be missing. Large images may be downscaled. For finer detail or a size error, request a smaller region. Existing files are never overwritten.
