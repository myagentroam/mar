---
title: Before You Deploy
lastUpdated: 2026-12-19
---

# Before You Deploy

Choose an installation path first: use [npm Quick Start](npm-quick-start.md) for a quick setup on one machine, or Docker Compose/separate deployment when you want to manage the database, Server, and network entry point yourself. Quick Start prepares a local Node by default but does not configure models or external Agents. You must configure any remote HTTP/HTTPS entry point yourself.

The checklist below covers Docker Compose or a separately managed Server/MySQL installation. Quick Start has different component preparation and UUID requirements; follow its dedicated guide. Remote access still requires a secure network entry point.

Formal deployments require a valid real host UUID in both Community and Enterprise states. Containers must mount `/sys/class/dmi/id/product_uuid` read-only at `/license-host/product_uuid`; the source must exist. Native formal deployments may use `MAR_LICENSE_HOST_PATH` to select the real UUID file. For Linux Quick Start, use `/etc/machine-id` and the [administrator APIs](../administration/license.md#administrator-apis-for-linux-quick-start) for activation. Windows Quick Start is Community only.

## Requirements

- A Server host that can run Docker Compose, or an environment where you manage MySQL 8.4, Server, and Web yourself.
- An HTTP or HTTPS address for browsers. HTTPS through a reverse proxy is recommended on untrusted networks.
- Node.js `>=22.13` on every Windows, Linux, or macOS work host, plus a Workspace writable by the Node service account.
- Hosting conversations also requires Linux, Bubblewrap, the cgroup v2 memory controller, and a systemd user manager for the service account. [Check hosting prerequisites](../deployment/node-linux.md#conversation-hosting).
- For built-in MAR Agent, no external Agent CLI is required. An administrator must [configure, enable, and authorize a model](../runners/mar-agent.md), and the user must be within its bound credential scope.
- For Codex, Claude Code, or OpenCode, install only the required Agent CLI and complete authentication or provider configuration under the same Node service account.

## Checklist

1. Choose `MAR_PUBLIC_ORIGIN`, such as `https://mar.example.com`. It must exactly match the browser-facing origin.
2. Prepare strong, separate passwords for the MySQL root and application accounts.
3. Confirm that the Server HTTP/HTTPS entry point is reachable and every Node can make the corresponding outbound HTTP/WS or HTTPS/WSS connections.
4. Under the final Node service account, check `node --version` and `npm --version`. For MAR Agent, test the model in management; for external Agents, also check the corresponding CLI version.
5. Record the exact Workspace paths. Never use an entire disk as `allowedRoots`.

**Success:** every Node resolves and reaches the Server hostname, and its service account can enter the target Workspace.

If an Agent works in an interactive shell but not as a service, the service account likely has a different home directory or `PATH`. Follow [Install and Register a Node](../deployment/node-installation.md).

Next: [Deploy Server and Web](server-installation.md).
