---
title: Choose an Environment and Start a Chat
lastUpdated: 2027-01-01
---

# Choose an Environment and Start a Chat

Use **Work → Chat** to work on documents or analyze attachments with a published environment. You don't need to select a Node or register a Workspace. To edit project files directly, use Git, or open a terminal, switch to [Work](navigation.md). Environment access doesn't grant those permissions.

## Create a conversation

1. Open **Work** and select **Chat** above the sidebar search field. Select the **New chat** bubble with a plus next to **Chats**.
2. Check the environment below the message box on the right, then choose a model and reasoning effort on the left. New chats start with the environment you last chose. If you haven’t chosen one or it’s no longer available, the first available environment in the list is selected. You can choose your enabled personal chat models. In Enterprise, you can also use available chat models granted directly to you or through your organization. **Check the selection before sending.** The selected provider may receive conversation history, environment instructions and file contents used in the request.
3. Write a request or add attachments. For example, attach meeting notes and ask, “Group the action items by owner and create a spreadsheet I can download.” On desktop, press `Enter` to send or `Shift+Enter` for a new line. On mobile, tap **Send**. `Enter` adds a new line.
4. The first send creates the conversation, uploads the attachments, then sends the message. **A new title alone doesn't confirm delivery.** Check that your message appears in the conversation. **Related files** becomes available after creation.

If no environment is available, ask the administrator to check publication and access. In Community Edition, the administrator uses their own environments. In Enterprise Edition, you can use environments granted to your organization or an ancestor organization. Opening the page or selecting an environment doesn't create a conversation.

## Send messages and attachments

After your first message, type `@` followed by part of a name or path, such as `@report`. Choose a file or folder from this chat’s **Related files**. Check that its tag appears before sending. Removing the tag doesn’t delete the file. If you can’t find it, check **Related files** and try another keyword. Files in other chats won’t appear, even within the same project. For your first message, select **+** at the bottom left of the message box to attach a file instead.

