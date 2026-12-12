---
title: Statuses and Common Errors
lastUpdated: 2026-12-12
---

# Statuses and Common Errors

**Offline** means the Server isn't connected to the Node. Your registration still exists. [Check the connection](../troubleshooting/node-offline.md) before registering again. **Working** includes startup and stopping. **Idle** means nothing is running, not that the last task succeeded. A **Queued** message hasn't started. See [sessions and queues](../concepts/session-run-turn.md).

| Code                                       | What it means                                             | What to do                                                                                                                                                                                                                 |
| ------------------------------------------ | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EXTERNAL_SESSION_ACTIVE`                  | Another client is using this session.                     | Wait for the external task to finish. Don't keep submitting the message.                                                                                                                                                   |
| `SESSION_ACTIVATION_REQUIRED`              | This action requires an active session.                   | Open the session, send a regular message, then retry the action.                                                                                                                                                           |
| `SESSION_INVALID`                          | The saved model configuration may no longer be available. | Refresh the session, select an available model, and check the selection before retrying.                                                                                                                                   |
| `RUNNER_CAPABILITY_UNSUPPORTED`            | This Agent doesn't support the action.                    | Choose an available action or update the Agent.                                                                                                                                                                            |
| `CAPABILITY_VERSION_UNSUPPORTED`           | The Node version doesn't support the feature.             | Ask the administrator to [upgrade the Server and Node](../deployment/upgrade.md).                                                                                                                                          |
| `CONVERSATION_HOSTING_STORAGE_FULL`        | Filesystem usage is at least 95%, blocking new chats.     | Existing chats remain usable. Ask the administrator to free or expand storage. [Preview inactive conversations](../administration/nodes-workspaces.md#host-conversations-and-manage-storage) before any permanent cleanup. |
| `CONVERSATION_HOSTING_DISABLE_ACTIVE_RUNS` | A hosted task is starting or running.                     | Wait for it to finish or ask its owner to stop it before disabling hosting. Disabling doesn't stop the task.                                                                                                               |
| `NODE_UPGRADE_PENDING`                     | The Node is waiting for tasks to finish before upgrading. | Wait for the upgrade, or cancel in Node details while cancellation is still available.                                                                                                                                     |
| `NODE_UPGRADE_PACKAGE_UNAVAILABLE`         | The Server can't find a suitable stable npm package.      | Check the Server version, registry access, network, and published versions. Refresh after correcting the problem. Don't install a floating version.                                                                        |

For authentication errors, sign in again. For permission errors, ask an administrator to check ownership and access. Resolve busy or conflicting operations before retrying. Never edit browser storage or private credentials to bypass a check.

When reporting an issue, note the error code, Server and Node request IDs if available, time and time zone, and [redacted details](../troubleshooting/quick-diagnosis.md). Don't send keys, complete stack traces, or private content.
