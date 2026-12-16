---
title: Environment Secrets and Injection Order
lastUpdated: 2026-12-16
---

# Environment Secrets and Injection Order

Environment secrets pass API keys, tokens, and other sensitive values to Agents or terminals as environment variables. Values are injected only when a new run or terminal starts. If scopes use the same name, precedence is **personal, Workspace, Node, nearest effective organization ancestor**; the earlier scope wins.

| Scope        | Typical use                                                   | Management entry    |
| ------------ | ------------------------------------------------------------- | ------------------- |
| Personal     | API keys used only by you                                     | Environment Secrets |
| Workspace    | Project configuration limited to one Workspace                | Workspace details   |
| Node         | Values limited to one Node                                    | Node details        |
| Organization | Shared enterprise values, optionally inherited by descendants | Environment Secrets |

**Chat uses only your personal environment secrets.** Each new run reads the latest values, without inheriting secrets from the organization, Node, Workspace, or template author. The sandbox protects system variables such as `PATH` and `HOME`. Programs can read injected values and use your [Git credentials](../workbench/terminal.md#personal-git-identity-and-credentials). Use only trusted templates and code.

In Work mode, organization values merge from distant to nearest ancestors, with the nearest effective value taking priority. Node, Workspace, and personal values then override in the order shown above. Community Edition has no organization environment secrets.

Workspace secrets are available only to runs, scheduled executions, MCP configuration, and Workspace terminals for that Workspace—not other Workspaces on the Node, Node-level terminals, or conversations. Only users who can manage the Workspace can view or change its secrets; permission to use a Workspace is not enough. Removing a Workspace deletes its secrets.

**Changing or deleting a secret does not update running Agents or open terminals.** Start a new run or reopen the terminal to use a changed value. Managers of the scope can view the value, and processes can read their environment. Grant access narrowly and never echo secrets in output, screenshots, or commits.

Next: [Manage Environment Secrets](../administration/secrets.md).
