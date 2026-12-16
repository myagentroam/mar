---
title: Backup and Restore
lastUpdated: 2026-12-16
---

# Backup and Restore

Back up each data owner separately. A Server-only backup cannot fully restore the service. Confirm actual paths, then use this table to identify what to protect and verify after restoration.

| Data                        | Location and backup requirement                                                                                                                                                                                                                                      | Restore check                                                                      |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Server database             | Always back up MySQL accounts, registrations, grants, models and credentials, template catalog, personal projects and conversation lists, enterprise configuration, and audit records                                                                                | Sign-in, resources, and configuration are readable                                 |
| Server persistent files     | Also back up `MAR_DATA_DIR`, including the runtime-ticket signing key and Skill cache; enterprise Compose defaults to the deployment directory's `data/`                                                                                                             | Configuration and Skill catalog are usable                                         |
| Node identity and index     | Back up the private Node JSON and `dataDirectory`; `node-runtime.sqlite` contains resource settings and conversation indexes                                                                                                                                         | Original Node identity and Workspaces work                                         |
| Templates and conversations | When hosting is used, back up the entire directory selected by `conversationHosting.storeDirectory` within `dataDirectory` (default `hosted-conversations`), including published templates, conversation history, uploads, and outputs; SQLite alone is insufficient | Existing conversations, attachments, outputs, and published templates are readable |
| Ordinary MAR Agent history  | Back up the Node service account's `~/.mar/agent/`, including sessions and related generated files; this does not replace the conversation directory backup                                                                                                          | Ordinary history and related files are readable                                    |
| Workspaces and other Agents | Back up required source, Git, business data, installed Skills, and other Agents' officially documented configuration/history; protect deployment-account repository credentials separately                                                                           | Files, Git, Skills, and Agent authentication work                                  |

Actual paths depend on the service account, private Node configuration, and Compose mounts; see [Ports and Data Locations](../reference/ports-paths-data.md). Logs are not backups. A backup cannot resume running processes or terminals. In ordinary Workspaces, MAR Agent may hand off unfinished work, Goals, and queues only when orderly-shutdown conditions are met; see [Session recovery](../workbench/sessions.md#automatic-continuation-after-orderly-shutdown). Do not assume an arbitrary backup or abnormal exit preserves that runtime state.

**Restore the Server database and Node data from the same point in time.** The Server stores projects, titles, pins, and project assignments. Nodes store messages and files. Restoring only a Node directory won’t rebuild the conversation list.

## Before backing up

1. Choose a maintenance window and stop Node, Server, and other application writes. For a logical backup, keep MySQL running, export with a database backup tool, then back up persistent directories. For a cold backup, shut down MySQL cleanly before copying as required by your tool. Database and files must come from the same maintenance window; never copy live database files directly.
2. Record the Server/Web product version, Node common-component version, configuration paths, mounts, and service-account permissions so that database and file restoration use matching versions.
3. Encrypt backups, restrict access, and rehearse in an isolated environment before considering them recoverable.

## Restore

**Keep one complete backup untouched and never start it.** After recovering the conversation storage directory, Node immediately cleans up inactive conversations and repeats the cleanup every 24 hours; the default retention threshold is 60 days. Conversations in an old backup may qualify for deletion on first startup. Check `conversationHosting.inactiveRetentionDays`, backup age, and retention requirements offline. Rehearse only with a disposable isolated copy.

1. Stop affected services and restore the database, persistent directories, and configuration from the same backup set into an isolated environment, initially using matching application versions.
2. Prevent restored copies from connecting to production Server. Never run two instances with the same Node identity. If identity continuity cannot be guaranteed, [register a replacement Node](../getting-started/connect-node.md) and recheck resource relationships.
3. Start Server and verify health and sign-in. Start Nodes one at a time and check Workspace paths and service-account permissions.
4. Read ordinary sessions and files. If hosting is used, open an existing conversation, read uploads and outputs, create a test conversation from a published template, and perform a read-only request.
5. Switch the production services only after validation. Do not assume interrupted work completed or that an arbitrary backup contains a normal-shutdown handoff; inspect session state before deciding whether to continue.

**Success:** registrations and Agent history are readable, and new tasks and terminals can be created.

Backups may contain credentials and source code. Encrypt them, restrict access, and rehearse recovery.
