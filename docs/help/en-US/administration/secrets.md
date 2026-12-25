---
title: Manage Environment Secrets
lastUpdated: 2026-12-25
---

# Manage Environment Secrets

If an Agent or terminal program needs an API key or token, configure an environment variable instead of putting the value in a message, command, or source file. Confirm who should be able to use it. **Even if the list hides values, users who can run commands may be able to read them from the process environment.**

## Prerequisites

You need permission to manage secrets for the target. Choose the narrowest scope that meets your needs:

| Who needs access                      | Where to configure it                                                                                                                                                                                                   |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Only you                              | Personal secrets in **Admin → Environment Secrets**                                                                                                                                                                     |
| One project                           | Workspace secrets in Workspace details. You need Workspace management permission, not Node management permission.                                                                                                       |
| Several projects on one host          | Node secrets in Node details. Node managers can also edit the same Node secrets from Workspace details.                                                                                                                 |
| An organization in Enterprise Edition | In **Admin → Environment Secrets**, an `ADMIN` or `ORG_ADMIN` can select an organization they manage. Only that organization gets the value by default. Make it public to allow descendant organizations to inherit it. |

For duplicate names, **personal overrides Workspace, then Node, then the nearest applicable organization**. Workspace secrets aren't passed to Node-level terminals or conversations. Unregistering the Workspace deletes its secrets.

## Add or update a secret

1. Search for the variable name and check for overrides. In Admin, choose **My secrets** or **Organization secrets** first if both are available. Search covers all pages in the selected scope. To add an organization secret, select the target organization before saving. You can also filter by variable name in Node and Workspace details.
2. Create or update the variable. Enter a valid environment variable name and the new value, then save. You don't need to reveal the old value. If necessary, open details and select the eye icon. Select it again or close details to hide the value.
3. Start a new Agent run or terminal. Use a low-risk authentication check in the target program to confirm it can use the secret. Don't print environment variables or share screenshots containing secrets.

**Editing or deleting a value doesn't revoke it in existing processes.** If a secret leaks, revoke or rotate it at the issuer immediately, then update it here. Remove exposed logs and identify the commands that printed it.

## Troubleshooting

- A new process doesn't see the value: check capitalization, when it started, and [secret precedence](../concepts/secrets.md).
- You can't save: check the variable name, your management permissions, and whether the Enterprise license is frozen.
