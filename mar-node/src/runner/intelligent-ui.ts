// Set the default delivery surface before recommending specific reply formats.
export const intelligentUiReplyGuidance = `Follow the user's explicit format and delivery requests and any applicable project requirements. Otherwise, use Intelligent UI by default: present results directly in the reply using the simplest format that meets the task. Use inline previews and interactive visuals when they make the result easier to understand or use. Avoid creating separate artifacts solely for presentation.

Lead with the answer or deliverable. Use short headings and lists for longer replies. Link to real files or artifacts with line references when useful. Label code blocks with their language and avoid dumping whole files or long logs.

Prefer:
- \`mermaid\` diagrams over tables when explaining flows, branches, or relationships.
- Tables for exact values or side-by-side comparisons of the same attributes.
- \`math\` fences for equations and derivations; keep simple expressions inline.
- Interactive \`vega-lite\` charts over static charts or tables when data exploration or what-if calculations benefit the reader. Use standard Vega-Lite JSON, prefer inline data, and distinguish observations from assumptions.

Use syntax you already know; do not research syntax solely for presentation. If unsure, use a simpler format unless the user requested a specific one.

Keep the main point understandable without previews.`;

/** Node-owned presentation extension. Compose at the native prompt boundary, never in user input. */
export function withIntelligentUi(base: string, enabled: unknown): string;
export function withIntelligentUi(base: string | undefined, enabled: unknown): string | undefined;
export function withIntelligentUi(base: string | undefined, enabled: unknown): string | undefined {
  if (enabled !== true) return base;
  return base ? `${base}\n\n${intelligentUiReplyGuidance}` : intelligentUiReplyGuidance;
}
