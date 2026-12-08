---
title: Context, Compact, and Plan
lastUpdated: 2026-12-08
---

# Context, Compact, and Plan

The context indicator in Workspace sessions stays visible. Before valid usage is available, it shows a `0%` placeholder with `0 / maximum` tokens in the details. If capacity is also unknown, the details show `0 / —`; the browser does not guess model capacity. This placeholder is not a measured zero. The indicator updates when the Agent reports context usage. Use `/compact` only when offered and no run is active; compaction is performed by the Agent and becomes part of its session history.

Before compacting a long conversation, preserve important decisions in files, a plan, or a clear follow-up. Wait for the operation's completion status rather than assuming a page refresh means failure. Compact does not delete the original conversation history and is not a redaction tool: review secrets, attachments, and tool output separately.

MAR Agent Context GC differs from Compact: deterministic rules reclaim stale or otherwise eligible tool content from the active context sent to later requests, while Compact organizes semantic information for continuation. Neither provides unlimited memory or guarantees that every old detail remains visible. Preserve important decisions in project files or explicit task instructions.

The indicator shows the GC count and reclaimed tokens only when the selected MAR Agent model has **Context GC** set to **Automatic**. Missing values display as `0`; that does not mean a measured zero. The statistics describe the whole session since its latest successful Compact, or since the start if it has not been compacted. Switching models or refreshing does not reset them. Tokens sum measured decreases between pre-GC and post-GC request inputs. Intervening additions affect this value; it is not an exact deletion count or billing savings. Successful Compact resets both values; failed or cancelled Compact does not. Skipped or failed GC attempts are not counted. Clear, rollback and fork use the retained session records.

Hover over the indicator or focus it with the keyboard to see full usage details. When compaction is available, clicking or tapping opens a confirmation dialog with the same details. Compact runs only after confirmation. When compaction is unavailable, tapping still shows full usage and an unavailable notice.

Plan mode asks the Agent to analyze without making changes and produce a structured plan. Review the latest plan card; when **Implement** appears and the session can start another turn, select it to continue in the same session. The latest plan may come from an earlier turn, but older plan cards do not show this action.

OpenCode and Claude Code support `/plan`; subsequent messages are used for analysis until you leave the mode or select **Implement**. For Codex, use the plan actions actually offered on the page. If an operation is unavailable, check that the Agent is online and the session is not read-only; see [Session Troubleshooting](../troubleshooting/session-run.md).

Context values and plan capabilities come from the selected Agent. Missing values do not imply unlimited context.