Type `$` to [reference a secret](composer.md#reference-a-secret). Choose a personal environment secret or a temporary secret for this chat. Enter the value in the dialog, never in the message. New tasks in this chat automatically receive temporary secrets for 24 hours unless you delete them earlier.

Each chat has its own unsent text draft, and **New chat** has a separate one. In the same browser tab, you can pick up where you left off after switching back, reloading the page, or reopening a closed chat from history. Attachments and quotes stay with their original chat. Add them again after a reload. Sending successfully, clearing the text, or deleting a chat clears only that draft. Signing out clears all chat drafts in this browser tab.

This browser remembers your last environment and the model and reasoning effort you chose for new chats in each environment, separately for each account. Changes in existing chats don’t affect these preferences. They don’t sync across devices. If the saved model is missing or unavailable, Chat tries the environment default, then the first available chat model in the catalog. An unsupported effort resets to the model default.

If you lose access to a chat’s saved model, requests that don’t specify a model (including scheduled tasks) use the fallback order above. **The provider may change.** If you explicitly request an unavailable model, the message won’t send. Choose another model and try again.

Chat uses MAR Agent. You can't change the Agent or permission mode, select Skills, or reference Workspace files directly.

After sending, select a file name or image thumbnail in your message to preview it. A file name in the conversation history doesn’t mean the file is still available.

**Message attachments are temporary.** They may disappear between messages and do not appear in **Related files**. For later use, upload the file there or ask the Agent to keep the attachment while it is available. Check the list before relying on it. If it is gone, attach it again.

- **Send files with a message.** Select **+** and choose **Files**, or **Take photo** or **Photos** if your browser supports them. You can also paste files or drop them into the message box and confirm the upload. In an existing conversation, selecting or pasting files starts the upload immediately. Attach up to 32 files per message. Compress folders first. Select an image thumbnail to enlarge it. Wait for uploads to finish; retry or remove individual files that fail.
- **Queue a message.** When the chat is busy, press `Enter` on desktop or tap **Send**. Hover over the message or **Steer** to see the source and time it entered the queue. Webhooks show a short commit ID or request number only when event context is enabled and the details are available. You can edit or delete messages above the input box, or select a drag handle to reorder them. **Steer** gives a message priority and may interrupt the current task. If a message fails to start, check it and select **Steer** to retry. There is no automatic retry. Check the chat before resending after a node restart, as the queue may be lost.
- **Add instructions during a task.** If supported, press `Ctrl+Enter` on desktop or slide up from **Send** and release on mobile. Your instructions appear as a separate message and may take effect after the current reply and tool calls finish. If the Agent can't accept them directly, or you change settings such as the model, sending may stop the current task first.
- **Stop a task.** Select **Stop** or press `Esc` in the message box. You can stop during preparation as soon as the control is available. If the message hasn't been accepted, the draft stays in place. Wait for the task to stop before sending again. Stopping pauses the queue. A new message or external event, including a Webhook, gets priority once the task stops. The original queue resumes only if the new input starts successfully. You can also select **Steer** on a waiting message.

On mobile, you can also slide up from **Send** and release inside the message box to submit. Release above the top edge to cancel and keep your draft. Move back inside before releasing to submit after all.

## Keep working toward a Goal

**A Goal can continue across turns and use model credits even after you close the page.** Define the scope and how to verify completion. For example, send `/goal Compare each entry in the attached statements, list discrepancies, and verify the totals`.

You can also type `/` and select the only command, `/goal`, by clicking it or pressing `Enter` on desktop. When the **Goal** tag appears, enter your objective and send it. A new chat is created only when you send the objective. To cancel before sending, close the tag.

Use the Goal card to **View** progress, **Edit** the objective, or **Remove** it. Regular messages wait in the queue until the Goal ends. **Remove** or `/goal --clear` prevents further turns without interrupting the current one. Choose **Stop** to interrupt it and pause the queue.

Background preparation and failed runs can each retry up to three times. If the first or a later turn still cannot start, the Goal ends and queued messages can proceed. Check the notification center for the reason and error code. Goals do not resume after a node restart. Before resubmitting, check the chat history and existing results to avoid repeating work.

## Schedule a task and handle approvals {#chat-automations}

In an existing chat, ask “Every weekday at 8 am, summarize the project updates and notify me if anything is blocked.” **The task starts enabled.** Check the next run and time zone in the reply. Runs use the current environment and model, can consume your quota even with the browser closed, and post results to this chat.

Open the chat menu → **Chat automations** to check the schedule, change the instructions, pause the task or view execution records. You can also ask the Agent to make changes. If creation is uncertain, check the list before asking again. Recurring runs skip a busy chat rather than interrupt it. For a one-time task, you can set a catch-up window. Switching environments pauses tasks; review them before re-enabling. Deleting the chat stops its schedules.

**Trigger a task from GitHub or GitLab.** In **Chat automations**, create a task, enter your instructions and open **Webhook**. For a Webhook-only task, leave the schedule empty and save it as disabled first. Create a Secret, copy the URL for your provider and [configure signing](sessions.md#webhook-triggers). Enable the Webhook and the task, then save. Only your saved instructions run by default. Enable **Attach event context** to include details such as the repository and commit. Keep the Secret out of your instructions.

Webhook deliveries queue when the chat is busy. Check execution records for the source and status. Revoking a Secret blocks future verification with it but does not cancel accepted tasks. If the node is offline, retry from the provider after it reconnects.

Chats always use **Auto**. Unlike work session automations, both scheduled and Webhook-triggered tasks in a chat wait when a tool needs approval. Open the notification, check the proposed action and its inputs, and allow or deny it in the chat. The call won’t run if you deny it, stop the run or let the request expire after 10 minutes. If you missed the deadline, check the result before asking again.

New tasks run without completion notifications by default. To get a notification after each run, edit the task, turn on **Task notifications**, and save. Approval requests and reminders you ask the Agent to send are independent of this setting. Offline delivery follows your notification preferences. A successful submission confirms an in-app notification, not email or push delivery.

## Manage related files

When you select a chat, your browser tries to connect directly to the node. A link icon on the active tab means the connection is ready. Hover over it for connection details. You can upload, preview, or download files without waiting for the icon. If a direct connection is unavailable when a transfer starts, the server relays it. A transfer interrupted midway won’t automatically switch to the relay. If you’re unsure whether an upload finished, refresh **Related files** before retrying to avoid duplicates.

Use the split-pane button beside the chat title to open **Related files**. On a narrow desktop or phone, the panel covers the messages. Select the back arrow to return to the chat.

**File changes** lists edits to your files, not internal working files or the chat’s preferences file. If a file is later deleted, you can still [review a saved diff](conversation.md#inspect-this-file-change) but can no longer open the source file.

| What you want to do              | How it works                                                                                                                                                                                                                                                                             |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Upload without sending a message | Click the upload area in **Related files** or drop multiple files there. They upload to `files/` in sequence. One failure doesn't block later files. They aren't attached to the next message automatically.                                                                             |
| Find uploads and results         | Browse uploads and results together. Select a folder to expand it. Duplicate uploads get a suffix, such as `image (1).png`. Use the name shown in the list.                                                                                                                              |
| Preview or download              | Select a file or a link in a reply that identifies it unambiguously. A path written as plain text isn't a link. Read-only previews support line navigation, larger images, PDFs, media, and supported Office files. For text over 512 KiB, download the file to read beyond the preview. |
| Keep a previous version          | The Agent normally revises the same file in `files/`. It doesn't keep a copy of every edit. Download important files first or ask the Agent to keep a previous version under `files/bak/`.                                                                                               |

You can open an image or file linked in a reply without opening **Related files**. A link shows the file at that location when you open it, not a saved copy. Reopen the preview to see changes. Temporary files in `/tmp` or `/workspace/scratch` may be cleared. Download important results or ask the Agent to save them in `/workspace/files`. If a temporary file is gone, ask the Agent to recreate it.

Expand a folder and select **Load more** to see the next page. If loading fails, select **Retry** under that folder.

If a new file is missing, open **Related files** and select **Refresh files** to the right of the upload area. Expanded folders stay open.

**Deletion can’t be undone.** Select the delete button beside a file or folder. Check the folder path before confirming. Deleting a folder removes it and everything inside it, including collapsed subfolders and files you haven’t loaded. If the Agent is writing files, wait for it to finish. If deletion fails or the result is unclear, refresh **Related files** and check before retrying. If the original path was already in use during recovery, look for a folder starting with `recovered-` in the same parent folder and check it for your original files.

### Preview an HTML page

You can preview files yourself even if the environment has no browser.

Only preview trusted files. Page scripts can read other files in **Related files** in this chat. Click an `.html` or `.htm` link in a reply. The side panel tab shows the page title or, if there is none, the filename. Opening another HTML file replaces the page and discards unsaved input. Close the preview tab to return to **Related files**.

**Only share the full preview URL with people you trust.** Anyone with the link can view the saved file and its preview resources without signing in for up to one hour, including changes saved during that time. Copying or refreshing the link does not extend it. If access ends or the link expires, reopen the preview from the original Workspace or chat.

### Preview Markdown in a separate window

Open a Markdown file in the chat or in a separate file window. Select **Preview** to see the formatted document on its own. To add a watermark, select **More** → **Markdown Preview Settings**.

Standalone HTML and Markdown previews of saved files open in your current browser on the web and in the installed web app. MAR Desktop uses your system’s default browser.

On the preview toolbar, **Download file** saves only the current HTML file, not separate images, stylesheets or unsaved input. **Open in browser** opens the same preview in a new tab. The new tab reloads when the page or a loaded resource changes, even after you close the side panel. Reloading discards unsaved input on the page. If images or styles are missing, check the relative paths and files, then refresh. Temporary files and attachments have no **Open in browser** button.

Save your input before switching tabs at the top of the workbench. When you return to the chat, the same side panel tab stays selected. If it was the HTML preview, the page reloads from the original file and **you lose unsaved input**. A preview you closed stays closed.

When the current HTML file or a local file it loaded changes, the side panel reloads the page. **You lose any unsaved input on the page.** If you are on another tab, the update waits until you return. Select **Reload** if the page still looks out of date. Previews opened from a separate source window also update automatically. Temporary HTML files and attachments open as single documents. They cannot load neighboring files and do not reload automatically.

To inspect the source first, select the filename in **Related files**. Choose **Run HTML preview** or press `Ctrl/⌘ + Shift + V` to run it. Hold `Ctrl` (`⌘` on macOS) while clicking a file link in a message to open the file in a separate window.

Follow relative HTML links in this chat, then use **Back**, **Forward** or **Reload** on the toolbar or the right-click menu. Right-click selected text to copy it or an editable field to paste plain text. If the browser blocks clipboard access, use keyboard shortcuts instead.

External sites and network resources are unavailable. If styles or charts are missing, ask the Agent to embed them or use relative paths to files in this chat.

Each page can load up to 512 files totaling 16 MiB, counting each file once. If the page fails to open or some content is missing, ask the Agent to check relative paths, compress images, or reduce the file count, then select **Reload**.

## Open the browser in a chat {#chat-browser}

In an existing chat with network access, open the **Related files** panel, select **+ → Browser** on its tab bar, and enter a URL. If the panel is hidden, use the split-pane button beside the chat title first. If the option is missing, check that the environment allows network access and the Node is online and supports the browser. If you still need help, contact your administrator. HTML links to chat files still open in the preview tab without using your website sign-ins.

When you switch to another chat or Workspace and back, the Browser tab stays open as long as you keep the original chat tab open and use the same environment. If Browser was selected, it reconnects when the side panel is visible. If you were viewing files, select **Browser** to return to it.

When the Agent shows you a page, the browser opens in the active chat. You can both use the same page. All sites and tabs in this chat’s browser, including new tabs, share the same mode. Save your work before you [switch between desktop and mobile sites](browser.md#site-mode). Only the current tab may reload automatically.

**Sign in only if you trust the environment.** With **Browser Use** enabled in **Settings → Browser**, the Agent can see and interact with signed-in pages in this chat. Sign in on the website yourself, then ask the Agent to continue. Never send passwords or verification codes in chat. With Browser Use off, you can still browse manually and the Agent can test pages separately using Playwright.

Other chats and Workspaces do not share this chat’s website data. **Switching environments keeps sign-ins.** Switching to an environment without network access closes the browser, but you may still be signed in when access returns. Sign out first or start a new chat to keep the new environment separate. Closing the panel does not sign you out. Permanently deleting the chat also removes its browser data.

## Switch environments in a conversation

**The new environment can read the conversation's existing messages and files.** Start a new conversation if you want to keep them separate. Switching changes the instructions, environment files, connectors, and network settings. Old links to environment files may stop working.

1. Wait for any run, send, upload, or rollback to finish. Select the environment name near the message box.
2. Choose another published environment you can use on the same Node and confirm. Wait until the page is ready before sending. History, uploads, outputs, and your unsent draft stay in place. The next run uses the new environment.
3. Check the model. The current model stays selected if allowed; otherwise the new environment's available default takes priority. No available model, insufficient quota, or a confirmed failure leaves the original environment in place. If the connection drops, wait for the page to confirm the selection instead of submitting again.

Switching doesn't move your conversation or change the environment preference for new conversations. Draft edits by an administrator have no effect. Publishing doesn't interrupt a running task. An update takes effect only once the next run starts successfully and accepts the message. Selecting the same environment again won't force an update.

## Let this chat work with Agents {#agent-collaboration}

A regular chat can follow work without becoming your Personal Agent. **Work content may enter chat history and be sent to the selected model.** Choose a trusted environment and model. Specify what the Agent may inspect, whether it may edit files, and which approvals it may handle. Approval can take effect immediately. Remote commands and copies also require node access.

1. Open **… → Agent Collaboration** from the title or history menu of an existing regular chat. It is off by default. Enable it and select **Save**. It takes effect on the next run. If the switch is missing, check whether this is your Personal Agent, then ask an administrator to check versions and access.
2. Try “Start a session in the development workspace to review recent changes. Report back without editing files.” Confirm the node and workspace if names overlap. **Acceptance does not mean completion.** Requested results return to the originating chat without interrupting a response. Follow-ups can use model quota even when the page is closed.
3. Disable the switch and save to revoke further calls and follow-ups. This does not stop delegated tasks or recall shared content. If the connection drops or a result is missing, check the original session in the target workspace before resubmitting.

The switch affects only this chat. It does not change personal or project memory settings or take over account-wide notifications. Your Personal Agent already has collaboration access. Automatic handling is separate. After switching environments or unsetting your Personal Agent, enable collaboration again if needed.

## Set up a Personal Agent

**Work content can enter the chat history and be sent to the selected model.** Choose a conversation whose environment and model you trust. The assistant can read work sessions you can access and approve or reject requests from work you initiated. Approval may start an operation immediately.

1. Open **… → Set as Personal Agent** and confirm. If the chat has a system-generated title, it changes to **MAR Assistant**. You can rename the chat at any time. Removing or re-enabling the assistant keeps your custom title. Your account has one assistant above Projects. Choosing a different chat restores the previous one to a regular chat without deleting it.
2. Ask, for example, “Which sessions in the development workspace are waiting for approval?” If the assistant asks you to confirm, review the operation first. If the outcome is unclear, check the work session before asking again. Scheduled runs can query work but cannot decide approvals.
3. Select **… → Remove Personal Agent** to return to a regular chat, even if the assistant is listed as **Unavailable**. This does not undo completed actions. After a role change, wait for the current reply to finish before sending another message.

Try “What needs my attention?”, “Which task just failed?” or “What did the last alert say?” The assistant can find recent main sessions across workspaces. If names overlap or a Node is offline, confirm the target. Reading an alert does not mark it as read or resolve it.

**Automatic handling uses model credits and may approve operations or answer questions on your behalf.** It is off by default. Set clear limits in your instructions first, then choose **… → Personal Agent settings** in the assistant chat. Enable **Automatic handling** and select **Save**. New approvals and questions from main work sessions, urgent alerts and review requests can wake the assistant. A review request is not an approval. The switch does not authorize an action or replay earlier alerts.

The inbox updates immediately. If the assistant is busy, approvals and questions may already be queued. The assistant may see them after you take over. Check the work session for the current status. Reading or deleting an alert does not cancel the request. A large backlog or a server restart can prevent delivery to the assistant. Alerts for pending questions and approvals may wait up to 15 seconds. Urgent alerts and review requests do not wait. If an answer is explicitly rejected for an invalid format or choice, the assistant can correct and resubmit it. Open the work session to take over. If the outcome is unclear, check the original request before acting. In **Personal Agent settings**, disable **Automatic handling** and select **Save** to stop new events from reaching the assistant without interrupting its current work. Switching assistants turns this setting off. Turning off automatic handling preserves separate follow-ups. When you switch assistants, the previous chat stops receiving results from its old delegations.

**Set the scope before delegating.** Your assistant can start or reuse a session in an authorized workspace, change its goal, stop the current task and decide approvals for delegated work based on your original request. It may approve an operation without asking you first. You can take over in the work session. Stopping a task does not undo changes. Scheduled runs can only query work.

For example, ask “Start a session in the development workspace to review recent changes and tell me when it finishes.” By default a follow-up tries to steer an existing session immediately. If the running task cannot accept it, this may interrupt and replace that execution. Ask to queue the update if you want to avoid interruption or receive a separate result. Acceptance does not mean completion.

**The assistant can keep working and using model credits even after you close the page.** Work results and approval requests arrive in the original chat when it is idle, along with their source. The assistant uses your instructions to decide what to do next. For a report only, say “Report the findings without making changes.” For follow-up work, try “If the review finds issues, have the work session fix them and rerun the tests, then tell me the outcome.”

You can also ask to follow a running task once or cancel the follow-up without stopping the task. Each follow-up lasts up to 24 hours. Alerts use the chat’s notification settings. If you switch assistants, lose access or the follow-up expires, check the work session for the result.

**Remote commands and copies require permission to use each target Node.** Specify the Node, command or source and destination, and absolute remote paths. No workspace is required. Commands run as the Node service account with your applicable environment variables and personal Git credentials. Files can move between the chat environment and a Node or between Nodes. Copies can overwrite existing files. Confirm the destination first. If disconnected, check the result before trying again.

The assistant can read existing personal memory according to your settings. Messages sent while it is your assistant do not contribute to personal or project memory. Removing the role resumes learning from new messages only.

## Review and update personal memory

In **Settings → Memory**, **Use personal memory** is at the top and is on by default. Changes save automatically. Turning it off hides the summary and input field without deleting your summary or notes. New requests won’t use memory. When you turn it back on, only new messages are processed. If an administrator disables memory, your switch is unavailable but retains your choice.

When both switches are on, the server sends new conversation text and existing memory to the configured model. Automatic processing is scheduled after five minutes without another completed reply in that conversation. To update the summary sooner, follow the manual steps below.

The Agent looks up notes and updates personal and project memory as needed. Changes are saved together when the Agent finishes. The first time it processes a project, it can also use recent personal notes from chats in that project without rereading the full chat history. If processing fails, existing memory stays intact. If the first attempt fails, the Agent retries that initial review after new messages in the chat.

Both automatic processing and manual edits can make several model calls. Each counts toward **Usage statistics → Memory processing**. Summaries and notes are encrypted at rest, but search terms are stored in plain text. Keep passwords and keys out of your messages.

Conversations under the same account can use personal memory across projects, environments, and Nodes. They can also reference past messages you still have permission to read. If a conversation is deleted, access changes, or a Node is offline, the Agent may still recall details from notes already saved to your account. These recollections aren’t quotations. Verify important details independently. Moving a conversation or rolling back history doesn’t reset the summary either.

Open **Settings → Memory**, read the summary, enter a request such as “Forget my previous travel plans,” and select the paper plane. Progress and elapsed time appear below the input. You can select **Stop** before saving. Check the latest summary afterward. Stopping does not undo changes already saved. If the request times out, your input stays in place so you can retry with a narrower request.

Check the updated summary. Rewriting an entry counts as removing the old entry and adding a new one. This changes only the summary, not existing retrieval notes or the original conversations. If the summary changed in the meantime, review it before sending again. If the model is unavailable or access is denied, the summary stays intact. Contact your administrator. If the outcome is uncertain, the page reloads the summary without resending your edit. Temporary read failures are retried automatically. You can also select **Retry**. Check the latest summary before resending.

Administrators can open **MAR Agent Models → Advanced → Memory processing**, select a model reachable from the server and a reasoning effort, enable memory, and save. Users need access to that model. Disabling memory hides the summary and input field and stops further processing and use in new requests.

## Automatically maintain conversation requirements

**For all your conversations:** Open **Settings → Personal Instructions → Chat**, enter a preference such as “Give a concrete example when explaining a concept,” and select **Save**. It applies from your next run. **Clear** removes this default. Conversations don't use **Common** or the **MAR Agent** tab.

**For this conversation only:** Say “Include sources in every report from now on.” You don't have to say “remember.” The Agent keeps ongoing preferences in `files/AGENTS.md`. They refine account defaults. To change a rule, explain what to replace or remove. Current requests and environment rules take priority.

The Agent loads these preferences at the start of each task. They are hidden from **Related files**. Ask the Agent to show, change, or clear them, or say which preferences not to save. Uploading a file named `AGENTS.md` saves it under a different name without replacing your preferences.

One-time requests, quoted third-party material, inferred preferences, and secrets such as passwords aren't meant to become lasting rules. Don't send secrets or use saved instructions to preauthorize future deletions or publishing. To change guidance for everyone using an environment, ask an administrator to edit `AGENTS.template.md` in the source Workspace, test it, and [publish a new version](../administration/conversation-templates.md).

## Branch from an earlier message

To try a different approach without changing the original chat, wait until the chat is idle and choose the branch icon beside a completed message. The environment must still be available. **The only file copied is the current `files/AGENTS.md` preferences file, if present.** Uploads and generated files stay in the original chat. Upload them again if you need them in the branch.

- Choose your own message to keep the history before that turn.
- Choose an Agent reply to keep the entire turn, including anything that followed that reply in the same turn.

Select **Create branch** to open the new chat. Your draft stays in the original chat. The new chat does not insert or send the selected message. The title adds a suffix such as `(Copy 1)`. “Branched from the original chat” marks the end of the inherited history. If the page doesn't switch, refresh the history and look for the numbered chat before trying again.

## Roll back conversation history

**Rolling back permanently deletes the selected user message and all later history. It does not restore any files**, including `files/AGENTS.md`. Save anything you need first. Rollback doesn't create a branch or a new conversation.

When the conversation is idle and the Node supports rollback, use the rollback action beside your message and confirm. The original text returns to the message box for editing and resending. Rolling back an instruction sent during a task preserves messages and activity from before that instruction. If the rollback point changed, reopen the conversation and check the history before retrying.

## Use the three-pane workspace

On desktop, history is on the left, messages in the center, and related files on the right. Collapse the left pane for more reading space and expand it to return to history. On mobile, tap the button beside the title for history or **Files** at the right end of the chat title bar to open or close the file list.

- **Find a conversation.** In **Chat**, enter part of a title to search all chats you can access, including older chats and chats in collapsed projects. Search does not include message text. Scroll for more results, use **Refresh chat history** to repeat the search, or retry a failed page where it stopped. Clear the search to return to the directory.
- **Read earlier messages.** Scroll up for older messages and return to the latest to jump back down. A green dot in history means a task is running or stopping. After each run, logs over 20 MiB are automatically pruned to about 10 MiB when a suitable compaction boundary exists. Unreferenced history resources are also removed. A notice at the top means older records were permanently removed. Include relevant background again in a message if you need the Agent to use it.
- **Check completion notices.** Notifications for success, failure, and unexpected interruptions remain available for 24 hours. Selecting one opens the conversation and clears its unread markers. Stopping or deleting a conversation doesn't generate a completion notice. If you are viewing the chat, the notice may already be marked as read. Open **Sessions & notifications** and choose **Notifications** to find it, or select the chat in [Recent Runs](conversation.md) to continue.

## Organize conversations in projects

A project is a private group that syncs across your devices. A chat can belong to one project at a time. Files and instructions aren’t shared. The Agent sees the project name even when memory is off.

1. Select **New project** (board with a plus) beside **Projects**. Enter a name and select **Create**. New projects start collapsed. Select a project name to expand it.
2. Hover over the project row or focus it with the keyboard to reveal **New chat** and **…**. Both are always visible on touchscreens. Select the **New chat** bubble with a plus on the project row to start a conversation there. The **New chat** button beside **Chats** starts one outside any project. In both cases, send the first message to create the conversation.
3. To file an existing conversation, use **… → Move to project**. Choose **Remove from project** to return it to the list below the projects. On desktop, you can also drag it to another project.

When no chat is selected, the most recently active chat opens. Opening a chat in a project expands **Projects** and the project itself. Opening an ungrouped chat expands **Chats**. Reloading the page reveals the current chat’s group again without restoring which groups you manually expanded or collapsed.

Projects appear above chats outside projects. Collapse the section to reach conversations outside projects. Pinning a project moves it above other projects. Pinning a conversation moves it to the top of its own list. New pins go to the top by default. Unpinned chats appear in order of most recent activity. To see the date and time of a chat’s last activity, hover over its title or press Tab to focus the chat in the list. Sending a message or receiving a reply can move a chat up. Unpinned projects remain in creation order, newest first.

To reorder pins, clear the search field. On desktop, drag a pinned project above or below another pinned project and release when the insertion line appears. You can reorder pinned chats the same way within one project or within the ungrouped list. Dropping a chat on a project name moves it into that project. You can also choose **… → Move up** or **Move down**.

**Delete project** permanently removes the group and its project memory. Chats return to the list below the projects and keep their pins.

If the project was deleted, look under **Chats** for the conversation. If it hasn’t been created yet, your draft is still available. In chat history, select **New chat** next to another project or **Chats** to continue editing. If the creation result is still unconfirmed, retry the original request first.

### Review and update project memory

Select **… → Project memory** next to the project. If the summary is hidden, check [personal memory settings](#review-and-update-personal-memory). When enabled, chats use personal memory and the current project’s memory, not other projects’ memories. For example, “I manage Pine, code SL-27” may become personal memory, while Pine’s search design belongs in project memory. Moving a chat changes the context for future requests without moving saved memories or erasing chat history.

Enter a correction below the summary and send it. As with personal memory, you can see progress and elapsed time and select **Stop** before saving. Check the summary after the update finishes or you stop it. If the summary changed or the outcome is uncertain, the page reloads the summary. Check it before resending. Editing a summary doesn’t remove recall notes.

## Titles, pinning, and deletion

Your first text message may appear as a temporary title. If you send only attachments, the title starts as **New conversation**. Select the title above the messages and choose **Edit title**. This menu also offers **Chat automations** and any available Personal Agent actions. To pin, unpin, reorder, move, or delete a chat, select **…** beside it in history. Manual titles take precedence over automatic ones. Renaming or pinning doesn't update the last interaction time or back up the conversation.

**Deleting a conversation stops active tasks and uploads and permanently removes history and related files. There is no recovery period.** Deletion doesn’t clear your [personal memory](#review-and-update-personal-memory) summary or retrieval notes. Download what you need before confirming **… → Delete**. Inactive conversations can also be permanently removed under the Node's cleanup policy. The default automatic cleanup threshold is 60 days. Viewing or downloading files doesn't reset it.

Pinned conversations and your Personal Agent are excluded from automatic and administrator bulk cleanup. Pinning a project does not protect its conversations. You can still delete a conversation individually.

## Workspace and network

- The sandbox starts when you first run a program. Programs in the same conversation can see each other and may keep running after a reply. Running commands or code, or interacting with a running process, resets the 15-minute timer. Chat messages, reading history, and background output do not reset it. Switching environments, a Node restart, or limited resources can stop programs sooner. Ask the Agent to save important results in **Related files** and check whether the program is still running before starting it again.
- The template root `/workspace` is read-only. Tool settings and caches in `/home/mar` persist in this conversation after the sandbox restarts and count toward any storage quota. They do not appear in **Related files**. Ask the Agent to save ongoing projects and deliverables in `/workspace/files`. Working materials in `/workspace/scratch` and attachments in `/tmp/attachments` may be cleared at any time.
- **No network** disables network access for programs in the conversation and turns off web tools. **Unrestricted** allows access to networks the Node can reach. Check the environment's network scope before using sensitive data. Connectors must be associated with the environment and available to your account. If a dependency is missing, tell the Node administrator which program or library is needed.

## Realtime and availability states

- **First send interrupted:** Check history and the messages first. If the conversation exists but the first message hasn't been sent, the draft and attachments remain available. Send manually after reconnecting. On the same page, select **New chat** to return to an unfinished first draft. If creation is uncertain, avoid switching environments or models, which could cause a retry to create another conversation.
- **Node offline:** You can still rename, pin, and move conversations. Files already listed stay visible. Wait for the Node to reconnect before opening or changing files. Select **Node offline. Retry** to reload the current chat. If you see **Connection interrupted**, check your network. The page will try to reconnect automatically.
- **Reconnecting or failed to load:** Loaded messages and files stay visible, and your draft is preserved. Wait until the message box is available again before editing or sending. If **Failed to load. Retry** appears, select it in the conversation. Switching conversations or leaving the page doesn't cancel submitted actions. Check the result before resending.
- **Environment update failed or model unavailable:** A failed upgrade preserves history and the previous version. The next send tries the update again. If the model is unavailable, choose another in the model menu. If a model is missing, check that it is enabled for chat. For organization models, ask an administrator to check your access. Disabling, archiving, or deleting an environment prevents new conversations with it, but doesn't delete existing ones.
- **Upload interrupted:** For a message attachment, check the message box and reattach a missing file. For a persistent upload, check **Related files** before retrying to avoid duplicates. An unfinished upload can temporarily prevent environment switching. After an hour of inactivity, the Node removes the temporary file without affecting completed uploads. If you still need the file, select it again and upload it.
- **Files aren't updating:** Reopen the conversation. If the issue persists, share [redacted diagnostics](../troubleshooting/quick-diagnosis.md).

## Availability

At 95% filesystem usage on the hosting Node, new conversations are blocked. This restriction alone doesn't prevent using existing conversations. Available space and per-file upload limits still apply. Only Nodes with hard limits enabled enforce a total persistent storage limit per conversation. If the Node is offline, incompatible, out of space, or unable to provide isolation, ask an administrator to check it.
