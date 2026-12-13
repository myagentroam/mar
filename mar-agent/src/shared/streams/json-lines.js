/**
 * Frame a UTF-8 JSONL stream on LF, not on Unicode line breaks inside JSON strings.
 * Keep the last unterminated record for the caller's normal parse/error handling.
 * @param {import('node:stream').Readable} input
 */
export async function* jsonLines(input) {
  const parts = [];
  for await (const chunk of input.setEncoding('utf8')) {
    let start = 0;
    for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', start)) {
      parts.push(chunk.slice(start, end));
      const line = parts.join('');
      parts.length = 0;
      yield line.endsWith('\r') ? line.slice(0, -1) : line;
      start = end + 1;
    }
    if (start < chunk.length) parts.push(chunk.slice(start));
  }
  if (parts.length) yield parts.join('');
}
