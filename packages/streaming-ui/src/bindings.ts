// Only module-scope definitions with known initialization semantics participate
// in identity reuse. A write or unknown initializer invalidates the whole group.
import { packages } from '@babel/standalone';
import { isData } from './literals.js';
const t: typeof packages.types = packages.types;
type Node = NonNullable<Parameters<typeof t.traverseFast>[0]>;
export type Statement = ReturnType<typeof t.program>['body'][number];

// Property writes keep their object identity. Loop declarations introduce
// their own bindings, unlike a loop assigning to an existing parameter.
export function writesName(node: Node) {
  switch (node.type) {
    case 'UpdateExpression':
      return !t.isMemberExpression(node.argument);
    case 'ForInStatement':
    case 'ForOfStatement':
    case 'AssignmentExpression':
      return !t.isMemberExpression(node.left) && !t.isVariableDeclaration(node.left);
    default:
      return false;
  }
}

// Only build scopes after a possible write. An inner function's shadowed
// local must not invalidate the mounted component's state.
export function hasMutableCapture(
  ast: ReturnType<typeof packages.parser.parse>,
  fn: Node,
  bindings: Set<string>
) {
  let mutable = false;
  packages.traverse.default(ast, {
    Function(path) {
      if (path.node !== fn) return;
      mutable = Array.from(bindings).some(
        (name) => path.scope.getBinding(name)?.constant === false
      );
      path.stop();
    }
  });
  return mutable;
}

function reactSymbols(body: Statement[]) {
  const members = new Map<string, string>();
  const namespaces = new Set(['React']);
  for (const stmt of body) {
    if (t.isImportDeclaration(stmt) && stmt.source.value === 'react') {
      for (const spec of stmt.specifiers) {
        if (t.isImportSpecifier(spec)) {
          if (t.isIdentifier(spec.imported)) members.set(spec.local.name, spec.imported.name);
        } else namespaces.add(spec.local.name);
      }
    } else if (Object.hasOwn(t.getOuterBindingIdentifiers(stmt), 'React'))
      namespaces.delete('React');
  }
  return (node: Node) => {
    if (t.isIdentifier(node)) return members.get(node.name);
    if (
      t.isMemberExpression(node) &&
      !node.computed &&
      t.isIdentifier(node.object) &&
      namespaces.has(node.object.name) &&
      t.isIdentifier(node.property)
    )
      return node.property.name;
  };
}

// A completed declaration preceding an unfinished tail is not a reason to
// evaluate module initializers. Only run modules with a possible UI entry.
export function hasEntry(ast: ReturnType<typeof packages.parser.parse>) {
  const body = ast.program.body;
  if (
    body.some(
      (stmt) =>
        t.isExportDefaultDeclaration(stmt) ||
        (t.isExportNamedDeclaration(stmt) &&
          stmt.exportKind !== 'type' &&
          stmt.specifiers.some(
            (spec) =>
              t.isExportSpecifier(spec) &&
              spec.exportKind !== 'type' &&
              (t.isIdentifier(spec.exported, { name: 'default' }) ||
                t.isStringLiteral(spec.exported, { value: 'default' }))
          ))
    )
  )
    return true;
  // The host binding can also be passed to a helper or invoked through an
  // alias. Let Babel distinguish these from local names and property keys.
  let usesRender = false;
  packages.traverse.default(ast, {
    Program(path) {
      usesRender = path.scope.hasGlobal('render');
      path.stop();
    }
  });
  return usesRender;
}

function renderArgument(stmt: Statement) {
  if (
    t.isExpressionStatement(stmt) &&
    t.isCallExpression(stmt.expression) &&
    t.isIdentifier(stmt.expression.callee, { name: 'render' })
  )
    return stmt.expression.arguments[0];
}

function functionBody(node: Node | undefined) {
  if (
    t.isFunctionDeclaration(node) ||
    t.isFunctionExpression(node) ||
    t.isArrowFunctionExpression(node)
  )
    return node;
}

/** Resolve just the actual entry, never a guessed component name. */
export function entryScope(body: Statement[]) {
  const react = reactSymbols(body);
  const exported = body.find((s) => t.isExportDefaultDeclaration(s));
  const render = body.findLast((s) => renderArgument(s));
  const element = render && renderArgument(render);
  const name = t.isIdentifier(exported?.declaration)
    ? exported.declaration.name
    : t.isJSXElement(element) && t.isJSXIdentifier(element.openingElement.name)
      ? element.openingElement.name.name
      : undefined;
  const declaration =
    exported && !t.isIdentifier(exported.declaration)
      ? exported
      : name && body.find((s) => Object.hasOwn(t.getOuterBindingIdentifiers(s), name));
  if (!declaration) return;
  let target: Node | null | undefined = declaration;
  if (t.isExportDefaultDeclaration(target)) target = target.declaration;
  if (
    t.isVariableDeclaration(target) &&
    target.kind === 'const' &&
    target.declarations.length === 1 &&
    t.isIdentifier(target.declarations[0]?.id)
  )
    target = target.declarations[0]?.init;
  if (
    t.isCallExpression(target) &&
    target.arguments.length === 1 &&
    ['memo', 'forwardRef'].includes(react(target.callee) ?? '')
  )
    target = target.arguments[0];
  const fn = functionBody(target ?? undefined);
  if (!fn || fn.async || fn.generator) return;
  return { fn, declaration, exported, name, react };
}

function stableInitializer(value: Node | null | undefined, react: ReturnType<typeof reactSymbols>) {
  if (isData(value) || functionBody(value ?? undefined)) return true;
  if (!t.isCallExpression(value) || value.arguments.length !== 1) return false;
  const arg = value.arguments[0];
  switch (react(value.callee)) {
    case 'createContext':
      return isData(arg);
    case 'memo':
    case 'forwardRef':
      return !!functionBody(arg);
    default:
      return false;
  }
}

/** Keep declarations observable from the live entry. Unused hoisted helpers
 * neither run initialization code nor change the active hook sequence. */
export function moduleBindings(
  body: Statement[],
  scope: NonNullable<ReturnType<typeof entryScope>>,
  source: string,
  viewStart: number
) {
  const names = new Set<string>();
  const signature: string[] = [];
  for (const stmt of body) {
    if (stmt === scope.declaration) {
      // The new JSX expression must observe the mounted function, not the
      // equivalent function allocated while evaluating the new revision.
      const self = t.isFunctionDeclaration(scope.fn) ? scope.fn.id?.name : scope.name;
      if (self) names.add(self);
      signature.push(source.slice(stmt.start!, viewStart));
      continue;
    }
    if (stmt === scope.exported) continue;
    if (!scope.exported && t.isJSXElement(renderArgument(stmt))) continue;
    if (t.isFunctionDeclaration(stmt) && stmt.id) {
      const name = stmt.id.name;
      if (
        stmt.start! > scope.declaration.end! &&
        !source.slice(0, stmt.start!).includes(name) &&
        !source.slice(stmt.end!).includes(name)
      )
        continue;
      names.add(name);
    } else if (t.isVariableDeclaration(stmt)) {
      if (stmt.kind !== 'const') return;
      for (const d of stmt.declarations) {
        if (!t.isIdentifier(d.id) || !stableInitializer(d.init, scope.react)) return;
        names.add(d.id.name);
      }
    } else if (
      !t.isImportDeclaration(stmt) &&
      !t.isTSTypeAliasDeclaration(stmt) &&
      !t.isTSInterfaceDeclaration(stmt)
    )
      return;
    signature.push(source.slice(stmt.start!, stmt.end!));
  }
  return { names, signature };
}
