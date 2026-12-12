---
title: Data, Credentials, and Security Boundaries
lastUpdated: 2026-12-12
---

# Data, Credentials, and Security Boundaries

| Location     | Main data                                                                          | Protect                                                    |
| ------------ | ---------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Server/MySQL | Accounts, registrations, grants, MAR model keys, enterprise settings, audit events | Backups, TLS, administrator password, access controls      |
| Node         | Private configuration and required Workspace/terminal records                      | Service account, configuration permissions, `allowedRoots` |
| Agent CLI    | Authentication, provider settings, conversation history                            | Official Agent account and configuration directory         |
| Workspace    | Source, Git data, and build outputs                                                | Filesystem permissions, repository credentials, backups    |

Browsers sign in and receive authorization through Server; they do not access a general Node API directly. Authorized ordinary Workspace file, Git, and terminal data may use direct WebRTC when available or Server relay otherwise. Direct transfer does not change authorization. Server does not store terminal output or give Node or Agent credentials to browsers. You must still maintain host patches, disk encryption, least privilege, code review, and Agent security controls.

MAR Agent model API keys are stored as plaintext in Server MySQL, but are not returned through query APIs, audit events, or the UI. Protect the database and its backups. Tool permissions do not replace operating-system isolation: tools still use the Node service account's actual permissions. See [MAR Agent sessions and permissions](../runners/mar-agent.md#sessions-and-permissions) for defaults and confirmation rules by entry point.

Next: [Backup and Restore](../deployment/backup-restore.md) and the [Production Security Checklist](../deployment/security-checklist.md).
