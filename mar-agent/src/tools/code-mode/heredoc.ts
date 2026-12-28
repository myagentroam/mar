import { parseCellSource } from './native-parser.js';

// After a syntax error, protect unparsed headers (including malformed assignments).
// A quoted shift followed by JS on the same line cannot introduce a literal body.
const candidate = /=[ \t]*<<|<<(?:'[^'\r\n]*'|"[^"\r\n]*")[ \t]*\r?\n/u;
const errors = {
  invalid_declaration: "Use a nonempty single-quoted tag like <<'TAG' followed by a newline.",
  missing_tag:
    'Missing matching tag. Put the original tag alone on a line without indentation, quotes or trailing spaces.'
};

const literals = {
  string: {
    name: 'string literal',
    repair: "Close the string or use a <<'TAG' heredoc for multiline text."
  },
  template: {
    name: 'template literal',
    repair:
      "Close the template with a backtick and check ${...} pairs. Use a <<'TAG' heredoc for literal text."
  },
  regexp: {
    name: 'regular expression',
    repair: 'Close the regular expression with / and escape literal slashes.'
  },
  syntax: undefined,
  limit: undefined
};

// QuickJS uses one reason for both strings and templates. Only the native
// parser selects the category. Preserve the worker's location and preview.
export function explainCompilerFailure(source: string, message: string) {
  try {
    const kind = parseCellSource(source).error?.kind;
    if (kind === 'string' || kind === 'template' || kind === 'regexp') {
      const { name, repair } = literals[kind];
      const end = message.indexOf('\n');
      if (end !== -1) return `Unterminated ${name}. ${repair}${message.slice(end)}`;
    }
  } catch {
    // An unavailable diagnostic pass must not replace the original failure.
  }
  return message;
}

export function readCodeSource(source: string) {
  // A raw JS line terminator ends the comment even inside what looks like a JSON
  // string. Never consume executable source as part of the options value.
  const pragma = /^\/\/ @options:(.*)(?:\r\n|[\r\n\u2028\u2029]|$)/u.exec(source);
  let options: unknown = {};
  let optionsError: 'invalid_json' | undefined;
  if (pragma) {
    try {
      options = JSON.parse(pragma[1]!);
    } catch {
      optionsError = 'invalid_json';
    }
  }
  const input = {
    heredocRanges: undefined as [number, number][] | undefined,
    options,
    optionsError,
    error: undefined,
    optionsEnd: pragma?.[0].length ?? 0
  };
  if (!source.includes('<<')) return { ...input, heredocs: 0 };
  const { heredocs, error, ranges } = parseCellSource(source);
  if (!error && heredocs && heredocs <= 128) {
    const blocks = ranges.filter((range) => range.kind === 'heredoc');
    if (blocks.length === heredocs)
      input.heredocRanges = blocks.map(({ start, end }) => [start, end]);
  }
  if (!error) return { ...input, heredocs };
  const { kind, offset } = error;
  const lines = source.slice(0, offset).split(/\r\n|[\r\n\u2028\u2029]/u);
  const line = lines.length;
  if (kind === 'invalid_declaration' || kind === 'missing_tag')
    return {
      ...input,
      heredocs: 0,
      error: {
        kind,
        line,
        message: `Invalid heredoc at line ${line}: ${errors[kind]} No tools were executed.`
      }
    };
  // Ordinary JS keeps the worker's failed cell and source preview. Never expose
  // an unfinished raw block through the source diagnostic on a preceding error.
  if (!heredocs && !source.startsWith('<<', offset) && !candidate.test(source.slice(offset)))
    return { ...input, heredocs: 0 };
  const literal = literals[kind];
  const column = [...lines.at(-1)!].length + 1;
  return {
    ...input,
    heredocs: 0,
    error: {
      kind: 'syntax',
      line,
      message: `Invalid JavaScript${literal ? `: unterminated ${literal.name}` : ''}. Line ${line}, column ${column}. No tools were executed.${literal ? ` ${literal.repair}` : ''}`
    }
  };
}
