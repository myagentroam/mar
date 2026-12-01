import { codeHighlighter } from '@myagentroam/mar-ui/code-highlighter';

export const CODE_LANGUAGES: Readonly<Record<string, string>> = {
  bash: 'bash',
  c: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  cs: 'csharp',
  css: 'css',
  cxx: 'cpp',
  diff: 'diff',
  go: 'go',
  h: 'c',
  hpp: 'cpp',
  html: 'xml',
  htm: 'xml',
  ini: 'ini',
  java: 'java',
  js: 'javascript',
  json: 'json',
  jsx: 'javascript',
  kt: 'kotlin',
  kts: 'kotlin',
  less: 'less',
  lua: 'lua',
  md: 'markdown',
  markdown: 'markdown',
  mjs: 'javascript',
  cjs: 'javascript',
  php: 'php',
  pl: 'perl',
  ps1: 'powershell',
  py: 'python',
  r: 'r',
  rb: 'ruby',
  rs: 'rust',
  scss: 'scss',
  sh: 'bash',
  sql: 'sql',
  swift: 'swift',
  toml: 'ini',
  ts: 'typescript',
  tsx: 'typescript',
  vue: 'xml',
  wasm: 'wasm',
  xml: 'xml',
  yml: 'yaml',
  yaml: 'yaml'
};
export function codeHighlightLanguage(path: string): string {
  const filename = path.replaceAll('\\', '/').split('/').at(-1)?.toLowerCase() ?? '';
  if (filename === 'dockerfile' || filename.startsWith('dockerfile.')) return 'dockerfile';
  if (filename === 'makefile' || filename.startsWith('makefile.')) return 'makefile';
  if (filename === '.gitignore' || filename === '.gitattributes') return 'bash';
  if (filename === '.editorconfig' || filename === '.npmrc' || filename.startsWith('.env'))
    return 'ini';
  const dot = filename.lastIndexOf('.');
  const extension = dot < 0 ? '' : filename.slice(dot + 1);
  return Object.hasOwn(CODE_LANGUAGES, extension) ? CODE_LANGUAGES[extension]! : 'plaintext';
}

// Tokenize the whole source so each independently rendered line retains its open syntax spans.
export function highlightCodeLines(source: string, path: string): readonly string[] {
  const language = codeHighlightLanguage(path);
  const highlighted = codeHighlighter.highlight(source, {
    language: codeHighlighter.getLanguage(language) === undefined ? 'plaintext' : language,
    ignoreIllegals: true
  }).value;
  return splitHighlightedLines(highlighted);
}

function splitHighlightedLines(value: string): readonly string[] {
  const lines: string[] = [];
  const openSpans: string[] = [];
  let line = '';
  for (const part of value.split(/(<span class="[^"]+">|<\/span>|\n)/)) {
    if (part === '') continue;
    if (part === '\n') {
      lines.push(`${line}${'</span>'.repeat(openSpans.length)}`);
      line = openSpans.join('');
    } else if (part.startsWith('<span class="')) {
      openSpans.push(part);
      line += part;
    } else if (part === '</span>') {
      openSpans.pop();
      line += part;
    } else line += part;
  }
  lines.push(`${line}${'</span>'.repeat(openSpans.length)}`);
  return lines;
}
