// Recovery is a source selection, not a permissive parser. Only keep text inside
// an already opened JSX tree; Babel still validates the entire selected module.
type Frame = { end: string; mode: 'js' | 'text' | 'tag' | 'template'; start: number };
const tag = /<([\p{ID_Start}_$][\p{ID_Continue}$.:-]*|(?=>))(?=[\s/>])/uy;
const word = /[\p{ID_Start}_$][\p{ID_Continue}$]*/uy;
const closers: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

function literalEnd(s: string, i: number, delimiter: string) {
  let inClass = false;
  for (; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') {
      i++;
      continue;
    }
    if (delimiter === '/') {
      if (c === '[') inClass = true;
      if (c === ']') inClass = false;
    }
    if (c === delimiter && !inClass) return i + 1;
  }
  return -1;
}

interface Checkpoint {
  source: string;
  frames: Frame[];
  completedView: boolean;
  statement: number;
  expression: boolean;
}

// Store just one lexical frontier. An unfinished token is scanned again from
// its beginning, never from a synthetic character in the previous candidate.
export function createPrefixReader() {
  let checkpoint: Checkpoint | undefined;
  return (source: string) => {
    const previous = checkpoint && source.startsWith(checkpoint.source) ? checkpoint : undefined;
    checkpoint = undefined;
    return scan(source, previous, (next) => {
      checkpoint = next;
    });
  };
}

export function openCandidate(source: string) {
  return scan(source);
}

function scan(
  s: string,
  previous?: Checkpoint,
  save?: (state: Checkpoint) => void
): string | undefined {
  if (/[\uD800-\uDBFF]$/.test(s)) s = s.slice(0, -1);
  const frames = previous?.frames ?? [];
  let completedView = previous?.completedView ?? false,
    statement = previous?.statement ?? 0;
  let i = previous?.source.length ?? 0,
    expression = previous?.expression ?? true;
  while (i < s.length) {
    const top = frames.at(-1),
      c = s[i]!;
    if (top?.mode === 'template') {
      if (i + 1 === s.length && (c === '$' || c === '\\')) break;
      if (c === '`') frames.pop();
      else if (s.startsWith('${', i)) {
        frames.push({ mode: 'js', start: i, end: '}' });
        expression = true;
        i++;
      } else if (c === '\\') i++;
      i++;
      continue;
    }
    if (top?.mode === 'tag') {
      if (c === '/' && i + 1 === s.length) break;
      if (c === '>') {
        top.mode = 'text';
        i++;
        continue;
      }
      if (s.startsWith('/>', i)) {
        frames.pop();
        expression = false;
        i += 2;
        if (!frames.length || frames.at(-1)?.mode === 'js')
          completedView = directReturn(s, top.start);
        continue;
      }
      // JSX quoted text has no JavaScript backslash escape syntax.
      if (c === "'" || c === '"') {
        const end = s.indexOf(c, i + 1);
        if (end < 0) break;
        i = end + 1;
        continue;
      }
      if (c !== '{') {
        i++;
        continue;
      }
    }
    if (top?.mode === 'text') {
      if (s.startsWith('</', i)) {
        const end = s.indexOf('>', i + 2);
        if (end < 0) break;
        if (s.slice(i + 2, end).trim() !== top.end.slice(2, -1)) return undefined;
        frames.pop();
        expression = false;
        i = end + 1;
        if (!frames.length || frames.at(-1)?.mode === 'js')
          completedView = directReturn(s, top.start);
        continue;
      }
      if (c !== '{' && c !== '<') {
        i++;
        continue;
      }
    }
    if (c === '<' && (top?.mode === 'text' || expression)) {
      tag.lastIndex = i;
      const match = tag.exec(s);
      if (match && top?.mode !== 'text' && /\s/.test(s[tag.lastIndex]!)) {
        // `<T extends ...>` can start a generic arrow. Wait at the '<'
        // until the lookahead is stable across packet boundaries.
        const after = s.slice(tag.lastIndex).trimStart();
        if ('extends'.startsWith(after)) break;
        if (/^extends\b/.test(after)) {
          i++;
          expression = true;
          continue;
        }
      }
      if (match) {
        frames.push({ mode: 'tag', start: i, end: `</${match[1]}>` });
        i = tag.lastIndex;
        continue;
      }
      if (top?.mode === 'text' || /^<[\p{ID_Continue}$.:-]*$/u.test(s.slice(i))) break;
    }
    if (c === '/' && i + 1 === s.length) break;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    // Only closing punctuation and trivia may follow a completed view.
    // Stop before an unterminated comment so it cannot swallow our closers.
    if (completedView && c !== ')' && c !== ';' && !s.startsWith('//', i) && !s.startsWith('/*', i))
      completedView = false;
    if (s.startsWith('//', i)) {
      let end = i + 2;
      while (end < s.length && !/[\r\n\u2028\u2029]/.test(s[end]!)) end++;
      if (end === s.length) break;
      i = end + 1;
      continue;
    }
    if (s.startsWith('/*', i)) {
      const end = s.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 2;
      continue;
    }
    if (c === '"' || c === "'" || (c === '/' && expression)) {
      const end = literalEnd(s, i + 1, c);
      if (end < 0) break;
      i = end;
      expression = false;
      continue;
    }
    if (c === '`') {
      frames.push({ mode: 'template', start: i, end: '`' });
      expression = false;
      i++;
      continue;
    }
    if (closers[c]) {
      frames.push({ mode: 'js', start: i, end: closers[c] });
      expression = true;
      i++;
      continue;
    }
    if (c === ')' || c === '}' || c === ']') {
      if (top?.end !== c) return undefined;
      frames.pop();
      if (!frames.length && c === '}') statement = i + 1;
      expression = false;
      i++;
      continue;
    }
    word.lastIndex = i;
    const token = word.exec(s);
    if (token) {
      if (word.lastIndex === s.length) break;
      expression = /^(return|default|throw|case|yield|await|typeof|void)$/.test(token[0]);
      i = word.lastIndex;
      continue;
    }
    if (c === ';' && !frames.length) statement = i + 1;
    expression = !/[\d.]/.test(c);
    i++;
  }
  if (save && frames.length <= 128)
    save({ source: s.slice(0, i), frames, completedView, statement, expression });
  if (!frames.length) return s;
  return closeTree(s, i, frames, completedView) ?? (statement ? s.slice(0, statement) : undefined);
}

