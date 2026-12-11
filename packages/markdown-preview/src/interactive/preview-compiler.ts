import { transform } from '@babel/standalone';
import refresh from 'react-refresh/babel';
import ts from 'typescript';

/** Repair only missing closing delimiters at EOF. Final source is never rewritten. */
function completeTail(source: string): string {
  const tree = ts.createSourceFile(
    'preview.tsx',
    source,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TSX
  );
  const closing: string[] = [];
  function visit(node: ts.Node): void {
    if (node.end !== source.length) return;
    node.forEachChild(visit);
    if (ts.isJsxElement(node) && node.closingElement.pos === node.closingElement.end) {
      const opener = node.openingElement;
      if (source[opener.end - 1] === '>') closing.push(`</${opener.tagName.getText(tree)}>`);
    } else if (ts.isJsxFragment(node) && node.closingFragment.pos === node.closingFragment.end) {
      closing.push('</>');
    } else if (ts.isParenthesizedExpression(node) && source[node.end - 1] !== ')') {
      closing.push(')');
    } else if (ts.isBlock(node) && source[node.end - 1] !== '}') {
      closing.push('\n}');
    }
  }
  tree.forEachChild(visit);
  return source + closing.join('');
}

export function compilePreview(source: string, final: boolean): string {
  if (source.length > 48_000) throw new Error('Preview source exceeds its size limit');
  const compile = (text: string) =>
    transform(text, {
      filename: 'preview.tsx',
      envName: 'development',
      babelrc: false,
      configFile: false,
      presets: ['typescript', ['react', { runtime: 'automatic' }]],
      plugins: [
        ['transform-modules-commonjs', { allowTopLevelThis: false }],
        [refresh, { emitFullSignatures: true }]
      ],
      sourceType: 'module',
      comments: false
    }).code!;
  try {
    return compile(source);
  } catch (error) {
    if (final) throw error;
    const completed = completeTail(source.trimEnd());
    if (completed === source.trimEnd()) throw error;
    return compile(completed);
  }
}
