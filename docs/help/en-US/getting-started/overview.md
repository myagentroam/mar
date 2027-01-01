---
title: What Is MyAgentRoam?
lastUpdated: 2027-01-01
---

# What Is MyAgentRoam?

MyAgentRoam is a self-hosted workspace for using AI Agents from a browser. Sign in from another device to continue a task without reinstalling your project tools.

## Fastest path to success

| What you want to do                                 | Where to start                                                                                                                                                                               |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Use a project that your team has already set up     | Open **Work**, choose a Node and Workspace, and [start a session](first-agent-session.md). You can review files, inspect Git changes, and use the terminal on that host.                     |
| Work in a preset environment or analyze attachments | Open **Chat** and [select an environment](../workbench/hosted-conversations.md). You don't need Workspace access. An administrator must have set up hosting on a Linux Node with Bubblewrap. |
| Install your own instance                           | Use [npm Quick Start](npm-quick-start.md) for a local installation or [prepare a deployment](prerequisites.md) with Docker Compose.                                                          |

If you're setting up **Work** for the first time:

1. Start the Server and [change the initial administrator password](first-login.md).
2. Confirm the local Node is online. Quick Start prepares one by default. For Docker Compose or another host, [connect a Node](connect-node.md) separately.
3. [Register a Workspace](register-workspace.md), [configure an Agent](../runners/overview.md), and send a first message. Check that you can see the project files and get a reply.

Community Edition supports one user with no limit on registered Nodes. Enterprise adds organizations, roles, sharing, SSO, and auditing. See [resource access](../concepts/permissions-and-sharing.md).

## Four components

Use the **Web** console to sign in to the **Server**, which manages access and model credentials. A **Node** connects to the Server from each work host. Your **Agent** runs there, alongside your files, terminal, and external Agent credentials. See [where tasks run and data is stored](../concepts/architecture.md).

## Interface Language

Console and the documentation center default to the language saved in your browser. Opening documentation from Console uses that language; a direct documentation link takes precedence. Signing in or changing the Console language synchronizes it to your account and affects future notifications. Existing notifications are not rewritten when you change languages.

## Windows x64 desktop workbench

If your team uses MAR Desktop, find the Windows x64 installer under **MAR Desktop** in the project's [GitHub Releases](https://github.com/myagentroam/mar/releases?q=desktop+prerelease%3Afalse+draft%3Afalse). The installer is unsigned, so Windows may show an unknown publisher. Confirm that the repository is `myagentroam/mar`. In the download folder, run `Get-FileHash .\installer.exe -Algorithm SHA256` in PowerShell, replacing `installer.exe` with the actual file name. Do not install if the hash differs from the SHA-256 on the release page. You don't need a local Node. On mobile, continue using the browser's app installation option.

Connect only to a server you fully trust. Desktop opens the workbench directly from that server. Reload the workbench to use an updated interface after the server is upgraded.

**Use a trusted network only.** HTTP is unencrypted. Desktop accepts self-signed certificates and does not validate the configured MAR server's certificate, so it cannot confirm the server's identity that way. Verify the address and port with your administrator before signing in. Other HTTPS ports on the same host are blocked. Contact your administrator if sign-in redirects fail. Enter the full HTTP or HTTPS address without credentials, query parameters or a fragment. Select **Connect** and sign in. If the connection fails, check the address and network, then select **Retry**.

**Remember passwords only on a personal device.** The sign-in page can read autofilled passwords. Use only a trusted server and network. If secure storage is available, select **Remember username and password**. After a successful sign-in, Desktop encrypts one account and password per server on this device. Initial passwords that must be changed are not saved. After sign-out or session expiry, Desktop fills in the account and masked password. Anyone using the same Windows account can select **Open console** to sign in. Clear the checkbox on that server’s sign-in page to delete the saved password. Removing a recent address does not delete it. If the password is no longer valid, enter the new one and sign in again.

