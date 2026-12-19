import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPrefixReader, openCandidate } from '../../src/prefix.js';

const head = 'export default function 图表<T,>(){return (<><div>Done';
for (const tail of [
  '<',
  '<span title="unknown',
  '{[1,2].map(x =>',
  '</di',
  '{`data${obj.',
  '{/* open',
  '{value && <b>'
]) {
  test(`withholds incomplete tail ${tail}`, () =>
    assert.equal(openCandidate(head + tail), head + '</div></>)}'));
}
test('quoted delimiters, regexes, templates, comparisons and comments are not JSX', () => {
  const s =
    'const p=/[<}]/;/* < */ const x=`a${`b${2}`}`;' + head + '{1 < 2 ? "}" : "<"}<i a={">"}/>';
  assert.equal(openCandidate(s), s + '</div></>)}');
});
test('does not promote an unfinished effect or a partial attribute to an active element', () => {
  const s = 'export default function App(){React.useEffect(()=>{log();';
  assert.equal(openCandidate(s), undefined);
  assert.equal(
    openCandidate('export default function App(){return <button onClick={go}'),
    undefined
  );
});

test('resumed scanning matches full scans under arbitrary boundaries, replacement and rewind', () => {
  const samples = [
    'type T={a:string}; const x=/[<>]/;' +
      head +
      ' &amp; text<em title="A > B">😀</em>{[0,1].map(n=><b key={n}>{n}</b>)}</div></>)}',
    'const x=`a${`nested ${2}`}`;\r\n// pending\r\nexport default ()=><main>{true ? <i/> : null}<input {...{value:x}}/></main>',
    '/*start*/ export default function Example(){ const f=<T,>(x:T)=>x;return <span>{f(2/3)}{/*comment*/}</span>}',
    'export default function App(){return <div><p>Ready</p></div>}\nconst rows=[{value:1},{value:2}];'
  ];
  const scan = createPrefixReader();
  for (const source of samples) {
    for (const seed of [0, 19, 73, 2026]) {
      let n = seed;
      for (let i = 0; i <= source.length; i += seed ? 1 + (n % 31) : 1) {
        const s = source.slice(0, i);
        assert.equal(scan(s), openCandidate(s), `${seed} at ${i}: ${s}`);
        n = (1664525 * n + 1013904223) >>> 0;
      }
      assert.equal(scan(source), openCandidate(source));
    }
  }
});

test('only closes a direct view, not calls, handlers, control flow or incomplete business data', () => {
  for (const s of [
    'render(<main>hi',
    'export default function App(){return call(<div/>',
    'export default function App(){return\n<div>Hi',
    'const data=[1,2,',
    'export default function App(){if(x){return <b>Yes'
  ])
    assert.equal(openCandidate(s), undefined, s);
  const full = 'export default function App(){return <b>Done</b>}';
  assert.equal(openCandidate(full + '\nconst data=[1,2,'), full);
  assert.equal(openCandidate(head + ' &am'), head + ' </div></>)}');
});

test('generic arrows and wrapper calls retain the visible children, not a partial callback', () => {
  for (const source of [
    'const f=<T extends {id:number}>(x:T)=>x.id; export default function App(){return <div>OK',
    'export default React.memo(function Card(){return <div>OK',
    'export default React.forwardRef((props,ref)=> <div ref={ref}>OK',
    'export default function App(){return /* lead */ (<div>OK'
  ]) {
    const reader = createPrefixReader();
    for (let i = 0; i <= source.length; i++)
      assert.equal(
        reader(source.slice(0, i)),
        openCandidate(source.slice(0, i)),
        `offset ${i} in ${source}`
      );
    assert.ok(reader(source)?.includes('OK</div>'), source);
  }
  assert.equal(openCandidate('export default mount(()=><section>unsafe'), undefined);
});

test('a class render method may stream, but control-flow and business callbacks are not closed', () => {
  const prefix = 'export default class Demo extends React.Component {render(){return <p>Ready';
  assert.equal(openCandidate(prefix), prefix + '</p>}}');
  for (const s of [
    'export default function App(){if(x)return <p>Only if true',
    'export default function App(){return process(()=> <div>Do not call',
    'export default function App(){return <div onClick={()=>{run();'
  ])
    assert.equal(openCandidate(s), undefined, s);
});

test('JSX attributes treat backslashes literally and JS comments end at all line terminators', () => {
  const content = 'export default function App(){return <div title="C:\\">Here';
  for (const sep of ['\n', '\r', '\r\n', '\u2028', '\u2029']) {
    const source = '// note' + sep + content;
    assert.equal(openCandidate(source), source + '</div>}');
  }
});
test('an unfinished typed child cannot obscure its preceding siblings', () => {
  const src = 'export default function App(){return <main>Before';
  for (const tail of [
    '<List<string> label="open',
    '<List<Array<T>>',
    '<List<{count:number}> options={'
  ])
    assert.equal(openCandidate(src + tail), src + '</main>}');
});

test('a JSX delimiter settles ampersand text without completing a partial entity', () => {
  const text = 'export default function A(){return <p>R&D';
  for (const tail of ['</p', '{', '<span tit', '{/* pending', '<'])
    assert.equal(openCandidate(text + tail), text + '</p>}');
  for (const entity of ['&amp', '&#12', '&#xA'])
    assert.equal(openCandidate(head + entity), head + '</div></>)}');
});
test('comments after a completed view do not hide it or accept a following expression', () => {
  const view = 'export default function A(){return (<p>ok</p>';
  for (const tail of [
    ' /* note */',
    ' // note\n',
    ' // pending',
    ' /* pending',
    ' /* x */); // pending'
  ]) {
    const read = createPrefixReader();
    const text = view + tail;
    for (let i = 0; i <= text.length; i++)
      assert.equal(read(text.slice(0, i)), openCandidate(text.slice(0, i)));
    assert.ok(read(text)?.includes('<p>ok</p>'), tail);
  }
  for (const tail of [' /* note */ &&', ' /* note */ ?', ' / 2', ';run();'])
    assert.equal(openCandidate(view + tail), undefined, tail);
});

test('seeded packets preserve candidate selection across TSX tokens and rewinds', () => {
  const declarations = [
    'const stamp=/[}/]/.test("/");',
    'const stamp=`a${`b${1}`}`;',
    'const stamp=<T,>(x:T)=>x;',
    'const stamp=1/2;'
  ];
  const views = [
    '<b>R&D &amp; 😀</b>',
    '{[1,2].map(n=><i key={n}>{n}</i>)}',
    '<input title="C:\\"/>',
    '{/* comment */}<svg><path d="M0 0"/></svg>',
    '{`value:${String(stamp)}`}'
  ];
  for (const decl of declarations)
    for (const view of views) {
      const source =
        decl +
        '\r\nexport default function App(){return (<div>Ready' +
        view +
        '</div> /* tail */)}';
      for (let seed = 1; seed <= 12; seed++) {
        const read = createPrefixReader();
        let random = seed;
        for (let offset = 1; offset < source.length;) {
          const chunk = source.slice(0, offset);
          assert.equal(read(chunk), openCandidate(chunk), `${seed}: ${chunk}`);
          random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
          if (random % 7 === 0) read(chunk.slice(0, -3));
          offset += 1 + (random % 11);
        }
        assert.equal(read(source), source);
      }
    }
});
