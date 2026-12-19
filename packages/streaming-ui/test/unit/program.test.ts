import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compile } from '../../src/program.js';
import { openCandidate } from '../../src/prefix.js';

const start = 'export default function Counter(){const [n,set]=React.useState(0);return <main>';
test('closure can complete a tree whose end tag just arrived', () => {
  for (const tail of ['</main>', '</main>;', '</main>\n']) assert.ok(compile(start + tail, false));
  assert.ok(compile('export default function App(){return (<input/>', false));
  assert.throws(() => compile(start + 'text', true));
});

test('strict syntax accepts complete TSX without changing the original source', () => {
  for (const source of [
    `import type {ReactNode} from 'react'; type P<T>={items:T[]}&{label?:string}; const p={items:[1]} satisfies P<number>;export default ()=><>{p.items?.[0]??0}</>`,
    'const pick=<T,>(value:T)=>value; export default function 图表(){return <svg><text>{pick(2)}</text></svg>}',
    'export default class App extends React.Component {render(){return <span title="&quot;">Hello</span>}}',
    'export default React.memo(React.forwardRef((p,r)=><button ref={r} {...p}/>))',
    'export default function App(){const a=/[<>]/;return <b>{`value: ${a.test("<")}`}</b>}',
    'const UI={Label:()=> <b/>};render(<UI.Label/>);',
    'const f=()=>import("react"); export default function App(){return <b>OK</b>}'
  ]) {
    const result = compile(source, true);
    assert.equal(result?.source, source);
    assert.doesNotMatch(result!.code, /\bimport\s*\(/);
  }
});

test('identity includes captured initializers and hook changes, not a growing view', () => {
  const first = compile(start + 'a', false)!;
  assert.ok(first.identity);
  const next = compile(
    start + 'a<button>ok</button></main>} function Unused(){React.useState(0)}',
    true
  )!;
  assert.equal(first.identity, next.identity);
  assert.notEqual(
    compile(start.replace('useState', 'useRef') + 'a', false)?.identity,
    first.identity
  );
  assert.notEqual(compile(start + 'a</main>}\nrecord()', true)?.identity, first.identity);
  assert.equal(compile(start + 'a<unfinished', false, first), first);
  assert.throws(() => compile(start + 'a<unfinished', true, first));
});

test('large literal extraction never bypasses computed values or component expressions', () => {
  const data = 'const rows=[' + '{v:42},'.repeat(350);
  const literal = compile(data + '];' + start + '{rows.length}</main>}', true)!;
  assert.match(literal.code, /__marLiteral/);
  const computed = compile(data + '{v:load()}];' + start + '{rows.length}</main>}', true)!;
  assert.doesNotMatch(computed.code, /__marLiteral/);
  assert.match(computed.code, /load\(\)/);
  const dense = compile(start + '<i>ab</i>'.repeat(400) + '</main>}', true)!;
  assert.equal(dense.identity, compile(start + '<i>ab</i>', false)?.identity);
  assert.match(dense.code, /__marJSX/);
});

test('UTF-16 cuts do not invent expression values or publish isolated surrogates', () => {
  const source = start + '𝄞<b title="test">日本語</b>{[1,2].map(x=><i key={x}>{x}</i>)}</main>}';
  for (let i = start.length; i < source.length; i++) {
    const prefix = source.slice(0, i),
      candidate = openCandidate(prefix);
    if (!candidate) continue;
    assert.doesNotMatch(candidate, /[\uD800-\uDFFF]/u);
    assert.doesNotThrow(() => compile(candidate, true), `cut ${i}`);
  }
});

test('a split view cannot snapshot mutable locals, lose a named expression or capture TS-only names', () => {
  for (const src of [
    'export default function App(){let x=0;function next(){x++}return <button onClick={()=>{next();alert(x)}}/>}',
    'const App=function Inside(){return <b>{Inside.name}</b>}; export default App;',
    'export default function App(){declare const x:number;return <b>OK</b>}',
    'export default function App(){const {useId:id}=React;return <b>{id()}</b>}',
    'import {useId as id} from "react"; export default function App(){return <b>{id()}</b>}'
  ])
    assert.equal(compile(src, true)?.identity, undefined, src);
});

test('a predeclared helper can enter the view without changing the root, while changing its body invalidates reuse', () => {
  const src = 'function Label(){return <b>Yes</b>}export default function App(){return <div>';
  assert.notEqual(
    compile(src + 'Text', false)?.identity,
    compile(src.replace('Yes', 'No') + 'Text', false)?.identity
  );
  assert.equal(
    compile(src + 'Text', false)?.identity,
    compile(src + 'Text<Label/>', false)?.identity
  );
});

test('a partial module without an entry does not run, but export aliases and render remain eligible', () => {
  for (const source of [
    'log();const data=[1,',
    'const x={render:1};',
    'function f(render){render(1)}',
    'const x="render()";',
    'function render(){};render(<div/>);'
  ])
    assert.equal(compile(source, false), undefined);
  for (const source of [
    'const UI=()=> <b/>;export { UI as default };',
    'const x=<div/>;if(x)render(x);',
    'render(<p/>);'
  ])
    assert.ok(compile(source, false));
});
test('switching from static to a reference to the component preserves the entry signature', () => {
  const s = 'export default function Same(){return <div>Text';
  assert.equal(compile(s, false)?.identity, compile(s + '{Same.name}</div>}', true)?.identity);
});

test('a statement alone cannot complete an open component', () => {
  for (const tail of ['console.info(1);', 'React.useEffect(()=>run(),[]);', 'const a=1;'])
    assert.equal(compile('export default function App(){' + tail, false), undefined);
});

test('recovery never fabricates a return in a single-statement branch', () => {
  for (const head of [
    'if(false) /* note */',
    'if(check({x:1})) // note\n',
    'if(x) return null; else /* fallback */',
    'while (ok()) /* loop */'
  ]) {
    const partial = `export default function App(){${head} return (<p>Only`;
    for (const end of ['', '</p>', '</p>);'])
      assert.equal(compile(partial + end, false), undefined, head + end);
    assert.ok(compile(partial + '</p>);}', false));
  }
  assert.ok(compile('export default function App(){if(x)return null; return <p>Ready', false));
});
test('streaming waits for a boundary after a trailing effectful initializer', () => {
  const head = 'export default function App(){return <p>Ready</p>}\n';
  for (const expr of [
    'run()',
    'run() /* note */',
    'run() + 1',
    'run?.()',
    'new Task()',
    '{x:run()}'
  ]) {
    const s = head + 'const value=' + expr;
    assert.equal(compile(s, false), undefined, expr);
    assert.ok(compile(s, true));
    assert.ok(compile(s + ';', false));
  }
  assert.ok(compile(head + 'const n=run()\nconst next=1;', false));
});

test('computed method keys run at creation, unlike ordinary callback bodies', () => {
  const head = 'export default function App(){return <p>Ready</p>}\n';
  for (const tail of [
    'const x={ [run()](){} }',
    'export const x=class { [run()](){} }',
    'const x=tag`hi`',
    'const x=run() as number',
    'const x=run() // ;'
  ])
    assert.equal(compile(head + tail, false), undefined, tail);
  for (const tail of ['const x=()=>run()', 'const x={read(){return run()}}'])
    assert.ok(compile(head + tail, false), tail);
});

test('finalization reuses a parsed candidate only when the original source confirms it', () => {
  const source = start + 'Ready</main>}';
  const visible = compile(start + 'Ready', false)!;
  assert.equal(visible.source, source);
  assert.equal(compile(source, true, visible), visible);
  assert.throws(() => compile(source.slice(0, -1), true, visible));
  const changed = source.replace('Ready', 'Other');
  assert.deepEqual(compile(changed, true, visible), compile(changed, true));
  assert.deepEqual(compile(source + '\n', true, visible), compile(source + '\n', true));
  assert.throws(() => compile(source + '\nconst x=', true, visible));
});

test('new.target keeps the lexical component function in open and closed views', () => {
  const s = 'export default function Example(){return <p>{String(new.target===undefined)}';
  for (const final of [false, true]) {
    const p = compile(s + (final ? '</p>}' : ''), final)!;
    assert.match(p.code, /new\.target/);
    assert.equal(p.identity, undefined);
  }
});

test('dense intrinsic views keep local reads at the call site and defer complex JSX to Babel', () => {
  const src = (child: string) =>
    'export default function Example(){const v=2;return <div>' + child.repeat(160) + '</div>}';
  const fast = compile(src('<i title="A &amp; B">{v}</i>'), true)!;
  assert.match(fast.code, /__marLiteral/);
  assert.ok(fast.identity);
  for (const child of [
    '<i key="one">{v}</i>',
    '<i {...props}>{v}</i>',
    '<i title={fn()}>{v}</i>',
    '<i>{v+1}</i>',
    '<Icon/>',
    '<i ref="item">Value</i>',
    '<i children="text">Value</i>',
    '<i>{arguments}</i>',
    '<i title="line\n two">Text</i>'
  ])
    assert.doesNotMatch(compile(src(child), true)!.code, /__marLiteral/, child);
});

test('the JSX this reference is not an intrinsic HTML tag', () => {
  for (const count of [1, 400]) {
    const code = compile(
      'export default function App(){return <main>' + '<this/>'.repeat(count) + '</main>}',
      true
    )!.code;
    assert.doesNotMatch(code, /jsx\("this"/);
  }
});

test('compact returns keep a token boundary when JSX or data becomes a helper call', () => {
  const inputs = [
    'export default function App(){const v=2;return<b>{v}</b>}',
    'export default function App(){return<>Hi</>}',
    'export default function App(){let v=1;return<div>' + '<b>{v}</b>'.repeat(220) + '</div>}',
    'function rows(){return[' + '1,'.repeat(1050) + ']}export default ()=> <p>{rows().length}</p>'
  ];
  for (const src of inputs)
    for (const final of [false, true]) {
      const code = compile(src, final)!.code;
      assert.doesNotMatch(code, /return__mar/);
      assert.match(code, /return __mar/);
    }
});

test('helpers cannot mutate bindings captured by a split view', () => {
  for (const write of [
    'n++',
    'n += 2',
    '({n}=obj)',
    '[n]=values',
    'for(n of values){}',
    'for(n in obj){}'
  ]) {
    const src = `export default function App({n=0}){function change(){${write}}return <button onClick={()=>{change();log(n)}}/>}`;
    assert.equal(compile(src, true)?.identity, undefined, write);
  }
  for (const src of [
    'function f(){return 0}function swap(){f=()=>2}export default function App(){return <button onClick={()=>{swap();log(f())}}/>}',
    'export default function App({n=0}){return <button onClick={()=>{for(n of values){};log(n)}}/>}'
  ])
    assert.equal(compile(src, true)?.identity, undefined, src);
  for (const write of ['n.current++', 'n.current=2', 'let i=0;i++', 'let n=0;n++']) {
    const src = `export default function App({n}){function change(){${write}}return <button onClick={()=>{change();log(n)}}/>}`;
    assert.ok(compile(src, true)?.identity, write);
  }
});

test('host preloading sees static value imports, not types or quoted examples', () => {
  const source = `import type {Item} from 'types';import { type Props } from 'other-types';
    import {Unused} from 'unused';import {InputProps} from 'implicit-types';
    import {Search as Find} from 'icons';import 'side-effect';
    export default function App(props:InputProps){return <p title="import a from 'example'"><Find/></p>}`;
  assert.deepEqual(compile(source, true)?.imports, ['icons', 'side-effect']);
});

test('host preloading distinguishes static re-exports from type-only exports', () => {
  const source = `export type {Props} from 'types';export { type Row } from 'rows';
    export * from 'values';export { Search as default } from 'icons';`;
  assert.deepEqual(compile(source, true)?.imports, ['values', 'icons']);
});
