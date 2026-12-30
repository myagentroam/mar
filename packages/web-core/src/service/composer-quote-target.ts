import type { DraftSlot } from './session-draft-service.js';
import type { ComposerQuoteDraft } from '@myagentroam/protocol';
import type { ComposerQuoteTarget, QuoteLocator, SourceQuote } from '../model/composer-quote.js';
import { changeComposerQuote } from '../util/composer-quote.js';
/** All draft owners reuse this transaction. Only the caller knows whether its captured target is still writable. */
export function bindQuoteReceiver(
  draft: Pick<DraftSlot, 'input' | 'references'> & Partial<Pick<DraftSlot, 'persist'>>,
  allowed: (quote: ComposerQuoteDraft) => boolean,
  rejected: () => void
): NonNullable<ReturnType<ComposerQuoteTarget['capture']>> {
  return (quote, edit) => {
    if (!allowed(quote)) return false;
    let next;
    try {
      next = changeComposerQuote(draft.references.value, quote, draft.input.value, edit);
    } catch {
      rejected();
      return false;
    }
    if (!next) return false;
    draft.references.value = next;
    draft.persist?.();
    return true;
  };
}

/** Scoped to one draft target. Mounted surfaces own navigation, not the tag or a global DOM lookup. */
export function createQuoteLocator(): QuoteLocator {
  const handlers = new Set<(quote: SourceQuote) => boolean>();
  return {
    register(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    reveal(quote) {
      for (const handle of handlers) if (handle(quote)) return true;
      return false;
    }
  };
}
