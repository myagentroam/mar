/** Read only the cell preamble. Execution and history use the same original body and JS boundaries. */
export function readCodePreamble(source: string) {
  const pragma = /^\/\/ @options:\s*([^\r\n]*)(?:\r?\n|$)/u.exec(source);
  return { optionsText: pragma?.[1], region: readHeredoc(source, pragma?.[0].length ?? 0) };
}

function invalid(line: number, reason: string) {
  return { error: `Invalid heredoc at line ${line}: ${reason}` };
}

function readHeredoc(source: string, offset: number) {
  const opening = /^(?:[ \t]*\r?\n)*[ \t]*\/\/ @heredoc[ \t]*(?:\r?\n|$)/u.exec(
    source.slice(offset)
  );
  if (!opening) return undefined;
  offset += opening[0].length;
  let lineNumber = source.slice(0, offset).split('\n').length;
  const raw: Record<string, string> = Object.create(null);
  let block: { name: string; tag: string; start: number; line: number } | undefined;
  while (offset < source.length) {
    const start = offset;
    const lf = source.indexOf('\n', start);
    const text = source.slice(start, lf === -1 ? source.length : lf).replace(/\r$/u, '');
    const line = block ? text : text.trim();
    offset = lf === -1 ? source.length : lf + 1;
    if (block) {
      if (line === block.tag) {
        raw[block.name] = source.slice(block.start, start);
        block = undefined;
      }
    } else if (line === '// @endheredoc') {
      if (!Object.keys(raw).length)
        return invalid(lineNumber, 'Expected at least one raw text block.');
      return { end: offset, endLine: lineNumber, raw };
    } else if (line) {
      const header = /^raw\.([a-zA-Z_$][\w$]*)[ \t]*=[ \t]*<<'([^'\r\n]+)'$/u.exec(line);
      if (!header) return invalid(lineNumber, "Expected raw.name = <<'TAG' or // @endheredoc.");
      const name = header[1]!;
      if (Object.hasOwn(raw, name)) return invalid(lineNumber, 'Duplicate raw name.');
      block = { name, tag: header[2]!, start: offset, line: lineNumber };
    }
    lineNumber++;
  }
  if (block) return invalid(block.line, 'Missing matching tag on a line by itself.');
  return invalid(lineNumber, 'Missing // @endheredoc.');
}
