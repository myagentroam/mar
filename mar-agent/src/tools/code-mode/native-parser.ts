import loadCompiler from './compiler-loader.js';
import { HISTORY_INPUT_LIMITS } from '../../session/history-input-limits.js';

// The compiler is a separate WASM instance without worker capabilities. A fresh
// QuickJS runtime per request keeps atoms, exceptions and heap limits independent.
interface Compiler {
  HEAPU8: Uint8Array;
  _malloc(bytes: number): number;
  _free(address: number): void;
  _MAR_Parse(
    input: number,
    bytes: number,
    start: number,
    end: number,
    output: number,
    capacity: number,
    tokens: number,
    depth: number
  ): number;
}

let compiler: Compiler | undefined;
const kinds = ['string', 'template', 'heredoc'] as const;
const errors = [
  'syntax',
  'invalid_declaration',
  'missing_tag',
  'string',
  'template',
  'regexp',
  'limit'
] as const;
export interface CodeLiteral {
  kind: (typeof kinds)[number];
  start: number;
  end: number;
  depth: number;
  omission?: { start: number; end: number };
}
const prefix = '(async () => {\n';
const suffix = '\n})()';
const headerWords = 7;
const rangeWords = 6;

/** Compile only. Coordinates are half-open UTF-16 offsets in the original cell.
 * No ranges are published for a syntax error or an exhausted scan budget. */
export function parseCellSource(source: string, limits?: { maxTokens: number; maxDepth: number }) {
  const max = HISTORY_INPUT_LIMITS.codeMaxInputBytes;
  const failed = (kind: (typeof errors)[number], offset: number, heredocs = 0) => ({
    error: { kind, offset },
    ranges: [] as CodeLiteral[],
    heredocs,
    tokens: 0,
    maxDepth: 0
  });
  if (source.length > max || Buffer.byteLength(source) > max) return failed('limit', 0);
  const bytes = Buffer.from(prefix + source + suffix + '\0');
  const end = bytes.length - suffix.length - 1;
  if (
    limits &&
    (!Number.isSafeInteger(limits.maxTokens) ||
      limits.maxTokens < 1 ||
      !Number.isSafeInteger(limits.maxDepth) ||
      limits.maxDepth < 0)
  )
    throw new RangeError('Invalid source analysis budget.');
  // Validation also captures literals for complete public cell sources. This must
  // not lower the compiler's token/depth limits for executable input.
  const capacity = limits
    ? Math.min(limits.maxTokens, source.length)
    : source.length <= 10_000
      ? source.length
      : 0;
  const engine: Compiler = (compiler ??= loadCompiler());
  const outputBytes = 4 * (headerWords + rangeWords * capacity);
  const out = engine._malloc(outputBytes + bytes.length);
  if (!out) throw new Error('Unable to allocate QuickJS analysis buffer.');
  try {
    const input = out + outputBytes;
    engine.HEAPU8.set(bytes, input);
    if (
      engine._MAR_Parse(
        input,
        bytes.length - 1,
        prefix.length,
        end,
        out,
        capacity,
        limits?.maxTokens ?? max,
        limits?.maxDepth ?? max
      ) !== 0
    )
      throw new Error('Unable to initialize QuickJS compiler.');
    // Memory growth invalidates previous views. Translate ordered UTF-8 offsets
    // once, including supplementary characters without decoding literal text.
    const words = new Uint32Array(engine.HEAPU8.buffer, out, outputBytes / 4);
    const heredocs = words[6]!;
    let cursor = prefix.length,
      units = 0;
    const offset = (target: number) => {
      while (cursor < target) {
        const byte = bytes[cursor++]!;
        if (byte < 128 || byte >= 192) units += byte >= 240 ? 2 : 1;
      }
      return units;
    };
    if (words[0]) return failed(errors[words[0] - 1]!, offset(Math.min(end, words[1]!)), heredocs);
    const ranges: CodeLiteral[] = [];
    for (let i = 0; i < words[2]!; i++) {
      const n = headerWords + i * rangeWords;
      const kind = kinds[words[n]! - 1];
      const a = words[n + 1]!,
        b = words[n + 2]!,
        left = words[n + 4]!,
        right = words[n + 5]!;
      // Reject stale or overlapping coordinates rather than guessing an edit.
      if (
        !kind ||
        a < cursor ||
        b < a ||
        b > end ||
        ((left || right) && !(a < left && left < right && right < b))
      )
        return failed('limit', 0, heredocs);
      const start = offset(a);
      const omission = left ? { start: offset(left), end: offset(right) } : undefined;
      ranges.push({
        kind,
        start,
        end: offset(b),
        depth: words[n + 3]!,
        ...(omission ? { omission } : {})
      });
    }
    return { error: undefined, ranges, heredocs, tokens: words[3]!, maxDepth: words[5]! };
  } catch (error) {
    compiler = undefined;
    if (error instanceof WebAssembly.RuntimeError) return failed('limit', 0);
    throw error;
  } finally {
    if (compiler) engine._free(out);
  }
}
