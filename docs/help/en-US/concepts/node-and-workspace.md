---
title: Nodes and Workspaces
lastUpdated: 2026-12-12
---

# Nodes and Workspaces

**Choose a Node to decide where to run tasks, then choose a Workspace to set the project directory.** For two projects on one development machine, connect one Node and register two directories. A directory with the same name on a different host is a separate Workspace.

- A Node runs on Windows, Linux, or macOS. Its service account determines which commands and files it can access.
- A Workspace is a real project directory within the Node's permitted registration roots (`allowedRoots`). It doesn't have to be a Git repository. See [Register Your First Workspace](../getting-started/register-workspace.md).

The Workspace supplies context for files, Git, sessions, and terminals, but it is not a host confidentiality boundary. Authorized absolute-path reads and Agent tools use the Node service account's actual permissions. Protect sensitive directories with operating-system accounts and file permissions; see [Data and Security](data-and-security.md). Removing a Node or Workspace does not delete host project files.

Workspace tabs show an activity dot and an **Unread** label beside the Node name. The green dot appears if the Workspace has an active task in your account's recent sessions, including while stopping; **Unread** means that session notifications remain unread. Both can appear together, including on inactive tabs. They follow the [notification center](../workbench/conversation.md): opening a session from the session list marks that session's notifications read without clearing other sessions, while clicking one notification marks only that item. List refreshes and connection recovery synchronize the indicators; a short task may finish before its dot appears.

If the Node is offline or your browser cannot reach the server, the Workspace tab temporarily hides the activity dot and **Unread** label. This does not clear unread notifications or reduce the notification center's unread count.

A link icon next to the Node name on the active tab indicates an established peer-to-peer connection. Hover over it for connection details; it does not mean the Node is online or a session is running.

If a directory moves, permissions change, or a symbolic link crosses the boundary, correct the actual path and Node configuration before registering it again. See [Workspace Troubleshooting](../troubleshooting/workspace-files.md).
