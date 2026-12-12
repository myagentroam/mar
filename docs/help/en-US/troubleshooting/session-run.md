---
title: Session Not Progressing or Unable to Send
lastUpdated: 2026-12-12
---

<a id="session-stuck-in-working-or-idle"></a>

# Session Not Progressing or Unable to Send

In **Work**, open the original session and check the latest message, tool card, and queue. **A browser disconnect does not automatically stop a task on the Node.** If you're unsure whether a message went through, reconnect and check the conversation and queue before sending it again.

## Match the symptom

| What you see                                                   | What to do                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The session stays in Working                                   | Look for a permission request or a question awaiting your answer. Check the latest tool output. Select **Stop** only if you no longer need the task.                                                                                                           |
| The session is Idle but messages remain in the queue           | Idle means nothing is running, not that the last task succeeded. Stopping a task pauses the queue. Review the pending messages, then run a specific item now or send a new message while idle. The new message runs first and the queue resumes.               |
| Input or some actions are unavailable                          | Check [Node connectivity](node-offline.md) and look for a pending send, history sync, attachment upload, or context compaction. You can't change the model or permissions during a run. A disabled control does not mean the session is permanently read-only. |
| The first message fails in a session created in another client | Check whether that client is still running a task. Ask the administrator to verify the Agent sign-in and Workspace path under the Node service account. Retry once the conflict clears, or start a new session if you can't continue.                          |

`Ctrl+Enter` gives a message priority. It doesn't refresh the session. It may add instructions to the current task or stop the task before sending. See [sending and queuing messages](../workbench/composer.md).

## After reconnecting

- Reopen the session and verify the latest reply, task outcome, and queue. Refresh the session list once if needed. Avoid repeatedly selecting **Stop** or **Send**.
- If an earlier image is missing or unreadable, MAR Agent skips the image and continues with the text. If the image matters, attach it again or ask the Agent to read the available source file. You don't need a new session.
- If the issue persists, [troubleshoot the Agent](../runners/runner-troubleshooting.md). Restarting a Node affects other users and running processes. Even after an orderly shutdown, only eligible tasks can [continue automatically](../workbench/sessions.md#automatic-continuation-after-orderly-shutdown).
