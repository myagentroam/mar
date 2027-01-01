---
title: Conversations, Tools, and Notifications
lastUpdated: 2027-01-01
---

# Conversations, Tools, and Notifications

## Read messages and previews

If your message takes up more than 10 lines, you’ll see the first 8. Select **Show more** to read the full message or **Show less** to collapse it. The copy button below the message copies the full text even when the message is collapsed.

After a successful reply, finished files such as reports, slides, images and HTML pages can appear below the answer. Images appear as thumbnails. Select the title, icon, thumbnail or **Preview** for the same result as following the file link in the reply. Ctrl-click (⌘-click on macOS) to view it in a separate window.

In Work, links open in the [file window](files.md). Markdown uses your reading or editing preference. Images, audio, video, PDFs and Office files open directly in their viewers.

In Chat, files open read-only. Select × at the top right to close the preview and return to the chat. To return to files hidden by a webpage preview, select **Restore file window** at the top of the chat. The tab strip appears when you open a second file. Reopening the same file selects its tab. The × on a tab closes that file. The × at the top right closes the entire file window. The tab strip disappears when one file remains.

Switching chats closes the file window on the current page. To keep files open across chats, Ctrl-click (⌘-click on macOS) each file and switch tabs in the separate window. Refreshing that window restores only files your current account can still access.

HTML links in replies open the page in the side pane. Selecting HTML in Files or Related files opens its source. Ctrl-click (⌘-click on macOS) preserves that choice in a separate window. Source links with line numbers jump to the specified line. To inspect a change, select its entry under **File changes**. For ZIP archives, follow the link in the reply to see file details and download the archive. If a preview fails, check that the file still exists and you have access, then retry.

