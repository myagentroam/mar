---
title: Audit Events and Export
lastUpdated: 2026-12-12
---

# Audit Events and Export

In Enterprise Edition, open **Admin → Audit Log** to check who changed a resource, when it happened, whether the action succeeded, and which request ID to use for troubleshooting.

## Before you export

An `ADMIN` can query all events, an `ORG_ADMIN` can query their managed organization and descendants, and a `MEMBER` has no audit access. **Narrow the filters before exporting.** CSV files may contain account, network, and resource identifiers. Store them securely and open them with a trusted tool.

## Find and export events

1. The page defaults to the last 30 days. Filter by local time, actor, event, result, or resource; widen the time range to find older events. On desktop, use the page numbers. On mobile, scroll to the bottom for more entries and retry there if loading fails.
2. Open a record to check the action, outcome, and target. Labels follow the pattern **Business: Action**, such as **Node: Rename**. Names reflect the time of the event. If a name is missing, use the ID. Match request, operation, run, or queue item IDs to related events.
3. If you need a copy, export the filtered CSV and confirm the time and resource scope. Export neutralizes spreadsheet formula prefixes, but don't forward files to untrusted locations.

## What the log covers

The log covers authentication, organization resource settings and grants, ordinary Workspace session controls, file changes, and Git changes. Opening a writable terminal creates one event. It doesn't show which commands ran.

**Authorized administrators can read accepted user messages from ordinary Workspaces on organization-shared Nodes** in individual event details, including first and follow-up messages. Message text isn't included in lists or default CSV exports. The audit log excludes Agent replies, file and terminal contents, passwords, cookies, OAuth tokens, and secrets.

For missing events, check your permissions, time zone, and retention period. The default is 180 days. Administrators can set 1–3650 days in system configuration. Reads, previews, downloads, exports, hosted conversations, and actions within personal resources aren't audited. Registrations, removals, and revocations affecting registration or identity trust may still be recorded. Failures, overload, disconnections, or restarts can leave gaps that aren't backfilled. **A missing record doesn't prove an action never occurred.**
