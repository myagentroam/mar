import { compactRunnerValue } from '../normalization.js';
import { isPlainRecord } from '../../util/records.js';
export function extractClaudeText(message: Record<string, unknown>): string {
  return claudeContentBlocks(message)
    .flatMap((block) =>
      block.type === 'text' && typeof block.text === 'string' ? [block.text] : []
    )
    .join('');
}

export function extractClaudeToolUses(message: Record<string, unknown>): readonly {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
  readonly command?: string;
  readonly inputTruncated: boolean;
}[] {
  return claudeContentBlocks(message).flatMap((block) => {
    if (block.type !== 'tool_use' || typeof block.id !== 'string' || typeof block.name !== 'string')
      return [];
    const input = block.input;
    const command =
      isPlainRecord(input) && typeof input.command === 'string' ? input.command : undefined;
    return [
      {
        id: block.id,
        name: block.name,
        input,
        ...(command === undefined ? {} : { command }),
        inputTruncated: compactRunnerValue(input, 10_000).truncated
      }
    ];
  });
}

export function claudeContentBlocks(
  message: Record<string, unknown>
): readonly Record<string, unknown>[] {
  const content = message.message;
  if (!isPlainRecord(content) || !Array.isArray(content.content)) return [];
  return content.content.filter(isPlainRecord);
}
