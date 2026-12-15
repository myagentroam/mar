// Frozen tokenizer for pre-native checkpoint validation only. Never used for submission or planning.
import { Parser, tokTypes, type TokenType, type Token, type Node, type Options } from 'acorn';

/** Source offsets are in the submitted cell, never in the async wrapper or generated JS. */
interface Heredoc {
  start: number;
  end: number;
  body: string;
}

const wrapper = '(async () => {\n';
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
  parseExprAtom(...args: unknown[]): Node;
  nextToken(): void;
  finishToken(type: TokenType, value?: string): void;
}

// Yield checks startsExpr before parsing its operand. Keep the original binary
// precedence and never change Acorn's shared token table.
const shiftOrLiteral = { ...tokTypes.bitShift, startsExpr: true };

// Acorn's constructor is protected; only this subclass instantiates the parser.
const ParserBase = Parser as unknown as new (options: Options, input: string) => PluginParser;
class CellParser extends ParserBase {
  constructor(
    private readonly source: string,
    onToken?: (token: Token) => void
  ) {
    super({ ecmaVersion: 'latest', ...(onToken ? { onToken } : {}) }, wrapper + source + '\n})()');
  }

  override nextToken() {
    super.nextToken();
    if (this.type === tokTypes.bitShift && this.value === '<<') this.type = shiftOrLiteral;
  }

  override parseExprAtom(...args: unknown[]) {
    // Only an operand can start a literal. Infix shifts never reach this hook.
    if (this.type === shiftOrLiteral) {
      const block = this.readHeredoc(this.start - wrapper.length);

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
export function legacyCodeStringRanges(
  source: string,
  limits: { maxTokens: number; maxDepth: number }
) {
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
