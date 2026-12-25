import type { ExecutionMode } from '../runtime/contracts.js';

export function modePrompt(mode: ExecutionMode, input: { questionAvailable: boolean }): string {
  if (mode !== 'plan') return '';
  const question = input.questionAvailable ? ' Use question for these choices.' : '';
  return `# Plan mode
Investigate and plan without modifying the workspace or implementing the requested changes. Use read-only tools as needed.

Resolve discoverable facts independently. Clarify material decisions that depend on the user's preferences or requirements.${question} Do not invent requirements or silently resolve consequential ambiguity.

When the key decisions are settled, produce a concise, implementation-ready plan with clear decisions and verification criteria.

Wrap a complete plan in exactly one <proposed_plan> block, with <proposed_plan> and </proposed_plan> on separate lines. Ordinary discussion and clarification need no plan block. When revising a plan, provide a complete replacement.`;
}
