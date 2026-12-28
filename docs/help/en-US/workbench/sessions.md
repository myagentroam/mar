---
title: Create and Manage Sessions
lastUpdated: 2026-12-28
---

# Create and Manage Sessions

## Common tasks

- **Start or continue work:** choose **New Session** or an existing session in the Workspace session list. A new session is created only after its first message is accepted. The list shows sessions you are authorized to view; available actions also depend on your current Workspace and Node permissions.
- **Find a session:** search by title. On supported Nodes, search can also find sessions not yet loaded into the list. Search, pagination, and Main / Child Sessions categories remain within their stated list scope.
- **Stop a run:** select **Stop** in the Composer of a running session. This requests that the current run stop; it does not delete the session or its history. Closing an Aside tab, switching Workspaces, or leaving the page does not stop the run.
- **Delete a session:** select **Delete** from the session list's **More** menu. Deletion cannot be undone and also deletes every descendant session, but does not delete Workspace files. Running sessions cannot be deleted. Before confirming, check that you have selected the right session and no longer need its history.
- **Clean up sessions in bulk:** use **Clean up sessions** to remove sessions by activity time. See [Clean up sessions](#clean-up-sessions) for its rules and exceptions.

On Nodes that advertise grouping, **Main Sessions / Child Sessions** separates the session list and defaults to Main Sessions. Sessions with a parent relationship appear under Child Sessions; sessions without one appear under Main Sessions. Search and pagination stay within the selected group. Switching groups does not close the conversation or interrupt work. Each Workspace remembers its group for the current page only; reloading defaults to Main Sessions. A Node without grouping capability retains the mixed list.

Group tabs show only their names and selected state, without running counts or unread badges. Clicking a tab only switches the list; it does not open a session. Individual session rows retain their running and unread indicators. Notifications, recent-session items, and Workspace tabs synchronize Main / Child Sessions when they open a target session.

Click or tap the conversation title to share or rename the session, view its collaboration network, or manage its prompt and scheduled task where supported. Use the session list's More menu to pin, reorder, or delete it. **Copy session ID** is available from the title and list menus; the ID is not shown in the header.

If your Node does not support collaboration networks, the button and menu items are hidden. Use the session list to find and open other sessions instead.

Open the **Collaboration Network** dialog from the icon beside the title, the title menu, or the list menu. Open it from any level in Main or Aside to see that session’s ancestors, siblings, and other connected branches. The session you open the dialog from keeps its blue Current session outline even when you view another whiteboard. Large networks show a notice if the display limit is reached. A green dot on a session means it is running. A green dot on the network button means another session in that network is running, even if it is not shown in the graph. Solid arrows point from parent sessions to their children; dashed lines indicate a currently shared whiteboard. Whiteboards are not nodes. The graph fits the current view at up to 100% on open and when using **Fit network**. Use **Locate** to return to the current session without changing zoom. Zoom manually up to 200% with the mouse wheel or zoom buttons. Drag to pan. On a phone, drag with one finger or pinch with two fingers to zoom.

The right panel opens on **Latest message**, showing the last Agent reply from the session you opened the network for. Select another node to read that session’s latest reply. Use the switch at the top of the panel to show its **Whiteboard**. The panel names the board owner and adds a **Followed** or **Own** tag. If the selected session follows another board, the panel shows that board first. Use the swap button beside the title to switch between the two boards without changing the follow relationship. Select a dashed line to highlight it and jump to its shared board. Switch back to **Latest message** to return to the previously selected session’s reply. Board entries and recent operations are read-only; older changes may show only a summary. Use a session node’s **More** (···) button or right-click the node to open that session in Main or Aside. Closing the dialog leaves the current session unchanged.

The collaboration network opens in **Running only** mode every time. It shows running sessions, the current session, and the parent sessions and paths needed for context. It stays in this mode even when no sessions are running. **View all** shows every loaded session immediately without loading more. In a large network, switching to **View all** keeps the current zoom. Choose **Fit network** for an overview. Open the **Running** count to locate a session on the canvas without changing the conversation or the right panel. When the network reaches its display limit, the count covers only loaded sessions.

The canvas plus and minus keys change only the canvas zoom. Browser zoom shortcuts still go to the browser.

A session can be open in both the main work area and Aside. Opening either side does not close the other, and reopening the same location does not refresh its conversation. Each Workspace keeps independent Main and Aside drafts for message text, skill tags, and references. Switching sessions or starting a new session on one side preserves its input; switching Workspaces restores that Workspace's draft for each side. Even the same session has independent input on both sides, while concurrent duplicate submissions are still prevented. Queued-message edits remain bound to their original session. Closing an Aside session tab stops displaying the conversation there; it does not end the Agent's task, delete the session, or close the main work area.

In work mode, closing a Workspace preserves its drafts in the current browser tab for reopening. Signing out or losing authentication clears that tab’s saved input drafts and queued-message edits so another account cannot restore them. Save important unsent content elsewhere first. This does not delete messages already sent or queued.

Aside keeps at most one session tab per Workspace. Opening another session replaces the previous session tab while preserving Aside's current input and leaving the previous session's task running. Tool tabs such as Files and Terminal are unaffected.

The Aside session header has no session list or split-pane button. On mobile, tap the back button to the left of the Aside tabs, then open the session list from the main conversation header. On desktop, use the main conversation header to collapse or expand Aside.

When a message from another session starts a new run, it appears in the main conversation. Agent operations and messages added by other sessions during the run appear in the [Agent collaboration](conversation.md) group inside the work process. The group does not provide session shortcuts. To view a target session, send a message, or stop its run, open it from the session list or collaboration network. Normal session permissions still apply.

When an Agent sends a message or sets a Goal on an ancestor session that has ended or is stopping, the operation returns `AGENT_ANCESTOR_NOT_ACTIVE` without restarting it. Sending works again once the ancestor is running. Users can still resume sessions manually.

Expand an execution record to inspect the available command or code, output, working directory, exit code, and status. Each call has its own record. **Copy public record** copies that record's available public information, which can be truncated; older Nodes may provide fewer details.

A regular work session must execute in the selected Workspace's valid root or a subdirectory. An independently registered Git worktree uses its own Workspace. Node rejects new execution if the directory disappears, the registered root is replaced, or a link escapes the Workspace; it does not silently switch directories. If queued messages are paused for this reason, restore a valid directory and use **Resume** in the queue. Messages and attachments are retained and can still be removed through the existing queue controls. This check does not make work mode a host filesystem sandbox or change hosted-conversation isolation.

When there is no session to restore, the main work area shows a new session draft, even if the list contains previous sessions. Start typing or select an existing session from the list. A new session is created only when its first message is accepted. On supported Nodes, selecting **New Session** or using its shortcut switches the list to Main Sessions. Manually switching groups afterward does not change the Composer draft.

The session list initially loads up to 30 sessions. Scrolling near the bottom automatically loads up to 30 more; search results continue in the same way. New sessions remain visible in the current list. A small ring marks the pending page. A failure preserves the loaded sessions and pauses automatic loading; select **Failed to load. Retry** at the bottom to continue. Retrying shows only the ring.

While a Node is offline or the page is reconnecting on desktop, the current Workspace’s Session list and loaded side panel content, such as the file tree, stay visible but are disabled. You can still read messages already loaded in the main Session. Your draft is preserved. Wait until the message box is available again before editing or sending. If no session has loaded, select **Node offline. Retry** to check the Node status again, or wait for automatic recovery. If you see **Connection interrupted**, check your network. The page will try to reconnect automatically.

If the initial conversation or earlier history fails to load, already displayed messages remain. Select **Failed to load. Retry** to try again. The page does not repeatedly retry or show duplicate popups for the same failure. Reconnecting the page or its live updates restores reading only; it does not rerun an Agent task.

A turn can contain collapsible **Work processes**, showing public reasoning, tool calls, and file operations in order. Agent replies, approvals, and questions remain separate. The current process opens by default and collapses when finished; your manual choice is retained. Only reasoning the Agent makes public is shown. A short preview uses the latest available text; expand it to read more. Reasoning text is not a run status, and file details still open in their dialog.

Scroll to the top of the conversation to load earlier messages. They appear above while your current reading position is preserved. If the top marker is still visible after the initial load, at most one additional page loads automatically; history is not fetched continuously. A failed load does not clear displayed messages; select **Failed to load. Retry**. **Sending** means the message is being submitted, not that the Agent has started. Run status comes from Node; when no specific action is available, the page shows **Running**. Duration uses reliable Run start and end times, includes waits and continuation in that Run, and is omitted when timestamps are unavailable.

Use the session list to reopen, rename, pin, reorder, or delete sessions. On supported Nodes, title search can find sessions in the current Workspace even if they have not been loaded into the list. Clear the search to restore the normal list. Search and pagination stay within the selected Workspace. Deleting a session also permanently deletes all of its child sessions at every level. This cannot be undone, but it does not delete Workspace files.

Working sessions hide Delete. If a session starts working during deletion confirmation, the operation is not submitted. After a delete request is sent, message submission for that session is blocked for up to eight seconds. The timeout does not cancel the delete request. Rename and Pin remain available.

On supported Nodes, choose **Session Prompt** from an existing session's More menu to save multiline instructions of up to 20,000 characters. Leave it blank and save to clear it. The setting belongs only to that session and survives reopening or a Node restart. It is appended after the sender's shared and Agent-specific personal instructions, without replacing account settings or appearing as an ordinary message.

Changes do not interrupt the current execution. They apply from the next execution, including queued messages, Goal continuation, and messages sent to that session through marctl. You can also [read, set, or clear the prompt with marctl](../operations/marctl.md#persistent-instructions-and-approvals). Clearing stops future injection; it does not remove old instructions already in the Agent's conversation history. Start a new session if you need to isolate old instructions completely. Conversations do not offer this setting.

Sessions discovered from an external Agent appear normally. Their first message automatically validates and activates a safe continuation path; if validation fails, no Run is created.

After a Node restarts, sessions may appear in batches. A slower Agent does not delay sessions already found. Sessions keep their custom titles when they reappear in the list.

A new MAR Agent session uses the first message as a temporary title. The session list and header update as soon as the automatic title is ready, even while the task is still running. A manual title is never overwritten by an automatic title.

## Clean up sessions

**Cleanup permanently deletes matching sessions, not Workspace files.** Check parent sessions first. Deleting a parent also deletes every descendant, even if a child is recent, pinned, queued, or currently open. If a child is running or recovering after a restart, the parent is kept.

In the Workspace session list, select **More → Clean up sessions** and enter 1–365 days (30 by default). Before confirming, check which sessions qualify:

- Sessions with activity before the cutoff or an activity time of `—` qualify. Child sessions are also screened separately by their own activity times.
- When considered individually, pinned, running, queued, recovering, or currently viewed sessions are kept.
- If the scan finishes and the Agent is available but a session cannot be found, cleanup may remove its list entry regardless of age. This does not delete the missing session’s contents.

After confirmation, the dialog shows deleted, skipped, and failed counts and a breakdown of deletions by Agent. The totals include children deleted with their parents.

If cleanup stops early with sessions left to process, the dialog shows **Cleanup partially complete**. Unprocessed sessions do not count as failures. **Not processed** shows the remaining count when known. Cleanup does not continue in the background; you can run it again. An offline Node or unavailable result still produces an error.

## Share a work session

**Sharing is not read-only.** Visitors do not need a Console account. They can see the entire history and future messages, use the session's Agent as you, send messages, upload attachments, reference files or skills, queue or insert messages, and interrupt tasks. Give the link and password only to people you trust.

Choose **Share conversation** from a regular work session's More menu. Expiration is optional; leaving it blank creates a permanent link. Creation shows share text containing the link and a random six-digit password. Choose **Copy** to copy the entire text. Existing records appear below, newest first; you can copy the same complete share text at any time, open their links, or delete them. For older records without a recoverable password, enter the original password once when copying. After verification, future copies work directly; the original link and password remain unchanged.

The header shows the session title and Workspace name. Visitors enter the password to open a standalone chat without a Console account. Access credentials, the anonymous visitor identity, and the name requested before the first message are saved in that browser and restored after refresh or reopening. The Participants panel lists the sharer first, followed by participants viewing any share link for the same session. Anonymous identity and name are shared across links in the same browser. Use the edit button beside your own visitor name to change it across open share pages. Canceling leaves the name unchanged and does not send a message. Visitor names match message authors and are never merged or hidden by Console sign-in; unnamed visitors appear anonymously. The fixed sharer entry shows the account nickname, falling back to the username. The sharer’s green dot appears only while they have a share page open and disappears when their last page closes. Display names do not grant authorization.

Everyone uses the same session, so one visitor’s actions can affect others. The share page hides the model, reasoning effort, access mode, and context usage and its tooltip. There is no input prediction or Workspace management area. File links still open read-only previews, including separate file windows and Markdown or HTML rendering. Read-only mode does not prevent HTML scripts from running. Only preview trusted files; see [HTML preview risks](files.md#steps).

**Signing out does not revoke a link.** Delete its record to stop access. Deletion or expiration immediately disables that link's chat pages and rejects further reads and messages, without stopping already accepted tasks or retracting content visitors have read. Other links and the original Console remain available.

## Automatic continuation after orderly shutdown

In regular Workspaces, MAR Agent can continue after Node receives `SIGTERM` or `SIGINT`, finishes an orderly shutdown, and starts again. A later manual start after a normal stop also qualifies. After reconnecting to Server, Node rechecks current user and model authorization before restoring unfinished work, Goals, and the message queue in the same session. A previously paused queue stays paused. New messages and queue changes are temporarily blocked for that session during recovery.

Ordinary runs show a “System restart continuation” history entry, not a message attributed to manual user input. An active Goal gets one Goal continuation without an additional ordinary continuation. The prompt asks the Agent to inspect the current state after a system restart before continuing. Old tool processes, terminals, approvals, questions, and background cells are not restored, and external actions are not guaranteed to happen exactly once. Queued inputs are prepared again in their original order, including their attachments; old attachment preview URLs are not guaranteed to remain valid. If a pending message exceeds the [attachment retention limits](file-reference-and-attachment.md#attachment-retention), the session will not resume automatically.

Unexpected exits, forced kills, power loss, failed handoffs, other Agents, conversations, and administrator-controlled upgrades are excluded. Lost access, unavailable models, or inputs that cannot be rebuilt never bypass validation; check Node diagnostics and take over manually. A handoff is consumed once, not retried on every startup.

## Navigation

The session list, Recent Runs, and Quick Open open sessions in Main. Clicking a notification in the panel, a browser system notification, or an [unread Workspace tab](navigation.md) keeps an already selected Main session in place. If the session is open only in Aside and Aside can be shown, the jump activates it there without replacing your Main session. On desktop, a brief outline shows where it opened. If the session is not open or Aside cannot be shown, it opens in Main without closing any existing Aside tab. Explicit **Open in Main** and **Open in Aside** actions still use the pane you choose.

Clicking the selected Workspace tree entry or jumping to an already open session does not explicitly refresh content or reset your reading position. Repeated selections also leave an in-progress load alone. Use the corresponding refresh action when you need updated data.

<a id="scheduled-tasks"></a>

## Automations

This section covers Work sessions. For chats, see [Schedule a task and handle approvals](./hosted-conversations#chat-automations).

Next to **Work**, select the calendar icon with a sparkle in its upper-right corner to open **Automations**. To see only one session's tasks, select **Automation** from that session's menu. **My automations** defaults to **Only mine**, showing tasks you currently own and can still access. Set **Task scope** to **All visible** to include other tasks you have access to. **Source** defaults to **All**, showing both Work and Chat tasks. Select **Work** to filter by Workspace. The Node name distinguishes Workspaces with the same name. **Chat** shows only your own chat tasks. To create one, open the [menu in the corresponding chat](hosted-conversations.md#chat-automations).

In **My automations**, type part of a task name to search across all pages within the current filters. Clear the search box to restore the list without changing those filters.

Task cards load 20 at a time. Select a page on desktop, or scroll to the bottom on mobile to load more automatically. Each card shows the next scheduled run when there is one, or **Waiting for Webhook** when Webhook is the only remaining trigger. You can still open task details, view execution records, and delete tasks when the Node is offline. Editing requires an online Node.

In the session list, the same calendar icon marks a session with an automation, even if the automation is Webhook-only, paused, or has no upcoming run. **Session automations** shows the current session name even if it has no tasks. Select **View all automations** to clear the session filter and show **All visible**. To resume your work instead, select **Back to source** beside the title. You return to the session or chat you were viewing, even if you opened automations for another session. Opening **Automations** from the main menu does not add a return arrow. New automations created here are locked to this node, Workspace, and session. Opening a conversation notification leaves the Automations page and shows the target conversation.

1. Select **New automation**, then choose an online node, a Workspace, and a run target. Conversations do not support automations.
   - **Existing session**: In **Session**, type part of the title to search the current Workspace or scroll down to load more sessions. The task uses the selected session’s settings at trigger time.
   - **Create a session each time**: Choose an Agent and a fixed model. Selecting a model sets its default reasoning effort, which you can change if the model supports it.
2. Enter a name and a task prompt. In **Schedule**, optionally add one row for each clock time. Set it to **Once**, **Daily**, **Weekly**, or **Monthly**. For **Once**, the node suggests the next date for that time; you can change it. Weekly and monthly schedules can select multiple weekdays or days of the month. If a month has no day 31, that date is skipped. Overlapping times within one task trigger only once. Create separate tasks if different times need different prompts.
3. Check the upcoming triggers in the displayed Node time zone and save. The task runs as its current owner. Saving an edit or accepting a proposal on the web makes you the owner. Opening, cancelling, or rejecting a proposal does not. Run notifications are off by default. When enabled, the current owner is notified when a run ends. Skipped, canceled, or unknown outcomes that never started a run appear only in execution history. Change-proposal notifications are independent of this setting.

Only one-time schedules can catch up after a missed time, within the wait limit you set. Catch-up is off by default. When switching to Server scheduling, tasks and execution records from the old Node scheduler are not imported automatically.

On supported nodes, **Schedule** also offers **Hourly**. Select minutes instead of a clock time. The default is `00` (on the hour); selecting `15` and `45` runs the task at :15 and :45 past each hour. You can combine it with other rules; matching rules trigger only once in the same minute.

If you have access to operate the Workspace, click an online task card to edit it, even if someone else created it. Workspace members with access can also delete tasks and resolve proposals. To delete a task while the Node is offline, open it from its card title, then select **Delete task**. If a saved fixed model is no longer selectable, you can keep that target and edit other settings. The model must still be available at execution time. Use the linked session control on an online card to open that session.

To see one automation’s history, open its saved task card and select the **Execution records** tab. Close a record to return to the list. Switch back to **General** to resume editing without losing unsaved changes. To compare tasks, open **Execution records** in the Automations menu and filter records by **Source**. Select **Work** to narrow the results by Workspace. On desktop, switch pages below the table. On mobile, scroll to the end of the table to load more records. Open a record to see the prompt at trigger time and any recorded start and end times. When you have access to the original run, the details also show its ID and status and let you open the session where it ran. Renaming a task or changing only its prompt does not reschedule it; changing the run times or re-enabling a task recalculates upcoming triggers. **Schedule finished** means there are no more dates, not that every run succeeded.

A session with an enabled task that still has upcoming scheduled times is pinned and shows the schedule icon. You can't unpin the session while any such task remains. Pausing, finishing, or deleting a task does not automatically unpin the session. Pausing keeps the execution records; deleting the task removes them. If an execution may still be entering the queue, retry after it settles or the Node reconnects. Deleting the task does not cancel work already queued. Deleting the target session pauses its tasks and marks them for rebinding rather than switching them to create new sessions.

If a task did not run, inspect its execution record. A busy session or an unavailable service can cause a recurring trigger to be skipped without a bulk catch-up. A trigger matching a specific date can wait within the configured limit (0–60 minutes; new tasks default to 0, meaning no waiting). A dispatch timeout can be retried within that limit only if the request did not reach the admission step. The owner must still have permission at execution time. **Outcome unknown** is not automatically retried and does not prove the task did not run, so verify the run or external result before repeating it manually.

Work session automations automatically approve tool permission requests, including third-party MCP tools; Agent sandboxes and host restrictions still apply, and questions still need user input. In a regular Workspace, MAR Agent uses the built-in `marctl` skill when available. Without it, or with another supported Agent, the built-in `mar_automation` MCP can list, read, create, and update the current session's tasks and read their trigger records. No installation is needed. An update requires the task and its current revision; edits to another user's task become proposals that authorized Workspace members can resolve on the web. For cross-session task management in the authorized Workspace, see [Automations with marctl](../operations/marctl.md#automations). These tools do not manage system schedulers or CI.

### Webhook triggers

For a Webhook-only automation, open **Webhook** and save the basic settings as disabled without adding a schedule. Add one or more Secrets, then enable Webhook and save. The current owner can reveal, copy, and revoke Secrets individually in this tab. Revocation applies to requests verified afterward; a request that already passed verification may still run. Revoking the last Secret blocks new Webhook deliveries without changing the schedule. Turning off Webhook disables the automation if it has no upcoming scheduled run. Transferring ownership also turns off Webhook and invalidates the old Secrets.

If you revoke the last Secret while an automation is paused and it has no upcoming scheduled run, create a Secret in **Webhook** or add a future scheduled trigger before resuming it.

- **GitHub:** use **Copy GitHub URL**, select `application/json`, and paste a Secret into **Secret**. The initial `ping` verifies the connection without running the automation. Identical GitHub request bodies trigger the same automation only once.
- **GitLab:** use **Copy GitLab URL** and paste a Secret into **Signing token**. Instances that only offer the older **Secret token** are not supported.

By default, only the saved prompt runs. The owner can turn on **Attach event context** in the **Webhook** tab and save. Hover over, focus, or tap the info icon for an example. GitHub pull requests, GitLab merge requests, and branch pushes include the provider, event, repository, PR or MR number when applicable, and full commit SHA. The request body, titles, and comments are not forwarded. Other events or incomplete data still trigger the task but indicate that the target is unavailable. For exact reviews, tell the agent to stop if the target is unavailable instead of looking up the latest commit. Scheduled runs are unaffected. Ownership transfer resets this option.

Both triggers automatically approve tool permission requests within the normal sandbox and host limits. If the target session is busy, the event joins its queue. Execution records show the channel and queue status. A delivery already accepted is not run again. An offline Node cannot accept the delivery; use the provider's redelivery control after it reconnects. If a Node stops unexpectedly after admission, an unfinished run may show **Outcome unknown** and is not automatically retried.
