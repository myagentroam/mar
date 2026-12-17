---
title: View System Status
lastUpdated: 2026-12-17
---

# View System Status

The fixed administrator and Enterprise ADMIN can review recent service outcomes under **Admin → System Information → Runtime Status**. Enterprise ORG_ADMIN users can see only the existing basic runtime and Node counts, not deployment-wide history or details. Version and License actions are in the **Version and License** section on the same page.

## Review recent status

1. Open **Admin → System Information → Runtime Status**. The default window is 30 days; you can switch to 7 or 90 days.
2. Review daily status by service group. All times use the server time zone shown in the heading. Days begin at local midnight, and today includes only elapsed time. A daylight saving transition can make a day 23 or 25 hours long. **Unknown** and observation gaps mean there is not enough recorded data to judge health; they do not mean the service is healthy.
3. Longer groups keep current issues visible. Select **Show more** to see the other components. Select a row to view result counts, failures, and average duration. Select a day to review that day's outcomes, classified reasons, and available timing data. Recent incidents show when they started, their latest observation, and whether they are ongoing.
4. Expand the Node row to view paginated Nodes and their daily online history. Each page contains at most 20 Nodes; online time is measured only within the portion of the day that could be observed.

If the server changes time zones, daily totals from the previous zone are not converted to the new one. Check the displayed time zone before comparing events with logs.

If a request fails, use **Retry** or **Refresh** in the affected area. A status-reading failure does not prevent switching to **Version and License** to check the version or use existing License actions. The page identifies when collection is disabled or history is unavailable; neither condition means the service has failed or is healthy.

## Understand status

**Normal**, **Degraded**, **Partial**, and **Sustained failure** describe observed outcomes. **Limited sample** means there are too few records for a complete assessment. **Not enabled** indicates that the related capability is disabled. Workbench shows handshake counts only; it is not an overall availability rate.

Use the classified reason to check the related configuration or service. If Node counts are lower than expected, check Node connectivity. When contacting an administrator, include the product version, when the issue occurred, and the displayed classification. Do not send License documents, request codes, session credentials, or business content.
