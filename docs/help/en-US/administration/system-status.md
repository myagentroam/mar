---
title: View System Status
lastUpdated: 2026-12-26
---

# View System Status

The fixed administrator and Enterprise ADMIN can review current health checks and past activity under **Admin → System Information → Runtime Status**. Enterprise ORG_ADMIN users can see only the existing basic runtime and Node counts, not deployment-wide history or details. Version and License actions are in the **Version and License** section on the same page.

## Check current health

Select **Refresh** for a new snapshot. **System healthy** means all enabled checks for the admin API, database, conversation hosting, memory maintenance, and automation scheduler passed, with no current service issues detected. Disabled checks do not count. If a check is unverified, refresh later. The number of checks passed does not measure historical uptime and does not guarantee model responses or notification delivery.

An offline work Node is not a system outage. One host accepting new conversations is enough for service availability, but conversations tied to an offline Node may still be affected. If all hosts are offline or unavailable, check their connections and hosting status. If only new conversations are blocked, check storage capacity.

## Review recent status

1. The default window is 30 days. You can switch to 7 or 90 days. The first timeline covers the core system, followed by one for each of the five core services. Select a day to see its worst status, observed time, and availability. On small screens, browse 30 days at a time.

   Each block shows availability during observed time, not the worst status. Green means 100%, light green means 99% to below 100%, yellow means 95% to below 99%, orange means 90% to below 95%, and red means below 90%. Gray means there was no measurable time, for example when a service was disabled all day.

2. **Healthy for** measures the uninterrupted healthy period, even if it began before the selected window. A fault, a monitoring interruption, or a server restart resets it. **Availability** counts only time with a known status. The system must have all enabled core services healthy at once. Request counts and the number of green days do not determine this percentage. The server cannot verify its own downtime or external reachability. Time confirmed as **Not enabled** is excluded from that service’s availability and is not a monitoring gap. Missing time counts as neither healthy nor failed. **Observation interrupted** means recovery has not been confirmed. Once the same service passes a check, the incident shows **Resolved**. **Observed** counts only the confirmed incident duration before the interruption.
3. Check **Recent core service incidents** for start times and durations. Dates follow the displayed server time zone. Today includes only elapsed time. Expand **Activity statistics** and select a row for counts, failures, timing, and classifications. Use **Previous day** or **Next day** to change dates. Select **Show more** in longer groups. Current issues remain visible when collapsed.
4. Expand the Node row to view paginated Nodes and their daily online history. Each page contains at most 20 Nodes; online time is measured only within the portion of the day that could be observed.

If the server changes time zones, daily totals from the previous zone are not converted to the new one. Check the displayed time zone before comparing events with logs.

If a request fails, use **Retry** or **Refresh** in the affected area. A status-reading failure does not prevent switching to **Version and License** to check the version or use existing License actions. The page identifies when collection is disabled or history is unavailable; neither condition means the service has failed or is healthy.

## Understand status

**Normal**, **Degraded**, **Partial**, and **Sustained failure** describe observed outcomes. **Limited sample** means there are too few records for a complete assessment. **Not enabled** indicates that the related capability is disabled. Workbench shows handshake counts only; it is not an overall availability rate.

Use the classified reason to check the related configuration or service. If Node counts are lower than expected, check Node connectivity. When contacting an administrator, include the product version, when the issue occurred, and the displayed classification. Do not send License documents, request codes, session credentials, or business content.

## Review usage across accounts

The fixed administrator and Enterprise ADMIN can open **Admin → System Information → Usage statistics**. The 24-hour and 7-day summaries cover all accounts for the selected purpose. Conversation requests are selected by default. Select other purposes, such as compaction, separately.

Filter by time range, Agent, model, mode, or user to review trends, user rankings, and request details. The user list shows accounts with recorded usage. Clear the user filter to return to all accounts. Filters do not change the two summaries. These figures reflect reported usage, not costs or remaining quota. Refresh later if data is incomplete. For your own usage, open **Settings → Usage statistics**.

If usage statistics are busy, retry shortly. If a long time range repeatedly fails to load, try a shorter range.
