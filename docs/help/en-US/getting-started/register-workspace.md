---
title: Register Your First Workspace
lastUpdated: 2026-12-12
---

# Register Your First Workspace

A Workspace is a real directory registered on a Node and opened in the workbench. It is not a copy and cannot span Nodes. Removing it does not delete host files.

The Node must be online, the directory must be under one of its `allowedRoots`, and the Node service account must have the required permissions.

## Git override policy

Supported Nodes offer **Do not override Git parameters** during registration. It is unchecked by default; selecting it preserves existing Node/repository identity and authentication for new executions. Registering an existing directory again does not reset its saved policy. Workspace managers can change it in details. See [Personal Git identity and credentials](../workbench/terminal.md#personal-git-identity-and-credentials).

You can register a repository subdirectory without opening the repository root. **Use parent Git repository** is enabled by default: Git views cover the containing repository, while Files, search, ordinary editing, and session execution keep the selected Workspace directory. Disable it in the Workspace details Git configuration when unnecessary, or enable it again to restore access. The setting persists. Disabling it does not disable a repository rooted at the Workspace itself or prevent Git commands in Agent sessions or terminals.

## Register the directory

1. Open **Work**, expand the target online Node, and select the add-Workspace action. Confirm the host shown in the dialog; opening registration does not change the active Workspace.
2. Choose a directory within `allowedRoots` directly in the dialog, then click **Register Workspace** at the bottom.
3. On success, the new Workspace becomes active and its content loads in the background. Select **Cancel** to keep the original Workspace active.
4. Open Files and, for a Git repository, Git Changes.

**Success:** the Workspace appears under its Node and the file tree is readable. Git repositories also show the current branch and Git Changes.

If another user's Workspace is missing, right-click an empty area of the resource tree and select **Refresh workspaces** to refresh Nodes and loaded Workspace lists. Or right-click its Node to refresh only that Node.

Never bypass `allowedRoots` with a symbolic link. Ask the Node administrator to verify the allowed directories, add only necessary paths, and schedule a restart if needed. For unreadable files, have them check ownership and access permissions. A non-Git directory remains a valid Workspace, but Git views are unavailable.

Next: [Start Your First Agent Session](first-agent-session.md).