After signing in, look below the product name on the left of the top toolbar for the Desktop and Server versions. The Server version reflects the workbench loaded in this window. It changes when the window loads the new release, not when the update notification arrives. Select **Quick Open** in the center to search for workspaces, sessions, chats, or files. Drag an empty area of the toolbar to move the window. The toolbar hides in narrow windows.

When you select a help link, third-party notices, or an external link that opens in a new window, Desktop opens it in your default browser. The workbench or separate file window stays open. If the link does not open, check your default browser settings and try again.

The upper-right corner of the main window keeps **Downloads** and **More** (···) available while connecting, before sign-in, and in narrow windows. If the server is not responding, choose **More → Change server** without waiting for a timeout. If the connection times out, check the address and network, then select **Retry**. You can also press `Alt` to open the menu. The menu also lets you manage local nodes, zoom the workbench, or quit Desktop. In a file tab, **More → Reload**, `Ctrl+R`, and `F5` refresh only the active file without switching between editing and read-only mode. Save your edits first or cancel when prompted. Elsewhere, save before reloading the whole page. Right-click an image, link, or text field for copy or editing options.

- **Zoom**: Select **−** or **+** to adjust the zoom level. Select the percentage to reset it. Desktop remembers your choice. Narrow windows limit zoom temporarily. Widen the window to restore your preferred level.
- **Versions**: Open **Settings → About** to see the same Desktop and Server versions as in the title bar. Workbench updates do not upgrade Desktop. Select **More → View latest version** to open the list of stable Desktop releases on GitHub in your default browser. Download and run the installer for the latest release.
- **Change server**: Save your work and finish downloads first. Switching closes the current windows. Choose **More → Change server**. Enter an address and select **Connect**, or open the address dropdown and select a recent server to connect immediately. The × at the end of a row removes the saved address without signing you out. If you remove the startup address, enter it again the next time you launch Desktop.
- **Downloads**: Select the download button next to **More** to view transfers below the button. Files go straight to your system’s Downloads folder by default. Desktop adds (1), (2), and so on to duplicate names instead of overwriting files. To choose a location each time, clear **Save to Downloads by default** at the bottom of the panel. This setting applies across servers and persists after a restart. If the folder is unavailable, choose another location in the **Save As** dialog. Click outside the panel or press Esc to dismiss it without cancelling downloads. A green dot indicates an active transfer. Open **Downloads** to check interrupted transfers and clear the red dot, cancel a download, or locate a saved file.
- **Download history**: After restarting Desktop or switching back to a server, open **Downloads** to see the history saved on this device. Desktop keeps up to 100 of the most recent finished downloads per server. Each record expires seven days after the download ends. Select **Remove from list** for one record or **Clear history** for all finished downloads on the current server. Neither automatic cleanup nor manual removal deletes files or cancels active downloads.

Sign-in and extension approvals are separate from your browser. Enable system notifications for your account in Desktop. Check the server address in the Desktop permission dialog and select **Allow**. When the workbench loses focus or is minimized, new unread alerts can appear in Windows Notification Center. Select an alert to return to the related item. Desktop remembers your permission when you restart or switch back to that server. Other servers need separate permission. If notifications stop, check your account and system notification settings or view notifications in the app.

### Install a local node (optional)

Installation and repair require server version 0.20.10 or later and a published node package. The package must share the server’s major version and be at least 0.20.10 but no newer than the server.

**Upgrading Desktop?** This version does not import nodes installed in the old locations. Their Windows tasks can still start. Before installing another node, check the old tasks in Task Scheduler and stop or disable them as needed. Back up the node data before adjusting the old installation.

**Only use a trusted server.** Authorized users can run commands and access files outside the folders you select. **Run as administrator** is off by default. Enabling it allows terminals and agents to change system files. Check the server and use the same Windows account to approve prompts. Windows may ask for approval each time the node starts (including at sign-in) or stops. The node validates its own connection and may reject a certificate accepted by Desktop.

