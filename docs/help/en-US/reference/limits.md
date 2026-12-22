---
title: Versions, Capacity, and Limits
lastUpdated: 2026-12-22
---

# Versions, Capacity, and Limits

- A Node requires Node.js `>=22.13`; native Server and full-product development require `>=24.12`.
- Deploy matching Server and Node product versions; see [upgrades](../deployment/upgrade.md) for the current business baseline and eligible upgrade targets.
- Community Edition does not limit the number of registered Nodes.
- Terminal limits are 10 running terminals per Node and 5 per Workspace.
- In **Work**, each message accepts up to five attachments, with the same size limits as Workspace file uploads. In [Chat](../workbench/hosted-conversations.md), each message accepts up to 32 files, subject to the template’s per-file upload limit.
- File reads, directory pages, searches, diffs, history pages, replay, sources, and concurrent operations have bounded limits reported by the current Node or Server.
- Ordinary messages in a Workspace session queue in order. Different sessions can run concurrently. Chat does not queue regular messages.
- Workspace registration is limited by `allowedRoots`, but an authorized user's read-only absolute-path preview can read ordinary files accessible to the Node account. See [data and security](../concepts/data-and-security.md).
- Processes and terminals do not resume across a Node restart. Normal shutdown can conditionally continue unfinished MAR Agent work, Goals, and queues in regular Workspaces; see [session recovery](../workbench/sessions.md#automatic-continuation-after-orderly-shutdown).
- Each local process in a conversation is limited to 300 CPU seconds, 64 processes, 256 file descriptors, and a 1 GiB file-size limit.
- Mobile supports reading and common actions. Background execution, terminals, drag-and-drop, and complex Diffs are subject to browser limitations.

Actual models, reasoning effort, permissions, and context depend on the Agent configuration currently discovered by the Node. Model-provider limits depend on your account or service. Other limits protect shared hosts and browser responsiveness. Reduce request scope or close unused work instead of bypassing checks. A registered Node below the current business baseline is limited to the authorized upgrade path; do not bypass version checks.

Host, container, or system service memory limits can also stop a task. Ask the Node administrator to check those limits before retrying a memory-intensive job.
