import { packages } from '@babel/standalone';
const t: typeof packages.types = packages.types;
type Element = ReturnType<typeof t.jsxElement>;

// Only lower intrinsic elements. Large trees may also read identifiers via
// accessors supplied by their original lexical scope, never by module lookup.
function emit(node: Element, reads?: Map<string, number>): string | undefined {
  const { name, attributes, typeParameters } = node.openingElement;
  if (
    typeParameters ||
    name.type !== 'JSXIdentifier' ||
    name.name === 'this' ||
    !/^[a-z]/.test(name.name)
  )
    return;
  let props = '';
  if (attributes.length)
    for (const attr of attributes) {
      if (
        !reads ||
        !t.isJSXAttribute(attr) ||
        !t.isJSXIdentifier(attr.name) ||
        /^(?:key|ref|children|__.*)$/.test(attr.name.name) ||
        !t.isStringLiteral(attr.value) ||
        /[\r\n]/.test(attr.value.value)
      )
        return;
      props += JSON.stringify(attr.name.name) + ':' + JSON.stringify(attr.value.value) + ',';
    }
  const children: string[] = [];
  for (const child of node.children) {
    if (child.type === 'JSXText' && !/[\t\n\r]/.test(child.value))
      children.push(JSON.stringify(child.value));
    else if (child.type === 'JSXElement') {
      const value = emit(child, reads);
      if (!value) return;
      children.push(value);
    } else if (
      reads &&
      child.type === 'JSXExpressionContainer' &&
      child.expression.type === 'Identifier' &&
      child.expression.name !== 'arguments'
    ) {
      const id = child.expression.name;
      if (!reads.has(id)) reads.set(id, reads.size);
      children.push(`r${reads.get(id)}()`);
    } else return;
  }
  if (children.length)
    props += children.length > 1 ? `children:[${children.join(',')}]` : `children:${children[0]}`;
  return `__marJSX.${children.length > 1 ? 'jsxs' : 'jsx'}(${JSON.stringify(name.name)},{${props}})`;
}

type Node = Parameters<typeof t.traverseFast>[0];

// A standalone, parameterless static view needs no TS erasure or module
// imports. Preserve its React type across revisions just like a split view.
export function staticView(node: Node) {
  if (!t.isExportDefaultDeclaration(node)) return;
  const fn = node.declaration;
  if (
    !(t.isArrowFunctionExpression(fn) || t.isFunctionDeclaration(fn)) ||
    fn.params.length ||
    fn.async ||
    fn.generator
  )
    return;
  const body = fn.body;
  if (t.isBlockStatement(body) && (body.directives.length || body.body.length !== 1)) return;
  const ret = t.isBlockStatement(body) ? body.body[0] : body;
  const tree = t.isReturnStatement(ret) ? ret.argument : ret;
  if (!t.isJSXElement(tree)) return;
  const name = t.isFunctionDeclaration(fn) ? (fn.id?.name ?? '') : '';
  if (name.startsWith('__mar')) return;
  const value = emit(tree);
  if (value)
    return {
      name,
      start: tree.start!,
      code: `exports.default=function ${name}(){return __marRead()({${name}})};__marSet(()=>(${value}));`
    };
}

export function isData(node: Node): boolean {
  if (t.isArrayExpression(node)) return node.elements.every(isData);
  if (t.isObjectExpression(node))
    return node.properties.every(
      (p) => t.isObjectProperty(p) && !p.computed && !p.shorthand && isData(p.value)
    );
  return (
    t.isNumericLiteral(node) ||
    t.isStringLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isNullLiteral(node)
  );
}

// The strict parse already validated static subtrees. Keep their allocations at
// the original evaluation site, but avoid a second walk in every Babel preset.
export function extractLiterals(source: string, ast: Node) {
  const literals: string[] = [];
  const ranges: { start: number; end: number; call: string }[] = [];
  if (source.length >= 2048 && !/\b__mar|\\u|@jsx/.test(source)) {
    t.traverseFast(ast, (node) => {
      // Only optimize expressions in known JS positions. Replacing a child
      // directly in JSX would turn the generated call into literal text.
      const expression = t.isVariableDeclarator(node)
        ? node.init
        : t.isReturnStatement(node)
          ? node.argument
          : t.isArrowFunctionExpression(node)
            ? node.body
            : undefined;
      if (!expression || expression.end! - expression.start! < 1024) return;
      const start = expression.start!,
        end = expression.end!;
      const reads = new Map<string, number>();
      const value = t.isJSXElement(expression)
        ? emit(expression, reads)
        : t.isArrayExpression(expression) && isData(expression)
          ? source.slice(start, end)
          : undefined;
      if (!value) return;
      const name = `__marLiteral${literals.length}`;
      const args = Array.from(reads.keys(), (id) => `()=>${id}`);
      const params = Array.from(reads.values(), (index) => `r${index}`);
      // JSX and arrays can directly follow return; the helper identifier cannot.
      ranges.push({ start, end, call: ` ${name}(${args.join(',')})` });
      literals.push(`const ${name}=(${params.join(',')})=>(${value});`);
      return t.traverseFast.skip;
    });
  }
  function slice(start = 0, end = source.length) {
    let text = '';
    for (const range of ranges) {
      if (range.start < start || range.end > end) continue;
      text += source.slice(start, range.start) + range.call;
      start = range.end;
    }
    return text + source.slice(start, end);
  }
  return { slice, prefix: literals.join('\n') };
}
