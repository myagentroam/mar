---
title: Node Registration or Connection Problems
lastUpdated: 2026-12-12
---

<a id="node-registration-or-offline-issues"></a>

# Node Registration or Connection Problems

**New Node missing from the list?** Creating a registration key does not bring a Node online. Follow the [installation and registration steps](../deployment/node-installation.md) to start it on the target host. Check the list again after its first successful connection.

If the Node is already listed, open **Node details** and check the last heartbeat and supported Agents. If the Node is online but an Agent is missing, [troubleshoot the Agent](../runners/runner-troubleshooting.md) instead of registering again. If only your account cannot open a Workspace, check [Workspace access](workspace-files.md) first.

**Do not delete a Node after a brief outage.** Registering it again changes its identity and access grants. If you don't manage the host, give the Node administrator the Node name, time of failure, and error code.

## Check the service, connection, and registration

1. **Check that the service is running.** Inspect the foreground output or service logs on [Linux](../deployment/node-linux.md), [macOS](../deployment/node-macos.md), or [Windows](../deployment/node-windows.md). If a newer instance took over the same identity, the older instance won't reconnect automatically, but tasks it accepted may still be running. Check tasks and results on both instances before stopping the duplicate to avoid interrupting or repeating work.
2. **Test connectivity from the Node host.** Set `serverUrl` to the browser-facing Server address, including the scheme, host, and port if needed. Check the system clock, DNS, certificates, and outbound HTTP/WS or HTTPS/WSS access to the Server. Registration requires no inbound port on the Node. See [network and proxy settings](../deployment/network.md).
3. **Check whether registration succeeded.** For a first manual setup, check the admin page. If the Node isn't registered and its one-time token is invalid, [connect with a new token](../getting-started/connect-node.md). An existing Node needs the Node ID and credentials saved in its configuration. Don't overwrite them. For a local npm deployment, follow the recovery steps in [npm Quick Start](../getting-started/npm-quick-start.md).

## Online Node Requests Require User Authorization

`USER_AUTHORIZATION_REQUIRED` means the authorization check failed for this operation. It doesn't mean the Node is offline. Ask an administrator to compare the actual time on the Server and Node, especially if their clocks differ by more than an hour. Different time zones alone are not a clock error.

After synchronizing the clocks, try opening the Workspace again. If it still fails, share the two versions and any request IDs displayed so the administrator can [check the logs](quick-diagnosis.md). Never send tokens or complete configuration files.

## Verify recovery

Check that the Node is online and its heartbeat is updating. With an authorized account, open a Workspace and read a known file to verify both connectivity and access.
