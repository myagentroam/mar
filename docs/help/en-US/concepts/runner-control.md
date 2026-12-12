---
title: Choosing an Agent and Resuming a Session
lastUpdated: 2026-12-12
---

<a id="agents-and-session-control"></a>

# Choosing an Agent and Resuming a Session

To use a different Agent, [start a new session](../getting-started/first-agent-session.md). To keep working with existing history, open that session on the same Node and in the same Workspace. The models, permissions, reasoning levels, and planning options depend on the Agent and your access.

## Continue a session from another tool

Sessions created in a CLI or editor may appear in the list. Opening history doesn't start a task, copy the session, or move it. When you send your first message, MyAgentRoam checks whether the session can continue.

If the original client is still running a task, the directory doesn't match, or the Agent is unavailable, the message won't be queued and no new task starts. Wait for the original task to finish, then check the Workspace path and sign-in under the Node service account. If you can't continue, keep the history and start a new session. See [Agent troubleshooting](../runners/runner-troubleshooting.md).

Already sent a message but can't see a result? Check [run status and the queue](session-run-turn.md) before sending it again.
