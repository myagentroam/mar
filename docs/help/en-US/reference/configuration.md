---
title: Configuration Reference
lastUpdated: 2026-12-28
---

# Configuration Reference

Use the **Owner** column to find where to change each setting. If a service needs to be restarted or recreated, check its health afterward. Keep deployment secrets in protected environment or deployment files, not in Web assets or the Node's JSON file.

| Configuration                                                                     | Owner                    | Purpose and change handling                                                                                                                                                  |
| --------------------------------------------------------------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MAR_PUBLIC_ORIGIN`                                                               | Server environment       | Browser-facing HTTP/HTTPS origin and OAuth callbacks; restart Server after changes.                                                                                          |
| `MAR_SERVER_HOST`                                                                 | Server environment       | Listener address; Quick Start defaults to `127.0.0.1`; set `0.0.0.0` for external binding. Restart Server.                                                                   |
| `MAR_SERVER_BIND_ADDRESS`, `MAR_SERVER_PUBLIC_PORT`                               | Compose environment      | Published host address and port, default `127.0.0.1` and `5190`; expose the intended entry point for direct HTTP. Recreate Server.                                           |
| `MAR_SECURE_COOKIES`                                                              | Server environment       | Secure defaults to the public origin scheme; set `true` or `false` only for an explicit override. HTTP needs no extra opt-in. Restart Server.                                |
| `MAR_WEB_PUSH_SUBJECT`                                                            | Server environment       | Independent VAPID contact using `mailto:` or HTTPS; defaults to an HTTPS public origin when unset. Restart Server.                                                           |
| `MAR_DATABASE_URL`                                                                | Server environment       | Sensitive MySQL connection; restart Server after changes.                                                                                                                    |
| `MAR_DATA_DIR`                                                                    | Server environment       | Server persistent data directory; protect the path and restart Server after changes.                                                                                         |
| `MAR_SERVER_SSH_DIR`                                                              | Compose environment      | Sensitive absolute `.ssh` directory of the deployment account; recreate Server after changes.                                                                                |
| `MAR_SEARXNG_SECRET`                                                              | Compose environment      | Sensitive SearXNG service secret; recreate SearXNG after changes.                                                                                                            |
| `MAR_SKILL_CACHE_MAX_BYTES`                                                       | Server environment       | Skill cache limit, default 10 GiB; restart Server after changes.                                                                                                             |
| `serverUrl`, `allowedRoots`, `dataDirectory`                                      | Node private JSON        | Server connection, permitted Workspace roots and private storage; restart Node after changes.                                                                                |
| `directTransfer.udpPortRangeBegin`, `directTransfer.udpPortRangeEnd`              | Node private JSON        | UDP range for authorized LAN direct connections; restart Node after changes.                                                                                                 |
| `conversationHosting.enabled`, `computerUse.enabled`                              | Node private JSON        | Security-sensitive capabilities managed from Node details; supported changes apply without a manual restart. Computer Use uses the managed Cua Driver and is off by default. |
| `conversationHosting.projectQuotaSocket`                                          | Node private JSON        | Optional absolute Unix socket path for per-conversation XFS hard limits. Restart Node after changes.                                                                         |
| `conversationHosting.storeDirectory`, `conversationHosting.inactiveRetentionDays` | Node private JSON        | Conversation storage and permanent inactivity retention; stop Node and back up before changing, then restart.                                                                |
| `MAR_CLAUDE_CONTEXT_WINDOW_TOKENS`                                                | Node service environment | Claude Code context-window display limit; restart Node after changes.                                                                                                        |
| `MAR_AGENT_WEB_FETCH_ALLOW_UNTRUSTED_TLS`                                         | Node service environment | Security-sensitive certificate-validation setting; restart Node after changes.                                                                                               |

Node package-version checks and Supervisor installation use the respective service account's standard npm configuration. When Server and Node run as different accounts, configure each account separately; do not put npm credentials in Node JSON.

`MAR_SEARXNG_SECRET` is required by Compose and must contain a long random value used only by the private SearXNG service.

Node private configuration includes the Server URL, first-registration token or persisted identity credentials, data directory, and `allowedRoots`. The Node writes identity after registration; protect the complete file and data directory. Agent and provider configuration remains owned by each Agent under the Node service account. Configure sensitive values through [Environment Secrets](../administration/secrets.md), not in public examples or Git.

Under **System Configuration > HTML preview origin**, an administrator can set an HTTP or HTTPS origin on a different hostname, such as `https://preview.example.com`. Set the Console's `MAR_PUBLIC_ORIGIN` first, then configure DNS, TLS when using HTTPS, and a reverse proxy that forwards only the same Server's preview resource routes. Changing the port alone does not isolate cookies. Leave it blank to use the Console origin. Preserve `Origin: null` on sandboxed resource requests through the proxy, or module and data requests may fail. A separate origin does not narrow file access: scripts can still read accessible files across the Workspace. [Preview only trusted files](../workbench/files.md).

