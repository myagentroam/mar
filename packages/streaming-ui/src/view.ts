import { packages } from '@babel/standalone';
import { entryScope, moduleBindings, hasMutableCapture, writesName } from './bindings.js';
const t: typeof packages.types = packages.types;

// The only extensible part of a compatible component is a direct JSX return.
// React still invokes the real component (including its hooks). Its immutable
// context selects a hook-free expression for this particular revision.
export function splitView(
  source: string,
  ast: ReturnType<typeof packages.parser.parse>,
  slice: (start?: number, end?: number) => string
) {
  if (/\b__mar\w*|\\u|\beval\b/.test(source)) return;
  const body = ast.program.body;
  const scope = entryScope(body);
  if (!scope) return;
  const { fn } = scope;
  if (t.isFunctionExpression(fn) && fn.id) return;
  const statements = t.isBlockStatement(fn.body) ? fn.body.body : [];
  const ret = statements.at(-1);
  const expression = t.isReturnStatement(ret) ? ret.argument : fn.body;
  if (!t.isJSXElement(expression) && !t.isJSXFragment(expression)) return;
  const jsx = slice(expression.start!, expression.end!);
  // Helpers outside the view can reassign its bindings. Inspect those writes
  // in the same pass, but only restrict hooks and special syntax in moved JSX.
  let writes = false;
  if (
    t.traverseFast(ast, (node) => {
      if (!writes && writesName(node)) writes = true;
      if (node.start! < expression.start! || node.end! > expression.end!) return;
      if (
        t.isThisExpression(node) ||
        (node.type === 'JSXIdentifier' && node.name === 'this') ||
        t.isIdentifier(node, { name: 'arguments' }) ||
        t.isSuper(node) ||
        t.isMetaProperty(node) ||
        t.isAwaitExpression(node)
      )
        return t.traverseFast.stop;
      if (t.isCallExpression(node)) {
        const callee = t.isMemberExpression(node.callee) ? node.callee.property : node.callee;
        if (
          t.isIdentifier(callee) &&
          /^use(?:[A-Z0-9_]|$)/.test(scope.react(node.callee) ?? callee.name)
        )
          return t.traverseFast.stop;
      }
    })
  )
    return;
  const bindings = new Set<string>();
  function bind(node: Parameters<typeof t.getOuterBindingIdentifiers>[0]) {
    for (const id of Object.keys(t.getOuterBindingIdentifiers(node))) bindings.add(id);
  }
  for (const param of fn.params) bind(param);
  for (const stmt of statements.slice(0, -1)) {
    if (
      !t.isVariableDeclaration(stmt) &&
      !t.isFunctionDeclaration(stmt) &&
      !t.isExpressionStatement(stmt)
    )
      return;
    if (t.isVariableDeclaration(stmt)) {
      if (stmt.kind !== 'const' || stmt.declare) return;
      for (const item of stmt.declarations) {
        if (
          t.isObjectPattern(item.id) &&
          item.id.properties.some(
            (p) => t.isObjectProperty(p) && t.isIdentifier(p.key) && /^use[A-Z]/.test(p.key.name)
          )
        )
          return;
      }
    }
    if (!t.isExpressionStatement(stmt)) bind(stmt);
  }
  const module = moduleBindings(body, scope, source, expression.start!);
  if (!module) return;
  for (const name of module.names) bindings.add(name);
  if (bindings.has('__proto__')) return;
  if (writes && hasMutableCapture(ast, fn, bindings)) return;
  const args = [...bindings].join(',');
  const input =
    slice(0, expression.start!) +
    ` __marRead()({${args}})` +
    slice(expression.end!) +
    `\n;__marSet(({${args}})=>(${jsx}));`;
  return {
    input,
    identity: JSON.stringify([scope.exported ? 'default' : scope.name, ...module.signature, args])
  };
}
