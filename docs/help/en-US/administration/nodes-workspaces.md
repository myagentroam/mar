---
title: Manage Nodes and Workspaces
lastUpdated: 2027-01-01
---

# Manage Nodes and Workspaces

Use **Admin → Nodes** to register hosts, review their status, and manage upgrades. In **Work**, use **More** beside a Node or Workspace to open details and manage project directories. To start a task in a project you can already access, see [Start Your First Agent Session](../getting-started/first-agent-session.md).

## Check your permissions

- **Admin → Nodes** and **Admin → Workspaces** default to **My nodes** and **My workspaces** for everyone, including administrators. If the list is empty, administrators can switch to **Organization nodes** or **Organization workspaces** to see their organization and its descendants. System administrators can also select **All nodes** or **All workspaces**. The switch is hidden when only one scope is available.
- Refreshing the page or opening a link with a selected scope restores that scope if you still have access. Otherwise, the list shows your own registrations.
- For another user’s personal Node or Workspace, a system administrator can only review basic registration information and remove the registration. Check the owner and the impact before confirming. You cannot open details, edit settings, push an upgrade, share the resource, or access its files, terminals or Agents.
- You can inspect Nodes and Workspaces shown in the **Work** resource tree. Registering and grouping Workspaces require permission to register a Workspace on the Node. Unregistering a Workspace requires permission to manage it, except when a system administrator removes another user’s personal registration as described above. Renaming and managing secrets have separate permissions.

## Register a Node and Workspace

1. Check whether the Node is already online. [npm Quick Start](../getting-started/npm-quick-start.md) normally prepares a local Node. For a separate host, select **Register Node** in **Admin → Nodes** and specify its name and owner.
2. Copy the one-time registration key before closing the confirmation dialog. Keep it private. Follow [Install and Register a Node](../deployment/node-installation.md) on the host. Confirm the Node is online and check its platform, version, and supported Agents.
3. In **Work**, open **More** beside the Node and [register the directory](../getting-started/register-workspace.md). The new Workspace opens automatically. Check that an authorized user can open it and see the expected files.

Admin lists show 20 entries per page. Filtering and sorting apply to all resources in the selected scope. The **Work** tree is not limited to that page; its filter only searches loaded names, groups, and paths.

If you manage an organization resource, select **Grant** beside its Node or Workspace to grant or revoke access. You can close the dialog while the list loads, but not while a grant or revocation is being submitted. Check the resource and recipient in the result message. If the list fails to load or the result is unclear, reopen the same resource’s grant list to verify access before trying again.

**Changing a Node’s organization moves all its Workspaces to that organization, including those owned by suborganizations.** In **Admin → Nodes**, select **Edit**, choose the target organization and save. Verify ownership in **Admin → Workspaces**. Grants outside their authorized scope are revoked and do not return if you move the Node back.

## Organize Workspaces

If you have access to both personal and organization Nodes, select **Personal Nodes** or **Organization Nodes** to expand or collapse that section. You can reorder Nodes only within their section. Searching expands matching sections. Clearing the search restores their previous state.

For the open Workspace, select **More** next to **Workspace** above the session list. You can view **Workspace details**, **Rename** the Workspace, or **Move to Group**, subject to your permissions. To reorder or remove a Workspace, use **More** beside its name in the resource tree.

- Choose **More → Move to Group** beside a Workspace. Choose or type a group name, or leave it blank to remove the grouping. On desktop, drag the Workspace to a group heading to join it or to its Node or an ungrouped Workspace to leave the group. You can't move it to another Node this way.
- Use **Move up / Move down** or drag to reorder Nodes or Workspaces in the same group. Clear the filter first. Reordering requires no management permission and affects only this browser tab, including after a refresh.

## Upgrade Nodes

**Upgrades restart the Node and disconnect terminals.** Save work first. Configure the Node's startup service and Supervisor on the host; the console doesn't install them or elevate privileges. See [upgrade requirements and recovery](../deployment/upgrade.md).

- **Manual:** If you have write access to the Node, select **Upgrade X.Y.Z** beside its current version in **Admin → Nodes**, or start from Node details. Check the Node name and target version, then select **Push upgrade**. If you lack permission or an upgrade is still in progress, selecting the label explains why you can’t push an upgrade.
- **Batch:** **Push all** targets every eligible online Node in the selected scope, regardless of search filters or page. It excludes other users’ personal Nodes. Switching Admin sections after confirmation doesn’t cancel the batch. Signing out or switching accounts stops further requests but doesn’t recall those already sent. Review failures individually. If a result is unconfirmed, check Node details before trying again. You can cancel while waiting for active tasks to finish, but not once the restart begins.
- **Automatic:** A system administrator enables **Idle auto-upgrade** in **Admin → System Configuration** (off by default). The corresponding setting in the Node's **Overview** must also be on (the default). Eligible personal Nodes are included. Set exceptions before enabling it across the deployment.
- **Timing:** The Server checks when a Node connects and every 15 minutes thereafter. Busy Nodes wait until a later check. Turning off either switch doesn't recall a request already sent. While the Enterprise license is frozen, the setting is read-only and new automatic upgrades won't start.
- **Verify:** Check **Overview** for pending requests. After reconnection, confirm the version. Node managers can review **Upgrade History** even offline. Older Supervisors may not report live progress or a complete history, so check the version before trying again.

