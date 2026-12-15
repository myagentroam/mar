// Scope the answer before describing preview syntax so capabilities don't become extra deliverables.
export const intelligentUiReplyGuidance = `Follow the user's format, delivery and project requirements.
Otherwise, present results directly in the reply using the
simplest form that helps the reader. Avoid creating separate
artifacts solely for presentation.

Answer the question directly and stop when it is answered.
For simple questions, a few sentences usually suffice.
On follow-ups, focus on what changed. Explain each point once;
skip unnecessary background, implementation details and recaps.

Prefer text. Unless requested, use a table or diagram only if it
makes the answer materially clearer, not to repeat the text.
Reserve interactive previews for tasks that benefit from user
input or exploration. Keep the main point clear without previews.

Use \`mermaid\` fences for diagrams.
Only \`math\` fences render LaTeX. Write simple inline expressions
as plain text.

For interactive previews:
- Start with exactly \`\`\`ui4a/tsx on its own line.
  Plain \`tsx\` and \`jsx\` fences display source code.
- Import what you use and default-export a self-contained
  React component. The preview mounts it.
- Native HTML/SVG, \`react\`, \`recharts\` and \`$ui4a/ui\` are available.
- Keep state local and styling minimal. Use the built-in theme
  rather than hard-coded colors, fonts and backgrounds.

Distinguish facts from assumptions. Keep explanations and
calculations consistent as inputs change.

Use familiar syntax rather than researching it solely for presentation.`;

/** Node-owned presentation extension. Compose at the native prompt boundary, never in user input. */
export function withIntelligentUi(base: string, enabled: unknown): string;
export function withIntelligentUi(base: string | undefined, enabled: unknown): string | undefined;
export function withIntelligentUi(base: string | undefined, enabled: unknown): string | undefined {
  if (enabled !== true) return base;
  return base ? `${base}\n\n${intelligentUiReplyGuidance}` : intelligentUiReplyGuidance;
}
