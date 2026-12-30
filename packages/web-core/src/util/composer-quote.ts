import type { QuoteEdit, SourceQuote } from '../model/composer-quote.js';
import { createUuid } from './uuid.js';
import {
  composerQuoteSchema,
  serializeComposerTag,
  MAX_COMPOSER_MESSAGE_CHARACTERS,
  type ComposerQuoteDraft,
  type ComposerReference
} from '@myagentroam/protocol';

/** Browser picks and ordinary references have no numbered text anchor. */
export function numberedQuotes(references: readonly ComposerReference[]) {
  return references
    .filter((q): q is SourceQuote => q.type === 'quote' && q.source !== 'browser')
    .map((quote, index) => ({ quote, number: index + 1 }));
}

/** Return a new draft array only after both snapshot and encoded aggregate limits pass. */
export function appendComposerQuote(
  references: readonly ComposerReference[],
  quote: ComposerQuoteDraft,
  input: string,
  id: string = createUuid()
): readonly ComposerReference[] {
  const snapshot = composerQuoteSchema.parse({ ...quote, id });
  const next = [...references, snapshot];
  return checkedReferences(next, input);
}

/** Only a note can change. Never reinsert a quote removed or replaced during editing. */
export function changeComposerQuote(
  references: readonly ComposerReference[],
  quote: ComposerQuoteDraft,
  input: string,
  edit?: QuoteEdit
) {
  if (!edit) return appendComposerQuote(references, quote, input);
  const index = references.indexOf(edit.original);
  if (index < 0 || edit.original.source === 'browser') return undefined;
  if (edit.remove) return references.filter((_, i) => i !== index);
  const next = [...references];
  next[index] = composerQuoteSchema.parse({
    ...edit.original,
    note: 'note' in quote ? quote.note : undefined
  });
  return checkedReferences(next, input);
}
function checkedReferences(next: ComposerReference[], input: string) {
  const xml = serializeComposerTag('mar_references', { references: next });
  if (input.length + xml.length + 1 > MAX_COMPOSER_MESSAGE_CHARACTERS)
    throw new Error('COMPOSER_TAG_INVALID');
  return next;
}
