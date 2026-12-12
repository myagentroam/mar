---
title: Where Tasks Run and Data Is Stored
lastUpdated: 2026-12-12
---

<a id="server-node-web-and-agent"></a>

# Where Tasks Run and Data Is Stored

When you ask an Agent to edit a project in your browser, **it edits the actual files on the selected Node**, not a browser copy. Sign in on another device to return to the same Workspace if you still have access. To run tasks on another host, [connect a Node](../getting-started/connect-node.md) there and register the project directory.

| Question                                 | Where to look                                                                                                                                                    |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which resources can I use?               | Sign in to the Server in your browser. It manages accounts, resource grants, and model credentials for the built-in MAR Agent.                                   |
| Whose account runs commands?             | Check the host in Node details. Workspace Agents and terminals use the Node service account's environment, not the account on the computer running your browser. |
| Why do sessions have different controls? | Check [which Agent the session uses](runner-control.md). External Agents manage their own sign-in and history and may support different actions.                 |

Nodes connect to the Server outbound. You don't need to expose a Node service port to browsers. Authorized Workspace file, Git, and terminal traffic can travel directly or through the Server if a direct connection isn't available. **Chat** always uses the Server. See [network settings](../deployment/network.md).

<a id="why-agent-first"></a>

## Before sending a request

An Agent can run permitted commands even if you haven't opened a terminal. Verify the Workspace and permissions, then review the results in [Files and Git](files-git-terminal.md).

**Self-hosting doesn't keep everything local.** Your model provider receives the messages and context sent to the model. Before using a sensitive project, review your model, host account, and [data security settings](data-and-security.md).
