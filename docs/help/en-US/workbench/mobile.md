---
title: Continue on Mobile
lastUpdated: 2026-12-28
---

# Continue on Mobile

Tap the logo and choose **Work**, **Automations**, **Admin**, or **Settings**. In **Work**, tap **Expand sidebar** on the left of the tab bar or next to the Work heading. Choose **Workspace** or **Chat** above the search field. Switching directories keeps the current tab open. Select an item to close the drawer and open it. Other pages use the same button for their category menu.

The logo menu is on the left of the top bar. On the right, **Sessions & notifications** is followed by **MAR Mini Apps** and as many pinned apps as fit, in the order you set. In a chat, tap the split-pane icon on the right of the title to open **Related files**. Tap the back arrow to return to the chat.

In a work conversation, the title is on the left. The menu (which opens the session list), current session search, collaboration network, and auxiliary workspace icons appear in that order on the right when available. Tap the split-pane icon on the far right to reopen the auxiliary workspace at its last active tab. Choose Files, Search, Git, or Terminal there.

**Sessions & notifications** opens one custom panel with separate **Recent Runs** and **Notifications** tabs; there is no separate bell. Its upper-right number counts unread notifications, and its lower-right dot indicates a main Workspace session or a chat that is running or stopping. See [Reading conversations](conversation.md) for status colors. The panel opens on Notifications for unread items, active Workspace uploads, or [downloads in progress or awaiting retry](files.md). Otherwise it opens on Recent Runs. Click or tap the icon, or use `Ctrl/Cmd+Shift+E`, to toggle it; click outside or press Escape to close. Hovering does not open or close it.

Tap [MAR Mini Apps](mini-apps.md) to see the full list. If **…** appears at the end of the bar, you can also tap it to open the list. Pinned apps appear first. Tap **Edit** and drag a pin to change the order. For Notes, wait for sync before changing devices.

Other top-bar menus, such as Work, Admin, and Settings, have no additional X close button; use the scrim, Escape, or the active top-bar entry to dismiss them. Browser Back, including the browser's edge-swipe back gesture, closes the menu before leaving the current work surface. Switching menu entries replaces the current panel rather than stacking panels; switching to Work or Chat closes existing menus. **Mark all as read** remains available when there are unread notifications. Opening the list alone does not mark all notifications read. Brief previews of new notifications do not automatically open the full panel or mark notifications read.

Browser Back also dismisses the current session, file or terminal tool layer, or the topmost file/image preview or task dialog, keeping the underlying work surface. Back does not dismiss a dialog while it is submitting changes. If a discard confirmation appears, Back cancels that confirmation and preserves the edits. Closing a preview does not download or delete a file, and hiding Terminal does not end its process. Gallery navigation, image zoom and horizontal content scrolling are not back gestures. Native browser or system dialogs retain their own behavior.

HTML previews use the same auxiliary work surface. Previewing from source temporarily hides the file window; return to source to continue editing the draft. See [file preview](files.md).

The Composer stays above the on-screen keyboard. Enter inserts a newline; use the send button to submit. Agent and model controls remain compact, while file previews and diffs use the full viewport.

The auxiliary work surface covers the area below the top bar. Its back button or browser Back returns to the conversation without ending the terminal. Reopening preserves its terminal tabs. Explicitly close a terminal tab to stop it. All desktop authorization and Workspace boundaries still apply.

After returning from the background or a network change, reopen the session and check its actual state. Closing the page or backgrounding it does not stop a run on Node; use **Stop** in the session Composer to stop the current run. Confirm the target Node and Workspace before acting, and check the session's final status after opening a notification. Prefer desktop for destructive file operations and complex Diff review.

If a menu, drawer, or page remains unusable, refresh the current page once. If the problem persists, record the device and browser versions and see [Quick diagnosis](../troubleshooting/quick-diagnosis.md).
