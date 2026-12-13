import { escapeMarkupText, markupAttributes, markupText } from '../prompts/markup.js';

export function contextGcRetainedInputMarkup(input: unknown): string {
  return markupText('tool_input', typeof input === 'string' ? input : JSON.stringify(input));
}

// Only project facts useful to the model. Evidence, protocol and policy belong to the checkpoint.
export function historyMarkup(
  type: 'code' | 'command' | 'stdin' | 'patch' | 'read' | 'image',
  {
    note,
    source,
    heredocs,
    command,
    retainedInputs,
    ...attributes
  }: {
    note: string;
    status?: string;
    originalBytes?: number;
    lines?: number;
    operation?: string;
    source?: string;
    heredocs?: readonly { name: string; originalBytes: number; preview: string }[];
    command?: string;
    retainedInputs?: readonly unknown[];
  }
): string {
  const children = [markupText('note', note)];
  if (source !== undefined) children.push(markupText('source', source));
  for (const { preview, ...metadata } of heredocs ?? [])
    children.push(`<heredoc${markupAttributes(metadata)}>${escapeMarkupText(preview)}</heredoc>`);
  if (command !== undefined) children.push(markupText('command', command));
  for (const input of retainedInputs ?? []) children.push(contextGcRetainedInputMarkup(input));
  return [
    '<mar_history' + markupAttributes({ type, ...attributes }) + '>',
    ...children.map((child) => '  ' + child),
    '</mar_history>'
  ].join('\n');
}
