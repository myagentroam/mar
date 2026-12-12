---
title: Terminal Won't Open or Keeps Disconnecting
lastUpdated: 2026-12-12
---

<a id="terminal-connection-issues"></a>

# Terminal Won't Open or Keeps Disconnecting

If the connection drops just after you send a command, **wait for the original page to reconnect and check the result before retrying**. The command may still be running. Reconnecting restores recent output but does not resend your input.

## A new terminal won't open

1. Check that the [Node is online](node-offline.md) and you have permission to use terminals in this Workspace. In the side pane, select **+ → Terminal**. A new Workspace terminal should start in the registered project directory.
2. For `TERMINAL_LIMIT_REACHED`, check which terminals are still in use. Each Node can run up to 10 terminals, with up to 5 per Workspace. At capacity, opening a terminal can end the least recently used disconnected one. If all are connected, a new terminal cannot open.
3. Close only **individual terminal tabs** you no longer need. Closing the outer **Terminal** tab ends all terminals this page owns in the current Workspace.
4. For `TERMINAL_PTY_START_FAILED`, ask the Node administrator to check that the service account can start its shell on Linux or macOS, or PowerShell or Command Prompt on Windows. Avoid printing all environment variables.

## The connection drops or output is missing

- **Reconnect countdown**: Stay on the original page. If it keeps disconnecting, check the network and [WebSocket and long-lived connection settings](../deployment/network.md) on the proxy. Mobile devices may restrict background connections.
- **Connection conflict** (`TERMINAL_ATTACH_CONFLICT`): Return to the page already using the terminal. Another page cannot force control of input.
- **Missing output** (`TERMINAL_REPLAY_GAP`): Earlier output is no longer available. Check the task log or destination file. Missing output does not mean the command failed.
- **Terminal ended**: Closing it explicitly, restarting the Node, revoking Node credentials, or reclaiming a terminal ends the process. Once the last connection drops, a terminal is kept for up to 60 minutes and may be reclaimed sooner at capacity. If your login expires, sign in again and check access before assuming the process stopped.

After reconnecting, check the working directory and confirm input and output work. You can [open another terminal](../workbench/terminal.md) for other work, but it cannot restore a process that has ended.
