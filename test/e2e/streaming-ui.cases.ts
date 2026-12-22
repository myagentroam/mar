import { renderReference } from './support/streaming-ui-reference.js';
import { expect, test, type Page } from '@playwright/test';

// @test-covers packages/streaming-ui/src/index.ts
// @test-covers packages/streaming-ui/src/module.ts
// @test-covers packages/streaming-ui/src/surface.tsx
// @test-covers packages/streaming-ui/src/program.ts
// @test-covers packages/streaming-ui/src/turns.ts
// @test-covers packages/streaming-ui/src/view.ts
// @test-covers packages/streaming-ui/src/bindings.ts
// @test-covers packages/streaming-ui/src/literals.ts
// @test-covers packages/streaming-ui/src/prefix.ts
// @test-covers packages/markdown-preview/src/RichMarkdownPreview.vue

declare const window: Window & {
  updateLiveInteractiveFixture: (text: string, streaming: boolean) => Promise<void>;
};

export function registerStreamingUiCases(fixtureUrl: () => string) {
  async function livePreview(page: Page) {
    await page.goto(`${fixtureUrl()}?live-interactive`);
    return {
      view: page.locator('#rich .markdown-interactive #preview'),
      update: (source: string, final = false) =>
        page.evaluate(
          ([source, final]) =>
            window.updateLiveInteractiveFixture(
              '~~~ui/tsx\n' + source + (final ? '\n~~~' : ''),
              !final
            ),
          [source, final] as const
        )
    };
  }

  test('React streaming keeps parent, child, focus and selection through an unrelated Hook declaration', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const prefix = `function Kid({label}){const [n,set]=React.useState(0);return <button onClick={()=>set(n+1)}>{label}:{n}</button>}
 export default function App(){const [n,set]=React.useState(0);return <div><button onClick={()=>set(n+1)}>Root:{n}</button><Kid label={n}/><input/>`;
    await update(prefix);
    await view.getByText('Root:0').click();
    await view.getByText('1:0').click();
    const field = view.getByRole('textbox');
    await field.fill('kept');
    await field.evaluate((e: HTMLInputElement) => e.setSelectionRange(1, 3));
    await update(prefix + '<b>More</b>');
    await expect(view.getByText('More')).toBeVisible();
    await expect(view.getByText('1:1')).toBeVisible();
    await update(
      prefix + '<b>More</b><i>Done</i></div>}\nfunction Helper(){React.useState(0);return null}',
      true
    );
    await expect(view.getByText('Done')).toBeVisible();
    await expect(view.getByText('1:1')).toBeVisible();
    await expect(field).toBeFocused();
    await expect(field).toHaveValue('kept');
    await expect(
      field.evaluate((e: HTMLInputElement) => [e.selectionStart, e.selectionEnd])
    ).resolves.toEqual([1, 3]);
    await view.getByText('Root:1').click();
    await view.getByText('2:1').click();
    await expect(view.getByText('2:2')).toBeVisible();
  });

  test('React streaming invalidates captured initial values but preserves shared references', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const prefix = `let seed=1;const obj={n:1};const token={};export default function App(){const [n]=React.useState(seed);const m=React.useMemo(()=>obj.n,[]);const r=React.useRef(token);return <p>{n}/{m}/{seed}/{String(r.current===token)}</p>}`;
    await update(prefix);
    await expect(view).toHaveText('1/1/1/true');
    await update(prefix + '\nconst alias=obj;alias.n=2;seed=2;', true);
    await expect(view).toHaveText('2/2/2/true');
  });

  test('React streaming displays anonymous and Unicode TSX entries before closure', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    for (const name of ['', '图表', '/* name */ App']) {
      await update(`export default function ${name}(){return <div><b>OK${name.length}</b>`);
      await expect(view).toHaveText(`OK${name.length}`);
    }
  });

  test('React respects hidden on tables and restores local scrolling when shown', async ({
    page
  }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    const { view, update } = await livePreview(page);
    await update(
      `export default function App() {
      const [hidden, setHidden] = React.useState(true);
      return <><button onClick={() => setHidden(!hidden)}>Toggle</button>
        <table hidden={hidden}><tbody><tr><td style={{minWidth:640}}>Sales</td></tr></tbody></table></>;
    }`,
      true
    );
    const toggle = view.getByRole('button', { name: 'Toggle' });
    const table = view.locator('table');
    await expect(table).toBeAttached();
    await expect(table).toBeHidden();
    await toggle.click();
    await expect(table).toBeVisible();
    expect(
      await table.evaluate((el) => {
        el.scrollLeft = 100;
        return el.scrollLeft;
      })
    ).toBeGreaterThan(0);
    expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    await toggle.click();
    await expect(table).toBeAttached();
    await expect(table).toBeHidden();
  });

  test('React preview controls retain descriptions, keyboard panels and local table overflow', async ({
    page
  }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    const { view, update } = await livePreview(page);
    await update(
      `export default function App(){const [page,set]=React.useState(0);return <div><div><table><tbody><tr>{Array.from({length:8},(_,i)=><td style={{whiteSpace:'nowrap'}} key={i}>Q{i}: 123456.00</td>)}</tr></tbody></table></div><span id="help">Custom</span><label>Name<input aria-describedby="help hint"/></label><span id="hint">Hint</span><div role="tablist" aria-label="Settings" onKeyDown={e=>{if(e.key==="End"){set(1);e.currentTarget.lastChild.focus()}}}>{["One","Two"].map((x,i)=><button key={x} role="tab" tabIndex={page===i?0:-1} aria-selected={page===i} onClick={()=>set(i)}>{x}</button>)}</div><div role="tabpanel" tabIndex={0}>{page?"Two":"One"} panel</div></div>}`,
      true
    );
    const field = view.getByRole('textbox', { name: 'Name' });
    await expect(field).toHaveAccessibleDescription('Custom Hint');
    await field.fill('local');
    const list = view.getByRole('tablist', { name: 'Settings' });
    await list.getByText('One').focus();
    await page.keyboard.press('End');
    await page.keyboard.press('Tab');
    await expect(view.getByRole('tabpanel')).toBeFocused();
    await expect(view.getByRole('tabpanel')).toHaveText('Two panel');
    const before = await field.boundingBox();
    const table = view.getByRole('table');
    await expect(table.getByRole('cell')).toHaveCount(8);
    expect(
      await table.evaluate((e) => {
        e.scrollLeft = e.scrollWidth;
        return e.scrollLeft;
      })
    ).toBeGreaterThan(0);
    expect(await field.boundingBox()).toEqual(before);
    expect(await view.evaluate((e) => e.scrollWidth - e.clientWidth)).toBe(0);
  });

  test('React streaming keeps module references and resets an explicitly changed render key', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const source = `const token={};function Counter({label}){const ref=React.useRef(token);const [n,set]=React.useState(0);return <button onClick={()=>set(n+1)}>{label}:{String(ref.current===token)}:{n}</button>}
 render(<Counter key="current" label="A"/>);`;
    await update(source);
    const button = view.getByRole('button');
    await button.click();
    await expect(button).toHaveText('A:true:1');
    const second =
      source +
      '\nfunction Unused(){React.useState(0)}\nrender(<Counter key="current" label="B"/>);';
    await update(second);
    await expect(button).toHaveText('B:true:1');
    await update(second + '\nrender(<Counter key="new" label="C"/>);', true);
    await expect(button).toHaveText('C:true:0');
  });

  test('React streaming preserves a chart in a hidden tab through append and resize', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const start = `import {ResponsiveContainer,BarChart,Bar,XAxis,Tooltip} from 'recharts';
 export default function Dashboard(){const [v,set]=React.useState('7');const [show,toggle]=React.useState(false);return <main><details><summary>Filters</summary><label>Scale<input type="number" value={v} onChange={e=>set(e.target.value)}/></label></details>
 <div role="tablist"><button role="tab" aria-selected={!show} onClick={()=>toggle(false)}>Info</button><button role="tab" aria-selected={show} onClick={()=>toggle(true)}>Data</button></div><p hidden={show}>Overview</p><div hidden={!show}><ResponsiveContainer width="100%" height={180}><BarChart data={[{x:'Value',y:Number(v)}]}><XAxis dataKey="x"/><Bar dataKey="y"/><Tooltip/></BarChart></ResponsiveContainer></div>`;
    await update(start);
    await view.getByText('Filters').click();
    const input = view.getByLabel('Scale');
    await input.fill('13');
    await view.getByRole('tab', { name: 'Data' }).click();
    const bar = view.locator('.recharts-bar-rectangle');
    await expect(bar).toBeVisible();
    await expect(view.locator('.recharts-xAxis-tick-labels')).toContainText('Value');
    await update(start + '<output>{v}</output></main>}', true);
    await expect(view.locator('output')).toHaveText('13');
    await expect(input).toBeVisible();
    for (const width of [320, 480, 960]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(bar).toBeVisible();
      await expect(view.getByRole('tab', { name: 'Data' })).toHaveAttribute(
        'aria-selected',
        'true'
      );
      await expect.poll(() => view.evaluate((e) => e.scrollWidth - e.clientWidth)).toBe(0);
    }
    await bar.hover();
    await expect(view.locator('.recharts-tooltip-wrapper')).toContainText('13');
  });

  test('React streaming replaces equal-length source and rejects unavailable modules locally', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const requested: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('not-available.invalid')) requested.push(request.url());
    });
    await update('export default function App(){return <b>Before</b>}');
    await expect(view).toHaveText('Before');
    await update('export default function App(){return <b>After!</b>}');
    await expect(view).toHaveText('After!');
    await update(
      'import x from "https://not-available.invalid/module.js"; export default function App(){return <b>{x}</b>}',
      true
    );
    await expect(page.locator('#rich pre')).toBeVisible();
    await expect(view).toHaveCount(0);
    expect(requested).toEqual([]);
  });

  test('React streaming preserves memo, context and custom Hooks while appending a list', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const prefix = `import {createContext, memo, useContext, useReducer} from 'react';
 const Label=createContext('unavailable');
 const useCount=()=>useReducer((n:number)=>n+1,0);
 const Item=memo(({id}:{id:number})=>{const [n,add]=useCount();const label=useContext(Label);return <button onClick={add}>{label}:{id}:{n}</button>});
 export default function App(){const [n,add]=useCount();return <Label.Provider value={'row'+n}><button onClick={add}>Parent {n}</button>{[1,2].map(id=><Item key={id} id={id}/>)}`;
    await update(prefix);
    await view.getByText('Parent 0').click();
    await view.getByText('row1:2:0').click();
    await update(prefix + '<b>Extra</b>');
    await expect(view.getByText('Extra')).toBeVisible();
    await expect(view.getByText('row1:2:1')).toBeVisible();
    await update(prefix + '<b>Extra</b><output>{n}</output></Label.Provider>}', true);
    await expect(view.locator('output')).toHaveText('1');
    await view.getByText('Parent 1').click();
    await expect(view.getByText('row2:2:1')).toBeVisible();
  });

  test('React streaming handles a typed alias, layout cleanup and an explicit key reset', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const log: string[] = [];
    page.on('console', (msg) => {
      if (msg.text().startsWith('alias:')) log.push(msg.text());
    });
    const code = `import {useLayoutEffect, useState as state} from 'react';type P={text:string};const Panel=({text}:P)=>{const [n,set]=state(0);useLayoutEffect(()=>{console.log('alias:mount');return ()=>console.log('alias:dispose')},[]);return <button onClick={()=>set(n+1)}>{text}:{n}</button>};render(<Panel key="a" text="One"/>);`;
    await update(code);
    await view.getByText('One:0').click();
    const next = code + '\nrender(<Panel key="a" text="Two"/>);';
    await update(next);
    await expect(view.getByText('Two:1')).toBeVisible();
    expect(log).toEqual(['alias:mount']);
    await update(next + '\nrender(<Panel key="b" text="Three"/>);', true);
    await expect(view.getByText('Three:0')).toBeVisible();
    expect(log).toEqual(['alias:mount', 'alias:dispose', 'alias:mount']);
  });

  test('React streaming recovers only the active module after a late evaluation and a rejected prefix', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const seen: string[] = [];
    page.on('console', (m) => {
      if (m.text().startsWith('fixture:')) seen.push(m.text());
    });
    const prefix = `console.info('fixture:original');export default function App(){return <b>Original</b>}`;
    await update(prefix);
    await expect(view).toHaveText('Original');
    // Stop a pending import at the host boundary, then remove the fence. A
    // stale factory must not run top-level effects even if it eventually loads.
    await page.evaluate(() => {
      const create = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (obj) => {
        const url = create(obj);
        URL.createObjectURL = create;
        queueMicrotask(() =>
          window.updateLiveInteractiveFixture(
            '~~~ui/tsx\nexport default ()=><i>Replacement</i>\n~~~',
            false
          )
        );
        return url;
      };
    });
    await update(prefix + `\nconsole.info('fixture:obsolete');`);
    await expect(view).toHaveText('Replacement');
    expect(seen).toEqual(['fixture:original']);
  });

  test('React streaming waits through a broken map, keeps a keyed row and updates its controlled field', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const start = `type Row = {id:number;name:string};
 function RowView<T extends Row>({row}:{row:T}){const [n,inc]=React.useReducer((a:number)=>a+1,0);return <tr><th scope="row">{row.name}</th><td><button onClick={inc}>{row.name}:{n}</button></td></tr>}
 export default function Form(){const [reverse,flip]=React.useState(false);const [q,set]=React.useState('');const rows=[{id:1,name:'A'},{id:2,name:'B'}] satisfies Row[];
 return <section><input aria-label="Filter" value={q} onChange={e=>set(e.target.value)}/><button onClick={()=>flip(!reverse)}>Reverse</button><table><tbody>{(reverse?rows.reverse():rows).map(row=><RowView key={row.id} row={row}/>)}</tbody></table>`;
    await update(start);
    await view.getByText('A:0').click();
    await view.getByText('Reverse').click();
    const filter = view.getByLabel('Filter');
    await filter.fill('日本語');
    await filter.evaluate((e: HTMLInputElement) => e.setSelectionRange(1, 2));
    const cut = start + '<b>Next</b>{rows.map(r=><output key={r.id}>';
    await update(cut);
    await expect(view.getByText('Next')).toBeVisible();
    await expect(view.locator('output')).toHaveCount(0);
    await update(cut + '{q}{r.name}</output>)}</section>}', true);
    await expect(view.locator('output')).toHaveText(['日本語B', '日本語A']);
    await expect(view.locator('tbody button')).toHaveText(['B:0', 'A:1']);
    await expect(filter).toBeFocused();
    expect(
      await filter.evaluate((e: HTMLInputElement) => [e.selectionStart, e.selectionEnd])
    ).toEqual([1, 2]);
  });

  test('React streaming never promotes a repaired or oversized program to a closed fence', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const source = 'export default function App(){return <b>Limit</b>}';
    await update(source.padEnd(47999), true);
    await expect(view).toHaveText('Limit');
    await update('export default () => <b>Too long</b>'.padEnd(48000), true);
    await expect(page.locator('#rich pre')).toBeVisible();
    await expect(view).toHaveCount(0);
    const broken = 'export default function App(){return <section><i>Partial</i>';
    await update(broken);
    await expect(view).toHaveText('Partial');
    await update(broken, true);
    await expect(page.locator('#rich pre')).toBeVisible();
    await expect(view).toHaveCount(0);
  });

  test('React streaming keeps native form behavior while controls are composed and appended', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const start = `
 export default function App(){const [n,set]=React.useState(0);const ref=React.useRef(null);return <section><form onSubmit={e=>{e.preventDefault();set(n+1)}}><label htmlFor="name">Name</label><span id="hint">Required</span><input ref={ref} id="name" aria-describedby="hint" required onCompositionEnd={e=>e.currentTarget.dataset.composed='yes'}/><textarea aria-label="Notes" defaultValue="Start"/><select aria-label="Color"><option>Blue</option><option>Red</option></select><input type="date" aria-label="Date"/><input type="range" aria-label="Level"/><input type="number" aria-label="Count"/><input type="radio" aria-label="Option"/><input type="checkbox" aria-label="Agree"/><button type="button" onClick={()=>ref.current.focus()}>Focus</button><button type="submit">Save</button><button type="reset">Reset</button></form><span>Saved:{n}</span>`;
    await update(start);
    const name = view.getByLabel('Name');
    await view.getByText('Save', { exact: true }).click();
    await expect(name).toBeFocused();
    await expect(view.getByText('Saved:0')).toBeVisible();
    await name.dispatchEvent('compositionstart');
    await name.fill('中文输入');
    await name.dispatchEvent('compositionend');
    await expect(name).toHaveAttribute('data-composed', 'yes');
    await view.getByLabel('Notes').fill('Changed');
    await view.getByLabel('Color').selectOption('Red');
    await view.getByLabel('Date').fill('2026-12-19');
    await view.getByLabel('Level').press('End');
    await view.getByLabel('Count').fill('8');
    await view.getByLabel('Agree').check();
    await view.getByLabel('Option').check();
    await view.getByText('Focus').click();
    await expect(name).toBeFocused();
    await update(start + '<em>Ready</em></section>}', true);
    await expect(view.getByText('Ready')).toBeVisible();
    await expect(name).toHaveValue('中文输入');
    await expect(view.getByLabel('Color')).toHaveValue('Red');
    await expect(view.getByLabel('Level')).toHaveValue('100');
    await expect(view.getByLabel('Agree')).toBeChecked();
    await expect(view.getByLabel('Count')).toHaveValue('8');
    await expect(view.getByLabel('Date')).toHaveValue('2026-12-19');
    await expect(view.getByLabel('Option')).toBeChecked();
    await view.getByText('Save', { exact: true }).click();
    await expect(view.getByText('Saved:1')).toBeVisible();
    await view.getByText('Reset').click();
    await expect(view.getByLabel('Notes')).toHaveValue('Start');
    await expect(name).toHaveValue('');
  });

  test('React streaming handles class, lazy, transition, ref cleanup and an authored error boundary', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const events: string[] = [];
    page.on('console', (m) => {
      if (m.text().startsWith('ref:')) events.push(m.text());
    });
    await update(
      `import * as R from 'react';const Lazy=R.lazy(()=>Promise.resolve({default:()=> <b>Loaded</b>}));
 class Boundary extends R.Component {state={failed:false};static getDerivedStateFromError(){return {failed:true}}render(){return this.state.failed?<strong>Recovered</strong>:this.props.children}}
 function Child({fail,ref}){if(fail)throw new Error('component');return <span ref={ref}>Attached</span>}
 export default function App(){const [fail,set]=R.useState(false);const onRef=R.useCallback(node=>{console.info('ref:setup');return ()=>console.info('ref:cleanup')},[]);return <><R.Suspense fallback="Loading"><Lazy/></R.Suspense><Boundary><Child fail={fail} ref={onRef}/></Boundary><button onClick={()=>R.startTransition(()=>set(true))}>Switch</button></>}`,
      true
    );
    await expect(view.getByText('Loaded')).toBeVisible();
    await expect(view.getByText('Attached')).toBeVisible();
    await view.getByText('Switch').click();
    await expect(view.getByText('Recovered')).toBeVisible();
    expect(events).toEqual(['ref:setup', 'ref:cleanup']);
  });
  for (const [title, source, expected, after] of [
    [
      'generic keyed rows',
      `import {useState} from 'react';type Row={id:number}&({kind:'name';text?:string}|{kind:'none'}); const first=<T extends Row,>(xs:ReadonlyArray<T>)=>xs[0]!; const rows=[{id:1,kind:'name',text:'Ada'},{id:2,kind:'name',text:'Lin'}] satisfies Row[];
   export default function Example(){const [data,set]=useState(rows);return <><button onClick={()=>set([...data].reverse())}>Sort</button><table><tbody>{data.map(({id,text})=><tr key={id}><td>{text??'-'}</td></tr>)}</tbody></table><i>{first(data)?.text}</i></>}`,
      'SortAdaLinAda',
      'SortLinAdaLin'
    ],
    [
      'alias and spread order',
      `import {forwardRef as forward,useReducer as reduce,useRef} from 'react';import type {ReactNode} from 'react';const pieces={Item:forward<HTMLInputElement,{children:ReactNode}>(({children},ref)=><label>{children}<input ref={ref}/></label>)};
   export default function Example(){const [n,inc]=reduce((v:number)=>v+1,0);const r=useRef<HTMLInputElement>(null);const a={title:'Before'};return <div><pieces.Item ref={r}>Input</pieces.Item><button {...a} title="After" onClick={()=>{inc();r.current?.focus()}}>Count{n}</button></div>}`,
      'InputCount0',
      'InputCount1'
    ],
    [
      'Unicode, division and template',
      `import * as R from 'react';const name='界';export default function Example(){const [n,set]=R.useState(8);const x=/[{}<>]/.test('<')?n / 2:0;return <button onClick={()=>set(n+4)}>{\`\${name}\${x}\`}&amp;😀</button>}`,
      '界4&😀',
      '界6&😀'
    ],
    [
      'class with member SVG',
      `import {Component} from 'react'; export default class Example extends Component {state={n:1};render(){return <button onClick={()=>this.setState({n:this.state.n+1})}><svg width="90" height="30"><text y="15">Step{this.state.n}</text></svg></button>}}`,
      'Step1',
      'Step2'
    ]
  ] as const) {
    test(`React streaming matches direct React DOM: ${title}`, async ({ page }) => {
      const { view, update } = await livePreview(page);
      const control = await renderReference(page, source);
      await expect(control).toHaveText(expected);
      for (const cut of [5, Math.trunc(source.length * 0.55), source.lastIndexOf('</')])
        await update(source.slice(0, cut));
      await update(source, true);
      for (const target of [control, view]) {
        await expect(target).toHaveText(expected);
        const button = target.getByRole('button');
        if (title === 'alias and spread order')
          await expect(button).toHaveAttribute('title', 'After');
        await button.click();
        await expect(target).toHaveText(after);
        if (title === 'alias and spread order')
          await expect(target.getByRole('textbox')).toBeFocused();
      }
    });
  }

  test('React preview controls preserve keyed tab content, selection and focus through reordering', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const source = `export default function Example(){const [order,reorder]=React.useState(['North','East','West']);const [selected,set]=React.useState('East');return <div><h4 id="labels">Direction</h4><div role="tablist" aria-labelledby="labels" onKeyDown={e=>{const next=e.key==='Home'?order[0]:order[order.indexOf(e.target.textContent)+1];if(next){e.currentTarget.children[order.indexOf(next)].focus();if(next!=='West')set(next)}}}>{order.map(id=><button key={id} role="tab" aria-selected={selected===id} onClick={()=>set(id)}>{id}</button>)}</div>{order.map(id=><label key={id} hidden={selected!==id}>{id} value<input/></label>)}<button onClick={()=>reorder([...order].reverse())}>Reverse</button><button onClick={()=>reorder(order.filter(id=>id!=='North'))}>Remove</button>`;
    await update(source);
    const tabs = view.getByRole('tablist', { name: 'Direction' });
    const input = view.getByLabel('East value');
    await input.fill('remember');
    await tabs.getByText('East').press('ArrowRight');
    await expect(tabs.getByText('West')).toBeFocused();
    await expect(input).toBeVisible();
    await page.keyboard.press('Home');
    await expect(view.getByLabel('North value')).toBeVisible();
    const reverse = view.getByRole('button', { name: 'Reverse' });
    await reverse.click();
    await expect(reverse).toBeFocused();
    await expect(tabs.getByRole('tab').first()).toHaveText('West');
    await tabs.getByText('East').click();
    await expect(input).toHaveValue('remember');
    await view.getByText('Remove').click();
    await update(source + '<span>Finished</span></div>}', true);
    await expect(view.getByText('Finished')).toBeVisible();
    await expect(input).toHaveValue('remember');
    await expect(view.getByText('Remove')).toBeFocused();
    await expect(tabs.getByRole('tab')).toHaveCount(2);
  });

  test('React preview controls use the same compact sizes with mouse and touch', async ({
    browser
  }) => {
    for (const hasTouch of [false, true]) {
      const page = await browser.newPage({
        hasTouch,
        viewport: { width: hasTouch ? 390 : 960, height: 844 }
      });
      try {
        const { view, update } = await livePreview(page);
        await update(
          `export default function App(){return <>
            <button>Apply</button><input type="submit" value="Save"/>
            <div><button aria-label="Zoom out"><svg width="16" height="16"/></button>
            <button aria-label="Zoom in"><svg width="20" height="20"/></button>
            <button title="Restore"><svg width="24" height="24"/></button>
            <button aria-label="Fit image"><svg width="16" height="16"/> Fit image</button>
            <button><svg width="16" height="16"/> Rotate left</button></div>
            <button style={{padding:'7px 10px',fontSize:12}}>Rotate</button>
            <input aria-label="Name"/><select aria-label="Mode"><option>One</option></select>
          </>}`,
          true
        );
        for (const name of ['Zoom out', 'Zoom in', 'Restore']) {
          const icon = view.getByRole('button', { name });
          await expect(icon).toHaveCSS('width', '30px');
          await expect(icon).toHaveCSS('height', '30px');
          await expect(icon).toHaveCSS('border-radius', '999px');
        }
        for (const name of ['Apply', 'Save', 'Fit image', 'Rotate left']) {
          const button = view.getByRole('button', { name });
          await expect(button).toHaveCSS('height', '30px');
          await expect(button).toHaveCSS('font-size', '13px');
          await expect(button).not.toHaveCSS('padding-inline-start', '0px');
        }
        for (const name of ['Name', 'Mode']) {
          await expect(view.getByLabel(name)).toHaveCSS('height', '32px');
        }
        const custom = view.getByRole('button', { name: 'Rotate', exact: true });
        await expect(custom).toHaveCSS('padding', '7px 10px');
        await expect(custom).toHaveCSS('font-size', '12px');
        expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      } finally {
        await page.close();
      }
    }
  });

  test('React preview controls preserve vertical tabs and equivalent native control states', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    await update(
      `export default function App(){return <>
      <div role="tablist" aria-orientation="vertical">
        <button role="tab" aria-selected="true">First</button>
        <button role="tab" aria-selected="false">Second</button>
      </div>
      <input type="checkbox" switch="" aria-label="Native"/>
      <input type="checkbox" role="switch" aria-label="ARIA"/>
      <button type="submit">Submit</button><input type="submit" value="Send"/>
      <input aria-label="Amount" aria-invalid="true"/>
    </>}`,
      true
    );
    const first = view.getByRole('tab', { name: 'First' });
    const second = view.getByRole('tab', { name: 'Second' });
    await expect(first).toBeVisible();
    const bottom = await first.evaluate((el) => el.getBoundingClientRect().bottom);
    expect(await second.evaluate((el) => el.getBoundingClientRect().top)).toBeGreaterThanOrEqual(
      bottom
    );
    await first.hover();
    const background = await second.evaluate((el) => getComputedStyle(el).backgroundColor);
    await second.hover();
    await expect(second).not.toHaveCSS('background-color', background);
    const native = view.getByLabel('Native');
    const aria = view.getByLabel('ARIA');
    await expect(native).toHaveCSS(
      'width',
      await aria.evaluate((el) => getComputedStyle(el).width)
    );
    await native.press('Space');
    await expect(native).toBeChecked();
    const submit = view.getByRole('button', { name: 'Submit' });
    const send = view.getByRole('button', { name: 'Send' });
    const right = await submit.evaluate((el) => el.getBoundingClientRect().right);
    expect(await send.evaluate((el) => el.getBoundingClientRect().left)).toBeGreaterThan(right);
    for (const property of ['border-radius', 'background-color', 'color']) {
      await expect(send).toHaveCSS(
        property,
        await submit.evaluate((el, prop) => getComputedStyle(el).getPropertyValue(prop), property)
      );
    }
    await expect(view.getByLabel('Amount')).toHaveCSS('border-width', '1px');
    await page.setViewportSize({ width: 320, height: 720 });
    await send.evaluate((el: HTMLInputElement) => {
      el.value = 'Submit the revised document and send a copy to everyone on the review team';
    });
    expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    expect(
      await view.locator('input[type="submit"]').evaluate((el) => el.scrollWidth - el.clientWidth)
    ).toBeLessThanOrEqual(1);
    await page.emulateMedia({ forcedColors: 'active' });
    await expect(aria).not.toHaveCSS('appearance', 'none');
  });
  test('React preview controls keep wide numbers reachable at narrow widths and forced colors', async ({
    page
  }, info) => {
    const { view, update } = await livePreview(page);
    await update(
      `export default function Totals(){const [year,set]=React.useState(false);return <div><label>Account<input defaultValue="Not set" readOnly/></label><label>Amount<input aria-describedby="hint" aria-invalid="true"/></label><small id="hint">Enter a positive amount</small><button disabled>Save</button><div role="tablist" aria-label="Totals" onKeyDown={e=>{if(e.key==="End")set(true)}}><button role="tab" aria-selected={!year} onClick={()=>set(false)}>Quarterly totals</button><button role="tab" aria-selected={year} onClick={()=>set(true)}>Yearly totals</button></div><p>{year?"No results":"Values in USD"}</p><table><thead><tr>{[1,2,3,4,5,6,7,8].map(n=><th scope="col" key={n}>Q{n}</th>)}</tr></thead><tbody><tr>{[1,2,3,4,5,6,7,8].map(n=><td key={n} style={{whiteSpace:'nowrap'}}>{n}23,456.00</td>)}</tr></tbody></table></div>}`,
      true
    );
    await expect(view.getByLabel('Account')).not.toBeEditable();
    await expect(view.getByText('Save')).toBeDisabled();
    const table = view.getByRole('table');
    for (const width of [1280, 960, 768, 480, 390, 320]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.emulateMedia({
        reducedMotion: 'reduce',
        forcedColors: width === 320 ? 'active' : 'none',
        colorScheme: width === 480 ? 'dark' : 'light'
      });
      await view.evaluate((e, w) => {
        e.style.zoom = w === 480 ? '2' : '1';
      }, width);
      await expect(view.getByLabel('Amount')).toHaveAccessibleDescription(
        'Enter a positive amount'
      );
      await view.getByRole('tab', { name: 'Quarterly totals' }).press('End');
      await expect(view.getByText('No results')).toBeVisible();
      expect(await view.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1);
      await table.getByText('823,456.00').scrollIntoViewIfNeeded();
      const right = await table.evaluate((el) => el.getBoundingClientRect().right);
      expect(
        await table.getByText('823,456.00').evaluate((el) => el.getBoundingClientRect().right)
      ).toBeLessThanOrEqual(right + 1);
      if (width === 320) await expect(view.getByText('Save')).toHaveCSS('opacity', '1');
      await view.screenshot({ path: info.outputPath(`controls-${width}.png`) });
    }
  });
  test('React streaming drops queued work when the fence disappears and accepts an identical retry', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const events: string[] = [];
    page.on('console', (msg) => {
      if (msg.text().startsWith('retry:')) events.push(msg.text());
    });
    const source = `export default function App(){const [count,set]=React.useState(0);React.useLayoutEffect(()=>{console.info('retry:setup');return()=>console.info('retry:cleanup')},[]);return <div><button onClick={()=>set(count+1)}>Clicks:{count}</button>`;
    await update(source);
    await view.getByText('Clicks:0').click();
    await expect(view.getByText('Clicks:1')).toBeVisible();
    await page.evaluate(async (text) => {
      await window.updateLiveInteractiveFixture(
        '~~~ui/tsx\n' + text + '<b>Late</b></div>}\n~~~',
        false
      );
      await window.updateLiveInteractiveFixture('removed', true);
    }, source);
    await expect(view).toHaveCount(0);
    await update(source);
    await expect(view.getByText('Clicks:0')).toBeVisible();
    await update(source + '<b>Current</b></div>}', true);
    await expect(view.getByText('Current')).toBeVisible();
    expect(events).toEqual(['retry:setup', 'retry:cleanup', 'retry:setup']);
  });

  test('React streaming releases a blocked factory on removal and rejects only a failed final load', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    await update('export default ()=><p>First</p>');
    await expect(view).toHaveText('First');
    await page.evaluate(() => {
      const append = document.head.append.bind(document.head);
      document.head.append = (...args) => {
        const script = args[0];
        if (!(script instanceof HTMLScriptElement) || !script.src.startsWith('blob:'))
          return append(...args);
        const revoke = URL.revokeObjectURL.bind(URL);
        URL.revokeObjectURL = (url) => {
          if (url === script.src) {
            URL.revokeObjectURL = revoke;
            document.body.dataset.released = 'yes';
          }
          revoke(url);
        };
        document.head.append = append;
        document.body.dataset.held = 'yes';
      };
    });
    await update('export default ()=><p>First</p>\nconsole.log(1)');
    await expect(page.locator('body')).toHaveAttribute('data-held', 'yes');
    await update('export default ()=><p>Removed</p>');
    await expect(page.locator('body')).toHaveAttribute('data-released', 'yes');
    await expect(view).toHaveText('Removed');
    await page.evaluate(() => {
      const append = document.head.append.bind(document.head);
      document.head.append = (...args) => {
        const script = args[0];
        if (!(script instanceof HTMLScriptElement) || !script.src.startsWith('blob:'))
          return append(...args);
        document.head.append = append;
        script.dispatchEvent(new Event('error'));
      };
    });
    await update('export default ()=><p>Removed</p>\nconsole.log(2)', true);
    await expect(view).toHaveCount(0);
    await expect(page.locator('#rich pre')).toContainText('console.log(2)');
  });
  test('React streaming restarts a closed fence when its source grows or reopens', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const source = `function Item({label}){const [n,inc]=React.useReducer(x=>x+1,0);return <button onClick={inc}>{label}:{n}</button>}render(<Item label="A"/>);`;
    await update(source, true);
    await view.getByText('A:0').click();
    await expect(view).toHaveText('A:1');
    const second = source + '\nrender(<Item label="B"/>);';
    await update(second, true);
    await expect(view).toHaveText('B:0');
    await view.getByText('B:0').click();
    await expect(view).toHaveText('B:1');
    await update(second + '\n');
    await expect(view).toHaveText('B:0');
  });
  test('React streaming preserves root-reference equality on append', async ({ page }) => {
    const { view, update } = await livePreview(page);
    const src = `export default function Self(){const initial=React.useRef(Self);return <div>{String(initial.current===Self)}`;
    await update(src);
    await expect(view).toHaveText('true');
    await update(src + '<span>done</span></div>}', true);
    await expect(view).toHaveText('truedone');
  });
  test('React streaming does not turn an unrelated partial declaration into executable work', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const calls: string[] = [];
    page.on('console', (m) => {
      if (m.text().startsWith('no-entry:')) calls.push(m.text());
    });
    const head = `console.info('no-entry:run');const list=[`;
    await update(head);
    await page.waitForFunction(() =>
      document.querySelector('#rich .markdown-interactive')?.shadowRoot?.querySelector('#preview')
    );
    await page.evaluate(
      () =>
        new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))
        )
    );
    await update(head + '1,2];export default ()=><p>{list.length}</p>', true);
    await expect(view).toHaveText('2');
    expect(calls).toEqual(['no-entry:run']);
  });

  test('React streaming accepts indirect render calls and prioritizes a default alias', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    await update('const show = render;show(<p>Alias</p>);');
    await expect(view).toHaveText('Alias');
    await update('function show(){render(<p>Helper</p>)} show();');
    await expect(view).toHaveText('Helper');
    const src = 'const Card=()=> <p>Default</p>; render(<b>Ignored</b>);export {Card as default};';
    await update(src);
    await expect(view).toHaveText('Default');
    await update(src, true);
    await expect(view).toHaveText('Default');
  });
  test('React retries the same source when a missing closing fence is supplied', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const source = 'export default ()=> <p>Recovered</p>';
    await page.evaluate(
      (src) => window.updateLiveInteractiveFixture('~~~ui/tsx\n' + src + '\n', false),
      source
    );
    await expect(page.locator('#rich [data-fence-failed]')).toHaveCount(1);
    await expect(view).toHaveCount(0);
    await update(source, true);
    await expect(view).toHaveText('Recovered');
  });
  test('React streaming does not mix render props with a different module instance', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const src = `const token={};function Card({value,label,read,children}){return <p>{label}:{String(value===token && read()===token && children===token)}</p>}render(<Card label="first" value={token} read={()=>token}>{token}</Card>);`;
    await update(src);
    await expect(view).toHaveText('first:true');
    await update(
      src + 'render(<Card label="last" {...{value:token}} read={()=>token}>{token}</Card>);',
      true
    );
    await expect(view).toHaveText('last:true');
  });
  test('React renders typed declarations without materializing erased bindings', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    await update(
      `export default function App(){function label(x:number):string; function label(x:number){return String(x)} return <p>{label(3)}</p>}`,
      true
    );
    await expect(view).toHaveText('3');
  });
  test('React streaming does not run a declaration-only component before its view arrives', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const messages: string[] = [];
    page.on('console', (m) => {
      if (m.text() === 'pending-body') messages.push(m.text());
    });
    const src = `export default function App(){console.info('pending-body');`;
    await update(src);
    await page.waitForFunction(() =>
      document.querySelector('#rich .markdown-interactive')?.shadowRoot?.querySelector('#preview')
    );
    await page.evaluate(
      () =>
        new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r)))
        )
    );
    await update(src + 'return <p>Complete</p>}', true);
    await expect(view).toHaveText('Complete');
    expect(messages).toEqual(['pending-body']);
  });
  test('React streaming retains state with a module constant passed as a primitive prop', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const src = `const start=4;function Card({value,label}){const [n,set]=React.useState(value);return <button onClick={()=>set(n+1)}>{label}:{n}</button>}render(<Card label="first" value={start}/>);`;
    await update(src);
    await view.getByText('first:4').click();
    await expect(view).toHaveText('first:5');
    await update(src + 'render(<Card label="last" value={start}/>);', true);
    await expect(view).toHaveText('last:5');
  });
  test('React waits for the end of a trailing initializer before running it', async ({ page }) => {
    const { view, update } = await livePreview(page);
    const calls: string[] = [];
    page.on('console', (m) => {
      if (m.text() === 'tail:run') calls.push(m.text());
    });
    const head = `function run(){console.info('tail:run');return 2}export default function App(){return <p>{typeof amount==='undefined'?'Ready':amount}</p>}`;
    await update(head);
    await expect(view).toHaveText('Ready');
    await update(head + '\nconst amount=run()');
    await page.waitForTimeout(350);
    await update(head + '\nconst amount=run()+1', true);
    await expect(view).toHaveText('3');
    expect(calls).toEqual(['tail:run']);
  });
  test('React streaming matches direct React DOM for focused child state and module references', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const prefix = `import * as React from 'react';const token={};function Field(){const [v,set]=React.useState('');return <input value={v} onChange={e=>set(e.target.value)}/>}
export default function Example(){const [n,set]=React.useState(0);const [saved]=React.useState(token);return <main><Field/><button onClick={()=>set(n+1)}>Count:{n}</button>`;
    const source = prefix + '<output>{String(token===saved)}</output></main>}';
    const control = await renderReference(page, source);
    for (const target of [control, view]) {
      if (target === view) await update(prefix);
      await target.getByRole('button').click();
      const field = target.getByRole('textbox');
      await field.fill('kept');
      if (target === view) await update(source, true);
      await expect(target.locator('output')).toHaveText('true');
      await expect(target.getByRole('button')).toHaveText('Count:1');
      await expect(field).toHaveValue('kept');
      await expect(field).toBeFocused();
    }
  });
  test('React previews keep new.target in the original render and event scopes', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const prefix = `export default function Example(){const [v,set]=React.useState('Ready');return <main><button onClick={()=>set(new.target===undefined?'Clicked':'Wrong')}>{v}</button>`;
    const src = prefix + '<p>{new.target===undefined?"Function":"Wrong"}</p></main>}';
    await update(prefix);
    await expect(view.getByRole('button')).toHaveText('Ready');
    await update(src, true);
    await expect(view.locator('p')).toHaveText('Function');
    await view.getByRole('button').click();
    await expect(view.getByRole('button')).toHaveText('Clicked');
  });
  test('React streaming crosses the dense JSX threshold without losing hook state or lexical values', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const head = `import * as React from 'react';const unit='kg';export default function Example(){const [v,set]=React.useState(3);const step=<button onClick={()=>set(n=>n+1)}>Add</button>;const label='量';return <main>{step}`;
    const item = '<span title="A &amp; B" data-row="reading">{label}:{v}{unit}</span>';
    const source = head + item.repeat(480) + '</main>}';
    const control = await renderReference(page, source);
    await update(head + item);
    for (const target of [control, view]) await target.getByRole('button').click();
    await expect(view.locator('span')).toHaveText('量:4kg');
    await update(head + item.repeat(270));
    await expect(view.locator('span')).toHaveCount(270);
    await expect(view.locator('span').last()).toHaveText('量:4kg');
    await update(source, true);
    for (const target of [control, view]) {
      const items = target.locator('[data-row=reading]');
      await expect(items).toHaveCount(480);
      await expect(items.last()).toHaveAttribute('title', 'A & B');
      await expect(items.last()).toHaveText('量:4kg');
      await target.getByRole('button').click();
      await expect(items.first()).toHaveText('量:5kg');
    }
    expect(await view.locator('main').innerHTML()).toEqual(
      await control.locator('main').innerHTML()
    );
  });
  test('React streaming renders compact returns before and after dense literal extraction', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const head =
      'function rows(){return[' +
      '1,'.repeat(1100) +
      ']}export default function App(){const [n,set]=React.useState(rows().length);return<><button onClick={()=>set(n+1)}>{n}</button>';
    await update(head);
    const button = view.getByRole('button');
    await expect(button).toHaveText('1100');
    await button.click();
    await update(head + '<strong>{n}</strong></>}', true);
    await expect(view.locator('strong')).toHaveText('1101');
    await button.click();
    await expect(view.locator('strong')).toHaveText('1102');
  });
  test('React streaming matches lexical writes through helpers and module functions', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const prefix = `function label(){return 'old'}function swap(){label=()=> 'new'}
    export default function Example({n=0}){function step(){n++}return <main><button onClick={e=>{step();swap();e.currentTarget.textContent=label()+n}}>Go</button>`;
    const source = prefix + '</main>}';
    const reference = await renderReference(page, source);
    await update(prefix);
    await expect(view.getByRole('button')).toBeVisible();
    await update(source, true);
    for (const target of [reference, view]) {
      const button = target.getByRole('button');
      await button.click();
      await expect(button).toHaveText('new1');
      await button.click();
      await expect(button).toHaveText('new2');
    }
  });
  for (const [marker, indent] of [
    ['~~~', ''],
    ['```', ''],
    ['~~~~~', '  '],
    ['````', '   ']
  ] as const) {
    test(`React keeps the live input when a ${marker} closing fence arrives in pieces`, async ({
      page
    }) => {
      const { view } = await livePreview(page);
      const send = (text: string, streaming = true) =>
        page.evaluate(([text, streaming]) => window.updateLiveInteractiveFixture(text, streaming), [
          text,
          streaming
        ] as const);
      const source = `export default function App(){const [n,set]=React.useState(0);return <div><button onClick={()=>set(n+1)}>Count:{n}</button><input/></div>}`;
      const head = marker + 'ui/tsx\n' + source;
      await send(head);
      await view.getByRole('button').click();
      const field = view.getByRole('textbox');
      await field.fill('retained');
      const original = await field.evaluateHandle((e: HTMLInputElement) => {
        e.setSelectionRange(1, 4);
        return e;
      });
      const block = page.locator('#rich [data-fence-preview="interactive"]');
      const code = block.locator('pre code');
      for (let i = indent.length + 1; i < indent.length + marker.length; i++) {
        const tail = (indent + marker).slice(0, i);
        await send(head + '\n' + tail);
        await expect.poll(() => code.textContent()).toBe(source + '\n' + tail);
      }
      await send(head + '\n' + indent + marker, marker[0] === '`');
      await expect(block).toHaveAttribute('data-fence-closed', '');
      await expect.poll(() => code.textContent()).toBe(source + '\n');
      await expect(field).toHaveValue('retained');
      await expect(field).toBeFocused();
      expect(
        await field.evaluate(
          (e: HTMLInputElement, original) => [e === original, e.selectionStart, e.selectionEnd],
          original
        )
      ).toEqual([true, 1, 4]);
      await view.getByRole('button').click();
      await expect(view.getByRole('button')).toHaveText('Count:2');
    });
  }
  test('React resets a pending fence when the closing line replaces rather than extends it', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const source = 'export default function App(){return <input/>}';
    await update(source);
    const field = view.getByRole('textbox');
    await field.fill('old');
    await update(source + '\n  ~~');
    await expect.poll(() => page.locator('#rich pre code').textContent()).toBe(source + '\n  ~~');
    await expect(field).toHaveValue('old');
    // The two leading spaces were removed. This is not an append.
    await update(source, true);
    await expect(field).toHaveValue('');
  });

  test('React restores a possible closing marker to the source when it becomes JSX text', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const head = 'export default function App(){return <div><input/><p>Start';
    await update(head);
    const field = view.getByRole('textbox');
    await field.fill('live');
    await update(head + '\n~~');
    await expect.poll(() => page.locator('#rich pre code').textContent()).toBe(head + '\n~~');
    const source = head + '\n~~more</p></div>}';
    await update(source);
    await expect(view.locator('p')).toHaveText('Start ~~more');
    await update(source, true);
    await expect(field).toHaveValue('live');
    await expect(field).toBeFocused();
    await expect.poll(() => page.locator('#rich pre code').textContent()).toBe(source + '\n');
  });
  test('React keeps a pending fence independent of edits to preceding prose', async ({ page }) => {
    const { view } = await livePreview(page);
    const send = (text: string) =>
      page.evaluate((text) => window.updateLiveInteractiveFixture(text, true), text);
    const fence = '\n\n~~~ui/tsx\nexport default function App(){return <input/>}\n~~';
    await send('Draft' + fence);
    const field = view.getByRole('textbox');
    await field.fill('local');
    await send('Revised introduction' + fence + '~\n\nAfter');
    await expect(page.locator('#rich [data-fence-closed]')).toHaveCount(1);
    await expect(field).toHaveValue('local');
    await expect(field).toBeFocused();
  });
  test('React exposes an unfinished closing line when a quoted stream stops', async ({ page }) => {
    const { view } = await livePreview(page);
    const source = 'export default function App(){return <input/>}';
    const reply = `> ~~~ui/tsx\r\n> ${source}\r\n> ~~`;
    const send = (open: boolean) =>
      page.evaluate(([text, open]) => window.updateLiveInteractiveFixture(text, open), [
        reply,
        open
      ] as const);
    await send(true);
    await expect(view.getByRole('textbox')).toBeVisible();
    await send(false);
    await expect(view).toHaveCount(0);
    const raw = page.locator('#rich blockquote pre code');
    await expect(raw).toBeVisible();
    expect(await raw.textContent()).toBe(source + '\n~~');
  });
  // @test-covers packages/markdown-preview/src/interactive/streaming-reveal.ts
  test('React streaming fades only appended text inside a stable paragraph', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const { view, update } = await livePreview(page);
    const start =
      'export default function App(){const [n,set]=React.useState("A");return <main><button onClick={()=>set(n+"B")}>{n}</button><p data-mar-batch="authored">First';
    await update(start);
    await page.locator('#rich [data-fence-ready] .markdown-interactive').waitFor();
    const p = view.locator('p');
    await expect(p).toHaveText('First');
    await p.scrollIntoViewIfNeeded();
    await expect(page.locator('#rich .markdown-interactive')).toHaveCSS('opacity', '1');
    const ink = await view.evaluateHandle((root) => {
      const seen: string[] = [];
      const observer = new MutationObserver(() => {
        for (const [key, h] of CSS.highlights)
          if (key.startsWith('mar-reply-batch'))
            for (const r of h) if (root.contains(r.startContainer)) seen.push(r.toString());
      });
      observer.observe(root, { childList: true, subtree: true, characterData: true });
      return seen;
    });
    await view.getByRole('button').click();
    await expect(view.getByRole('button')).toHaveText('AB');
    expect(await ink.jsonValue()).toEqual([]);
    await update(start + ' continues');
    await expect(p).toHaveText('First continues');
    await expect.poll(() => ink.jsonValue()).toEqual([' continues']);
    await update(start + ' continues here');
    await expect(p).toHaveText('First continues here');
    await expect.poll(() => ink.jsonValue()).toContain(' here');
    await expect(view.getByRole('button')).toHaveText('AB');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect
      .poll(() =>
        page.evaluate(() =>
          [...CSS.highlights.keys()].filter((k) => k.startsWith('mar-reply-batch'))
        )
      )
      .toEqual([]);
    await expect(p).toHaveAttribute('data-mar-batch', 'authored');
  });
  test('React reveals only new streaming groups in a live dashboard', async ({ page }, info) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.setViewportSize({ width: 390, height: 820 });
    const { view, update } = await livePreview(page);
    const start = `import {ResponsiveContainer, BarChart,Bar,XAxis} from 'recharts';
    export default function App(){const [open,set]=React.useState(false);return <main style={{minHeight:680}}><h2>Weekly activity</h2><label>Filter<input/></label><button onClick={()=>set(!open)}>Details</button>{open&&<p>Expanded</p>}`;
    await update(start);
    const holder = page.locator('#rich .markdown-interactive');
    await expect(view.getByRole('button')).toBeVisible();
    await holder.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
    await expect(holder).toHaveCSS('opacity', '1');
    const events = await view.evaluateHandle((root) => {
      const calls: { tag: string; id: string; duration: number; delay: number; from: string }[] =
        [];
      const original = Element.prototype.animate;
      Element.prototype.animate = function (...args) {
        const animation = original.apply(this, args);
        const effect = animation.effect as KeyframeEffect;
        if (root.contains(this))
          calls.push({
            tag: this.localName,
            id: this.id,
            duration: Number(effect.getTiming().duration),
            delay: Number(effect.getTiming().delay),
            from: String(effect.getKeyframes()[0]?.opacity)
          });
        return animation;
      };
      return calls;
    });
    const read = () => events.jsonValue();
    await view.getByRole('button').click();
    await expect(view.getByText('Expanded')).toBeVisible();
    const field = view.getByLabel('Filter');
    await field.fill('active');
    await view.evaluate((el) => el.scrollIntoView({ block: 'start' }));
    await expect(view).toBeInViewport({ ratio: 0.9 });
    const cards =
      start +
      `<section id="metrics"><strong>Active</strong><p>126</p></section><p id="note">Trend</p><aside style={{opacity:0.6}}>Draft</aside>`;
    await update(cards);
    await expect(view.locator('#note')).toBeVisible();
    await expect(view.locator('#note')).toBeInViewport();
    await expect.poll(read).toEqual(
      ['metrics', 'note'].map((id, i) => ({
        tag: i ? 'p' : 'section',
        id,
        duration: 360,
        delay: 24 * i,
        from: '0.2'
      }))
    );
    const chart =
      cards +
      `<ResponsiveContainer id="chart" width="100%" height={132}><BarChart data={[{name:'Mon',n:4},{name:'Tue',n:8}]}><XAxis dataKey="name"/><Bar dataKey="n" isAnimationActive={false}/></BarChart></ResponsiveContainer><table id="summary"><tbody><tr><td>First</td></tr>`;
    await update(chart);
    await expect(view.locator('.recharts-bar-rectangle')).toHaveCount(2);
    await expect(view.locator('#summary')).toBeVisible();
    expect((await read()).map((e) => e.id)).toEqual(['metrics', 'note', 'chart', 'summary']);
    await expect(view.locator('#summary')).toHaveCSS('opacity', '1');
    const rows = chart + `{Array.from({length:300},(_,i)=><tr key={i}><td>Row {i}</td></tr>)}`;
    await update(rows);
    await expect(view.getByRole('row')).toHaveCount(301);
    const added = (await read()).slice(4);
    expect(added.length).toBeGreaterThan(0);
    expect(added.length).toBeLessThanOrEqual(12);
    expect(added.every((x) => x.tag === 'tr')).toBe(true);
    expect(added.every((x, i) => x.delay === Math.min(96, 24 * i))).toBe(true);
    await expect(field).toBeFocused();
    await expect(field).toHaveValue('active');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect
      .poll(() =>
        view.evaluate(
          (root) =>
            root.getAnimations({ subtree: true }).filter((a) => a.id === 'mar-stream-reveal').length
        )
      )
      .toBe(0);
    await update(rows + '</tbody></table><footer>Finished</footer></main>}', true);
    await expect(view.getByText('Finished')).toBeAttached();
    expect(await read()).toHaveLength(4 + added.length);
    await holder.screenshot({
      path: info.outputPath('stream-dashboard.png'),
      animations: 'disabled'
    });
  });

  for (const late of [false, true]) {
    test(`React rechecks a visible stream when its final view is ${late ? 'deferred' : 'empty'}`, async ({
      page
    }) => {
      await page.clock.install();
      const { view, update } = await livePreview(page);
      const head = `function End(){const [ready,set]=React.useState(false);React.useEffect(()=>{const show=()=>set(true);document.addEventListener('finish-late',show);return ()=>document.removeEventListener('finish-late',show)},[]);return ready?<button onClick={()=>set(false)}>Loaded</button>:null}render(<p>Draft</p>);`;
      await update(head);
      await expect(view.getByText('Draft')).toBeVisible();
      const source = head + 'render(<End/>);';
      await update(source, true);
      await expect(view).toBeEmpty();
      await page.clock.fastForward(5000);
      await expect(page.locator('#rich pre')).toBeHidden();
      if (late) {
        await page.evaluate(() => document.dispatchEvent(new Event('finish-late')));
        await expect(view.getByRole('button')).toBeVisible();
        await view.getByRole('button').click();
        await expect(view).toBeEmpty();
      }
      await page.clock.fastForward(8000);
      if (late) {
        await expect(view).toHaveCount(1);
        await expect(page.locator('#rich pre')).toBeHidden();
      } else {
        await expect(page.locator('#rich pre')).toBeVisible();
        await expect(view).toHaveCount(0);
        expect(await page.locator('#rich pre code').textContent()).toBe(source + '\n');
      }
    });
  }
  test('React streaming fades a fresh final group without replaying prior nodes or author effects', async ({
    page
  }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const { view, update } = await livePreview(page);
    const start = `export default function App(){return <main><h2>Report</h2><input/>`;
    await update(start);
    await expect(view.locator('h2')).toBeVisible();
    await expect(page.locator('#rich .markdown-interactive')).toHaveCSS('opacity', '1');
    await view.scrollIntoViewIfNeeded();
    await expect(view).toBeInViewport();
    const sample = await view.evaluateHandle((root) => ({
      result: new Promise((resolve) => {
        const observer = new MutationObserver(() => {
          const section = root.querySelector('section');
          if (!section) return;
          observer.disconnect();
          const fades = root
            .getAnimations({ subtree: true })
            .filter((a) => a.id === 'mar-stream-reveal');
          const anim = fades[0];
          if (!anim) {
            resolve([]);
            return;
          }
          anim.pause();
          const positions = [0, 100, 360].map((time) => {
            anim.currentTime = time;
            return Number(getComputedStyle(section).opacity);
          });
          resolve([fades.length, ...positions]);
          anim.finish();
        });
        observer.observe(root, { subtree: true, childList: true });
      })
    }));
    await update(
      start +
        `<style>{'@keyframes pulse {to{color:red}}'}</style><p style={{animation:'pulse 3s infinite'}}>Live</p><section><strong>Added</strong><p>Detail</p></section></main>}`,
      true
    );
    await expect(view.getByText('Added')).toBeVisible();
    const values = (await sample.evaluate((s) => s.result)) as number[];
    expect(values[0]).toBe(1);
    expect(values[1]).toBeCloseTo(0.2);
    expect(values[2]).toBeGreaterThan(0.44);
    expect(values[2]).toBeLessThan(0.5);
    expect(values[3]).toBe(1);
    await expect(view.getByText('Live')).toHaveCSS('animation-name', 'pulse');
  });
  for (const initial of ['reduce', 'no-preference'] as const) {
    test(`React never replays the first frame after changing motion preferences from ${initial}`, async ({
      page
    }) => {
      await page.emulateMedia({ reducedMotion: initial });
      const { view, update } = await livePreview(page);
      const starts = await page.evaluateHandle(() => {
        const events: number[] = [];
        document.addEventListener('animationstart', (e) => {
          if (e.target instanceof HTMLElement && e.target.matches('.markdown-interactive'))
            events.push(
              e.target.getAnimations()[0]?.effect?.getComputedTiming().duration as number
            );
        });
        return events;
      });
      await update('export default function App(){return <main><input/>');
      const field = view.getByRole('textbox');
      await field.fill('draft');
      const holder = page.locator('#rich .markdown-interactive');
      await holder.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
      const expected = initial === 'reduce' ? [] : [360];
      expect(await starts.jsonValue()).toEqual(expected);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await expect(holder).toHaveCSS('animation-name', 'none');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.evaluate(
        () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      );
      expect(await starts.jsonValue()).toEqual(expected);
      await expect(field).toBeFocused();
      await expect(field).toHaveValue('draft');
    });
  }

  test('React images keep authored dimensions and a quiet placeholder until ready', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const gate = Promise.withResolvers<void>();
    await page.route('**/landscape.svg', async (route) => {
      await gate.promise;
      await route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"/>'
      });
    });
    try {
      await update(
        'export default function Demo(){return <div><img width="144" height="81" alt="Lake" src="/landscape.svg"/><p>Caption</p></div>}',
        true
      );
      const image = view.getByRole('img');
      await expect(image).toBeVisible({ timeout: 15000 });
      const bounds = await image.boundingBox();
      expect(bounds!.width).toBeCloseTo(144, 2);
      expect(bounds!.height).toBeCloseTo(81, 2);
      await expect(image).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      gate.resolve();
      await expect(image).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      expect(await image.boundingBox()).toEqual(bounds);
    } finally {
      gate.resolve();
    }
  });

  test('React keeps a decoded image visible when dimensions arrive later', async ({ page }) => {
    const { view, update } = await livePreview(page);
    await update(
      `export default function Demo(){const [sized,set]=React.useState(false);return <section><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" alt="Dot" width={sized?96:undefined} height={sized?96:undefined}/><button onClick={()=>set(true)}>Resize</button></section>}`,
      true
    );
    const image = view.getByRole('img');
    await expect
      .poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth), { timeout: 15000 })
      .toBe(1);
    await view.getByRole('button').click();
    await expect(image).toHaveCSS('width', '96px');
    await expect(image).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)', { timeout: 1000 });
    await expect(image).toHaveCSS('opacity', '1');
  });

  test('React layers the first composite card without fading the holder or blocking interaction', async ({
    page
  }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const { view, update } = await livePreview(page);
    const starts = await page.evaluateHandle(() => {
      const events: [string, number][] = [];
      const animate = Element.prototype.animate;
      Element.prototype.animate = function (...args) {
        const a = animate.apply(this, args);
        if (a.id === 'mar-stream-reveal')
          events.push([this.localName, Number(a.effect!.getTiming().delay)]);
        return a;
      };
      return events;
    });
    const source =
      'export default function Demo(){const [n,set]=React.useState(0);return <section><h3>Today</h3><aside style={{visibility:"hidden"}}>Reserved</aside><p>Count: {n}</p><button onClick={()=>set(n+1)}>Add</button><footer style={{marginTop:1800}}>Below</footer>';
    await update(source);
    await expect(view.getByText('Today')).toBeVisible();
    expect(await starts.jsonValue()).toEqual([
      ['h3', 0],
      ['p', 24],
      ['button', 48]
    ]);
    await expect(page.locator('#rich .markdown-interactive')).toHaveCSS('opacity', '1');
    await view.getByRole('button').click();
    await update(source + '<small>Done</small></section>}', true);
    await expect(view.getByText('Count: 1')).toBeVisible();
  });

  test('React groups rapid insertions into the ongoing first reveal', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const { view, update } = await livePreview(page);
    await page.addStyleTag({
      content: '.markdown-interactive {animation-play-state:paused !important}'
    });
    const prefix = 'export default function App(){return <main><h2>Header</h2>';
    await update(prefix);
    await view.scrollIntoViewIfNeeded();
    const holder = page.locator('#rich .markdown-interactive');
    await expect(holder).toHaveCSS('opacity', '0.2');
    const count = await view.evaluateHandle((root) => {
      const calls: string[] = [];
      const animate = Element.prototype.animate;
      Element.prototype.animate = function (...args) {
        if (root.contains(this)) calls.push(this.localName);
        return animate.apply(this, args);
      };
      return calls;
    });
    await view.evaluate(
      (el) =>
        new Promise<void>((resolve) => {
          const io = new IntersectionObserver((entries) => {
            if (entries.some((e) => e.isIntersecting)) {
              io.disconnect();
              resolve();
            }
          });
          io.observe(el);
        })
    );
    await update(prefix + '<section>First wave</section>');
    await expect(view.locator('section')).toBeAttached();
    expect(await count.jsonValue()).toEqual([]);
    // A commit can land after the last painted frame but before animationend
    // reaches the holder. Keep cleanup pending to exercise that ordering.
    await holder.evaluate((el) => {
      el.addEventListener('animationend', (event) => event.stopImmediatePropagation(), {
        capture: true,
        once: true
      });
      el.getAnimations()[0]!.finish();
    });
    await expect(holder).toHaveCSS('opacity', '1');
    await update(prefix + '<section>First wave</section><p>Next wave</p></main>}', true);
    await expect(view.locator('p')).toBeVisible();
    await expect.poll(() => count.jsonValue()).toEqual(['p']);
  });
  test('React cancels the initial reveal without replaying it or disabling future additions', async ({
    page
  }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const { view, update } = await livePreview(page);
    await page.addStyleTag({
      content: '.markdown-interactive { animation-play-state:paused !important }'
    });
    const start = 'export default function App(){return <section><button>Start</button>';
    await update(start);
    await view.getByRole('button').click();
    const holder = page.locator('#rich .markdown-interactive');
    await expect(holder).toHaveCSS('opacity', '0.2');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(holder).toHaveCSS('opacity', '1');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await expect(holder).toHaveCSS('animation-name', 'none');
    const effects = await view.evaluateHandle((root) => {
      const seen: string[] = [];
      const observer = new MutationObserver(() => {
        for (const animation of root.getAnimations({ subtree: true }))
          if (animation.id === 'mar-stream-reveal') {
            seen.push(animation.id);
            animation.pause();
          }
      });
      observer.observe(root, { childList: true, subtree: true });
      return seen;
    });
    await update(start + '<p>Continue</p></section>}', true);
    await expect.poll(() => effects.jsonValue()).toEqual(['mar-stream-reveal']);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(view.locator('p')).toHaveCSS('opacity', '1');
    await expect(view.getByRole('button')).toBeFocused();
  });

  for (const [tag, markup] of [
    ['button', '<section hidden><button>Unavailable</button></section>'],
    ['table', '<table hidden><tbody><tr><td>Unavailable</td></tr></tbody></table>']
  ] as const)
    test(`React falls back if the final content stays hidden after a visible draft: ${tag}`, async ({
      page
    }) => {
      await page.clock.install();
      const { view, update } = await livePreview(page);
      const head = 'render(<p>Draft</p>);';
      await update(head);
      await expect(view.getByText('Draft')).toBeVisible();
      const source = head + `render(${markup});`;
      await update(source, true);
      await expect(view.locator(tag)).toBeAttached();
      await expect(view.locator(tag)).toBeHidden();
      await page.clock.fastForward(12001);
      await expect(page.locator('#rich pre')).toBeVisible();
      expect(await page.locator('#rich pre code').textContent()).toBe(source + '\n');
    });
  test('React streaming skips clipped additions inside a visible scrolling preview', async ({
    page
  }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const { view, update } = await livePreview(page);
    const head =
      'export default function App(){return <main style={{paddingBottom:180}}><input/><div style={{height:1500}}>Long report</div>';
    await update(head);
    const input = view.getByRole('textbox');
    await input.fill('keep');
    await expect(page.locator('#rich .markdown-interactive')).toHaveCSS('opacity', '1');
    await input.scrollIntoViewIfNeeded();
    await expect(input).toBeInViewport();
    const effects = await view.evaluateHandle((root) => {
      const ids: string[] = [];
      const observer = new MutationObserver(() => {
        for (const a of root.getAnimations({ subtree: true }))
          if (a.id === 'mar-stream-reveal')
            ids.push(((a.effect as KeyframeEffect).target as HTMLElement).id);
      });
      observer.observe(root, { childList: true, subtree: true });
      return ids;
    });
    const next = head + '<section id="below">Below</section>';
    await update(next);
    await expect(view.locator('#below')).toBeAttached();
    await expect(view.locator('#below')).not.toBeInViewport();
    await view.locator('#below').scrollIntoViewIfNeeded();
    await expect(view.locator('#below')).toBeInViewport();
    await update(next + '<p id="shown">Shown</p></main>}', true);
    await expect(view.locator('#shown')).toBeInViewport();
    await expect.poll(() => effects.jsonValue()).toEqual(['shown']);
    await expect(input).toHaveValue('keep');
  });
  test('React skips the shared runtime for empty and unfinished historical fences', async ({
    page
  }) => {
    const requests: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('mar-interactive-preview-runtime')) requests.push(r.url());
    });
    const { view, update } = await livePreview(page);
    await page.evaluate(() =>
      window.updateLiveInteractiveFixture(
        '~~~ui/tsx\n  \n~~~\n\n~~~ui/tsx\nexport default () => <p>Unfinished</p>',
        false
      )
    );
    await expect(page.locator('#rich [data-fence-failed] pre')).toHaveCount(2);
    await expect(page.locator('#rich pre').last()).toBeVisible();
    expect(requests).toEqual([]);
    await update('export default () => <p>Ready</p>', true);
    await expect(view).toHaveText('Ready');
    expect(requests).toHaveLength(1);
  });
  test('React shares one lazy runtime across text and Lucide previews', async ({ page }) => {
    const chunks: string[] = [];
    page.on('request', (request) => {
      if (/mar-interactive-preview-runtime|mar-preview-icons/.test(request.url()))
        chunks.push(request.url());
    });
    const { view, update } = await livePreview(page);
    expect(chunks).toEqual([]);
    await update('export default function App(){return <b>Text</b>}');
    await expect(view.getByText('Text')).toBeVisible();
    expect(chunks).toHaveLength(1);
    const start = `import { Search as Find, Plus, Download, Settings } from 'lucide-react';export default function App(){return <main><button><Find size={18} strokeWidth={3} aria-label="Search"/></button><Plus/><Download/><Settings/>`;
    await update(start);
    const icon = view.locator('svg[aria-label="Search"]');
    await expect(icon).toHaveAttribute('width', '18');
    await expect(icon).toHaveAttribute('stroke-width', '3');
    await expect(icon).toHaveAttribute('stroke', 'currentColor');
    const before = await icon.elementHandle();
    await update(start + '<input/></main>}', true);
    await expect(view.getByRole('textbox')).toBeVisible();
    expect(await icon.evaluate((el, old) => el === old, before)).toBe(true);
    await expect(view.locator('svg')).toHaveCount(4);
    await page.evaluate(
      (source) =>
        window.updateLiveInteractiveFixture(
          [
            '~~~ui/tsx',
            source,
            '~~~',
            '',
            '~~~ui/tsx',
            "export {Plus as default} from 'lucide-react';",
            '~~~'
          ].join('\n'),
          false
        ),
      start + '<input/></main>}'
    );
    await expect(view).toHaveCount(2);
    await expect(view.last().locator('svg')).toBeVisible();
    expect(chunks).toHaveLength(1);
  });
  test('React falls back to original source for an unknown icon', async ({ page }) => {
    const { update } = await livePreview(page);
    const source = `import { NoSuchIconHere } from 'lucide-react';export default ()=> <NoSuchIconHere/>`;
    await update(source, true);
    await expect(page.locator('#rich pre code')).toHaveText(source);
  });
  test('Standard composed charts preserve stacked negative data, dual axes and custom tooltip', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    await update(
      `import {ResponsiveContainer,ComposedChart,Bar,Line,Tooltip,YAxis,XAxis,CartesianGrid} from 'recharts';
    export default function Trend(){return <ResponsiveContainer width="100%" height={260}><ComposedChart stackOffset="sign" data={[{x:'Feb',a:-10,b:-5,c:80},{x:'Mar',a:3,b:7,c:90}]}>
      <XAxis dataKey="x"/><YAxis yAxisId="amount"/><YAxis yAxisId="percent" orientation="right"/><CartesianGrid stroke="#123456"/>
      <Bar dataKey="a" stackId="total" yAxisId="amount" isAnimationActive={false}/><Bar dataKey="b" stackId="total" yAxisId="amount" isAnimationActive={false}/>
      <Line dataKey="c" yAxisId="percent" stroke="#219966" isAnimationActive={false}/><Tooltip content={({active,payload})=>active?<output>Delta: {payload[0]?.value}</output>:null}/>
    </ComposedChart></ResponsiveContainer>}`,
      true
    );
    const bars = view.locator('.recharts-bar-rectangle path');
    await expect(bars).toHaveCount(4);
    await expect(view.locator('.recharts-yAxis-tick-labels')).toHaveCount(2);
    await expect(view.locator('.recharts-cartesian-grid line').first()).toHaveCSS(
      'stroke',
      'rgb(18, 52, 86)'
    );
    await expect(view.locator('.recharts-line-curve')).toHaveCSS('stroke', 'rgb(33, 153, 102)');
    await bars.first().hover();
    await expect(view.locator('output')).toHaveText('Delta: -10');
  });
  test('React keeps input state when a later revision uses an icon', async ({ page }) => {
    const { view, update } = await livePreview(page);
    const prefix =
      "import {Search,LucideProps} from 'lucide-react';export default function App(props:LucideProps){return <main><input/>";
    await update(prefix);
    const field = view.getByRole('textbox');
    await field.fill('draft');
    await update(prefix + '<Search/></main>}', true);
    await expect(view.locator('svg')).toBeVisible();
    await expect(field).toHaveValue('draft');
    await expect(field).toBeFocused();
  });
  test('React resolves a static icon re-export on a cold page', async ({ page }) => {
    const { view, update } = await livePreview(page);
    await update("export { Search as default } from 'lucide-react';", true);
    await expect(view.locator('svg')).toBeVisible();
  });
  test('React preserves source when the shared preview runtime cannot load', async ({ page }) => {
    const { update } = await livePreview(page);
    await page.route(
      (url) => url.href.includes('mar-interactive-preview-runtime'),
      (route) => route.abort()
    );
    const source = "import {Search} from 'lucide-react';export default ()=> <Search/>";
    await update(source, true);
    await expect(page.locator('#rich [data-fence-failed] pre code')).toHaveText(source);
    await expect(page.locator('#rich pre')).toBeVisible();
  });
  async function holdRuntime(page: Page) {
    const request = page.waitForRequest((r) => r.url().includes('mar-interactive-preview-runtime'));
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      (url) => url.href.includes('mar-interactive-preview-runtime'),
      async (route) => {
        await hold;
        await route.continue();
      }
    );
    return { request, release };
  }
  test('React restores unfinished source when a pending first load is superseded', async ({
    page
  }) => {
    const { view, update } = await livePreview(page);
    const unfinished = () =>
      page.evaluate(() => window.updateLiveInteractiveFixture('~~~ui/tsx\nunfinished', false));
    await unfinished();
    const pre = page.locator('#rich pre');
    await expect(pre).toBeVisible();
    const { request, release } = await holdRuntime(page);
    try {
      await update('export default ()=> <p>Temporary</p>', true);
      await request;
      await unfinished();
      await expect(pre).toHaveText('unfinished');
      await expect(pre).toBeVisible();
    } finally {
      release();
    }
    await update('export default ()=> <p>Latest</p>', true);
    await expect(view).toHaveText('Latest');
  });
  test('React uses the latest source when the shared preview runtime arrives', async ({ page }) => {
    const { view, update } = await livePreview(page);
    const { request, release } = await holdRuntime(page);
    try {
      await update(
        "import {Search} from 'lucide-react';export default function App(){return <Search/>}"
      );
      await request;
      await update('export default function App(){return <input aria-label="Replacement"/>}', true);
    } finally {
      release();
    }
    await expect(view.getByLabel('Replacement')).toBeVisible();
    await expect(view.locator('svg')).toHaveCount(0);
  });
  for (const theme of ['daylight', 'dark'])
    test(`Native forms use host colors and remain overridable in ${theme}`, async ({
      page
    }, info) => {
      await page.goto(`${fixtureUrl()}?live-interactive&chart-style&theme=${theme}`);
      await page.waitForFunction(() => typeof window.updateLiveInteractiveFixture === 'function');
      await page.evaluate(() =>
        window.updateLiveInteractiveFixture(
          [
            '~~~ui/tsx',
            'export default function App(){return <form><fieldset><legend>Delivery preferences</legend><label>Recipient<input required /></label><label>Method<select><option>Standard</option><option>Express</option></select></label><label>Notes<textarea defaultValue="Call before delivery"/></label><label><input type="checkbox"/> Email updates</label><label><input type="checkbox" role="switch"/> Reminder</label><label>Level<input type="range" defaultValue={40}/></label></fieldset><details><summary>Progress</summary><progress max={10} value={3}/><meter min={0} max={5} value={3}/></details><button type="button" onClick={e=>e.currentTarget.nextSibling.showModal()}>Review</button><dialog><button formMethod="dialog">Close</button></dialog><button disabled>Submit</button></form>}',
            '~~~'
          ].join('\n'),
          false
        )
      );
      const root = page.locator('#rich .markdown-interactive #preview');
      const field = root.getByLabel('Recipient');
      await field.fill('Example');
      await expect(root).toHaveCSS('color-scheme', theme === 'dark' ? 'dark' : 'light');
      await expect(field).toHaveCSS(
        'color',
        await root.evaluate((el) => getComputedStyle(el).color)
      );
      await field.press('Tab');
      await expect(root.getByRole('combobox')).toBeFocused();
      const reminder = root.getByRole('switch', { name: 'Reminder' });
      await reminder.press('Space');
      await expect(reminder).toBeChecked();
      await page.keyboard.press('Tab');
      const level = root.getByRole('slider', { name: 'Level' });
      await expect(level).toBeFocused();
      await expect(level).toHaveCSS('outline-style', 'solid');
      await level.press('ArrowRight');
      await expect(level).toHaveValue('41');
      await root.getByText('Progress').click();
      await expect(root.locator('progress')).toBeVisible();
      await root.getByText('Review').click();
      await expect(root.getByRole('dialog')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(root.getByText('Review')).toBeFocused();
      for (const width of [320, 390, 768, 1280]) {
        await page.setViewportSize({ width, height: 850 });
        await expect
          .poll(() => root.evaluate((el) => el.scrollWidth - el.clientWidth))
          .toBeLessThanOrEqual(1);
        await root.screenshot({ path: info.outputPath(`native-${theme}-${width}.png`) });
      }
      await root.evaluate((el) => {
        const style = document.createElement('style');
        style.textContent = 'input{color:rgb(101, 51, 171);border-radius:0}';
        el.append(style);
      });
      await expect(field).toHaveCSS('color', 'rgb(101, 51, 171)');
      await expect(field).toHaveCSS('border-radius', '0px');
    });
}