Authorized ordinary Workspace file, Git, and terminal direct connections share the UDP port pool `49152-49215` by default. Each direct connection occupies a separate port until it closes. Workspaces on the same Node share a connection within a workbench page. Separate browser tabs connect independently. Nodes on the same host can share the pool or use non-overlapping ranges. Override the pool with both `directTransfer.udpPortRangeBegin` and `directTransfer.udpPortRangeEnd`; values must be within `1024..65535`, ordered, and span no more than 256 ports. Setting both values to the same port allows only one direct connection at a time. For concurrent connections, expand the range and update the firewall rules. Permit the configured range only from the actual browser LAN. Exhausted or blocked ranges do not prevent Node connectivity; supported file and terminal operations can use Server relay, while an interrupted operation may need retrying.

On a supported online Linux Node, a system administrator can enable conversation hosting with Bubblewrap from Node details. The Node writes `conversationHosting.enabled` to its private configuration and initializes hosting immediately. Existing directory and retention settings are preserved; when absent, the Node uses `hosted-conversations` and `60` days. `conversationHosting.storeDirectory` must be a non-empty relative directory inside `dataDirectory`; absolute paths, `.` and `..` segments, and paths that escape the private data directory are rejected. `conversationHosting.inactiveRetentionDays` accepts `1` through `365`.

Node details can also disable hosting. Disable preserves the hosted directory, conversation records, and history, but Node rejects the request while a hosted Run is active or starting; it never cancels that Run. Stop Node and back up the private data before changing the directory or retention setting. Automatic inactivity cleanup permanently deletes threshold-qualified conversations. A user-confirmed conversation deletion is also immediately permanent and has no recovery window.

