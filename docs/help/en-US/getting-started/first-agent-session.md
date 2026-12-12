---
title: Start Your First Agent Session
lastUpdated: 2026-12-13
---

# Start Your First Agent Session

Create a session in a registered Workspace and send a small, verifiable request to confirm that the Agent works.

## Prerequisites

- The Workspace is selected, and its Node reports at least one available Agent.
- Built-in MAR Agent: no external CLI is needed. Use your own enabled [conversation model](../runners/mar-agent.md#conversation-and-auxiliary-models) or ask an administrator for access to an enabled organization model. If the model uses a linked credential, you must also be within its scope.
- Codex, Claude Code, or OpenCode: the corresponding CLI is signed in or configured for a model provider under the Node service account.

## Procedure

1. Select a Workspace whose Node reports at least one available Agent.
2. Select **New Session**.
3. Under **What should we do?**, choose an Agent. Select an available model, reasoning level, and permissions in Composer.
4. Before sending, check the model and permissions. The model receives the request and context, and the Agent may run commands. Start with a small request whose result is easy to check, such as “Inspect the project structure and identify the entry file without changing files.”
5. Send it and review the response and tool cards. The run has ended when its state changes from `Working` to `Idle`.

**Success:** your message and the Agent response appear, and the session can be reopened after refreshing the page.

If an Agent or model is missing, see [Agent or Model Unavailable](../runners/runner-troubleshooting.md). If an external history cannot continue, check whether the Node is online, whether the Agent is still running in another application, and whether the Workspace path matches. For an unfinished run, verify Node connectivity before following [Session Troubleshooting](../troubleshooting/session-run.md). Do not repeat a request that may have side effects until you confirm its result.

Next: [Messages and Composer](../workbench/composer.md) and [Choose an Agent](../runners/overview.md).
