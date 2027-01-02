---
title: Install and Register a Node
lastUpdated: 2027-01-02
---

# Install and Register a Node

Use this page to register a Windows, Linux, or macOS host as a Node and verify its Server connection. Node connects outbound to Server, exposes no browser HTTP API, and needs no public inbound port. Ordinary Workspace file, Git, and terminal connections can optionally use LAN UDP direct transfer; if enabled, allow the configured range only from the browser LAN. After registration, check online status and discovered Agents in Node details.

**Hosting conversations requires Linux and Bubblewrap.** Nodes without [per-conversation memory controls](node-linux.md#conversation-hosting) can still host conversations, but the template memory limit does not apply.

## Prerequisites

- Node.js `>=22.13`; the service account must be able to run `node --version` and `npm --version`. After installation it must also be able to run `mar-node`.
- An HTTP/HTTPS Server URL reachable from the Node host; Node uses outbound WS/WSS.
- A Workspace path under `allowedRoots` that the service account can access.
- For built-in MAR Agent, an administrator must configure and authorize a model. For Codex, Claude Code, or OpenCode, install and configure the CLI under the same service account.

Only one Node runtime may use a local data directory at a time. A duplicate start exits with `NODE_DATA_DIRECTORY_IN_USE`. Stop the original instance normally through its service or terminal before starting another; do not delete `node-owner.sqlite` to bypass ownership. Supervisor stops its internal retry for that duplicate start, but an external service manager may still restart the service according to its own policy.

Normal restarts and managed upgrades hand over after the old instance exits. An ordinary disconnect does not stop accepted executions, and a replaced control connection does not prove that execution on the old host has ended. Local directory ownership does not fence identities copied to another directory or host; do not copy credentials to bypass a duplicate-instance error.

Use a dedicated service account and keep its Node configuration and data private. Windows, Linux, and macOS work hosts are supported.

## Install and configure the Node

1. Install the exact `commonVersion` in the release manifest. It must match `productVersion`. If you don't have the manifest, ask the deployment administrator for the version instead of using `latest`. Replace the placeholder in this shell example before running it:

   ```bash
   common_version='<commonVersion from the product release manifest>'
   npm install --global "@myagentroam/node@${common_version}"
   npm list --global "@myagentroam/node@${common_version}" --depth=0
   ```

   If a regular Linux user can't install a global package, set a user-owned prefix with `npm config set prefix "$HOME/.local"`, add `$HOME/.local/bin` to the shell and service `PATH`, then repeat the installation.

2. In **Admin → Nodes**, create a registration key. Save it from the separate success dialog before closing it, then set `registrationToken` in the target Node configuration. Creating the key alone does not connect the Node.
3. Create a private configuration containing `serverUrl`, the token for first registration, `dataDirectory`, narrowly scoped `allowedRoots`, and optionally a `directTransfer` UDP range. The default pool is `49152-49215`; set the range start and end to the same value only if you need at most one direct connection at a time.
4. Restrict the configuration and entire data directory to the service account. They contain Node credentials, SQLite data, and logs; keep them out of npm package directories, Git, and chats.
5. Replace `<config-file>` with the private JSON file path and run `mar-node run --config <config-file>` in the foreground. In Node details, verify the host platform, Node.js version, and available Agents. Stop the foreground instance before starting the service.

For example, on Linux create a private JSON file, replacing every placeholder with your Server address, service account paths, and one-time registration key:

```json
{
  "serverUrl": "https://mar.example.com",
  "allowedRoots": ["/home/mar-node/workspaces"],
  "dataDirectory": "/home/mar-node/.local/share/myagentroam",
  "directTransfer": { "udpPortRangeBegin": 49152, "udpPortRangeEnd": 49215 },
  "registrationToken": "registration-key-from-console"
}
```

On Windows or macOS, use absolute paths appropriate to that service account; see the platform guides below. After registration, Node writes its ID and credential back to the configuration; the used `registrationToken` can be removed. When upgrading a configuration using the old `databasePath`, replace it with the containing `dataDirectory` and confirm the database is named `node-runtime.sqlite`; Node rejects the old field and does not move the data automatically.

Supervisor stores versioned installations in the service account's writable Node data directory without sudo or UAC. For initial setup, change the platform service entry to `mar-node supervise`. Manual push upgrades require confirmation; idle auto-upgrades follow their configured setting. The target is the highest published stable npm version that meets the business baseline and does not exceed the current Server version, and the selected exact version is sent to Supervisor. See [Upgrade MyAgentRoam](upgrade.md).

For remote upgrades, the service account must be able to run `node` and `npm` non-interactively and access the [Node upgrade npm registry](upgrade.md#choose-a-registry-for-node-upgrades).

## Verify the installation

After setting up automatic startup, restart the service or host and confirm that Node reconnects and its upgrade status is not **Enable Supervisor manually**. A Node without Supervisor must first be installed manually at a version meeting the current business baseline and have its startup entry changed; it cannot bootstrap Supervisor through an unsupported remote operation.

After registration, open a Workspace and verify files, terminals, and Agent sessions. The Node needs outbound HTTP/WS or HTTPS/WSS and exposes no browser HTTP API. For authorized ordinary Workspace file, Git, and terminal direct connections, permit the configured UDP range only from the browser LAN; the Server relay remains available when direct connection cannot be established. A transfer already in progress can still fail and need a retry. Each direct connection occupies one port until it closes. New connections can use the Server relay when the pool is full. Multiple Nodes on one host can share the default pool; assign distinct fixed ports or non-overlapping ranges when each Node needs isolation. For missing Agents, reproduce discovery under the service account; for MCP or Python failures, verify the exact `npx`, Python, and pip commands reported in Node details.

Configure automatic startup for the target platform: [Linux systemd](node-linux.md), [Windows Task Scheduler](node-windows.md), or [macOS launchd](node-macos.md).

If an external Agent is missing, run `codex --version`, `claude --version`, or `opencode --version` as appropriate under the service account. Check its `PATH`, home directory, sign-in, and directory permissions. For MCP check `npx`, and for Python Skills check the Python and pip commands in Node details. If the Node is offline, [check connectivity](../troubleshooting/node-offline.md).

For a custom Claude Code context window, set `MAR_CLAUDE_CONTEXT_WINDOW_TOKENS` to a positive integer such as `256000` in the Node service environment. The Node can also read the variable from the service account's Claude configuration. Without an override, the default is 200,000 tokens.

## Web Fetch browser preparation

The Node npm package runs `postinstall` to prepare Chromium for its pinned Playwright version, reusing matching caches. Managed upgrades explicitly prepare the browser before switching versions even when npm lifecycle scripts are disabled; preparation failure keeps the previous version active. `mar-node install` / `upgrade` also run preparation. Ordinary startup and tool calls never download browsers.

Install under the final service account. The default cache belongs to the installation account. If installation and execution use different accounts, set the same `PLAYWRIGHT_BROWSERS_PATH` in both environments and grant the service account read/execute access. Offline deployments can prepopulate matching platform/version Chromium binaries and set `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`. Skipping does not establish browser availability. For manual preparation, run `scripts/install-web-browser.mjs` inside the installed Node package.

The npm control library, browser binaries, and Linux system libraries are separate. Node downloads browser binaries but never runs sudo/UAC or installs system packages automatically. For `MAR_AGENT_WEB_FETCH_BROWSER_UNAVAILABLE`, first check matching caches, account access, and paths. Minimal Linux hosts may also need Chromium system libraries installed by an administrator. HTTP mode does not require Chromium; errors never trigger an automatic mode switch.

Generated services default to `web-browsers/` in the Node data directory and use the same path for preparation and execution, preserving an explicit `PLAYWRIGHT_BROWSERS_PATH`. Linux units use the service account's OS permissions without an additional filesystem write allowlist; managed upgrades inherit the service environment. Existing services adopting this flow must regenerate and apply their service definitions using the platform guide. Node does not modify deployed services or accounts automatically. The final service account still needs read/execute access.