[Configure Linux conversation storage limits](#conversation-quota). Enabling hosting alone does not enable hard limits.

`computerUse.enabled` defaults to `false` when omitted. Use the Node details switch to manage it. The package manager selects the exact Cua Runtime for the platform as an optional dependency when installing or upgrading Node. The switch only controls whether the feature is enabled. It does not download or install software, check the Runtime, or probe desktop permissions. If a tool call reports a missing Runtime, reinstall Node with platform optional dependencies. Cua ignores the legacy `computerUse.runtimeExecutable` setting and does not fall back to Python.

**SSH Skill sources skip host fingerprint verification.** Even if you configure `known_hosts`, Server cannot use it to detect an impersonated Git server. Use only trusted repositories on trusted networks.

For a Skill source such as `git@host:owner/repo.git`, Server runs Git non-interactively under its service account. Compose mounts the deployment account's entire `.ssh` directory read-only at `/home/node/.ssh`. Set `MAR_SERVER_SSH_DIR` to the absolute host path. Match the deployment account's UID to the container's `node` UID (`1000` by default). Use an `IdentityFile` path under `~/.ssh/` that the container can read. See the [deployment procedure](../getting-started/server-installation.md#procedure) to verify access.

Skill content is stored under `MAR_DATA_DIR/skills`, Server logs under `MAR_DATA_DIR/logs`, and Node logs under `dataDirectory/logs`. Logs also go to standard output, rotate daily or at 100 MiB, and are retained for seven days. Server warns when estimated Skill cache use exceeds 80% of its limit and stops new favorites and favorite upgrades above 90%; reading and installing existing cached content remain available.

`MAR_AGENT_WEB_FETCH_ALLOW_UNTRUSTED_TLS` defaults to `1`, so MAR Agent Web Fetch accepts self-signed or otherwise untrusted HTTPS certificates. Set it to `0` in the Node service environment to enforce certificate verification, then restart the Node. This setting is security-sensitive.

Only formal deployments require a valid real host UUID. For formal deployments in containers, mount the host's `/sys/class/dmi/id/product_uuid` read-only at `/license-host/product_uuid`; the source file must exist. Native deployments can use `MAR_LICENSE_HOST_PATH` to select the UUID file. Linux npm Quick Start uses `/etc/machine-id` and supports License activation through the administrator APIs. Windows Quick Start is fixed to Community and does not read a host identity. See [License and authorization](../administration/license.md).

## Global SearXNG preferences

As a system administrator, go to **Management → System Configuration** and click **Configure** in the **SearXNG settings** row. Choose search engines, a search language and a SafeSearch level, then click **Save**. **The defaults apply to subsequent built-in searches across the deployment** without a restart. They do not affect model providers’ built-in web search. Engine selection affects which external services receive queries. SafeSearch support varies by engine.

Reopen the dialog to verify the saved settings. Leave the engine selection empty to use SearXNG defaults. **Restore defaults** changes only the draft until you click **Save**. If the options fail to load, check that SearXNG is enabled and Server can reach its configuration endpoint, then click **Retry**.

If the saved search settings cannot be read, choose new settings or keep the defaults, click **Save**, then try again.

**Selected engines are deployment-wide defaults, not an access allowlist.** An explicit engine or category in a query (such as `!g` or `!images`) may override these defaults. Engines no longer listed are excluded from the default selection. If you selected specific engines, built-in search stops sending queries when the list is unavailable or all selected engines have been removed. Retry when the list is available again or choose other engines. Even if the list fails to load, you can click **Restore defaults** and then **Save** to send future queries to the default engines.

Built-in search reports a failure if an engine fails and no usable results are available, or if all returned links are invalid. This does not mean there are no matching pages. Try again later. If the problem persists, a system administrator can select engines that work on the current network. Results from other engines remain available when some engines fail.

## Per-conversation storage limits on Linux {#conversation-quota}

**Off by default.** Without `conversationHosting.projectQuotaSocket`, the Node neither totals file sizes for a conversation quota nor enforces the template’s storage limit. The per-file upload limit and low disk space protection still apply. With hard limits enabled, files and the private home directory share the [template limit](../administration/conversation-templates.md) based on allocated disk blocks. Temporary message attachments do not count until saved to the file panel. Free space before switching to a template with a limit below current usage.

### Prepare the storage mount

Stop the Node and [back up the entire store and database](../deployment/backup-restore.md). The example assumes systemd, a Node account named `mar-node`, `dataDirectory` set to `/srv/mar`, and a dedicated XFS filesystem mounted with `prjquota` at `/srv/mar/storage/conversations`. The Node account needs write access. Keep the existing data directory and substitute your actual paths and account throughout.

**Existing conversations:** Do not mount over existing files or start against an empty replacement. Migrate offline. Assign each conversation its own project, shared by its empty `data` and `home` directories with project inheritance enabled, before copying data. Preserve the storage root’s `trusted.mar.last-project` extended attribute. Its value must cover every assigned project ID, including previously deleted projects. If the counter is missing or behind, creating new conversations can fail. Have the storage administrator verify project assignments and the counter before restarting; copying files alone is not enough.

### Install the helper and configure the Node

From the matching source release, check `SocketUser` in `mar-node/scripts/conversation-quota.socket` and all mount paths in `conversation-quota@.service` before installing. Restrict socket access to the Node account. Run these commands from the repository root with a C compiler and Linux development headers installed:

```bash
cd mar-node/scripts
cc -O2 -Wall -o mar-conversation-quota conversation-quota.c
sudo install -D -m 0755 mar-conversation-quota /usr/local/libexec/mar-conversation-quota
sudo install -m 0644 conversation-quota.socket conversation-quota@.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now conversation-quota.socket
sudo systemctl is-active conversation-quota.socket
```

Expect `active`. Merge this section into the Node’s private JSON, preserving other settings, then restart the Node. The socket path must match `ListenStream`. This is not a Server environment variable.

```json
{
  "conversationHosting": {
    "enabled": true,
    "storeDirectory": "storage/conversations",
    "projectQuotaSocket": "/run/mar-conversation-quota.sock"
  }
}
```

### Verify enforcement

Check that hosting is available and create a test conversation. On the host, run:

```bash
findmnt -M /srv/mar/storage/conversations -o TARGET,FSTYPE,OPTIONS
sudo xfs_quota -x -c 'state -p' /srv/mar/storage/conversations
sudo xfs_quota -x -c 'report -pn' /srv/mar/storage/conversations
```

Confirm the exact XFS mount, both project **Accounting** and **Enforcement** set to `ON`, and a project hard limit matching the template (the report defaults to KiB). An active socket alone does not prove enforcement. If the configured check fails, hosting becomes unavailable rather than silently dropping the limit. Check the mount, socket permissions and project assignments before restarting. Removing the JSON key does not clear limits already installed in XFS.