In Chat, both the side pane and the separate window can load images, stylesheets, and other files from the same chat using relative paths in a saved HTML file. When the page or a file it loaded changes, the preview reloads automatically and **you lose any unsaved input**. Temporary HTML files and attachments open as single documents. They cannot load other local files and do not reload automatically. See [Preview an HTML page in Chat](hosted-conversations.md#preview-an-html-page).

For Work, see [Workspace file previews and security](files.md). Website links in Workspace sessions follow your [browser preferences](browser.md).

Local Markdown links in Agent replies open the [file preview](files.md). Add `#L29` to jump to a line or `#heading-title` to jump to a heading. If no heading matches, the file still opens. Ctrl/Cmd-click to open and jump in a separate file window. A heading fragment without a file path jumps within the current Markdown message only.

**Security: interactive previews automatically run code in the reply.** In Work, shared sessions, conversations, and standalone preview pages, code runs during streaming and when reopening history. Use previews only when you trust the work environment and model reply. Style isolation is not permission isolation: preview code can access page content, browser storage, and same-origin resources. Select the play icon beside Copy on a Mermaid or React preview to open it in a new tab. The new tab uses a snapshot and does not affect the original reply.

**Settings → Appearance → Intelligent UI** is on by default and guides new replies. Turning it off affects only new replies; it does not change existing messages or disable Mermaid, Math, or interactive previews.

The `mermaid`, `math`, and `ui/tsx` fences in replies can show previews. If rendering fails, the source remains available to view and copy. Use LaTeX inside a Math fence; dollar signs and math delimiters outside a fence are ordinary Markdown. Hover over a preview or focus it with the keyboard to copy its source. The Copy button stays visible on touch screens. Only `ui/tsx` runs React. Ordinary `jsx` and `tsx` examples and blocks with an older marker show source only. If an old preview depends on unsupported components, ask the Agent to rewrite it using native HTML controls and React, with Recharts for charts and Lucide React for icons.

## Read the conversation and tool results

The conversation shows your messages, Agent replies, plans, tools and commands, file changes, approvals, questions, and errors in order. Expand an item to see input or results supplied by its source; details may be limited by the source or display length. File-read details show only the lines and text supplied by the source. Expanding or copying does not reread a file or webpage. Select **Show more** for collapsed text; `[Truncated]` means the returned content itself is incomplete.

Collapse a reasoning, command, tool, file read, web search, web content, file change, or Agent collaboration group to see its latest available preview, such as a command description, file name, or collaboration action. Expand the group to see the entries in order. If the same text appears at the top of the work process, the group preview stays hidden until that text changes or disappears.

Within a work process, **Web search** and **Web content** appear in separate groups. The number next to each group counts calls, not search results. Expand a group to see the status of each call, then expand a call to see the sources or page content it returned.

Scroll up to load earlier history. If an individual text field exceeds its display limit, a notice explains that only its end is shown. When a tool or Agent request fails, check the error card. The queue may pause; review the cause before resuming or resending to avoid duplicate actions.

Select a thumbnail or image attachment to open the [file viewer](files.md). Use **View original** when available to see fine detail. Image controls are at the top on desktop and in the bottom shortcut bar on mobile. If loading fails, select **Retry**. When available, **Download** saves the original. GIFs larger than 5 MiB do not play in the conversation; download them from the file entry. Previewing does not change uploaded files or the image sent to the model.

## Reading a history search result

Selecting a hit in [Session history search](files.md#search-session-history) opens the message at its first visible match. If the message body has no visible match, the message still opens. Scroll up or down to load more history while preserving your reading position. Select **Return to latest** to leave the search position and follow new messages. A confirmed send or queue also returns to the latest content; if it fails or the result is unconfirmed, your reading position stays put. If history is temporarily unavailable, retry without leaving the position.

## Quote a conversation or file excerpt

When Composer can accept a quote, select text in an Agent reply and choose the nearby **Quote** action to add a snapshot of the visible text to your draft. Supported browsers may also offer a Copy/Quote context menu. Text selected in your own message can be copied but not quoted. You can also quote selected text in a file or Diff from its content menu. See [Quote a selected excerpt](file-reference-and-attachment.md#quote-a-selected-excerpt) for file quote details and limits.

## Approvals, questions, and notifications

Approval cards require an explicit Allow or Reject action. Complete every answer in a question card before submitting. Reading or deleting a notification does not handle a pending request.

When MAR Agent submits an in-app notification successfully, a bubble appears in the conversation outside the collapsible work details. It stays in the conversation history even if you’re already viewing the conversation or later mark the notification as read or delete it. The bubble doesn’t confirm email or push delivery.

Open **Sessions & notifications** from the main navigation. The panel opens on **Notifications** when you have unread items or an active Workspace upload or a download in progress or awaiting retry; otherwise it opens on **Recent Runs**. Opening the panel does not mark items as read. Selecting a notification with a destination opens it if it is still accessible. Recent Runs shows the latest task for each main Workspace session and chat. The **Work** or **Chat** label before the title identifies the source. For Work, the Workspace name next to the time helps distinguish sessions with the same title. Select a row to open that session or chat. The combined list includes active tasks and up to 100 finished tasks from the last 12 hours. Active tasks awaiting approval or an answer appear first. Open child sessions from the [collaboration network](sessions.md) or from a notification you receive for that session. When a notification arrives for the active session or you return to it, unread status updates after confirmation from the service. If marking it read fails, the unread indicator is not cleared locally.

On desktop, new previews appear at the bottom. Older previews hide when space runs out and return at the top as space becomes available. On mobile, only the newest preview is visible. **Urgent**, **Approval**, **Question**, and **Attention** previews stay until dismissed, read, deleted, or expired. Other previews disappear about 8 seconds after arrival, even while hidden.

Select **×** or swipe left or right on mobile to dismiss just that preview. The next available preview takes its place. Dismissing a preview does not mark the notification as read or delete it. To find or delete it later, open **Sessions & notifications → Notifications**.

Selecting a notification preview closes any dialogs in the way before opening the target. Closing the file window closes all its tabs. Save your edits first or confirm that you want to discard them when prompted. Choose **Cancel** to keep your draft without navigating or marking the session notification as read. If a submission is in progress or a confirmation is already open, finish that action first, then retry from **Sessions & notifications**.

Notifications may report completed or failed runs, approvals, questions, plans, and uploads. Run, approval, question, and plan notifications remain on the Server for 24 hours. File transfer notices are local to the current browser and do not count as unread. Selecting a Workspace notification opens its Node, Workspace, and Session if accessible; a hosted-conversation notification switches to Chat and opens that conversation. Explicitly stopping a Workspace session or a conversation does not create a completion notification. Press `Ctrl+Shift+E` (`Command+Shift+E` on macOS) to toggle the panel.

Unread notifications appear before read ones, prioritized as **Urgent**, **Approval**, **Question**, **Attention**, then **Unread**; newer items appear first within each priority. Reading or deleting a notification does not resolve its request. The live **Approval**, **Answer**, and **Pending** statuses identify requests that still need action. An Agent can label a notice **Attention** or **Urgent**; that label does not create an approval or change email or push preferences.

## Session reference cards

In regular Workspace sessions, a `mar-session` code fence in an Agent reply can appear as a Session reference card. The card shows the Session title, optional message time, and saved excerpt. Select the Session title to open the linked message in Aside. Clicking the timestamp or selecting excerpt text won’t open the Session. The top-right menu offers **Open Aside**, **Open Main**, and **Copy excerpt**. Without a message anchor, it can open only the Session; without a saved excerpt, it cannot be copied. Older references without an excerpt do not fetch the source message automatically. Use `messageRef` for a message anchor, or `segmentId` and `itemId` for older messages. An optional excerpt is limited to 420 UTF-16 units; `timestamp`, when known, is a Unix timestamp in milliseconds. For example:

````text
```mar-session
{"title":"Release checklist","nodeId":"node-id","workspaceId":"workspace-id","sessionId":"session-id","messageRef":"opaque-ref","excerpt":"Verify the installer on a clean system.","timestamp":1800000007000}
```
````

Right-click a card with no text selected to open the same menu. Opening a reference to another Workspace switches to that Workspace after the target is verified. If it fails, check access to the original Session and whether the message still exists. A reference card does not grant access. Do not include tokens, sensitive information, or full message bodies; invalid data remains a code block.

## Cross-session messages and Agent collaboration

Messages from other Sessions identify their source as a parent, child, descendant, or other Session and retain the name saved when sent; hover to see the source Session ID. A message that starts a new run appears in the main conversation as a user message with a source heading. Agent operations, whiteboard actions, and messages added by other sessions during the run appear in an **Agent collaboration** group. While a goal is running, look there even if a follow-up starts the next turn. Expand it to review available records and sources in order. Whiteboard entries show the call result but do not reopen or reread the board. Grouped messages do not offer Rewind or Rollback. Other participants' messages in a shared conversation remain in the main conversation.

## Inspect this file change

Supported Nodes save a read-only Diff for MAR Agent `apply_patch` operations. Expand a file-change entry to see added and removed line counts; select a file to open **This change** and inspect the additions, deletions, edits, or both paths of a move. **Open source file** opens the current file, not the Diff. This is the history of one operation, not the task's cumulative net change or the same as [Git changes](git-changes.md). Separate edits to the same path can be opened independently; later edits or deleting the current file do not change a saved Diff. Shells, scripts, and formatters are not captured. Other Agents and Nodes without change-reading support keep their existing file-opening behavior. Non-text files, size limits, or storage failures show an unavailable-details notice, not a complete Diff. Clearing, truncating, or deleting history also removes Diffs no longer referenced; Rewind branches retain Diffs referenced by their history.

## Create a non-destructive branch from a message

MAR Agent, Codex, Claude Code, and OpenCode show **Rewind** beside completed user and Agent messages when a usable history boundary exists. After confirmation, Rewind creates a new Session branch at that boundary. Rewinding a user message branches before its turn; selecting an Agent reply in a finished turn keeps that entire turn. Rewind does not change the original Session or roll back Workspace files.

In a new MAR Agent branch, “Branched from the original session” marks the end of inherited history. The Agent also receives that boundary. Creating a branch does not send a new message automatically.

On supported Nodes, **you can branch while MAR Agent is running**. Select Rewind beside a finished reply in the current turn to keep everything through that reply, without waiting for the task to finish. Selecting a confirmed user message keeps the conversation up to but not including that message, even if you inserted it mid-turn. Selecting the first user message starts an empty Session.

On desktop, a branch from the main pane opens alongside it when possible. On mobile, the branch opens in the current pane. The original task keeps running. Both Sessions share Workspace files, so avoid editing the same file at the same time.

Either way, the composer keeps your draft and does not insert the selected message. You can copy the message from the original Session.

You cannot branch from a reply that is still in progress. For other Agents, wait for the task to finish before branching. Rewind and Rollback are unavailable while submitting a message or changing Session history. If the Agent does not support branching or another client holds a blocking lock, the operation fails without changing the original Session or draft and shows the actual error. A timeout does not prove failure; Node may still be creating the branch. Check the Session list before retrying to avoid a duplicate. Loading history in the background does not by itself hide an available action.

Some Sessions also offer **Rollback** beside completed user messages. MAR Agent supports it; Codex supports it only for native `paginated` Sessions, not legacy history. Claude Code and the currently integrated OpenCode history interface do not support history-only truncation. Unlike Rewind, Rollback permanently deletes the selected message and all later Session history. It does not create a branch or undo Workspace file changes, and is available only while the Session is idle; the queue need not be empty.

If the composer is empty both when you start Rollback and when the history reloads successfully, the selected message text returns to that composer. You can edit it before sending it again. Existing drafts, references, attachments, and queued messages you are editing are preserved. Original attachments are not restored. Queued messages keep their order and paused state; the queue does not resume automatically. Review the boundary before confirming. A failed request shows the actual error without optimistically changing history. If the result is unclear, check history before retrying.

## Live performance

In both Work and Chat, the latest process segment for the run shows **Latency** and **TPS** as they become available. You don’t need to expand the segment. If the numbers don’t fit, the status and duration stay visible. Tap **Info** next to the duration to see both metrics. Hover over, focus, or tap **Info** to see **Input**, **Output**, and **Cache Hit Rate**. Clicking shows the details immediately. Clicking again neither closes nor pins the tooltip. Move the pointer away or press Esc to dismiss it. These are observations for an individual model request, not totals for a turn or Session. Missing values show `—`, not zero. While a Run is active, **Waiting for First Response** and **Last Visible Response** show time awaiting the first response or visible progress. A long wait alone does not mean the model is stuck. Metrics are available only on the current page and Run; they are not conversation history.

## Clear a MAR Agent session history

In the Composer for the current MAR Agent Session, enter `/clear`, select the command, and confirm to permanently clear its history and session images. The Session, title, Workspace, and current configuration remain; this does not delete the Session or roll back Workspace files. The operation is rejected while the Session is running, has queued messages, or is changing history. Save anything you need before confirming.

## Clean up Workspace sessions

On supported Nodes, choose **Clean up sessions** from the **More** menu next to **Workspace** above the session list. This permanently deletes matching Sessions; review the confirmation before proceeding. The result is shown and the list refreshed. See [Clean up sessions](sessions.md#clean-up-sessions) for deletion scope, retained data, and recovery if cleanup does not finish.
