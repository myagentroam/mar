import type { SymbolNavigationLanguageDefinition } from './types.js';
import { symbolNavigationMaps } from './symbol-maps.js';

export { symbolNavigationMaps };

let compiled:
  | readonly {
      readonly language: SymbolNavigationLanguageDefinition;
      readonly patterns: readonly RegExp[];
    }[]
  | undefined;

export function symbolNavigationLanguageForPath(
  path: string
): SymbolNavigationLanguageDefinition | undefined {
  const name = basename(path);
  return compiledLanguages().find((entry) => entry.patterns.some((pattern) => pattern.test(name)))
    ?.language;
}

// The index needs a set membership test, not the first language in map order.
// Compile the common *.ext case once; retain glob matching for compound names,
// character classes and Unicode case folds that differ from lowercasing.
let membership: { extensions: Set<string>; other: RegExp[] } | undefined;
export function supportsSymbolNavigationPath(path: string): boolean {
  const name = basename(path);
  if (/[^\x20-\x7e]/u.test(name)) return symbolNavigationLanguageForPath(name) !== undefined;
  if (!membership) {
    const extensions = new Set<string>();
    const other: RegExp[] = [];
    for (const { fileNamePatterns } of symbolNavigationMaps) {
      for (const pattern of fileNamePatterns) {
        if (/^\*\.[a-zA-Z0-9_+-]+$/u.test(pattern)) extensions.add(pattern.slice(2).toLowerCase());
        else other.push(globPattern(pattern));
      }
    }
    membership = { extensions, other };
  }
  const dot = name.lastIndexOf('.');
  return (
    (dot >= 0 && membership.extensions.has(name.slice(dot + 1).toLowerCase())) ||
    membership.other.some((pattern) => pattern.test(name))
  );
}

export function symbolNavigationLanguages(): readonly SymbolNavigationLanguageDefinition[] {
  return symbolNavigationMaps;
}

function compiledLanguages(): readonly {
  readonly language: SymbolNavigationLanguageDefinition;
  readonly patterns: readonly RegExp[];
}[] {
  return (compiled ??= symbolNavigationMaps.map((language) => ({
    language,
    patterns: language.fileNamePatterns.map((pattern) => globPattern(pattern))
  })));
}

function globPattern(value: string): RegExp {
  let expression = '';
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (character === '*') {
      expression += '.*';
      continue;
    }
    if (character === '?') {
      expression += '.';
      continue;
    }
    if (character === '[') {
      const close = value.indexOf(']', index + 1);
      if (close >= 0) {
        expression += value.slice(index, close + 1);
        index = close;
        continue;
      }
    }
    expression += character.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&');
  }
  return new RegExp(`^${expression}$`, 'iu');
}

function basename(path: string): string {
  const normalized = path.replaceAll('\\', '/');
  return normalized.slice(normalized.lastIndexOf('/') + 1);
}
