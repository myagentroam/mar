---
title: Workspace Terminals
lastUpdated: 2026-12-21
---

# Workspace Terminals

Terminal is not shown by default. Choose **+ → Terminal** in the side pane or press `Ctrl+Shift+Backquote` (`Command+Shift+Backquote` on macOS). The shortcut switches between Terminal and the previous view. On mobile, returning to the conversation does not end a terminal session.

Terminal starts a shell on the selected Node, normally in the Workspace directory. It runs as the Node service account and receives the authorized environment-secret snapshot available when it starts.

New Workspace terminals automatically receive your active [temporary secrets](composer.md#reference-a-secret) for that Workspace. Close and reopen the terminal after creating or deleting a secret, or when it expires. Reconnecting to an existing shell does not refresh its environment. Never print secret values to check them.

In a new terminal, try `ffmpeg -version`, `rg --version` or `ctags --version`. Availability depends on the Node platform and installation. The Node puts bundled FFmpeg first but gives existing versions of `rg` and `ctags` priority. If a command is missing or resolves to an unexpected version, check whether your shell startup files change `PATH`. Open a new terminal after a Node upgrade.

Opening Terminal creates a session if none is open. Use the plus button inside Terminal to open another. Switching side-pane tabs, changing Workspaces, or briefly reconnecting the Console does not end a session. Closing an inner tab ends only that session; closing the last one also removes the outer Terminal tab. Closing the outer Terminal tab ends all terminal sessions opened by this page for that Workspace. Reopening Terminal starts a new session. Restarting Node ends all terminals.

Each browser page creates its own terminal; it cannot take over another page's writable terminal. Only the account that created a running terminal can list, view, attach to (even read-only), or close it through MyAgentRoam. Sharing a Workspace does not share its terminals. This is not operating-system process isolation.

When a local direct connection between the browser and Node is available, Node-level and Workspace-level Terminals use it after authorization; otherwise they use the Server relay. Disconnections trigger an automatic fallback or retry with output replay from the last received sequence. No transport selection is needed. The Server continues to authorize and renew direct attachments, while the Node validates Terminal input and write permission. Reconnection stops if authorization expires or the terminal has ended. Loss of access does not itself terminate the process running on the Node.

On desktop, selecting terminal text does not copy it automatically. Right-click, or touch and hold if the browser sends a context menu request, to open Copy (available when text is selected), Paste, and Clear. Right-click does not send a mouse press to terminal applications. Clear removes displayed output and scrollback while keeping the current cursor line, without sending a shell command or ending the process. If Vim or another application enables mouse mode, hold Shift (Windows/Linux) or Option (macOS) while dragging to select terminal text for copying. Clipboard access may require browser permission. HTTP(S) URLs in terminal output are underlined on hover. Hold `Ctrl` and click, or `Command` and click on macOS, to open a URL in a new browser tab. A normal click does not navigate; local paths and other protocols are not detected.

The limit is 10 terminals per Node and 5 per Workspace. Mobile browsers may restrict background work and keyboard behavior; use a desktop for long-running operations. Commands can read the authorized [environment secrets](../concepts/secrets.md) injected when the terminal starts. Do not share secrets, environment output, or screenshots that contain secrets.

If a terminal cannot open, check capacity, the Node connection, authorization, and whether the service account can start its shell. If output stops, wait for reconnection. If the session expires or access changes, the process may still be running on the Node. If you cannot recover the original terminal, verify the command's result through an authorized method before deciding whether to retry in a new terminal. A Node restart ends its terminals. See [Terminal Troubleshooting](../troubleshooting/terminal.md).

<a id="personal-git-identity-and-credentials"></a>

## Git identity and credentials

**When Git uses a personal SSH key, MyAgentRoam does not verify the server’s host key.** An impostor could receive your pushes or send you altered code. Use SSH only on trusted networks. If you need to verify the server, use HTTPS with certificate validation instead.

Open **Settings → Git configuration** to set a complete Git remote address or an SSH-host rule plus a commit name and email for each credential. Set or clear the identity fields together; they are used with that credential. Add HTTPS tokens/passwords or SSH private keys. SSH private keys may use OpenSSH or PEM format; only encrypted keys need an unlock passphrase. The form validates only when saving, so complete addresses and private keys can be pasted first. Secrets cannot be read back after saving. Leave a secret blank while editing to keep it; select the passphrase removal option to clear a stored passphrase.

Enter `https://git.example.com/team/project.git` or `git@git.example.com:team/project.git`; the current user's credential is selected by the normalized protocol, host, port, and complete repository path. If one SSH key applies to every repository on a host, enter `git@git.example.com`; a complete repository rule takes precedence over a rule for the same host. Default ports are 443 for HTTPS and 22 for SSH. Duplicate rules are rejected. In an existing repository, commit identity comes from the credential matched by the current branch upstream, or `origin`. When a complete identity matches, `git config user.name` and `git config user.email` show that effective identity without writing global Git configuration or `.git/config`. Without a matching rule, a remote, or a complete commit identity, existing environment/repository identity and authentication remain in use. A matched credential that fails is not replaced by another personal account.

Create a new terminal after saving, then run ordinary commands such as `git clone https://git.example.com/team/project.git` or `git clone git@git.example.com:team/project.git`. No account-selection command is required. Cloning creates a directory but does not register a Workspace. Git commands executed by Agents in ordinary Workspaces use the initiating user's configuration too.

**Chat** uses your personal Git configuration for each new run, independent of the template's source Workspace settings. Additional messages during a run do not switch credentials. Remote repositories require a template with network access. Programs in the conversation can use your credentials, so run only trusted code.

Select **Do not override Git parameters** during Workspace registration, or change it later in Workspace details with management permission. The policy applies to every Workspace user. Existing Workspaces preserve their original configuration after upgrade; new registrations enable personal configuration by default. Users with use permission can read but not change the policy. Enabling preservation keeps the Node/repository identity and authentication without rewriting global Git settings or `.git/config`. A Node below the current business baseline must be [upgraded](../deployment/upgrade.md) before Workspace operations.

A terminal keeps its creator's configuration and creation-time Workspace policy; `cd` does not switch that policy, although credentials still match the actual remote. Close and recreate terminals after changes. Accepted queued inputs and continuing missions retain their original snapshot. [Sync in Git Changes](git-changes.md#sync-one-repository) uses the Workspace policy at the time of the request, independently of open terminals. Personal Git configuration applies only to the relevant processes started by MyAgentRoam; it does not rewrite global Git settings, so commands in host terminals, IDEs, and other programs are unchanged.

Never put tokens in repository URLs, commands, screenshots or logs.
