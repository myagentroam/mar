import { markupAttributes, markupText } from '../prompts/markup.js';

// Only project facts useful to the model. Evidence, protocol and policy belong to the checkpoint.
export function historyMarkup(
  type: 'command' | 'stdin' | 'patch' | 'read' | 'image',
  {
    note,
    command,
    ...attributes
  }: {
    note: string;
    status?: string;
    originalBytes?: number;
    operation?: string;
    command?: string;
  }
): string {
  const children = [markupText('note', note)];
  if (command !== undefined) children.push(markupText('command', command));
  return [
    '<mar_history' + markupAttributes({ type, ...attributes }) + '>',
    ...children.map((child) => '  ' + child),
    '</mar_history>'
  ].join('\n');
}