1. Sign in and open **More → Local nodes → Install node**. To manage existing installations without signing in, open **Local nodes** in the startup window before your first connection or after a connection failure.
2. Check the server and account, name the node and select at least one folder for workspace registration. The node is personal by default. In Enterprise, system and organization administrators can also search for an organization they manage under **Owner**. Choose whether to start it at Windows sign-in and select **Install and connect**. Check the owner before confirming: other authorized users can use this host if you choose an organization. You do not need a system installation of Node.js.
3. Keep Desktop running and click outside the dialog or select **Run in background**. The workbench for the current server shows a message when installation succeeds or fails. Reopen **Local nodes** to check progress and results. Cancellation before registration takes effect at a safe stopping point. If interrupted, sign in to the original server and account, check **Installation details** and select **Retry**. After the server confirms the connection, [register a workspace](register-workspace.md).

If the server denies registration, check your account and permission to manage the selected organization. Once you have access again, select **Retry**. The node stays assigned to the original organization rather than switching to a personal node.

When server management is read-only, new node registration is paused. Once writes are allowed, reopen the installation form or select **Retry** on the unfinished node. Registered nodes can still retry the connection.

If installation fails, expand **Installation details** to find the latest failed step and suggested action. For a package lookup failure, check access to the npm registry. For FFmpeg or Chromium preparation failures, check download access and local write permissions. For help, select **Copy installation log** and send the latest attempt to your administrator.

**An older node cannot find npm during an upgrade?** You do not need to install npm globally. Save your work, sign in to the original server with the original account, then select the existing node in **Local nodes** and choose **Repair installation**. If repair finds a compatible package and starts installation, running tasks are interrupted; the node registration, settings and data are kept. If package lookup or a repair preflight fails, the current installation is not stopped or changed. You can still start, stop, restart and view logs. Choose **Repair installation** again when a compatible package is available. If installation has started and then fails, choose **Repair installation** to recover. Check the original node’s version and online status in **Management → Nodes**.

In **Local nodes**, select a registered node and choose **Edit settings**. You can change workspace registration folders, startup at sign-in and **Run as administrator** offline. Keep at least one folder. Removing a folder does not delete files or unregister workspaces.

Save your work first. Changing folders or privileges restarts a running node and interrupts its tasks. Stopped nodes stay stopped. Check the server and account, choose **Save changes** and approve the Windows prompt with the same account. Changing privileges keeps the node registration and location. If the result is unclear, refresh the list and reopen **Edit settings** before retrying.

**Local nodes** lists installations made by the new Desktop version for this Windows user across servers. **Running** describes the local process, not connectivity. Exiting Desktop does not stop installed nodes; signing out of Windows ends the interactive session. Save your work before stopping, repairing or uninstalling a node. You can uninstall locally even when the original server is unavailable. This removes the startup task and credentials but keeps project folders. Erasing runtime data and removing the server registration are separate options. The latter requires access to the original server and permission to manage the node. If the result is unclear, check **Management → Nodes** on that server.

## Installation, interface caching, and updates

Console caches some interface resources on the first online visit. With a usable cache, the app shell can open offline, but sign-in, sessions, files, terminals, documentation, and search still require a connection. **Settings → About** shows the current window type and resource-cache status. Browser storage may be separated or cleared; Console remains usable online if caching is unavailable.

To use a standalone app window, choose **Install app** in the browser menu. Supported mobile browsers may also offer **Add to Home Screen**. The option varies by browser and operating system; installation is not required for caching or workbench access.

Offline cache does not include sign-in state, permissions, sessions, Workspace files, or terminals. If Server cannot be reached at startup, the page says your identity is unconfirmed; retry after reconnecting. An open page does not sign you out just because the network is lost, but Server- and Node-dependent actions are unavailable.

The workbench checks for updates while in the foreground. When an update is ready, its notification stays unread at the top of the list without interrupting your work. The notification and unread count clear after the current window loads the new version.

Selecting the update notification, applying the update in **Settings → About**, or reloading after the update is ready can reload all open same-origin app windows and tabs. Reloading may interrupt file transfers or discard unsaved content, so save first. If the update is not ready yet, the page keeps the old version and notifies you when it is. If automatic switching fails, apply the update manually. After an older-version migration or cache problem, you may need to reconnect, close all same-origin windows, and reopen the app.
