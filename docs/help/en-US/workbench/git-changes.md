---
title: Git Changes and Diff
lastUpdated: 2026-12-22
---

# Git Changes and Diff

Open **Git Changes** in the side pane of a Workspace with a Git repository. To stage, commit, or switch branches, use a terminal or your usual Git tools.

Git Changes lists the root repository, initialized submodules, and linked worktrees in separate groups. Group headings show repository type, branch, and availability; linked worktrees also show their full Node-side path. Each group lists modified, added, deleted, renamed, and untracked files.

Select a text file to open its working-tree Diff in a file tab. Ctrl-click (Command-click on macOS) the file to open the same content in a separate window. The two line numbers show the old and new positions. Added lines have only a new number; deleted lines have only an old number.

On desktop, use **More** to switch between files or changes when there is more than one. With focus in the Diff, press Left or Right to switch files and Up or Down to jump between changes.

In supported browsers, right-click the Diff body or touch and hold if the browser sends a context menu request. The menu offers Copy, Select all, Quote, and Reload. Native selection stays available when the app cannot handle the request. Selecting text also shows a floating **Quote** button. The Diff toolbar also offers Reload. Diff is read-only, so Paste is unavailable.

Ctrl/Cmd-click a recognized code symbol or import path in a Working Tree Diff to jump to its definition; deleted lines are not navigable. Ctrl/Cmd+E opens the corresponding working-tree text tab for editing, while a History Diff opens only that commit's read-only text tab. Diff, fallback preview, and restore actions in a linked worktree operate on that physical worktree rather than a same-named path in the current Workspace.

Supported images, PDF, Office, and media formats open directly in file preview without an extra **Open file preview** step. Git Changes reads the corresponding worktree version; Git History reads the selected commit, never the current worktree. Unknown binary files and unsupported formats retain file information and fallback actions.

On mobile, drag anywhere on the minimap to move through the file. Use the bottom-right toolbar to switch files or changes. Open **More file actions** to find text, download the Diff, or open the source file.

## Check the scope before restoring files

**Restore and Delete change real files and cannot be undone here.** Back up work you need. Check the repository, paths, and file count, especially when the Workspace is a subdirectory.

When the Workspace is a repository subdirectory, Git uses the containing repository by default. Paths are relative to each repository root and may include files outside the Workspace. Git current-file previews and downloads use that repository target and remain read-only; they never save a same-named Workspace file. Revert affects the file in the listed repository. For ordinary editing, open files inside the Workspace through Files. Disable **Use parent Git repository** in Workspace details when unnecessary; ordinary Files and sessions remain available.

**Restore to HEAD** discards both staged and unstaged changes to the selected paths, without moving the branch. The confirmation warns if it will remove added files that are not in HEAD, including files marked intent-to-add. The app reports success only after checking the selected paths. Delete an untracked file (`?`) separately. These actions cannot be undone in MyAgentRoam. Use the repository terminal for renames, conflicts, staging, commits, or other Git operations.

Each changed path appears once, even when it has both staged (`S`) and unstaged (`W`) changes. Tree view offers two separate folder actions: **Restore to HEAD** handles tracked changes, and **Delete untracked files** removes only the regular files listed in the confirmation dialog, leaving symbolic links, ignored files, and nested repositories alone. Mixed folders offer both actions; folders with only untracked files do not offer restore. Batch actions are unavailable when the change list is incomplete. You can still delete regular untracked files individually.

## Find a change

Changes are shown as a tree by default. Open **Changes view** to the right of Refresh in the root repository header, then choose **Directory tree** or **Flat list**. The menu marks the current choice, and the choice applies to all repository groups. The tree only includes paths with changes. Select a folder row to collapse or expand it.

When the Git root matches the current Workspace, Ctrl/Cmd+E in a submodule Diff opens the source through the same ordinary file flow as Files, with the same tools and editing capabilities. It reuses an existing file tab and preserves unsaved content. Format previews and separate windows also use the corresponding Workspace-relative path; editing still requires file-write permission. Source files remain read-only until the Git root is confirmed. Historical commit versions always remain read-only.

