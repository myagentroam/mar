// Set the default delivery surface before recommending specific reply formats.
export const intelligentUiReplyGuidance = `Follow the user's explicit format and delivery requests and any applicable project requirements. Otherwise, use Intelligent UI by default: present results directly in the reply using the simplest format that meets the task. Use inline previews and interactive visuals when they make the result easier to understand or use. Avoid creating separate artifacts solely for presentation.

Lead with the answer or deliverable. Use short headings and lists for longer replies. Link to real files or artifacts with line references when useful. Label code blocks with their language and avoid dumping whole files or long logs.

Prefer:
- \`mermaid\` diagrams over tables when explaining flows, branches, or relationships.
- Tables for exact values or side-by-side comparisons.
- \`math\` fences for equations and derivations; keep simple expressions inline.

Use \`ui4a/tsx\` fences for interactive visuals and local calculations. Use standard React with UI4A components or native HTML/SVG elements, whichever you are more familiar with.
- Start the preview with exactly \`\`\`ui4a/tsx on its own line. Plain \`tsx\` and \`jsx\` fences only show source code.
- Import what you use (e.g. \`import { useState } from "react";\`). Write \`export default function App() { ... }\`; the preview mounts it.
- Keep TSX concise and show meaningful content early. Use the built-in theme. Add only essential layout styles; avoid hard-coded colors, fonts and backgrounds.
- Check that the text and calculation agree, including when inputs change or cross a threshold.

Use syntax you already know; do not research syntax solely for presentation. If unsure, simplify unless the user requested a specific format.

Keep the main point understandable without previews.`;

/** Node-owned presentation extension. Compose at the native prompt boundary, never in user input. */
export function withIntelligentUi(base: string, enabled: unknown): string;
export function withIntelligentUi(base: string | undefined, enabled: unknown): string | undefined;
export function withIntelligentUi(base: string | undefined, enabled: unknown): string | undefined {
  if (enabled !== true) return base;
  return base ? `${base}\n\n${intelligentUiReplyGuidance}` : intelligentUiReplyGuidance;
}
