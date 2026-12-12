---
title: Agent or Model Unavailable
lastUpdated: 2026-12-12
---

# Agent or Model Unavailable

First identify whether the missing option is the built-in MAR Agent or an external Agent. Check configuration and access below before repeatedly refreshing or reinstalling an unrelated CLI.

## Built-in MAR Agent

1. Confirm Node is online and **Supported Agents** in Node details includes MAR Agent. It is bundled with Node; no external CLI is needed.
2. Ask an administrator to confirm the model is enabled in **Admin → MAR Agent Models**, and check your model grant and the bound credential's scope. Model administrators cannot automatically view another user's personal credentials.
3. If the model uses Codex credentials, ask the credential manager to check sign-in and proxy status.
4. Ask an administrator to test the model on a compatible online Node. A credential test does not replace a model request test; use the result to check connection, authentication, model, or transport settings.
5. Return to the Workspace and select an available model. Do not delete session history or install the Codex CLI to fix a model grant or configuration issue.

See [Configure and Use MAR Agent](mar-agent.md).

If the model's output limit cuts off a reply, MAR Agent does not automatically send another request. Send a new message asking it to continue, or ask an administrator to check the model's maximum output tokens. Completed tool actions are not rolled back.

## Codex, Claude Code, and OpenCode

1. Run the CLI's `--version` command as the **actual Node service account**, not an administrator or unrelated SSH account.
2. Compare that account's `HOME`, `PATH`, sign-in state, and provider configuration with the environment where it worked.
3. Wait for **Supported Agents** in Node details to update, or restart Node and check again.
4. For OpenCode, declare the provider and model in the service account's global configuration; Workspace-only models are not listed.
5. Check Node's access to sign-in and model services, and its filesystem access to the Workspace.

| Symptom                      | Likely cause                                                         | Action                                                                                   |
| ---------------------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| External Agent missing       | CLI, PATH, or authentication differs for the service account         | Fix service HOME/PATH and restart Node                                                   |
| MAR Agent models empty       | Model disabled, missing grant, or credential scope excludes the user | Check Server models and credentials, not Workspace CLI configuration                     |
| External Agent models empty  | Native provider configuration is missing or ineffective              | Fix that Agent's service-account configuration; OpenCode uses global model configuration |
| `SESSION_INVALID`            | Saved model configuration is no longer valid                         | Refresh and select a valid model; create a new session only if needed                    |
| Node details slow under load | Many Agents running concurrently                                     | Wait for Supported Agents to update and inspect Node load/logs                           |

Do not share Agent configuration, access tokens, or complete logs in public tickets. If the issue persists, collect versions, time, error codes, and request IDs using [Quick Diagnosis](../troubleshooting/quick-diagnosis.md), then contact the deployment administrator.