## Host conversations and manage storage

In Node details, enable **Conversation hosting** on a supported online Linux Node. In Community Edition, Admin can use an owned personal Node. In Enterprise Edition, use an organization Node; previously enabled personal Nodes can still be disabled. Disabling preserves files and history. Wait for active tasks to finish first. See [conversation templates](conversation-templates.md).

At 85% usage on the filesystem containing the conversation storage directory, check available space. At 95%, new conversations are blocked, but existing conversations remain available. If storage information isn't available, check the reported cause before cleanup.

**Cleanup permanently deletes inactive conversations and files.** Choose a threshold of 1–365 days and preview the count and estimated space before confirming. Conversations in use, including active tasks, uploads, and open conversations, are skipped. Both preview and cleanup skip individually pinned conversations, Personal Agents, conversations protected by active schedules, and any candidates the server cannot confirm. Pinning a project does not protect its conversations. The actual count may change after preview. Automatic cleanup runs every 24 hours with a default threshold of 60 days.

## Environment secrets and connectors

Node managers can edit the same [Node secrets](secrets.md) from Node or Workspace details. Managing only the Workspace does not give access to Node secrets.

In Node or Workspace details, find the connector and change **Activation**. You must be able to manage the target and use the connector. Choose **Default** to remove the local setting: a Workspace follows its Node, and a Node uses the instance default. Choose **On** or **Off** to override it for this target.

Check **Effective** and **Node sync** after saving. If names match, hover over or tap the name to check the owner and, for custom packages, the source ID. If you see **Not distributed to this target**, check that the target and instance are enabled and that you still have access.

**Node sync** tracks delivery of the new version. The connector is unavailable until its first installation. While an update is pending or if it fails, the Node keeps using the previous version. New tasks switch automatically once the update succeeds. To stop new tasks from using the old version immediately, turn off the connector for that target.

## Unregister a Workspace or Node

**Deleting a Node registration also unregisters its Workspaces and removes its conversation templates. You will lose access to existing conversations on that Node.** Save anything you need first. Registering the host again does not restore access to those conversations.

**Removing a registration does not delete project files on the host.** It does remove access through that registration. Unregistering a Workspace deletes its Workspace secrets and removes any conversation templates sourced from it. Existing conversations are kept, but you can no longer start new ones from those templates. Before deleting a Node registration, stop active Agents and close terminals. Deletion removes Server credentials and grants. Use a fresh registration key to reconnect it.

If removing a Workspace from the resource tree’s **More** menu is interrupted, check the Node and **Admin → Workspaces**. A timeout, an offline Node, a busy status, or a permission error doesn't prove removal. Restore connectivity and check your permissions. If the Node has already removed the Workspace but the Server still lists it, a current Workspace manager can retry unregistration. Don't delete the directory to fix the listing.

## Desktop access

Check **Tool Environment → Desktop Session** in Node details. **Not confirmed** can mean the Node is offline. Even a confirmed desktop doesn't guarantee an unlocked screen or working Computer Use. Node managers must enable **Computer Use** separately (off by default). The switch does not install or check Cua Runtime or desktop permissions. Check the tool error if an action fails.

### Long-running Computer Use tasks

An ordinary MAR Agent session with Computer Use enabled can run JavaScript desktop scripts. Use `mar.screenshot()` for the primary display and native `cua` to inspect or capture a window or send input. Loops, branches, and the choice of background or foreground input belong in the script. Background input depends on the app and platform; an unavailable route never falls back to foreground automatically. Only one task can use the desktop at a time, and foreground input uses the real pointer or keyboard. A second monitor does not isolate desktop input.

Execution waits for the script to finish by default. The agent can set `yieldMs` to receive a task ID early, then use `mcp__mar_computer__wait` to retrieve the result and images. A wait timeout does not stop the task. Explicit cancellation, stopping the session execution, or disabling Computer Use stops subsequent calls. `STOPPING` means an in-flight action or cleanup has not finished. If the outcome is `OUTCOME_UNKNOWN`, observe again instead of automatically replaying the action.

## Common issues

- **Node doesn't appear after registration:** a registration key can be used only once. Check the target host logs and the display name entered during registration.
- **Can't share a Workspace:** personal resources cannot be shared. Check its owner and your current License and role.
- **Removal is blocked:** a frozen License or an active resource can restrict management writes. Resolve the active work or restore a valid License before retrying.