function directReturn(s: string, start: number) {
  if (/(?:\b(?:if|while|for)\s*\([^;{}]*\)|\belse)\s*return\s*\(*\s*$/.test(s.slice(0, start)))
    return false;
  return /(?:\breturn[^\S\r\n\u2028\u2029]*(?:\/\*[^*\r\n]*\*\/[^\S\r\n]*)?|\bdefault\s*|=>\s*)(?:\(\s*)*$/.test(
    s.slice(0, start)
  );
}

function componentShell(s: string, frames: Frame[]) {
  if (frames.length > 128) return false;
  let from = 0;
  while (frames[from]?.end === ')') {
    const frame = frames[from]!;
    // A grouping paren is safe only at the beginning of a view. Never
    // synthesize an argument to an arbitrary call like render() or fetch().
    if (
      !/(?:\bdefault|=>|\breturn|=|\(|\bReact\.(?:memo|forwardRef))\s*(?:\/\*[^*\r\n]*\*\/\s*)?$/.test(
        s.slice(0, frame.start)
      )
    )
      return false;
    from++;
  }
  if (
    frames[from]?.end === '}' &&
    frames[from + 1]?.end === '}' &&
    /\bclass\b[^{}]*\bextends\s+(?:React\.)?(?:Pure)?Component[^{}]*$/.test(
      s.slice(0, frames[from]!.start)
    ) &&
    /\brender\s*\(\s*\)\s*$/.test(s.slice(frames[from]!.start, frames[from + 1]!.start))
  )
    from++;
  if (frames[from]?.end === '}') from++;
  return frames.slice(from).every((frame) => frame.end === ')' && directReturn(s, frame.start));
}

// Closing a stack is deliberately separate from advancing it. Selection is
// read-only so the next append can resume inside a tag, comment or expression.
function closeTree(s: string, cut: number, frames: Frame[], completedView: boolean) {
  const root = frames.findIndex((f) => f.mode === 'text' || f.mode === 'tag');
  if (root < 0) {
    if (
      completedView &&
      (cut === s.length || s.startsWith('//', cut) || s.startsWith('/*', cut)) &&
      componentShell(s, frames)
    )
      return (
        s.slice(0, cut) +
        frames
          .map((f) => f.end)
          .reverse()
          .join('')
      );

    return;
  }
  const open = frames[root]!;
  if (open.mode !== 'text' || !directReturn(s, open.start)) return;
  let depth = root;
  while (frames[depth]?.mode === 'text') depth++;
  if (frames[depth]) cut = frames[depth]!.start;
  if (!componentShell(s, frames.slice(0, root))) return;
  // A following tag or expression already terminates literal text like R&D.
  const tail = cut === s.length ? s.replace(/&(?:#x?[\da-f]*|[a-z\d]*)$/i, '') : s.slice(0, cut);
  return (
    tail +
    frames
      .slice(0, depth)
      .reverse()
      .map((f) => f.end)
      .join('')
  );
}
