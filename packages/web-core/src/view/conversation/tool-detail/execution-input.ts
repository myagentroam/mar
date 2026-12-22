import { codeHighlighter } from '@myagentroam/mar-ui/code-highlighter';
import type { CommandInputPresentation } from '@myagentroam/protocol';

export interface InputPart {
  text: string;
  html?: string;
  heredoc?: true;
}

function highlighted(text: string, language: string): InputPart {
  return { text, html: codeHighlighter.highlight(text, { language, ignoreIllegals: true }).value };
}

/** Format a display copy only. Raw literals remain Vue text, never HTML or parser input. */
export async function renderExecutionInput(
  text: string,
  hints?: CommandInputPresentation
): Promise<InputPart[]> {
  const original = [{ text }];
  try {
    if (hints?.language === 'bash') return [highlighted(text, 'bash')];
    if (hints?.language !== 'javascript') return original;
    const ranges = hints.heredocRanges ?? [];
    let markerId = 0;
    let masked = '',
      cursor = 0;
    const markers: string[] = [];
    for (const [start, end] of ranges) {
      if (end > text.length || !text.startsWith("<<'", start)) return original;
      let marker: string;
      do marker = `__mar_raw_${markerId++}__`;
      while (text.includes(marker));
      // Unlike <<, an identifier can fuse with an adjacent return/await/typeof.
      masked += text.slice(cursor, start) + ' ' + marker;
      markers.push(marker);
      cursor = end;
    }
    masked += text.slice(cursor);
    const [{ format }, babel, estree] = await Promise.all([
      import('prettier/standalone'),
      import('prettier/plugins/babel'),
      import('prettier/plugins/estree')
    ]);
    const formatted = (
      await format(masked, {
        parser: 'babel',
        plugins: [babel, estree],
        printWidth: 120,
        trailingComma: 'none',
        singleQuote: true,
        // Do not append a statement terminator to a standalone raw closing tag.
        semi: ranges.length === 0,
        embeddedLanguageFormatting: 'off'
      })
    ).trimEnd();
    const parts: InputPart[] = [];
    cursor = 0;
    for (const [i, marker] of markers.entries()) {
      const pos = formatted.indexOf(marker, cursor);
      if (pos < 0 || pos !== formatted.lastIndexOf(marker)) return original;
      if (pos > cursor) parts.push(highlighted(formatted.slice(cursor, pos), 'javascript'));
      const [start, end] = ranges[i]!;
      parts.push({ text: text.slice(start, end), heredoc: true });
      cursor = pos + marker.length;
      // A placeholder can be inlined before a closing bracket or method chain.
      // Keep an originally standalone tag distinct from tag-like lines in its body.
      if (
        cursor < formatted.length &&
        formatted[cursor] !== '\n' &&
        (text[end] === '\n' || text[end] === '\r')
      ) {
        parts.push({ text: '\n' });
        if (formatted[cursor] === ' ') cursor++;
      }
    }
    if (cursor < formatted.length) parts.push(highlighted(formatted.slice(cursor), 'javascript'));
    return parts.length ? parts : original;
  } catch {
    // Old, partial and nonstandard programs are still readable without formatting.
    return original;
  }
}
