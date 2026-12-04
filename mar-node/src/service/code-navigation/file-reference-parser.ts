import { fileSpecifierParser, type FileReference } from '@myagentroam/code-navigation';

export interface RequestedFileReference {
  readonly value: string;
  readonly from: number;
  readonly to: number;
  readonly anchor?: string | undefined;
  readonly sourceContext: { readonly text: string; readonly position: number };
}

export function reparseFileReference(
  path: string,
  requested: RequestedFileReference
): FileReference | undefined {
  const parser = fileSpecifierParser(path, requested.sourceContext.text);
  if (parser === undefined) return undefined;
  // Editor and Diff submit one bounded window in which `from`, `to` and
  // `position` share the same coordinates. Reparse exactly that position:
  // guessing another occurrence of the same text could follow a reference the
  // user never clicked.
  const parsed = parser.find(requested.sourceContext.text, requested.sourceContext.position);
  if (parsed.outcome !== 'reference') return undefined;
  const reference = parsed.reference;
  return reference.value === requested.value &&
    reference.anchor === requested.anchor &&
    reference.from === requested.from &&
    reference.to === requested.to
    ? reference
    : undefined;
}
