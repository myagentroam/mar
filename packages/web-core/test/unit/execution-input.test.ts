import { describe, expect, it } from 'vitest';
import { renderExecutionInput } from '../../src/view/conversation/tool-detail/execution-input.js';

describe('execution input display', () => {
  it('formats JavaScript but never interprets raw heredocs as markup or JavaScript', async () => {
    const first = "<<'RAW'\r\n  ${value} `hi` <img src=x>\r\nRAW";
    const second = "<<'RAW'\n\n  hello\nRAW";
    const source = `const a='😀';await f(${first},${second}.trim())`;
    const heredocRanges = [first, second].map<[number, number]>((block) => [
      source.indexOf(block),
      source.indexOf(block) + block.length
    ]);
    const parts = await renderExecutionInput(source, { language: 'javascript', heredocRanges });
    expect(parts.filter((p) => !p.html)).toEqual(
      [first, second].map((text) => ({ text, heredoc: true }))
    );
    expect(parts.map((p) => p.text).join('')).toContain("const a = '😀'\nawait f(");
    expect(parts[0]?.html).toContain('hljs-keyword');
  });
  it('highlights raw blocks without replacing marker-like text in either language', async () => {
    const raw = "<<'SH'\necho __mar_raw_0__\nSH";
    const prefix = "const note='__mar_raw_0__';const cmd=";
    const source = prefix + raw;
    const parts = await renderExecutionInput(source, {
      language: 'javascript',
      heredocRanges: [[prefix.length, source.length]]
    });
    expect(parts.filter((part) => part.heredoc)).toEqual([{ text: raw, heredoc: true }]);
    expect(parts.map((part) => part.text).join('')).toBe(
      `const note = '__mar_raw_0__'\nconst cmd = ${raw}`
    );
  });
  it('preserves a standalone closing tag before the next statement', async () => {
    const block = "<<'SH'\necho hi\nSH";
    const prefix = 'const cmd=';
    const parts = await renderExecutionInput(`${prefix}${block}\nawait f(cmd)`, {
      language: 'javascript',
      heredocRanges: [[prefix.length, prefix.length + block.length]]
    });
    expect(parts.map((p) => p.text).join('')).toBe(`const cmd = ${block}\nawait f(cmd)`);
  });
  it.each([
    ['await send(', '\n)', '\n)'],
    ['const req={body:', '\r\n}', '\n}'],
    ['const text=', '\n.trim()', '\n.trim()'],
    ['const text=', '.trim()', '.trim()']
  ])('preserves the closing line of a heredoc in %s with %j', async (prefix, suffix, expected) => {
    const raw = "<<'END'\nEND)\n  echo ok\nEND";
    const parts = await renderExecutionInput(prefix + raw + suffix, {
      language: 'javascript',
      heredocRanges: [[prefix.length, prefix.length + raw.length]]
    });
    expect(parts.map((part) => part.text).join('')).toContain(raw + expected);
    expect(parts[0]?.html).toContain('hljs-');
  });
  it.each(['return', 'typeof', 'await'])(
    'separates a raw literal directly following %s',
    async (keyword) => {
      const raw = "<<'SH'\necho hi\nSH";
      const source = keyword + raw;
      const parts = await renderExecutionInput(source, {
        language: 'javascript',
        heredocRanges: [[keyword.length, source.length]]
      });
      expect(parts.map((part) => part.text).join('')).toBe(`${keyword} ${raw}`);
    }
  );
  it.each([90, 130])(
    'uses display width 120 and omits trailing commas for a %i character argument',
    async (length) => {
      const arg = 'x'.repeat(length);
      const parts = await renderExecutionInput(`state.cmd("${arg}")`, { language: 'javascript' });
      expect(parts.map((part) => part.text).join('')).toBe(
        length === 90 ? `state.cmd('${arg}');` : `state.cmd(\n  '${arg}'\n);`
      );
    }
  );
  it('keeps shell text exact and escapes markup', async () => {
    const text = 'echo "<img src=x>"\n  echo "$HOME"\n';
    const [part] = await renderExecutionInput(text, { language: 'bash' });
    expect(part?.text).toBe(text);
    expect(part?.html).toContain('hljs-string');
    expect(part?.html).not.toContain('<img');
  });
  it('falls back to source on syntax errors, missing hints or invalid raw offsets', async () => {
    const text = "const x=<<'RAW'\nabc\nRAW";
    for (const hints of [
      undefined,
      { language: 'unknown' },
      { language: 'javascript' },
      { language: 'javascript', heredocRanges: [[8, 100] as [number, number]] }
    ]) {
      expect(await renderExecutionInput(text, hints)).toEqual([{ text }]);
    }
  });
});
