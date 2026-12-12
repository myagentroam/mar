---
title: Workspace, File, or Git Problems
lastUpdated: 2026-12-12
---

<a id="workspace-file-or-git-issues"></a>

# Workspace, File, or Git Problems

First check that you selected the right Node and Workspace. If every Workspace on the same Node is unavailable, [check the connection](node-offline.md). If only one is affected, start with the action that failed.

## Check the affected action

- **Workspace missing**: Ask the administrator to confirm your access and the location of the project directory. If it moved, verify and [register the new path](../getting-started/register-workspace.md). Don't point the old registration at another directory with a symbolic link.
- **The file tree opens but preview, search, or download fails**: Note the error. Text previews show at most the first 512 KiB. A partial preview doesn't mean the file is damaged. If the preview is incomplete or you see `FILE_TOO_LARGE`, download the file if authorized and open it locally. For missing search results, check the search scope and ignore rules. The tree and relative paths cannot reach outside the Workspace. See [file troubleshooting](../workbench/files.md#troubleshooting).
- **Save, rename, move, or delete fails**: Keep a copy of unsaved edits. Check the contents on disk, name conflicts, write access to the parent directories, and uncommitted Git changes. For `FILE_WRITE_CONFLICT`, compare the disk version with your draft and merge the changes rather than overwriting the file. If the outcome is unclear, refresh the file tree before retrying.
- **Expected Git changes are missing**: Check the repository, branch, and directory. If the project is a subdirectory of a repository, check whether Workspace details include the parent repository. See [Git changes](../workbench/git-changes.md).

## Checks for the Node administrator

1. Use the **Node service account** to verify the registered path, ownership, access control lists, and mount permissions. Its permissions can differ from those of your usual login.
2. Check that the resolved directory is within the allowed registration roots (`allowedRoots`). Allow only the directories you need, not an entire home directory or drive.
3. For Git problems, run `git rev-parse --show-toplevel` as the same account in the same directory and check access to `.git`. Don't reset the repository or delete files to test permissions.

**On shared Nodes:** In **Work**, users with Workspace access may be able to preview and download other files readable by the service account using absolute paths. `allowedRoots` does not protect these files. Use OS accounts and file permissions to isolate sensitive data. See [file access](../workbench/files.md).

After the fix, reopen the original Workspace and verify the file tree, affected file, and Git status.
