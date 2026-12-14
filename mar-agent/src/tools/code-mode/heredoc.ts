import { Parser, getLineInfo, tokTypes, type TokenType, type VariableDeclarator } from 'acorn';

/** Source offsets are in the submitted cell, never in the async wrapper or generated JS. */
export interface Heredoc {
  name: string;
  start: number;
  end: number;
  body: string;
}

const wrapper = '(async () => {\n';
// A cheap prefilter, not a declaration parser. Include misplaced quoted markers
// so they can be rejected before registration without a source excerpt.
const candidate = /=[ \t]*<<|<<'[^'\r\n]+'[ \t]*\r?\n/u;
const errors = {
  invalid_declaration: "Expected const name = <<'TAG' followed by a newline.",
  missing_tag: 'Missing matching tag on a line by itself.'
};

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
declare class PluginParser extends Parser {
  type: TokenType;
  start: number;
  end: number;
  pos: number;
  parseVarId(declaration: VariableDeclarator, kind: string): void;
  nextToken(): void;
  finishToken(type: TokenType, value?: string): void;
}

class CellParser extends (Parser as typeof PluginParser) {
  readonly blocks: Heredoc[] = [];
  private pending?: Heredoc | 'semicolon';

  constructor(private readonly source: string) {
    super({ ecmaVersion: 'latest' }, wrapper + source + '\n})()');
  }

  override parseVarId(declaration: VariableDeclarator, kind: string) {
    super.parseVarId(declaration, kind);
    if (kind !== 'const' || declaration.id.type !== 'Identifier' || this.type !== tokTypes.eq)
      return;
    const marker = /[ \t]*<</y;
    marker.lastIndex = this.end - wrapper.length;
    if (!marker.test(this.source)) return;
    const start = marker.lastIndex - 2;
    const header = /'([^'\r\n\u2028\u2029]+)'[ \t]*\r?\n/y;
    header.lastIndex = marker.lastIndex;
    const match = header.exec(this.source);
    if (!match) throw new InvalidHeredoc('invalid_declaration', start);
    const tag = match[1]!;
    let line = header.lastIndex;
    while (line < this.source.length) {
      const lf = this.source.indexOf('\n', line);
      const end = lf === -1 ? this.source.length : this.source[lf - 1] === '\r' ? lf - 1 : lf;
      if (this.source.slice(line, end) === tag) {
        this.pending = {
          name: declaration.id.name,
          start,
          end,
          body: this.source.slice(header.lastIndex, line)
        };
        this.blocks.push(this.pending);
        return;
      }
      if (lf === -1) break;
      line = lf + 1;
    }
    throw new InvalidHeredoc('missing_tag', start);
  }

  override nextToken() {
    const block = this.pending;
    if (!block) return super.nextToken();
    // Supply one opaque initializer and terminate the declaration even before '(' or '['.
    if (block === 'semicolon') {
      delete this.pending;
      this.start = this.pos;
      return this.finishToken(tokTypes.semi);
    }
    this.pending = 'semicolon';
    this.start = wrapper.length + block.start;
    this.pos = wrapper.length + block.end;
    return this.finishToken(tokTypes.string, '');
  }
}

/** Execution, GC and diagnostic tools must agree on which slices contain literal data. */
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
  if (!candidate.test(source)) return { ...input, blocks: [] };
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
    // Do not echo parser messages, identifiers or source from an unfinished declaration.
    if (!(err instanceof SyntaxError || err instanceof RangeError)) throw err;
    const pos =
      'pos' in err && typeof err.pos === 'number'
        ? Math.min(source.length, err.pos - wrapper.length)
        : 0;
    // If Acorn passed every candidate without finding a declaration, this is an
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
        message: `Invalid JavaScript. Line ${line}, column ${col}. No tools were executed.`
      }
    };
  }
}

/** Replace only the initializer spans, retaining all intervening JavaScript in source order. */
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
