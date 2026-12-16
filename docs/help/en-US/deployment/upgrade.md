---
title: Upgrade MyAgentRoam
lastUpdated: 2026-12-16
---

# Upgrade MyAgentRoam

If you use npm Quick Start, follow [Update Server and its managed Node](../getting-started/npm-quick-start.md#update-server-and-its-managed-node): the managed Node updates with Server dependencies, not by a separate push. The procedures below apply to separately managed Server and Node installations.

**Upgrade Server and Web first, then the Nodes.** Deploy matching Server and Web versions. A Node must not be newer than Server and must be at least `0.11.39` for Workspace and session operations. [Back up your data and verify that you can restore it](backup-restore.md) before upgrading. Databases do not downgrade automatically.

Registered Nodes below the minimum version cannot run Workspace tasks. If they can still connect and support push upgrades, authorized users can request or cancel an upgrade. Otherwise, update them manually on their hosts. A connection alone does not guarantee support for every operation.

Community and Enterprise use the same installation. Activating Enterprise does not migrate the database. Migration from the retired personal edition is not supported.

## Legacy database formats

The first transition from the combined Server is not a routine automatic upgrade. Stop all writers, verify that backups can be restored, and rehearse the target version's operations procedure on an isolated restored copy. Prepare the old database to combined schema v49, validate its tables, migration history and references, apply reviewed conversion SQL, then verify data and License activation history. Never replace version markers or clear License state to bypass checks.

`SERVER_DATABASE_LEDGER_UNSUPPORTED` means the new Server does not accept the old ledger format; deleting the migration table is not a remedy. Do not downgrade an enterprise database to a Core-only schema. Supported upgrades after this transition apply incremental Core/Enterprise migrations automatically. On failure, keep services stopped and restore a backup with its matching application version.

## Routine upgrades

1. Back up MySQL, each Node's private configuration and SQLite data, required Workspaces, and Agent-specific configuration/history. Use [Backup and restore](backup-restore.md) to confirm data paths and recovery readiness.
2. Choose a maintenance window without critical runs or terminals.
3. Upgrade Server and Web first; confirm migrations and `/health`. Refresh open browser tabs to load the matching Web version.
4. Server queries published `@myagentroam/node` versions using its service account's npm configuration. Choose the highest stable version that meets the current business baseline without exceeding the Server version. If the matching Server version is unpublished, a lower version is eligible only when it meets both conditions. Do not send a floating `latest` tag to Supervisor or upgrade Node beyond Server. Queries and installation use each service account's own npm configuration; no separate registry setting is required.
5. **Save your work first. Restarting the Node disconnects terminals.** In **Admin → Nodes**, select **Upgrade X.Y.Z** beside the current version or choose **Push upgrade** in Node details. Check the Node name and target version before confirming. While waiting for active runs to finish, the Node does not start new tasks, dispatch queued messages, or open new terminals. You can cancel during **Waiting for Runs**, but not once the status changes to **Ready to Restart**. On an older Node, first upgrade the npm package manually and configure `mar-node supervise` through [Linux systemd](node-linux.md), [Windows Task Scheduler](node-windows.md), or [macOS launchd](node-macos.md).
6. Supervisor installs the exact package, rebuilds `node-pty` for the target platform, validates the entry point, and switches the child process. A failed installation retains the previous entry.
7. After the Node reconnects, verify a new session, file read, and terminal. Restart the service or host and confirm that Node starts automatically.

## Upgrade status and recovery

- **Target npm package unavailable** means the published versions cannot be queried, no stable package meets both version requirements, or the Server version is invalid. Check the Server version, registry access, network, and publication status, then refresh.
- **Upgrade available** identifies an eligible target for a Node with Supervisor support. The Node must also be online and enabled before a push.
- **No upgrade needed** means the Node has reached or exceeded the selected target; the system does not downgrade it. An unknown or unsupported version requires checking the Node installation. If Supervisor is not enabled, follow the platform instructions above to configure it manually.
- **Waiting for runs** means the request was accepted and active runs are draining; cancellation is available before handoff. A request whose result is unconfirmed is not proof of acceptance: do not blindly push it again.
- **Upgrading** shows closing the old Node, installing, or waiting for it to come online. Installation alone is not success. An interrupted progress stream means the result is unconfirmed, not that installation failed. If reconnection takes a long time, inspect the host rather than starting an overlapping upgrade.
- **Completed** means the target Node authenticated on its control connection for this attempt. A later disconnect does not undo that result.
- **Failed** provides the reason. Inspect Node and Supervisor logs and the result in the Node data directory. Retry only after the old operation has ended and the Node is online; otherwise investigate on the host. Installation failure before the entry switch retains the old entry; a subsequent startup failure does not automatically roll back.

To upgrade automatically, enable [idle auto-upgrade](../administration/nodes-workspaces.md). A Node that supports idle auto-upgrade can use an older Supervisor's existing install path. Only live progress and the exit-timeout fallback require support from Server, Node, and the Supervisor actually running on the host. Updating only the Node child does not update an already running Supervisor. To enable live progress, update Server first, then update the Supervisor startup entry and restart the service in a maintenance window using the platform instructions. A previously stuck old process requires separate intervention.

If the push action is absent, check that your account can manage that Node, the enterprise License is not frozen, and the Node is online and enabled. Remote upgrade only installs the Node package and switches its child process: it does not install Node.js, configure a system service, elevate permissions, or update Server/Web. Server and Node service accounts must each be able to access the selected npm package.

If a database migration fails, stop the upgrade and restore a matching backup rather than modifying the schema by hand. See [Backup and restore](backup-restore.md).
