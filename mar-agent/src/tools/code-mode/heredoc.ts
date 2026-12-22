import { parseCellSource } from './native-parser.js';

// After a syntax error, protect unparsed headers (including malformed assignments).
// A quoted shift followed by JS on the same line cannot introduce a literal body.
const candidate = /=[ \t]*<<|<<(?:'[^'\r\n]*'|"[^"\r\n]*")[ \t]*\r?\n/u;
const errors = {
  invalid_declaration: "Expected <<'TAG' followed by a newline.",
  missing_tag: 'Missing matching tag at the start of a line.'
};

const hints = {
  regexp: ': unterminated regular expression',
  template: ': unterminated template literal',
  string: ': unterminated string literal',
  syntax: '',
  limit: ''
};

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
      error: { kind, line, message: `Invalid heredoc at line ${line}: ${errors[kind]}` }
    };
  // Ordinary JS keeps the worker's failed cell and source preview. Never expose
  // an unfinished raw block through the source diagnostic on a preceding error.
  if (!heredocs && !source.startsWith('<<', offset) && !candidate.test(source.slice(offset)))
    return { ...input, heredocs: 0 };
  const column = [...lines.at(-1)!].length + 1;
  return {
    ...input,
    heredocs: 0,
    error: {
      kind: 'syntax',
      line,
      message: `Invalid JavaScript${hints[kind]}. Line ${line}, column ${column}. No tools were executed.`
    }
  };
}
