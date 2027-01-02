---
title: Upgrade MyAgentRoam
lastUpdated: 2027-01-02
---

# Upgrade MyAgentRoam

If you use npm Quick Start, follow [Update Server and its managed Node](../getting-started/npm-quick-start.md#update-server-and-its-managed-node): the managed Node updates with Server dependencies, not by a separate push. The procedures below apply to separately managed Server and Node installations.

**Upgrade Server and Web first, then the Nodes.** Deploy matching Server and Web versions. A Node must not be newer than Server. [Back up your data and verify that you can restore it](backup-restore.md) before upgrading. Databases do not downgrade automatically.

**Direct upgrades require Server and Nodes running `0.17.0` or later.** If you run `0.16.x` or earlier, first use a release that supports your existing databases to reach `0.17.0`. Verify that Server and each Node start successfully and that your data is intact before continuing. The upgrade consolidates database migration records. To roll back, restore the pre-upgrade backup. An online Node alone does not confirm compatibility.

Community and Enterprise use the same installation. Activating Enterprise does not migrate the database. Migration from the retired personal edition is not supported.

## Legacy database formats

Older combined Server databases cannot be upgraded directly. Rehearse the upgrade on an isolated backup first. Never edit version markers or clear License state to bypass checks.

`SERVER_DATABASE_LEDGER_UNSUPPORTED` means the new Server does not accept the old ledger format; deleting the migration table is not a remedy. Do not downgrade an enterprise database to a Core-only schema. Supported upgrades after this transition apply incremental Core/Enterprise migrations automatically. On failure, keep services stopped and restore a backup with its matching application version.

## Choose a registry for Node upgrades

Before a manual push or idle auto-upgrade, check **Admin → System Configuration → Node upgrade npm registry**. New and existing deployments default to the official npm registry (`https://registry.npmjs.org/`). For an internal network, have a system administrator select **Edit**, enter a trusted HTTPS registry accessible from both Server and the Nodes, and select **Save**. Do not include credentials, query parameters or fragments. Configure any required authentication separately for each service account.

Server checks versions there, and supported Nodes install from the same registry. Older Nodes still use their local npm settings for installation. Saving affects subsequent checks and upgrades, not upgrades already dispatched. If a registry is unavailable, there is no automatic fallback. To switch back, select **Edit → Restore default → Save** and refresh the Nodes list to check the target version.

## Routine upgrades

Reserve space for the new version before upgrading. Do not store personal files in `node-versions` under the Node data directory. After the upgraded Node first authenticates, a Supervisor with automatic cleanup keeps the current and previous versions and tries to remove older managed installations. Cleanup cannot free space for the current installation or replace backups. If installer exit is uncertain, the Node can serve work but refuses new upgrades. If you see `NODE_UPGRADE_RESULT_INVALID` in the logs, check the installer and upgrade records before retrying. Do not delete the records to force a retry.

1. Back up MySQL, each Node's private configuration and SQLite data, required Workspaces, and Agent-specific configuration/history. Use [Backup and restore](backup-restore.md) to confirm data paths and recovery readiness.
2. Choose a maintenance window without critical runs or terminals.
3. Upgrade Server and Web first; confirm migrations and `/health`. Refresh open browser tabs to load the matching Web version.
4. Server queries published `@myagentroam/node` versions using the configured registry. Choose the highest stable version that is at least `0.17.0` without exceeding the Server version. If the matching Server version is unpublished, a lower version is eligible only when it meets both conditions. Do not send a floating `latest` tag to Supervisor or upgrade Node beyond Server.
5. **Save your work first. Restarting the Node disconnects terminals.** In **Admin → Nodes**, select **Upgrade X.Y.Z** beside the current version or choose **Push upgrade** in Node details. Check the Node name and target version before confirming. While waiting for active runs to finish, the Node does not start new tasks, dispatch queued messages, or open new terminals. You can cancel during **Waiting for Runs**, but not once the status changes to **Ready to Restart**. On an older Node, first upgrade the npm package manually and configure `mar-node supervise` through [Linux systemd](node-linux.md), [Windows Task Scheduler](node-windows.md), or [macOS launchd](node-macos.md).
6. Supervisor installs the exact package, rebuilds `node-pty` for the target platform, and validates the new version before switching. A compatible Supervisor updates with the Node and uses that version again after a service restart. If installation fails, the previous version starts automatically.
7. After the Node reconnects, verify a new session, file read, and terminal. Restart the service or host and confirm that Node starts automatically.

## Upgrade status and recovery

- **Target npm package unavailable** means the published versions cannot be queried, no stable package meets both version requirements, or the Server version is invalid. Check the Server version, registry access, network, and publication status, then refresh.
- **Upgrade available** identifies an eligible target for a Node with Supervisor support. The Node must also be online and enabled before a push.
- **No upgrade needed** means the Node has reached or exceeded the selected target; the system does not downgrade it. An unknown or unsupported version requires checking the Node installation. If Supervisor is not enabled, follow the platform instructions above to configure it manually.
- **Waiting for runs** means the request was accepted and active runs are draining; cancellation is available before handoff. A request whose result is unconfirmed is not proof of acceptance: do not blindly push it again.
- **Upgrading** shows closing the old Node, installing, or waiting for it to come online. Installation alone is not success. An interrupted progress stream means the result is unconfirmed, not that installation failed. When the Node reconnects, Server automatically checks the installation result. While an old installer is exiting, the Node can resume work but cannot start another upgrade. If reconnection takes a long time, inspect the host rather than starting an overlapping upgrade.
- **Completed** means the target Node authenticated on its control connection for this attempt. A later disconnect does not undo that result.
- **Failed** provides the reason. Inspect Node and Supervisor logs and the result in the Node data directory. Retry only after the old operation has ended and the Node is online; otherwise investigate on the host. Installation failure before the entry switch retains the old entry; a subsequent startup failure does not automatically roll back.

To upgrade automatically, enable [idle auto-upgrade](../administration/nodes-workspaces.md). Idle auto-upgrade also works with older Supervisors, but they update only the Node child. To enable Supervisor updates and automatic recovery, upgrade Server first. During a maintenance window, follow the platform instructions above to manually update the `@myagentroam/node` package used by the service entry point and restart the service once. Restarting the old service alone does not enable these features.

If the push action is absent, check that your account can manage that Node, the enterprise License is not frozen, and the Node is online and enabled. Remote upgrade only updates programs in the Node package: it does not install Node.js, configure a system service, elevate permissions, or update Server/Web. Server and Node service accounts must each be able to access the selected npm package.

If a database migration fails, stop the upgrade and restore a matching backup rather than modifying the schema by hand. See [Backup and restore](backup-restore.md).
