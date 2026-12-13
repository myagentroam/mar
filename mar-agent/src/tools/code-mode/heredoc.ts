/** Read only the cell preamble. Execution and history use the same original body and JS boundaries. */
export function readCodePreamble(source: string, mode: 'execution' | 'history' = 'execution') {
  // Historical checkpoints used a whitespace match that could span multiple lines.
  // A new cell must never consume the opening heredoc marker as part of the options.
  const pragma = (
    mode === 'history'
      ? /^\/\/ @options:\s*([^\r\n]*)(?:\r?\n|$)/u
      : /^\/\/ @options:([^\r\n]*)(?:\r?\n|$)/u
  ).exec(source);
  const region = readHeredoc(source, pragma?.[0].length ?? 0, mode);
  if (!pragma || mode === 'history') return { region, options: {} };
  // Diagnostics need the same parse outcome without echoing malformed JSON or losing the region.
  try {
    return { region, options: JSON.parse(pragma[1]!) as unknown };
  } catch {
    return { region, optionsError: 'invalid_json' as const };
  }
}

const errors = {
  empty_region: 'Expected at least one hdoc block.',
  invalid_declaration: "Expected hdoc.name = <<'TAG' or // @endheredoc.",
  duplicate_name: 'Duplicate hdoc name.',
  missing_tag: 'Missing matching tag on a line by itself.',
  missing_end: 'Missing // @endheredoc.'
};

function invalid(line: number, kind: keyof typeof errors) {
  return { error: { kind, line, message: `Invalid heredoc at line ${line}: ${errors[kind]}` } };
}

function readHeredoc(source: string, offset: number, mode: 'execution' | 'history') {
  const opening = /^(?:[ \t]*\r?\n)*[ \t]*\/\/ @heredoc[ \t]*(?:\r?\n|$)/u.exec(
    source.slice(offset)
  );
  if (!opening) return undefined;
  offset += opening[0].length;
  let lineNumber = source.slice(0, offset).split('\n').length;
  // Only history can read the former namespace. A region always uses one spelling.
  let namespace = mode === 'history' ? undefined : 'hdoc';
  const blocks: Record<string, string> = Object.create(null);
  let block: { name: string; tag: string; start: number; line: number } | undefined;
  while (offset < source.length) {
    const start = offset;
    const lf = source.indexOf('\n', start);
    const text = source.slice(start, lf === -1 ? source.length : lf).replace(/\r$/u, '');
    const line = block ? text : text.trim();
    offset = lf === -1 ? source.length : lf + 1;
    if (block) {
      if (line === block.tag) {
        blocks[block.name] = source.slice(block.start, start);
        block = undefined;
      }
    } else if (line === '// @endheredoc') {
      if (!Object.keys(blocks).length) return invalid(lineNumber, 'empty_region');
      return { end: offset, endLine: lineNumber, blocks };
    } else if (line) {
      const header = /^(hdoc|raw)\.([a-zA-Z_$][\w$]*)[ \t]*=[ \t]*<<'([^'\r\n]+)'$/u.exec(line);
      if (!header || (namespace && header[1] !== namespace))
        return invalid(lineNumber, 'invalid_declaration');
      namespace = header[1];
      const name = header[2]!;
      if (Object.hasOwn(blocks, name)) return invalid(lineNumber, 'duplicate_name');
      block = { name, tag: header[3]!, start: offset, line: lineNumber };
    }
    lineNumber++;
  }
  if (block) return invalid(block.line, 'missing_tag');
  return invalid(lineNumber, 'missing_end');
}
