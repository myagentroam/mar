import { hasEntry } from './bindings.js';
import { packages, transform, disableScriptTags } from '@babel/standalone';
import { openCandidate } from './prefix.js';
import { splitView } from './view.js';
import { extractLiterals, staticView } from './literals.js';

if (typeof window !== 'undefined') disableScriptTags();
export interface Program {
  code: string;
  identity?: string;
  imports?: string[];
  source: string;
}

// Parse success alone does not establish that an open revision is ready to run.
function unsettled(
  body: ReturnType<typeof packages.parser.parse>['program']['body'],
  source: string,
  input: string
) {
  const t = packages.types;
  const last = body.at(-1);
  const declaration = t.isExportNamedDeclaration(last) ? last.declaration : last;
  // A call at EOF may still acquire a continuation in the next packet. A
  // following statement, explicit terminator or final fence settles the value.
  if (
    t.isVariableDeclaration(declaration) &&
    source[declaration.end! - 1] !== ';' &&
    t.traverseFast(declaration, (node) => {
      // Computed method keys are evaluated when the object is built.
      if (t.isFunction(node) && !(t.isMethod(node) && node.computed)) return t.traverseFast.skip;
      if (
        t.isCallExpression(node) ||
        t.isOptionalCallExpression(node) ||
        t.isNewExpression(node) ||
        t.isTaggedTemplateExpression(node)
      )
        return t.traverseFast.stop;
    })
  )
    return true;
  if (!last || input.startsWith(source)) return false;
  // Only recover a direct view, not the body of a conditional or loop whose
  // enclosing function has been closed by the scanner rather than the author.
  return t.traverseFast(last, (node) => {
    if (t.isJSXElement(node) || t.isJSXFragment(node)) return t.traverseFast.skip;
    if (!t.isBlockStatement(node)) return;
    const tail = node.body.at(-1);
    if ((t.isIfStatement(tail) || t.isLoop(tail)) && !input.startsWith(source.slice(0, node.end!)))
      return t.traverseFast.stop;
  });
}

/** Strictly parse original closed modules. Only an open revision can select a cut. */
export function compile(
  input: string,
  final: boolean,
  previous?: Program,
  read = openCandidate
): Program | undefined {
  const source = final ? input : read(input);
  if (!source) return;
  // The visible candidate already passed the strict parser. A closing fence
  // can confirm its exact text or append the line break before the marker.
  if (source === previous?.source) return previous;
  if (
    final &&
    previous &&
    source.length === previous.source.length + 1 &&
    source.endsWith('\n') &&
    source.startsWith(previous.source)
  )
    return { ...previous, source };
  const ast = packages.parser.parse(source, {
    sourceType: 'module',
    plugins: ['jsx', 'typescript']
  });
  if (!final && (unsettled(ast.program.body, source, input) || !hasEntry(ast))) return;
  if (ast.program.body.length === 1 && !source.includes('@jsx')) {
    const stmt = ast.program.body[0]!;
    const view = staticView(stmt);
    if (view)
      return {
        source,
        code: view.code,
        identity: JSON.stringify(['default', source.slice(stmt.start!, view.start), view.name])
      };
  }
  const { slice, prefix } = extractLiterals(source, ast);
  const split = splitView(source, ast, slice);
  // Collect authored dependencies after TypeScript erases unused bindings and
  // before CommonJS lowers the remaining declarations to synchronous require().
  let imports: string[] | undefined;
  function collectImports({ node }: { node: typeof ast.program }) {
    for (const stmt of node.body) {
      if (stmt.start == null) continue; // JSX runtime injected by the compiler.
      if (
        (stmt.type === 'ImportDeclaration' ||
          stmt.type === 'ExportNamedDeclaration' ||
          stmt.type === 'ExportAllDeclaration') &&
        stmt.source
      )
        (imports ??= []).push(stmt.source.value);
    }
  }
  const code =
    prefix +
    transform(split?.input ?? slice(), {
      filename: 'preview.tsx',
      babelrc: false,
      configFile: false,
      presets: ['typescript', ['react', { runtime: 'automatic' }]],
      plugins: [
        { visitor: { Program: { exit: collectImports } } },
        'transform-dynamic-import',
        ['transform-modules-commonjs', { allowTopLevelThis: false }]
      ],
      sourceType: 'module',
      comments: false
    }).code!;
  const program: Program = split ? { source, code, identity: split.identity } : { source, code };
  if (imports) program.imports = imports;
  return program;
}
