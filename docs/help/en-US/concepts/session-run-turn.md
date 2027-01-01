---
title: Sessions, Runs, and Message Queues
lastUpdated: 2027-01-01
---

# Sessions, Runs, and Message Queues

In **Work**, stopping a task, closing the browser, and deleting a session have different effects. Both Work and [Chat](../workbench/hosted-conversations.md#send-messages-and-attachments) can queue ordinary messages. This page describes the queue in Work.

- A **session** is a persistent conversation that can be reopened later.
- A **run** lasts from the time an idle session starts working until it returns to idle. It can span several turns.
- A **conversation turn** contains your message and the following Agent responses and tool records.

Only one run executes in a session at a time. Messages sent during a run are queued in order and start after the current one ends; different sessions can run concurrently. Stopping also pauses that session's queue so messages do not start without confirmation. `Ctrl+Enter` prioritizes a message, but delivery depends on the Agent and run state: MAR Agent may accept additional input at a safe boundary, while other cases may stop the current run first. See [sending and queuing messages](../workbench/composer.md).

When editing a queued message on mobile, press `Enter` for a new line and tap **Save** to confirm your edits. On desktop, press `Enter` to save or `Shift+Enter` or `Alt+Enter` for a new line. Clicking **Steer** or pressing `Ctrl+Enter` while editing first saves the current editor content and then runs that message. If saving fails, the message is not run.

| Status  | Meaning                        | Suggested action             |
| ------- | ------------------------------ | ---------------------------- |
| Working | Starting, running, or stopping | Wait, inspect tools, or stop |
| Idle    | No active run                  | Send the next message        |
| Queued  | Waiting behind an active run   | Edit, remove, or wait        |

Restarting a Node ends active processes and terminals, but Agent history already written remains readable. During an orderly shutdown, MAR Agent may hand off unfinished work, Goals, and queues in regular Workspaces; continuation after an abnormal exit or arbitrary backup restore is not guaranteed. See [session recovery](../workbench/sessions.md#automatic-continuation-after-orderly-shutdown). Reloading the browser does not stop work still running on Node.

Next: [Create and Manage Sessions](../workbench/sessions.md).
