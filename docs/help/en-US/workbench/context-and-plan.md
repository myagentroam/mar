---
title: Context, Compact, and Plan
lastUpdated: 2026-12-13
---

# Context, Compact, and Plan

The context indicator at the bottom of a Workspace session shows usage reported by the Agent. It is not account Usage. Before data is available, the indicator shows a `0%` placeholder; details may show `0 / maximum` or `0 / —`. This is not a measured zero or a sign of unlimited capacity.

Hover over the indicator or focus it with the keyboard to see usage details. If Compact is unavailable, check that the Node is ready, the session is idle, and the Agent supports Compact. Once available, select the indicator and confirm in the dialog. Wait for the operation's status in the conversation; a page refresh alone does not mean it failed.

## Compact context

When context is nearing capacity or a session is long, save important decisions in files, a plan, or clear follow-up instructions before compacting. Compact asks the current Agent to organize context for continued work. It does not delete conversation history or redact sensitive information; review secrets, attachments, and tool output separately. Usage updates according to data reported by the Agent.

MAR Agent Context GC is different from Compact: GC reclaims eligible older tool content from later requests, while Compact organizes context for continuation. Neither guarantees that every old detail remains available. Keep important decisions in project files or task instructions.

The indicator shows GC counts and reclaimed tokens only when **Context GC** is set to **Automatic** for the selected MAR Agent model. Missing values display as `0`; this is not a measured zero. Statistics accumulate from the start of the session or its latest successful Compact. Switching models or refreshing does not reset them. Token counts are the net decrease in request input before and after GC, affected by intervening additions; they are not an exact deletion count or billing savings. Successful Compact resets the values; failure or cancellation does not.

## Use Plan mode

In Plan mode, the Agent analyzes the task and proposes a plan first. Review the latest plan card, then select **Implement** when you are ready to proceed. This starts another turn in the same session. Only the latest plan may offer this action, and the session must be able to start a new turn; older plan cards do not have an Implement button.

OpenCode and Claude Code support `/plan`. While enabled, subsequent messages are used for analysis and planning; leave Plan mode or select **Implement** to begin implementation. For Codex, use the plan actions actually shown on the page.

If Compact or a plan action is unavailable or fails, check that the Agent is online and the session is not read-only, then see [session troubleshooting](../troubleshooting/session-run.md). Operation and plan cards show their visible progress. If the result is unclear, check the conversation before retrying.
