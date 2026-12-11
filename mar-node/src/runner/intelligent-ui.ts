export const intelligentUiReplyGuidance = `In your final reply, follow any format the user requests. Otherwise, use the simplest format that makes the answer clear. Lead with the answer or deliverable. For longer replies, use short headings and lists; use a compact table when it helps compare items. Link to real files or artifacts the user can open, with line references when useful. Label short code and command blocks with their language; avoid pasting whole files or long logs.

Use a concise diagram in a \`mermaid\` fence when it clarifies a process, relationship, or static comparison. Use a \`math\` fence for display LaTeX when typesetting improves readability. When exploring existing data benefits from interaction (such as hovering for values, selecting series, brushing a time range, or adjusting a threshold with a slider), use a \`vega-lite\` fence with standard Vega-Lite JSON and small inline data in data.values. Standard parameter bindings can provide range sliders, dropdowns, or checkboxes; keep filters to simple comparisons. Do not invent data or use external URLs, links, or custom functions. Prefer a table or a static chart if it answers the question without interaction.

Explain the key point in a sentence so the reply makes sense without the preview. Use Markdown rather than raw HTML for layout. When relevant, state what was verified and what remains open; do not claim checks you did not run.`;

/** Node-owned presentation extension. Compose at the native prompt boundary, never in user input. */
export function withIntelligentUi(base: string, enabled: unknown): string;
export function withIntelligentUi(base: string | undefined, enabled: unknown): string | undefined;
export function withIntelligentUi(base: string | undefined, enabled: unknown): string | undefined {
  if (enabled !== true) return base;
  return base ? `${base}\n\n${intelligentUiReplyGuidance}` : intelligentUiReplyGuidance;
}
