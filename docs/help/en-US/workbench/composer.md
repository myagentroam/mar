---
title: Sending and Queuing Messages
lastUpdated: 2027-01-01
---

<a id="messages-and-composer"></a>

# Sending and Queuing Messages

This page covers **Work**. Regular messages queue during a task. [Chat](hosted-conversations.md) also supports queuing.

**Check the session, attachments, and references before sending.** When switching sessions in the same Workspace and pane, your draft and attachments can follow you. With [input prediction](#prompt-tab) enabled, drafts and authorized history can reach the prediction model before you send anything.

## Send a message

1. For a new Workspace session, choose an Agent in the welcome prompt, then choose an available model, reasoning effort, and permissions in Composer. Switching models selects the target model's default reasoning effort; you can choose another supported setting. Some modes lock configuration while running.
2. Write your message. On desktop, press Enter to send and Shift+Enter or Alt+Enter for a newline. On mobile, Enter inserts a newline; tap the send button to submit. See [Keyboard shortcuts](../reference/keyboard-shortcuts.md) for more.
3. **Priority messages may interrupt the current task.** A regular send starts a turn or joins the queue. While a run is active, use `Ctrl+Enter` to prioritize additional information. If the Agent supports this, the message takes effect after the current reply and tool batch without interrupting generation. Otherwise, the stop-then-send flow applies. Check the message or run status to confirm the result. If it is unclear, check the conversation before retrying to avoid sending twice.
4. Selecting **Stop** pauses the queue. Review pending messages, then run one item or send a new message while idle to run it first and resume the queue.

## Commands, skills, and quick prompts

- Type `/` to see commands supported by the current Agent and skills already loaded in the Workspace. Click a command, or press Enter while the menu cursor is on its match, to run it. Unknown `/xxx` input is sent as a regular message; unsupported commands are not shown. Commands that accept arguments can take them after the command, such as `/goal <objective>`.
- A selected skill appears as a tag above the message body; it is not sent immediately. When you send, selected skills are supplied as resource inputs in selection order and are not shown in the message. Select a tag's close button to remove it. With an empty body and the caret at the start, Backspace removes skills from last to first.
- Create phrases in **Settings → Quick Prompts**, then type `#` to search. Suggestions follow the Settings list order, with case-insensitive alphabetical order for ties. Filtering ranks exact matches before prefixes, then substring matches. The first result is selected by default; press Enter on desktop to insert it. Selecting a suggestion replaces only the matching `#phrase`; it does not send the message or clear the rest of the draft or its attachments.
- While a quick prompt is being saved or deleted, you can’t edit it or close the dialog. If saving fails, your draft stays open for correction. If the result is unclear or the list fails to refresh, reload the list and check the phrase before trying again.

## Reference a secret

Type `$` at the start of a message or after a space, then filter by name and select a secret. Work mode lists the organization, Node, Workspace, and personal secrets available to your session. If names overlap, only the effective entry appears. Chat mode offers your personal secrets and temporary secrets for that chat. **Never paste a secret value into the message.** The message shows a lock icon and the name only. Programs can read the value, so do not ask the Agent to print or log it.

**Temporary secrets take effect as soon as you create them, even if you never send the message.** Your new tasks and [terminals](terminal.md) in the same Workspace receive them automatically. In Chat mode, they apply only to this chat. They expire 24 hours after creation. Reusing a secret does not extend its lifetime.

Choose **New temporary secret**, enter the value, then select **Add to message**. Leave the name blank to generate `TMPKEY_` followed by 16 random characters.

A secret created during a task isn’t available to that task. Use regular Send to queue a message so the next task can use the new secret.

To revoke a secret early, type `$`, select **×** beside its name and confirm deletion. If an environment secret later takes precedence under the same name, **×** removes only the temporary secret. Removing a message tag or editing the queue does not revoke access. Tasks still waiting to start won’t receive deleted or expired secrets. Running processes and open terminals keep their environment. If creation or deletion is unconfirmed, reopen the list to check before retrying.

## Resume a draft or continue a history session

When you return to a cached Workspace session, you can type or send as soon as it is connected and editable; you do not need to wait for history to finish loading. Before the first message to history discovered from an external Agent, the app automatically checks whether it can be continued. If the check fails, the task does not start.

## Edit messages and manage the queue

For `SESSION_INVALID`, refresh and reselect an available model before retrying.

- In a chat or a session on your personal Node, press `Alt+↑/↓` (either Alt key, or `Option+↑/↓` on macOS) to browse text you successfully sent from this browser in that chat or session. Up to 30 messages are kept and expire after 30 days without use. Recalling one replaces the current body without sending or restoring the replaced draft; current attachments, references, and skill tags remain. Signing out clears this local history.
- If a single paste contains at least 3,000 characters, Composer adds the text as a TXT attachment and leaves the message body unchanged. Remove the attachment if you do not need it. Shorter text is inserted as plain text. Press `Ctrl/Command+Z` to undo that insertion in one step.
- On desktop, focus the message field in **Work** or **Chat** and press `Ctrl+Alt+V` to attach clipboard text as a TXT file, even if it has fewer than 3,000 characters. This keeps your message and selection intact and does not send the message. Allow clipboard access if your browser prompts you.
- In a regular Workspace, the body and unsent attachments in each Composer pane are retained when switching sessions. Main and Aside, and different Workspaces, remain separate. Attachments are kept in the current page's memory; after a refresh or leaving the page, add them again. Completed uploads that have not been sent remain for one hour.
- While a run is active, regular messages enter the queue and appear in the conversation only when execution starts. Drag a queue item's handle to reorder it. When multiple items are waiting, use the handle menu to **Move to top**, **Move up**, or **Move down**. Moving an item to the top does not send it immediately. While editing a queued item, press `Esc` to discard unsaved edits without stopping the run.
- Select the image, attachment, or reference summary to preview it without sending the message. The number beside each icon shows how many items of that type are queued. When space is limited, you see a total instead. Open the summary to see filenames, excerpts, and notes. Images are listed by name only. You can add or edit only the message text. Images, attachments, and references stay with the message.
- Select **Steer** to give a queued message priority. It sends normally if the session is idle. If a task is running, the message may add instructions or stop the current task before sending. Review the content first.

## Quote and paste privacy

In a Workspace or conversation, select conversation text—including activity records or text spanning messages—and use the browser context menu to copy it. **Quote** appears only when the current Composer can accept the excerpt. On touch screens, use the system's text selection and copy controls. A quote from an Agent reply is a snapshot added to that reply's source session and input pane (Main or Aside); it does not follow you to another or new session. Return to the original session and pane to continue using the unsent quote. `@` references and selections from files, Diffs, or browser content follow their Workspace draft rules. See [Quote a selected excerpt](file-reference-and-attachment.md#quote-a-selected-excerpt).

When sending from a regular Workspace or existing conversation, submitted content is temporarily read-only. It clears after success and becomes editable again after a failure or about eight seconds. The first send in Chat creates the conversation and processes attachments; editing becomes available when that flow finishes. Removing an attachment while a request is in flight changes only the next draft and does not retract the submitted message. If delivery is unconfirmed, check conversation history before retrying. For an existing regular session, Node can recognize a retry of the same message during a limited retention window in its current process. After a Node restart, record eviction, history clear, or Session deletion, a manual retry may run the message twice. This is not a permanent guarantee and does not cover the first message of a new Session. Stop halts execution but does not retract a saved message; a timeout waiting for Stop does not mean the request was cancelled.

## Prompt Tab

In **Work**, input prediction suggests a next message based on your draft and current task. **It never sends the message for you.** A separate model generates the suggestion. It isn't a report of work the Agent has done.

**Check what goes to the prediction model first.** Each prediction makes a model call and counts toward the requesting user's prediction usage. The model may receive:

- Your draft, the current conversation, some task activity, and past user messages you can access in the Workspace. History is **not filtered by author** and can include other members' messages.
- On supported Nodes, the current Goal, pending tasks and questions, the queue, and information about files and diffs you viewed on this page in the last three minutes. File excerpts are included only when permissions and versions can be verified. Diff browsing history excludes the diff content itself.

The Node keeps diagnostics in its data directory for up to seven UTC dates, including today and the previous six days. These can include drafts, partial context, suggestions, status, and timing. They aren't uploaded to the Server or added to conversation history. Protect this directory as sensitive data.

An administrator [configures the prediction model](../runners/mar-agent.md#prompt-tab-model) and reasoning effort under **Admin → MAR Agent Models → Advanced → Prompt Tab**. Global and personal settings default to on. If either setting is off or no prediction model is configured, the prediction bar stays hidden and the composer makes no prediction requests. It never falls back to the session’s main model. Turning off prediction globally preserves your personal preference. To opt out, turn off **Settings → Appearance → Composer Prediction**. This preference applies to the current browser only.

- **Request a suggestion.** Focus the message box on the active page, then press `Tab` twice within about 300 ms or select **Generate**. You can start with an empty draft or preview a complete replacement. Finish any input-method composition and close open menus first. During generation, pressing `Tab` once or `Esc` cancels prediction without stopping the Agent.
- **Automatic suggestions.** With an empty draft and the page visible and focused, opening a session, receiving a new reply, finishing a task, or returning focus can trigger prediction. Manual failures show a message. Automatic failures are silent and aren't automatically retried.
- **Accept or dismiss.** Review the suggestion before pressing `Tab` or selecting **Accept** to replace the entire draft. Use the system undo shortcut to restore the original text. Edit your draft or cancel to clear the suggestion. Plain `Tab` keeps focus in the message box even when prediction is off; `Shift+Tab` retains its normal behavior.

## Goals

### Before starting

Goal mode lets MAR Agent, Codex, Claude Code, and OpenCode continue work across turns. It automatically continues until the Agent completes, becomes finally blocked, or the Goal is removed; there is no preset turn limit. Before starting, check the Goal, Workspace, and permission boundary. MAR Agent keeps its current permission level; other Agents switch to their respective permission modes that skip confirmation. Removing or completing a Goal does not restore the previous mode, so change it back manually when needed.

Enter `/goal` in Composer to start entering a Goal; use `/goal <objective>` to set or update it and `/goal --clear` to remove it. A bare `/goal` does not set an empty Goal. This is MAR-compatible behavior managed by Node, not Codex's native Goal; it has no native pause, resume, or budget controls. Creating and completing a native Goal during a managed Codex run also ends this Goal.

| Agent       | Permission used in Goal mode |
| ----------- | ---------------------------- |
| MAR Agent   | Keeps the current level      |
| Codex       | Full access                  |
| Claude Code | Skips permission prompts     |
| OpenCode    | Auto-approve                 |

### Start and inspect

After starting, the queue area shows a **Goal** heading and the Goal. Select **View** for the full text, number of turns started, and revision. The conversation shows the full Goal when first started or restarted after an update; automatic continuation shows **Goal continued** without repeating it. Elapsed time is wall-clock time from the first start, including waits and retries. Editing the Goal does not reset it, so elapsed time is not model or tool execution time.

### Steer, update, and exit

| Action                   | Result                                                                                                                   |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Regular send             | Adds to the end of the queue; runs after the Goal finishes                                                               |
| `Ctrl+Enter`             | Prioritizes the message. If the task cannot accept more input, it may stop first. Keeps the Goal and other queued items. |
| Edit and **Update** Goal | Stops the current turn and starts with the new Goal; **Cancel** or `Esc` discards the edit                               |
| **Remove** Goal          | Ends automatic continuation but does not stop the current turn                                                           |
| **Stop run**             | Interrupts the run and removes the Goal                                                                                  |

**A priority message does not guarantee a stop.** After you press `Ctrl+Enter` or select **Steer** on a queued message, the current run and its tools may continue. To interrupt the run, select **Stop run** and confirm that it has ended. This also removes the Goal.

Regular queued messages do not run between Goal continuations or failure retries. After completion, final blocking, or removal, the queue resumes after the current turn closes. After a user stop or unexpected interruption, the Goal does not continue and regular messages remain paused; resuming the queue does not restart the old Goal. If three consecutive turns end normally without tool activity, the system marks the Goal as blocked, not completed, and stops automatic continuation. Check the results before deciding whether to set the Goal again. Only MAR Agent Goals in regular Workspaces can resume through an [orderly shutdown handoff](sessions.md#automatic-continuation-after-orderly-shutdown). Other Agents, conversations, and unexpected shutdowns do not support this recovery. Removing or stopping a Goal does not start an extra Agent run to write a summary.

## Steer on mobile

Swipe upward from the send button and release within Composer to submit. An idle session sends normally; while a run is active, the button shows **Release to steer**. **Release to cancel** appears only after swiping past the top of the input; swipe back into the input to restore sending. A tap or a press without swiping keeps normal send/queue behavior. Nothing is sent before release. Cancelling, switching Workspace or Session, or losing send eligibility preserves the draft. Mobile steer uses the same delivery semantics as `Ctrl+Enter`; not every Agent can accept it without interrupting the run.

## Before you send

- Check that the model, permission level, and Goal suit the task; higher permissions allow a wider range of actions.
- Review references and attachments and include only what the task needs.
- If a send result is unclear, check the Session history first. While a run is active, queue or prioritize the message rather than submitting a duplicate.

## Troubleshooting

- **Send is unavailable:** Check that the session is editable, the Node is online, and the selected model configuration is still available.
- **Input prediction is unavailable:** Check your personal setting and Node support, then ask an administrator to verify the global setting, prediction model, credentials, and resource access. Prediction does not fall back to the session's main model.
- **Plan or Compact is unavailable:** Check that the Agent is online and the session is not read-only, then see [session troubleshooting](../troubleshooting/session-run.md).
