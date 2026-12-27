---
title: Troubleshoot by Symptom
lastUpdated: 2026-12-27
---

<a id="quick-diagnosis"></a>

<a id="general-order"></a>

# Troubleshoot by Symptom

Start where the problem appears. If the console opens, check your account and mode before investigating the affected Node or conversation. **Change one thing at a time, then verify the result.** If you don't know whether a send, creation, or deletion succeeded, check before repeating it.

| Symptom                                       | Check first                                                                                                   | Next steps                                                                             |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Blank page, redirect loop, or site won't open | Use the full address from your administrator, including the scheme and port configured in `MAR_PUBLIC_ORIGIN` | [Network and proxy settings](../deployment/network.md)                                 |
| Page opens but sign-in fails                  | Check your sign-in method, credentials, or organization's single sign-on service                              | [First sign-in](../getting-started/first-login.md) · [SSO](../administration/oauth.md) |
| Node offline or registration fails            | Check the last heartbeat. Ask the administrator to check the service, address, clock, and outbound network    | [Node connectivity](node-offline.md)                                                   |
| Workspace, files, or Git unavailable          | Determine whether the whole directory or only one action is affected                                          | [Paths and access](workspace-files.md)                                                 |
| No Agent or model available                   | Check supported Agents on the Node, model access, or external CLI sign-in                                     | [Agent troubleshooting](../runners/runner-troubleshooting.md)                          |
| Session stalls or a message doesn't run       | Look for permission requests, tool cards, and queued messages                                                 | [Sessions and sending](session-run.md)                                                 |
| Terminal won't open or disconnects            | Check the reconnect message on the original page and the terminal count. Don't resend commands yet            | [Terminal connections](terminal.md)                                                    |
| No environments or past conversations         | Clear the title filter. Ask the administrator to verify environment access and Node availability              | [Start a conversation](../workbench/hosted-conversations.md)                           |
| Can't publish a template                      | Check preflight results, source directory, models, connectors, and storage                                    | [Manage conversation templates](../administration/conversation-templates.md)           |
| Skill or MCP installation fails               | Check the target Node or Workspace, permissions, network, and secret references                               | [Skills and MCP](../workbench/skills.md)                                               |

## Page performance

On desktop, click the info icon in the lower-left corner of the Console to open **Performance diagnostics**. On mobile, tap the MyAgentRoam logo in the upper-left corner and select **Performance diagnostics**. The figures describe this browser page, not the load on the entire Server.

- Many messages with stable processing times and memory usage may simply indicate an active task. Sustained increases in main-thread delay, processing time, or long-task duration suggest the browser is struggling to keep up. **Unavailable** means the metric wasn't collected, not that its value is zero.
- If page size or memory keeps growing, save edits and check that terminal tasks have finished before closing unused Workspace tabs or reloading. If performance is still poor, copy the diagnostic details and redact sensitive information before sharing them.

<a id="collect-correlated-diagnostic-information"></a>

## What to send your administrator

Use a private support channel. Instead of sending complete logs, include:

- Time and time zone, mode, affected Node or Workspace, shortest steps to reproduce the issue, and expected and actual results.
- The displayed error code and any Server and Node request IDs. Include product and Node versions if available, plus the CLI version for an external Agent.

**Never send keys, cookies, tokens, full conversations, terminal output, or unredacted configuration or logs.** Administrators can match request IDs and timestamps in `MAR_DATA_DIR/logs` on the Server, `dataDirectory/logs` on the Node, or the service's standard output. Log files are kept for seven days by default. Collect the details promptly. See [ports and data locations](../reference/ports-paths-data.md).
