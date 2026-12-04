import { cNavigationSyntaxDefinition } from './languages/c.js';
import { cFamilyNavigationSyntaxDefinition } from './languages/c-family.js';
import { cppNavigationSyntaxDefinition } from './languages/cpp.js';
import { csharpNavigationSyntaxDefinition } from './languages/csharp.js';
import { cssNavigationSyntaxDefinition } from './languages/css.js';
import { ecmascriptNavigationSyntaxDefinition } from './languages/ecmascript.js';
import { goNavigationSyntaxDefinition } from './languages/go.js';
import { htmlNavigationSyntaxDefinition } from './languages/html.js';
import { jvmNavigationSyntaxDefinition } from './languages/jvm.js';
import { lessNavigationSyntaxDefinition } from './languages/less.js';
import { markdownNavigationSyntaxDefinition } from './languages/markdown.js';
import { objectiveCNavigationSyntaxDefinition } from './languages/objective-c.js';
import { objectiveCppNavigationSyntaxDefinition } from './languages/objective-cpp.js';
import { pythonNavigationSyntaxDefinition } from './languages/python.js';
import { rustNavigationSyntaxDefinition } from './languages/rust.js';
import { sassNavigationSyntaxDefinition } from './languages/sass.js';
import { scssNavigationSyntaxDefinition } from './languages/scss.js';
import { vueNavigationSyntaxDefinition } from './languages/vue.js';
import type { NavigationSyntaxDefinition, NavigationTarget } from './types.js';
import { symbolNavigationLanguageForPath } from './symbol-matcher.js';

const MAX_NAVIGATION_SYMBOL_LENGTH = 512;
const SYMBOL_BODY = '\\p{L}\\p{N}_$';
const symbolExpressions = [false, true].map((hyphenSeparates) => {
  const body = symbolBody(hyphenSeparates);
  const start = hyphenSeparates ? '' : '-*';
  return new RegExp(`(?<![${body}])${start}[\\p{L}_$][${body}]*`, 'gu');
});

const languages: readonly NavigationSyntaxDefinition[] = [
  cssNavigationSyntaxDefinition,
  ecmascriptNavigationSyntaxDefinition,
  goNavigationSyntaxDefinition,
  htmlNavigationSyntaxDefinition,
  jvmNavigationSyntaxDefinition,
  csharpNavigationSyntaxDefinition,
  lessNavigationSyntaxDefinition,
  markdownNavigationSyntaxDefinition,
  pythonNavigationSyntaxDefinition,
  sassNavigationSyntaxDefinition,
  scssNavigationSyntaxDefinition,
  cNavigationSyntaxDefinition,
  cppNavigationSyntaxDefinition,
  objectiveCNavigationSyntaxDefinition,
  objectiveCppNavigationSyntaxDefinition,
  cFamilyNavigationSyntaxDefinition,
  rustNavigationSyntaxDefinition,
  vueNavigationSyntaxDefinition
];

export function navigationLanguageForPath(
  path: string,
  source?: string
): NavigationSyntaxDefinition | undefined {
  const normalized = path.toLowerCase();
  const candidates = languages.filter((language) =>
    language.suffixes.some((suffix) => normalized.endsWith(suffix))
  );
  if (candidates.length <= 1) return candidates[0];
  const probed =
    source === undefined ? [] : candidates.filter((candidate) => candidate.probe?.(source));
  if (probed.length === 1) return probed[0];
  return candidates.find((candidate) => candidate.fallbackForAmbiguousSuffix);
}

export function fileSpecifierParser(path: string, source?: string) {
  return navigationLanguageForPath(path, source)?.parser;
}

export function navigationLanguages(): readonly NavigationSyntaxDefinition[] {
  return languages;
}

export function navigationSymbolAt(
  path: string,
  source: string,
  position: number
): { readonly value: string; readonly from: number; readonly to: number } | undefined {
  const expression = symbolExpressions[Number(hyphenSeparatesNavigationSymbol(path))]!;
  for (const candidate of source.matchAll(expression)) {
    const value = candidate[0];
    const from = candidate.index ?? 0;
    // Keep hover and Node's click-time validation on one public bound.
    if (value.length > MAX_NAVIGATION_SYMBOL_LENGTH) continue;
    if (position >= from && position < from + value.length)
      return { value, from, to: from + value.length };
  }
  return undefined;
}

export function isNavigationSymbol(path: string, value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_NAVIGATION_SYMBOL_LENGTH &&
    navigationSymbolAt(path, value, 0)?.value === value
  );
}

export function hyphenSeparatesNavigationSymbol(path: string): boolean {
  return navigationLanguageForPath(path)?.hyphenSeparatesSymbol ?? false;
}

function symbolBody(hyphenSeparates: boolean): string {
  return hyphenSeparates ? SYMBOL_BODY : `${SYMBOL_BODY}-`;
}

/** Compiles the registry's identifier rule for line search in Node and ripgrep. */
export function navigationSymbolLineMatcher(symbol: string) {
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const matchers = [false, true].map((hyphenSeparates) => {
    // Consume boundaries so ripgrep's default engine does not need lookaround.
    const boundary = `[^${symbolBody(hyphenSeparates)}]`;
    const pattern = `(^|${boundary})${escaped}(?:$|${boundary})`;
    const expression = new RegExp(pattern, 'u');
    return {
      pattern,
      matchColumn(line: string): number {
        const match = expression.exec(line);
        return match === null ? -1 : match.index + match[1]!.length;
      }
    };
  });
  return (path: string) => matchers[Number(hyphenSeparatesNavigationSymbol(path))]!;
}

/**
 * Answers "what can this file offer as a click source" without inspecting the
 * clicked text: a registered file-reference parser, a generic Ctags symbol
 * fallback, both, or neither. Values are build-time metadata only; whether a
 * partner Ctags executable runs is a Node concern.
 */
export function navigationSourceForPath(path: string): {
  readonly reference: boolean;
  readonly symbol: boolean;
} {
  const syntax = navigationLanguageForPath(path);
  return {
    reference: syntax !== undefined,
    symbol:
      syntax === undefined
        ? symbolNavigationLanguageForPath(path) !== undefined
        : syntax.supportsSymbolNavigation
  };
}

/**
 * Returns the single target this position can navigate to, or a discriminated
 * miss. Recognized file references take precedence; only genuinely absent
 * reference content falls back to the type's symbol rule, so a rejected link
 * never turns into a symbol query.
 */
export function navigationTargetAt(
  path: string,
  source: string,
  position: number
): NavigationTarget | undefined {
  const policy = navigationSourceForPath(path);
  const syntax = policy.reference ? navigationLanguageForPath(path, source) : undefined;
  if (syntax !== undefined) {
    const result = syntax.parser.find(source, position);
    if (result.outcome === 'reference')
      return {
        kind: 'fileReference',
        reference: result.reference,
        from: result.reference.from,
        to: result.reference.to
      };
    // The type's own syntax owns this position; a rejected external target is
    // not a miss and must not become a declaration query.
    if (result.outcome === 'rejected') return undefined;
  }
  return policy.symbol ? navigationSymbolTargetAt(path, source, position) : undefined;
}

/** Symbol-only lookup for explicit symbol requests such as document outlines. */
export function navigationSymbolTargetAt(
  path: string,
  source: string,
  position: number
): NavigationTarget | undefined {
  const symbol = navigationSymbolAt(path, source, position);
  return symbol === undefined
    ? undefined
    : { kind: 'symbol', value: symbol.value, from: symbol.from, to: symbol.to };
}
