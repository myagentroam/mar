import type { ComposerQuote, ComposerQuoteDraft, ComposerReference } from '@myagentroam/protocol';

/** The composition owner binds draft admission; a captured action reports whether it added the quote. */
export interface ComposerQuoteTarget {
  readonly locator?: QuoteLocator;
  openGitSource?(quote: Extract<SourceQuote, { source: 'file' | 'diff' }>): boolean;
  references?(): readonly ComposerReference[];
  capture(): ((quote: ComposerQuoteDraft, edit?: QuoteEdit) => boolean) | undefined;
}

/** Edits bind the original snapshot, not an index that can move while a popover is open. */
export interface QuoteEdit {
  readonly original: ComposerQuote;
  readonly remove?: boolean;
}

export interface QuoteGitLocation {
  readonly gitFile?: boolean | undefined;
  readonly repositoryPath?: string | undefined;
  readonly worktreePath?: string | undefined;
}
export type SourceQuote = Exclude<ComposerQuote, { source: 'browser' }>;
export interface QuoteAnchor {
  readonly range?: Range | undefined;
  readonly top: number;
}
export interface QuoteLocator {
  register(handler: (quote: SourceQuote) => boolean): () => void;
  reveal(quote: SourceQuote): boolean;
}
