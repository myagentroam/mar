---
title: Connect Your First Node
lastUpdated: 2026-12-19
---

# Connect Your First Node

Use this guide for Docker Compose deployments or to add a separate work host. The Server alone doesn't run Workspace tasks. If you used [npm Quick Start](npm-quick-start.md), check for its local Node first. **Don't register the same Node twice.** Hosting conversations requires Linux and Bubblewrap. To enforce memory limits, [check the Node’s user services](../deployment/node-linux.md#conversation-hosting).

## Prerequisites

- You can sign in to MyAgentRoam, and the host meets the [Node prerequisites](prerequisites.md).
- You are authorized to create a Node registration key and can install and run the program under the Node service account on the target host.

## Procedure

1. Right-click a blank area in the Workspace tree and select **Register Node**, or use the same action under **Admin → Nodes**. Enter a Node name and owner to create a registration key. A separate confirmation dialog appears on success. Copy and securely store the key before closing, then follow the deployment guide on the target host. The key is single-use; do not send it to an Agent or commit it to Git.
2. Install `@myagentroam/node` on the target host and create its private configuration file.
3. Run `mar-node run --config <config-file>` in the foreground for initial verification.
4. Confirm the Node is online. In **Admin → Nodes**, verify its platform, Node.js version, and supported Agents. Configure systemd, Task Scheduler, or launchd only after the foreground check succeeds.

**Success:** Node details show the correct platform, Node.js version, and supported Agents.

If registration is interrupted, [check whether the Node already exists](../troubleshooting/node-offline.md). Use a new key only if registration did not complete and the original key is invalid. For an offline Node, check `serverUrl`, system time, outbound HTTP/WS or HTTPS/WSS to Server, and service logs. If an Agent is missing, check its installation, `PATH`, and sign-in under the actual Node service account.

Next: [Install and Register a Node](../deployment/node-installation.md), then [Register a Workspace](register-workspace.md).
