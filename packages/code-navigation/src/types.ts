export type NavigationLanguageId =
  | 'css'
  | 'ecmascript'
  | 'go'
  | 'html'
  | 'jvm'
  | 'csharp'
  | 'less'
  | 'markdown'
  | 'python'
  | 'sass'
  | 'scss'
  | 'c'
  | 'cpp'
  | 'objective-c'
  | 'objective-cpp'
  | 'c-family'
  | 'rust'
  | 'vue';
export type FileReferenceKind = 'relative-file' | 'module' | 'namespace' | 'include';

export type NavigationTarget =
  | {
      readonly kind: 'fileReference';
      readonly reference: FileReference;
      readonly from: number;
      readonly to: number;
    }
  | {
      readonly kind: 'symbol';
      readonly value: string;
      readonly from: number;
      readonly to: number;
    };

export interface FileSpecifierRange {
  readonly value: string;
  readonly from: number;
  readonly to: number;
}

export interface FileReference extends FileSpecifierRange {
  readonly languageId: NavigationLanguageId;
  readonly extractorId: string;
  readonly kind: FileReferenceKind;
  readonly anchor?: string | undefined;
}

/**
 * A parser's verdict for the clicked position. `rejected` means the type's own
 * syntax recognized a reference here but the target is not a navigable local
 * file (for example an external `href` or a Markdown inline-code pseudo-link).
 * Callers must not fall back to symbol extraction in that case, and must not
 * guess another position.
 */
export type FileSpecifierNavigation =
  | { readonly outcome: 'reference'; readonly reference: FileReference }
  | { readonly outcome: 'rejected' }
  | { readonly outcome: 'none' };

export interface FileSpecifierParser {
  readonly find: (line: string, column: number) => FileSpecifierNavigation;
}

export type LanguageSyntaxProbe = (source: string) => boolean;

export interface NavigationSyntaxDefinition {
  readonly id: NavigationLanguageId;
  readonly parser: FileSpecifierParser;
  readonly hyphenSeparatesSymbol: boolean;
  readonly suffixes: readonly string[];
  readonly probe?: LanguageSyntaxProbe;
  readonly fallbackForAmbiguousSuffix?: boolean;
  /**
   * Whether clicking an identifier in this type queries declarations. This is
   * a source policy independent of whether the bundled Ctags maps index the
   * file: `.tsx` sources navigate declarations that live in indexed `.ts`
   * files, while Markdown is a product exception that never does. Types
   * registered only through generated Ctags maps fall back to generic symbol
   * extraction.
   */
  readonly supportsSymbolNavigation: boolean;
}

/** Pure source-name metadata for the bundled symbol index, not a file-reference parser. */
export interface SymbolNavigationLanguageDefinition {
  readonly id: string;
  readonly fileNamePatterns: readonly string[];
}
