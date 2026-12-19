import { AgentError } from '../error.js';
import { markupText } from '../prompts/markup.js';
import type { ModelMessage, ModelTextBlock } from './contracts.js';

/** Render only on the wire; session text and compact excerpts stay free of transport markup. */
export function withReceiptTime<T extends ModelMessage>(message: T): T {
  if (
    message.role !== 'user' ||
    message.contextKind ||
    message.contextualBlock ||
    message.metadata?.source !== 'user' ||
    !message.metadata.receivedAt
  )
    return message;
  const prefix =
    markupText('mar_message_context', '', { received_at: message.metadata.receivedAt }) + '\n';
  return {
    ...message,
    content: prefix + message.content,
    ...(message.textBlocks ? { textBlocks: [{ text: prefix }, ...message.textBlocks] } : {})
  };
}

/** Preserve explicit blocks only while their complete texts still match the actual prefix. */
export function resolveModelTextBlocks(
  text: string,
  blocks: readonly ModelTextBlock[]
): readonly ModelTextBlock[] {
  if (typeof text !== 'string' || !Array.isArray(blocks)) throw invalid();
  const copied = blocks.map((block) => {
    if (
      !block ||
      typeof block !== 'object' ||
      typeof block.text !== 'string' ||
      (block.cache !== undefined && block.cache !== true)
    )
      throw invalid();
    return { text: block.text, ...(block.cache === true ? { cache: true as const } : {}) };
  });
  let offset = 0;
  const result: ModelTextBlock[] = [];
  for (const block of copied) {
    if (!text.startsWith(block.text, offset)) break;
    result.push(block);
    offset += block.text.length;
  }
  if (offset < text.length) result.push({ text: text.slice(offset) });
  return result;
}

export function modelTextInput(value: string | readonly ModelTextBlock[]): {
  text: string;
  blocks?: readonly ModelTextBlock[];
} {
  if (typeof value === 'string') return { text: value };
  if (!Array.isArray(value)) throw invalid();
  for (const block of value) {
    if (!block || typeof block !== 'object' || typeof block.text !== 'string') throw invalid();
  }
  const text = value.map((block) => block.text).join('');
  return { text, blocks: resolveModelTextBlocks(text, value) };
}

function invalid(): AgentError {
  return new AgentError('MAR_AGENT_MODEL_TEXT_BLOCK_INVALID', 'Model text blocks are invalid.');
}