Git may leave a submodule directory on disk after switching to a branch that does not register it. Git Changes lists it under its containing repository as an **Untracked directory** without expanding its files or offering preview, Diff, revert, or delete. To inspect local changes inside it, use the nested repository itself.

Each read returns up to 1,000 changes. If that limit is reached or tracked changes cannot be shown safely, the affected repository is marked incomplete and batch actions are unavailable. Scrolling only reveals items already read; it does not retrieve missing changes.

## Sync one repository

The `↓ incoming ↑ outgoing` counts compare the branch with its locally known upstream, not uncommitted files. They are hidden without a usable upstream or on a detached HEAD. Selecting `↓ 0 ↑ 0` reports local status without contacting the remote. Nonzero counts may be read-only on older Nodes.

**Sync can change files or publish commits for the entire selected repository, even if the Workspace is a subdirectory.** Select the nonzero counts, check the path, branch, upstream and action, then select **Sync**. Other groups do not sync automatically. Sync uses your [Git identity and credentials](terminal.md#personal-git-identity-and-credentials) subject to the Workspace’s **Do not override Git parameters** setting.

While one group syncs, you can confirm a sync in another group. Check the path in each result to see which repository it applies to. Restore and Delete remain unavailable until all syncs finish.

- Outgoing only: push commits, not uncommitted changes.
- Incoming only: fast-forward the branch and update working files.
- Both: create a merge commit and push if there are no conflicts. If Git reports conflicts or lacks safe merge support, sync stops. Resolve manually in a terminal or upgrade Git.

Fast-forwarding and merging require a clean working tree. Commit or stash changes and handle untracked files first. Staging alone is not enough. Sync fetches first. If the direction changes, review the refreshed counts and confirm again. A message reports the result. A failed push leaves any local merge commit intact. If the outcome is unclear, check the remote branch before retrying.

## Refresh and troubleshoot

**Counts unchanged after refreshing?** While Git Changes is open and connected, it refreshes local status every 30 seconds without fetching. Opening the tab, refreshing manually, or receiving a task completion notification as described below shows local status first, then attempts a background fetch for the root repository and readable initialized submodules. If the fetch fails, a notice appears and local records remain available.

On the same page, fetches for the same Node and Workspace start at least 30 seconds apart, even after a failure. While a fetch is running or the interval has not elapsed, Refresh updates only local status. It does not queue a fetch, and switching Workspaces does not reset the interval. To check the remote again, wait until the previous fetch has finished and at least 30 seconds have passed since it started, then select Refresh.

If a branch or status is stale, use Refresh or press `Ctrl+Shift+K` (`Command+Shift+K` on macOS) to reread every group and attempt a background fetch under the limits above. The shortcut opens Git Changes and also refreshes it when already visible. The Files tab continues to browse only the current Workspace; linked worktrees are exposed through Git Changes rather than added to that file tree. Git features are unavailable for ordinary directories.

In the Work view, a new Run completion notification for any session in the current Workspace automatically refreshes the visible Git Changes or Files tab. The completed session need not be selected, and read notifications also trigger refresh. A session becoming idle does not trigger this refresh on its own; if no completion notification arrives, refresh manually or reopen the tab. Other Workspaces and hidden tabs are not refreshed. Existing content remains visible during refresh or after a failed read; use Refresh to retry.

If a submodule or linked worktree cannot be read, changes from other readable repositories remain available. The affected group shows its unavailable status, reason, and error code. For example, a directory tracked as a gitlink without a matching `.gitmodules` configuration shows `GIT_SUBMODULE_MAPPING_MISSING`. Uninitialized submodules and missing directories are also marked individually, without automatic initialization or deletion. A locked marker alone does not prevent a worktree from being read.

If the root repository is unreadable, is not a Git repository, or Git is unavailable on the Node, the list cannot load. Ask the repository maintainer to check repository configuration, directories, and Node service-account permissions, then retry. The page does not change Git configuration or switch branches.

Compare with `git status` and `git diff` in the same repository. To review commits, see [Git History](git-history.md).
