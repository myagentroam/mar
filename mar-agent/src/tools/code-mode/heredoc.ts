import {
  Parser,
  getLineInfo,
  tokTypes,
  type TokenType,
  type Token,
  type Node,
  type Options
} from 'acorn';

/** Source offsets are in the submitted cell, never in the async wrapper or generated JS. */
export interface Heredoc {
  start: number;
  end: number;
  body: string;
}

const wrapper = '(async () => {\n';
// After a syntax error, protect unparsed headers (including malformed assignments).
// A quoted shift followed by JS on the same line cannot introduce a literal body.
const candidate = /=[ \t]*<<|<<(?:'[^'\r\n]*'|"[^"\r\n]*")[ \t]*\r?\n/u;
const errors = {
  invalid_declaration: "Expected <<'TAG' followed by a newline.",
  missing_tag: 'Missing matching tag at the start of a line.'
};

// Only recognize a token boundary. Acorn reads the actual punctuator, comment or
// binary keyword in the surrounding expression; a longer name or prose is data.
const continuation =
  /^(?:[^\S\r\n\u2028\u2029]*[()[\]{}.,;:?+*/%&|^!~=<>`-]|[^\S\r\n\u2028\u2029]+(?:in|instanceof)(?![$\p{ID_Continue}\u200c\u200d]))/u;

class InvalidHeredoc extends Error {
  constructor(
    readonly kind: keyof typeof errors,
    readonly pos: number
  ) {
    super(errors[kind]);
  }
}

// Acorn omits plugin hooks from its public typings. Keep this narrow contract local to
// the pinned parser; Acorn owns all JS lexical contexts, binding checks and scopes.
interface PluginParser extends Parser {
  type: TokenType;
  start: number;
  pos: number;
  value: unknown;
  raise(pos: number, message: string): never;
  parseExprAtom(...args: unknown[]): Node;
  nextToken(): void;
  finishToken(type: TokenType, value?: string): void;
}

// Yield checks startsExpr before parsing its operand. Keep the original binary
// precedence and never change Acorn's shared token table.
const shiftOrLiteral = { ...tokTypes.bitShift, startsExpr: true };

// Match only fixed lexer reasons before Acorn adds locations. Never forward source text.
const syntaxHints = new Map([
  ['Unterminated regular expression', ': unterminated regular expression'],
  ['Unterminated string constant', ': unterminated string literal'],
  ['Unterminated template', ': unterminated template literal'],
  ['Unterminated template literal', ': unterminated template literal']
]);

// Acorn's constructor is protected; only this subclass instantiates the parser.
const ParserBase = Parser as unknown as new (options: Options, input: string) => PluginParser;
class CellParser extends ParserBase {
  readonly blocks: Heredoc[] = [];
  syntaxHint = '';

  constructor(
    private readonly source: string,
    onToken?: (token: Token) => void
  ) {
    super({ ecmaVersion: 'latest', ...(onToken ? { onToken } : {}) }, wrapper + source + '\n})()');
  }

  override raise(pos: number, message: string): never {
    this.syntaxHint = syntaxHints.get(message) ?? '';
    return super.raise(pos, message);
  }

  override nextToken() {
    super.nextToken();
    if (this.type === tokTypes.bitShift && this.value === '<<') this.type = shiftOrLiteral;
  }

  override parseExprAtom(...args: unknown[]) {
    // Only an operand can start a literal. Infix shifts never reach this hook.
    if (this.type === shiftOrLiteral) {
      const block = this.readHeredoc(this.start - wrapper.length);
      this.blocks.push(block);
      this.pos = wrapper.length + block.end;
      this.finishToken(tokTypes.string, block.body);
    }
    return super.parseExprAtom(...args);
  }

  // Index the remaining lines only if a suffix needs lookahead. Later literals
  // share that suffix of the input, even when their tag names differ.
  private lastExactLine?: Map<string, number>;

  private hasLaterDelimiter(tag: string, from: number): boolean {
    if (!this.lastExactLine) {
      this.lastExactLine = new Map();
      for (let line = from; line < this.source.length;) {
        const lf = this.source.indexOf('\n', line);
        const end = lf === -1 ? this.source.length : this.source[lf - 1] === '\r' ? lf - 1 : lf;
        if (end > line) this.lastExactLine.set(this.source.slice(line, end), line);
        if (lf === -1) break;
        line = lf + 1;
      }
    }
    return (this.lastExactLine.get(tag) ?? -1) >= from;
  }

  private readHeredoc(start: number): Heredoc {
    const header = /'([^'\r\n\u2028\u2029]+)'[ \t]*\r?\n/y;
    header.lastIndex = start + 2;
    const match = header.exec(this.source);
    if (!match) throw new InvalidHeredoc('invalid_declaration', start);
    const tag = match[1]!;
    // A standalone delimiter keeps legacy raw data (including executable-looking
    // lines) opaque. Otherwise stop immediately before the first JS continuation.
    let line = header.lastIndex;
    while (line < this.source.length) {
      const lf = this.source.indexOf('\n', line);
      const end = lf === -1 ? this.source.length : this.source[lf - 1] === '\r' ? lf - 1 : lf;
      const after = line + tag.length;
      if (after <= end && this.source.startsWith(tag, line)) {
        if (after === end) return { start, end, body: this.source.slice(header.lastIndex, line) };
        if (
          continuation.test(this.source.slice(after, end)) &&
          (lf === -1 || !this.hasLaterDelimiter(tag, lf + 1))
        )
          return { start, end: after, body: this.source.slice(header.lastIndex, line) };
      }
      if (lf === -1) break;
      line = lf + 1;
    }
    throw new InvalidHeredoc('missing_tag', start);
  }
}

/** Raw source ranges only. Acorn emits separate template chunks around each interpolation. */
export function codeStringRanges(source: string, limits: { maxTokens: number; maxDepth: number }) {
  const ranges: { start: number; end: number }[] = [];
  let tokens = 0;
  let depth = 0;
  const parser = new CellParser(source, ({ type, start, end }) => {
    if (start < wrapper.length || start >= wrapper.length + source.length) return;
    if (
      type === tokTypes.parenL ||
      type === tokTypes.bracketL ||
      type === tokTypes.braceL ||
      type === tokTypes.dollarBraceL
    )
      depth++;
    else if (type === tokTypes.parenR || type === tokTypes.bracketR || type === tokTypes.braceR)
      depth--;
    if (++tokens > limits.maxTokens || depth > limits.maxDepth)
      throw new RangeError('Code exceeds the scan budget.');
    if (type === tokTypes.string || type === tokTypes.template || type === tokTypes.invalidTemplate)
      ranges.push({ start: start - wrapper.length, end: end - wrapper.length });
  });
  try {
    parser.parse();
    return ranges;
  } catch (err) {
    // Never return a partially parsed prefix. Unexpected failures must surface.
    if (err instanceof InvalidHeredoc || err instanceof SyntaxError || err instanceof RangeError)
      return [];
    throw err;
  }
}

/** Execution and diagnostics share the same raw literal boundaries. */
export function readCodeSource(source: string): {
  options: unknown;
  optionsError: 'invalid_json' | undefined;
  optionsEnd: number;
  blocks: Heredoc[];
  error?: { kind: keyof typeof errors | 'syntax'; line: number; message: string };
} {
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
  const input = { options, optionsError, optionsEnd: pragma?.[0].length ?? 0 };
  if (!source.includes('<<')) return { ...input, blocks: [] };
  const parser = new CellParser(source);
  try {
    parser.parse();
    return { ...input, blocks: parser.blocks };
  } catch (err) {
    if (err instanceof InvalidHeredoc) {
      const { line } = getLineInfo(source, err.pos);
      return {
        ...input,
        blocks: [],
        error: { kind: err.kind, line, message: `Invalid heredoc at line ${line}: ${err.message}` }
      };
    }
    // Do not echo parser messages, identifiers or source from an unfinished literal.
    if (!(err instanceof SyntaxError || err instanceof RangeError)) throw err;
    const pos =
      'pos' in err && typeof err.pos === 'number'
        ? Math.min(source.length, err.pos - wrapper.length)
        : 0;
    // If Acorn passed every candidate without finding a literal, this is an
    // ordinary JS error. Keep QuickJS's failed cell and original source preview.
    // Never fall back across a real block or an unparsed marker.
    if (
      !parser.blocks.length &&
      !source.startsWith('<<', pos) &&
      !candidate.test(source.slice(pos))
    )
      return { ...input, blocks: [] };
    const { line, column } = getLineInfo(source, pos);
    const col = [...source.slice(pos - column, pos)].length + 1;
    return {
      ...input,
      blocks: [],
      error: {
        kind: 'syntax',
        line,
        message: `Invalid JavaScript${parser.syntaxHint}. Line ${line}, column ${col}. No tools were executed.`
      }
    };
  }
}

/** Replace only the literal spans, retaining all intervening JavaScript in source order. */
export function replaceHeredocs(
  source: string,
  blocks: readonly Heredoc[],
  render: (block: Heredoc) => string,
  offset = 0
) {
  const parts: string[] = [];
  for (const block of blocks) {
    parts.push(source.slice(offset, block.start), render(block));
    offset = block.end;
  }
  parts.push(source.slice(offset));
  return parts.join('');
}
