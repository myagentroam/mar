---
title: Work Mode, Nodes, and Workspaces
lastUpdated: 2027-01-01
---

# Work Mode, Nodes, and Workspaces

To work on a project, open **Work**, expand a Node in the left sidebar, and select a registered Workspace you can access. Selecting a Node name only expands or collapses the group. It doesn't switch Workspaces. To start with a preset environment, use [Chat](hosted-conversations.md).

In **Work**, use **Workspace** or **Chat** above the search field to browse either list without switching tabs. Switching tabs also leaves your sidebar on the list you chose. Each chat opens in its own tab beside your Workspaces. Selecting an open chat returns to that tab. Closing a chat tab doesn't delete the chat, stop a running task, or clear that chat's text draft. In the same browser tab, reopen the chat from **Chat** to continue editing.

Under **Workspace**, search loaded Nodes and Workspaces by name, group, or path. If you can't find a Workspace, clear the search, expand its Node, and search again once the list loads. Use **Refresh Nodes and Workspaces** on the right of the search field to update the list without clearing your search. To search chat titles instead, switch to [Chat](hosted-conversations.md).

**New chat** reuses a single tab. You can move it but not pin it. After the first message is sent, the chat takes its place. Pinning a chat tab doesn’t pin the chat in history.

When you reopen the workbench in the same browser with the same account, it returns to the last mode you used: **Workspace** or **Chat** under **Work**. Visiting **Admin**, **Settings**, or **Automations** does not change that preference. Links to specific pages take priority.

**Choose an entry by task:** select a Workspace from the Work resource tree; open a session in that Workspace to continue work; use **Sessions & notifications** for recent runs and notifications; or choose **Automations** for schedules and execution records. In **My automations**, **Task scope** switches between **Only mine** and **All visible** (limited to tasks you can access). When creating an automation, choose its run target explicitly; the active Workspace is not assumed.

