---
title: Files, Git, and Terminals
lastUpdated: 2026-12-12
---

# Files, Git, and Terminals

Files, Git, and terminals use the Node Workspace as their context; MyAgentRoam does not upload the entire Workspace to Server first. Choose an entry point based on whether you need to reference existing files, attach external material, review changes, or run a command.

On desktop, use the split-pane icon at the right of the conversation header to show or hide the auxiliary workspace. If the window is too narrow, it hides temporarily; widen the window or collapse the resource panel to restore it. Hiding it does not close tabs or terminals, or clear drafts. On mobile, tap the same icon to open the overlay, then return to continue the conversation.

- An `@` **reference** asks the Agent to use a Workspace file or folder. It is not an upload.
- An **attachment** supplies content from outside the Workspace to the current message.
- **File preview** reads a file. Git text changes and conversation file changes open a diff by default. Supported images, audio, video, PDF, and Office formats in Git Changes / Git History open directly in a preview of the corresponding worktree or selected commit.
- A **terminal** runs under the Node service account. Collapsing the panel or switching Workspaces does not terminate it; closing its tab or restarting Node does.

Combining these actions does not grant more access. File operations have their own path and authorization rules. Terminals and Agent tools run with the Node service account's permissions. Neither the Workspace nor `allowedRoots` isolates sensitive files: absolute paths may allow users to read other files accessible to that account. Use OS accounts and file permissions to protect them. See [Files](../workbench/files.md), [Git Changes](../workbench/git-changes.md), and [Terminals](../workbench/terminal.md).

To undo changes, first review the repository, paths, and diff in [Git Changes](../workbench/git-changes.md). To read a file without changing it, use preview.

Check Git status before renaming, moving, or deleting files. MyAgentRoam does not create automatic versions or provide a hidden recycle bin; confirm that deleted files are backed up or recoverable from Git.