On mobile, tap the logo and choose **Automations** to enter **My automations**, then tap the button beside the title to open the category menu. Switching between Work, Chat, and Automations does not automatically open a drawer. Refreshing the Automations page returns to **My automations**. Selecting a session from **Sessions & notifications** switches to Work or Chat; a notification linked to a scheduled execution still opens that record. Browser Back first closes an open secondary menu without also leaving Automations. See [Automations](sessions.md#automations).

Open **Sessions & notifications** at the top of the desktop activity rail or just left of **MAR Mini Apps** on the mobile top bar to see Recent Runs and Notifications. Its upper-right number counts unread notifications; its lower-right dot indicates a main Workspace session or a chat that is running or stopping. These indicators are independent, and there is no separate bell in the upper-right corner. When opened, the panel starts on Notifications if you have unread items or an active Workspace upload or a download in progress or awaiting retry. Otherwise it opens on Recent Runs. Click or tap the icon, or use `Ctrl/Cmd+Shift+E`, to open it; click or tap again, repeat the shortcut, click outside, or press `Esc` to close. Hovering does not open or close it on desktop or mobile. See [Reading conversations](conversation.md) for colors, retention, and ordering.

On desktop, select the info icon in the lower-left corner to open **Performance diagnostics** for the current page. Click outside to close the panel; use its copy action to copy detailed diagnostics. On mobile, tap the MyAgentRoam logo in the upper-left corner to open the brand menu. Select **version vX.X.X** to reload the page, **Performance diagnostics** to inspect the current page, or **Help** (when available) to open the docs in a new tab.

**Closing the outer Terminal tab ends all terminals this page opened in that Workspace.** Switch tabs instead if you only want to hide them. With focus in the Aside tab strip, content, or Composer, `Ctrl+W` / `Alt+W` closes the active session, Browser, or Terminal tab, not the Workspace. Closing a session tab preserves its draft and running Agent task. Fixed tools stay open. Terminal input and other native controls keep their own key handling. See [Keyboard Shortcuts](../reference/keyboard-shortcuts.md).

Selecting a Workspace activates it immediately and refreshes it in the background. A temporary network failure leaves it selected so you can retry or switch tabs. If the Workspace no longer exists or you no longer have access, its content is cleared and the tab follows the normal removal and fallback behavior.

After a browser reload, Work restores the last open tabs and Workspace. If the Node list cannot be loaded, select **Retry**; saved tabs remain open, and other modes are still available.

When a Workspace tab has unread sessions, selecting it opens the session shown by its unread badge and [reuses its existing pane](sessions.md) when possible. Only that session is marked read after it opens. With no unread session, the tab restores the last session or its existing empty or draft state; it never switches merely because another session is running. A failed open preserves the unread state, and background updates do not switch sessions automatically.

Workspace registration uses an explicit host target in a dialog; closing it leaves the active Workspace unchanged. Open Workspaces appear as tabs and retain their order in the current browser.

Selecting a Workspace locates it in the resource tree without changing keyboard focus. A closed sidebar or mobile drawer stays closed until you open it. Existing filters remain in effect; manually expanding and collapsing the tree remains available.

Aside keeps Workspace tools, including Files, Search, Git Changes, Git History, Terminal, and [Browser](browser.md), on the left. Open sessions appear to their right with an × close button. The Workspace browser manages its own webpage tabs.

On desktop, drag the divider at the right edge of the left sidebar to resize it. **Work**, **Chat**, **Automations**, **Settings**, and **Admin** share one width, which stays the same when you switch menus and is restored after a refresh. In Work mode, you can also drag the divider at the left edge of Aside. Aside keeps a compact width for tools such as Files and a separate content width for sessions, Terminal, and Browser. Widths are limited by the available space and each panel's minimum and maximum. Preferences are saved in the current browser; first use or invalid values use the corresponding defaults. Aside temporarily hides when desktop space is too limited, and mobile drawers cannot be resized. Neither changes your saved desktop widths.

**Closing a Workspace tab, even automatically, ends that tab's terminals.** Pin the Workspaces you need to keep open. Workspaces, chats, and the **New chat** tab share a limit of eight unpinned tabs. Opening another closes the least recently used unpinned tab. If unpinning would exceed the limit, the newly unpinned tab stays open and another unpinned tab may close.

Clicking a tab, choosing it from the list of open tabs, or using tab shortcuts keeps tabs in place. The tab bar scrolls to show the selected tab if needed.

New tabs appear first after any pinned tabs. Opening a Workspace or chat from the directory, Quick Open, notifications, or recent runs moves its unpinned tab to that same spot, even if it was already open. Pinned tabs stay in place, and other tabs keep their relative order.

Use the tab menu for a Workspace or an existing chat to pin, unpin, move, or close it. Right-click a tab on desktop or use **More** at the end of the mobile tab strip. Pin state and order survive refresh. Pinned tabs do not count toward the limit.

On mobile, **More → Close all** closes other unpinned tabs and keeps the active tab and pinned tabs open.

Use `Ctrl+W` / `Alt+W` to close the active normal tab and `Ctrl+Shift+W` / `Alt+Shift+W` to close all other unpinned tabs; on macOS, use `Option` instead of `Alt`. Unpin a tab before closing it. Browsers may intercept Ctrl shortcuts; use Alt if needed. Closing a Workspace tab closes its page tab and terminals, but does not unregister the Workspace or stop Agent runs. Other inputs, editors, terminals, and dialogs keep their native shortcuts. See [Keyboard Shortcuts](../reference/keyboard-shortcuts.md).

An offline or disabled Node keeps its registered resources visible but blocks live operations. Existing tabs still activate immediately; reconnect or enable the host before using files, sessions, or terminals.

A green dot next to a Node means it is available. A green dot on a Workspace tab means at least one main session is running or stopping. On a chat tab or session row, the dot refers only to that chat or session. Older Nodes that cannot distinguish child sessions may include them in the Workspace indicator.

Stopping a main session does not automatically stop work already delegated to child sessions. Open **Collaboration Network** to check them even after the Workspace dot disappears. A green dot on the network button means another session in the same network is running. Switching Workspaces does not stop running Agents or close terminals.

On mobile, select **Work** again from the logo menu to open the drawer. Choose **Workspace** for the resource tree or **Chat** for chat history. Use **Admin → Skills and MCP** to install or update tools. Use **Admin → Connectors** for external services and **Admin → MAR Mini Apps** to maintain and publish apps.

**Settings** opens **Appearance** on first use. Go to **Settings → My apps** to enable an app or update an extension, and **My model order** to rearrange the choices in your model picker. In **Settings → Personal Instructions**, Work combines **Common** with the selected Agent's instructions. **Chat** is independent: [set preferences for all your conversations](hosted-conversations.md#automatically-maintain-conversation-requirements) without changing any Workspace files. Appearance defaults to the dark color theme. Under **Settings → Appearance → Icon theme**, MAR File Icons is the only option. File icons are independent of interface colors, and appearance preferences stay in the current browser. About shows the current Web version, links to the documentation center, and groups major open-source components across Web, Server, Node/MAR Agent, bundled tools, icons, and the optional Computer Use Runtime. This is a selection, not a complete dependency inventory. "View Web third-party notices" covers Web only; consult the corresponding Server, Node, and optional runtime distributions for their license and notice files. The `@myagentroam/binaries` package used by Node contains tool materials under `vendor/ripgrep/` and `vendor/ctags/`. External Agents, SDKs, and separately installed tools remain subject to their own terms. Runtime status and License management remain under Admin > System Information.

## Return after a quick change

If you opened **Browser settings** from a Workspace or chat browser, select **Back to source** beside the title to return to your work. The same arrow takes you from **My model order** back to **MAR Agent Models**, or from **My apps** back to **MAR Mini Apps**.

On mobile, use Back or your browser’s back gesture. Close any open dialog, drawer or tool first. Each shortcut adds one return step; switching categories does not. Switching modules from the main menu or reloading the page clears the return path. If the original item is no longer available, choose another one from the menu.

If you have unsaved model order changes, cancel the prompt to keep editing. Wait for a pending save to finish. If a recent run or notification can no longer open its target, check your changes before choosing another destination.

## MAR Mini Apps

Open [MAR Mini Apps](mini-apps.md) below **Automation** in the desktop activity rail to launch a published app.

## Themes

Choose light or dark in **Settings → Appearance**. Dark is the default. For a custom palette or background, enable a trusted [extension](mini-apps.md#extensions) in this browser. To allow an Agent to operate this tab, review [debugging access](mini-apps/workbench.md) first.

## Notification preferences

In **Settings → Notification preferences**, choose **In-app only** (the default), **Email**, or **Push**. Your choice is saved automatically. Email uses the address saved on your account. To receive Push on this mobile device, check **Offline Push** and follow the browser’s permission prompt. Your administrator must also enable Web Push. Unchecking it only disables Push on this device.

On desktop, check **System notifications** separately and grant browser permission. When the workbench stays online but you switch to another page or app, the current browser can show new notifications. They are suppressed when a workbench for the same account is in the foreground in that browser, and stop when you close the workbench. This setting does not change offline delivery or enable mobile Push.

Agent messages, pending approvals, and questions can notify you externally only while all workbenches for your account are offline. If you already have the target session in the foreground, there is no duplicate prompt. Going offline later does not replay older notices.

Opening a session or conversation from a list, a Workspace tab, or an in-app or system notification marks all its notifications as read. If it fails to open, unread notifications stay unread. Reading a notification does not approve a request or answer a question for you. Browser, operating system, and email delivery may fail without affecting the in-app record.

## Usage statistics

Open **Settings → Usage statistics** to view Agent usage for the current account. The default Conversation category includes main agents and subagents. **Conversation**, **Compact**, and **Composer Prediction** are separate categories; title generation and other requests are also available. Compact and prediction are excluded from Conversation. Switching categories updates the rolling last 24 hours and last 7 days (168 hours), charts, and records together. Top summaries for the current category do not change with the filters below. Filter charts and records by time, Agent, model, and Work/Conversation mode. Times use the browser time zone shown on the page.

Hover over or tap a bar for its time period and exact input, cache, output, and total token counts. With a keyboard, Tab into the chart and use the left and right arrow keys to move between periods.

Custom date ranges can span up to 90 days and may include future dates, such as the rest of the current month, or lie entirely in the future. Statistics include only data recorded by the current refresh; future periods have no data.

Model rankings and filters distinguish Agent, provider, and configuration identity. MAR Agent lists personal, organization, and Fast configurations separately even when they share an upstream model ID; other agents use their native model IDs. Historical records without a configuration identity fall back to the recorded model without inferring configuration ownership. Usage from an organization configuration still belongs to the person who initiated it; this does not mean personal credentials were used.

If usage statistics are busy, retry shortly. If a long time range repeatedly fails to load, try a shorter range.

The visible page refreshes every 60 seconds and pauses when hidden or closed. Failed refreshes keep the existing data and retry later. While paging or expanding records, summaries keep updating but records remain in place; choose **Update records** or **Refresh** to return to the latest first page. Records appear in order of end time, newest first, and load in batches of 20. On desktop, the standard management pager shows the actual filtered record count and page count and supports direct page jumps. On mobile, more records load automatically near the bottom; if loading fails, retry in place. Changing filters or explicitly refreshing resets the loaded records. Custom date ranges stay fixed during automatic refreshes.

Input includes cache reads and writes; output includes identifiable reasoning tokens. Cache and reasoning details are not added to the total again. Main and subagent conversation requests, compaction, prediction, and title generation are recorded in their respective categories rather than mixed into Conversation. Failed or cancelled requests retain usage already reported by the provider. Missing token fields are recorded and displayed as 0. Total tokens are input plus output; later usage updates revise the same record.

Summaries, filtered totals, trends, breakdowns by agent or model, and records show cache-read tokens with the hit rate in parentheses (recorded cache-read tokens divided by recorded input tokens). Aggregate rates are token-weighted, not averages of per-request percentages. The cache-colored segment is part of input and does not increase the bar height or total. Tooltips and expanded records list cache-write tokens separately. Unreported cache counts display 0. Missing or zero input produces a 0% hit rate. Time buckets without requests also display zero. This recorded-usage convention does not mean the provider confirmed zero consumption.

Nodes queue usage and resend it after reconnecting, so historical charts may change. Previously received records remain available while a Node is offline. Server records are retained for 90 days; pending Node records are bounded by capacity and retained for up to 7 days. Collection starts when the feature is enabled; old sessions and external CLI history are not imported. External agents may not expose every request. These statistics are not a provider bill or remaining quota. Usage belongs to the person who initiated the input, not the credential or Node owner. You can view only your own records.

## Common problems

- **Offline Push did not arrive:** In **Settings → Notification preferences**, check the account's delivery choice and this device's Push subscription. Confirm that an administrator enabled Web Push and that browser and operating-system notification permissions are allowed. If another workbench for the same account is online, the notice stays in-app instead of being sent by Push.
- **A Workspace opens blank:** Check that its Node is online. Check for unsaved edits and running terminal commands before closing and reopening the Workspace tab. Do not remove its registration to troubleshoot a blank page.
- **The Workspace switched but failed to load:** A temporary network error leaves the target selected; retry or switch to another tab. If the Workspace is confirmed missing or access was revoked, its content is cleared and the tab follows its fallback behavior. If cached content did not return, report the Workspace and time of the failure; do not delete its registration.
- **A Workspace is missing:** Check its owner or sharing access, or ask a resource administrator to verify its registration.
