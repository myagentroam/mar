// Run only against trusted local artifacts. This drives the public mount API in
// fresh offline pages; no compiler or private React instrumentation is shipped.
import { chromium } from '@playwright/test';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { markdownPreviewRuntimePlugin } from './preview-runtime.ts';

const run = process.env.MAR_TEST_RUN_ID;
if (!run || !/^[a-zA-Z0-9_-]+$/.test(run)) throw Error('Set a unique MAR_TEST_RUN_ID');
const directory = resolve(import.meta.dirname, '../../../test/runs', run);
await mkdir(directory, { recursive: true });
const plugin = markdownPreviewRuntimePlugin();
const id = plugin.resolveId('virtual:mar-interactive-preview-runtime');
const { code } = await plugin.load.call({ addWatchFile() {} }, id);
await writeFile(resolve(directory, 'runtime.js'), code, { flag: 'wx' }).catch(async (e) => {
  if (e.code !== 'EEXIST' || (await readFile(resolve(directory, 'runtime.js'), 'utf8')) !== code)
    throw e;
});
const reference = process.argv[2] ? await readFile(process.argv[2], 'utf8') : null;
// Stage the artifact once, outside timed browser work. Passing megabytes of
// JS through the debugging protocol for each run distorts both heap and CPU.
const pages = {};
for (const [label, artifact] of Object.entries({ candidate: code, baseline: reference })) {
  if (!artifact) continue;
  const file = resolve(directory, label + '.html');
  await writeFile(
    file,
    `<!doctype html><meta charset="utf-8"><body><script type="application/octet-stream">${Buffer.from(artifact).toString('base64')}</script>`
  );
  pages[label] = pathToFileURL(file).href;
}
const cycles = Number(process.env.REPLAYS ?? 1);
const sizes = [1000, 5000, 10000, 20000, 48000];
const cases = [
  ...sizes.map((n) => ['nodes', n, 1]),
  ...sizes.slice(-2).map((n) => ['data', n, 1]),
  ...['nodes', 'history'].flatMap((k) => [4, 12].map((n) => [k, 5000, n]))
];
const match = process.env.SCENARIO ? new RegExp(process.env.SCENARIO) : /.*/;
const selected = cases.filter((c) => match.test(c.join('-')));
if (!selected.length || !Number.isInteger(cycles) || cycles < 1)
  throw Error('Empty replay selection');

function stream({ kind, size, blocks }) {
  const data = kind === 'data';
  const head = data ? 'const rows=[' : 'export default function App(){return <div><b>Start</b>';
  const item = data ? '{v:12345},' : '<i>123</i>';
  const tail = data
    ? '];export default function App(){return <div>{rows.length}</div>}'
    : '<em>Done</em></div>}';
  const count = Math.floor((size - head.length - tail.length) / item.length);
  const text = (head + item.repeat(count)).padEnd(size - tail.length) + tail;
  const snapshots =
    kind === 'history'
      ? []
      : [
          [0, Math.floor(count / 10)],
          [70, Math.ceil(count / 2)]
        ].map(([at, n]) => ({
          at,
          source: text.slice(0, head.length + n * item.length),
          final: false
        }));
  snapshots.push({ at: kind === 'history' ? 0 : 240, source: text, final: true });
  return { data, count, blocks, snapshots };
}

async function replay({ data, count, blocks, snapshots }) {
  const entries = [];
  const observer = new PerformanceObserver((list) => entries.push(...list.getEntries()));
  observer.observe({ type: 'longtask' });
  const frames = [],
    times = [],
    arrivals = [];
  let failed = false,
    peak = 0;
  const samples = [];
  const start = performance.now();
  for (let i = 0; i < blocks; i++) {
    const el = document.body.appendChild(document.createElement('div'));
    const view = window.mount(
      el,
      () => {},
      () => {
        failed = true;
      }
    );
    samples.push({ el, view });
  }
  const nextFrame = () => new Promise((r) => requestAnimationFrame(r));
  let observing = true;
  function sample() {
    const now = performance.now() - start;
    frames.push(now);
    peak = Math.max(peak, performance.memory.usedJSHeapSize);
    const reached = samples.every(({ el }) => {
      const root = el.shadowRoot;
      if (data) return root.textContent === String(count);
      const first = root.querySelector('b');
      return first && first.getBoundingClientRect().height > 0;
    });
    if (reached) {
      times[0] ??= now;
      if (
        !data &&
        samples.every(
          ({ el }) =>
            el.shadowRoot.querySelector('b').parentElement.childElementCount >=
            Math.ceil(count / 2) + 1
        )
      )
        times[1] ??= now;
      if (
        data ||
        samples.every(({ el }) => el.shadowRoot.querySelector('em')?.textContent === 'Done')
      )
        times[2] ??= now;
    }
    if (observing) requestAnimationFrame(sample);
  }
  sample();
  try {
    for (const { at, source, final } of snapshots) {
      const gap = start + at - performance.now();
      if (gap > 0) await new Promise((resolve) => setTimeout(resolve, gap));
      arrivals.push(performance.now() - start);
      for (const { view } of samples) view.update(source, final, false, 'Sample');
    }
    while (!failed && !times[2] && performance.now() - start < 5000) await nextFrame();
    if (
      failed ||
      !times[2] ||
      !samples.every(({ el }) => data || el.shadowRoot.querySelectorAll('i').length === count)
    )
      throw Error('Missing or incorrect final frame');
    await nextFrame();
    await nextFrame();
    const intervals = frames.slice(1).map((t, i) => t - frames[i]);
    return {
      arrivals,
      first: times[0],
      mid: times[1],
      done: times[2],
      peak,
      frames: intervals.length,
      slow: intervals.filter((t) => t > 25).length,
      block: [...entries, ...observer.takeRecords()].reduce(
        (sum, e) => sum + Math.max(0, e.duration - 50),
        0
      )
    };
  } finally {
    observing = false;
    observer.disconnect();
    for (const { el, view } of samples) {
      view.dispose();
      el.remove();
    }
  }
}

async function measure(browser, label, scenario) {
  const page = await browser.newPage({ offline: true });
  try {
    const session = await page.context().newCDPSession(page);
    await session.send('Performance.enable', { timeDomain: 'threadTicks' });
    const ticks = async () =>
      (await session.send('Performance.getMetrics')).metrics.find((m) => m.name === 'TaskDuration')
        .value;
    await page.goto(pages[label]);
    const load = await page.evaluate(async () => {
      const script = document.scripts[0];
      const code = Uint8Array.fromBase64(script.textContent);
      script.remove();
      const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      const start = performance.now();
      try {
        window.mount = (await import(url)).mountPreview;
        return performance.now() - start;
      } finally {
        URL.revokeObjectURL(url);
      }
    });
    const before = await ticks();
    const trial = page.evaluate(replay, scenario);
    // Real key dispatch during compilation. Measure dispatch acknowledgement
    // separately from rAF-based visual milestones and from renderer CPU ticks.
    await new Promise((resolve) => setTimeout(resolve, 10));
    const sent = performance.now();
    await page.keyboard.press('Shift');
    const key = performance.now() - sent;
    const result = await trial;
    return { ...result, load, key, cpu: 1000 * ((await ticks()) - before) };
  } finally {
    await page.close();
  }
}
const fingerprint = createHash('sha256')
  .update(code)
  .update(reference ?? '')
  .update(await readFile(import.meta.filename))
  .digest('hex');
const browser = await chromium.launch({ args: ['--enable-precise-memory-info'] });
try {
  for (const [kind, size, blocks] of selected) {
    const name = [kind, size, blocks].join('-');
    const scenario = stream({ kind, size, blocks });
    const results = resolve(directory, name + '.json');
    const summary = {
      name,
      cycles,
      chromium: browser.version(),
      fingerprint,
      gzip: gzipSync(code).length,
      pairs: []
    };
    // A stopped browser can leave a long run partially complete. Only resume
    // whole AB pairs with the same artifacts, browser, driver and workload.
    const saved = await readFile(results, 'utf8').catch((e) => {
      if (e.code !== 'ENOENT') throw e;
    });
    if (saved) {
      const prev = JSON.parse(saved);
      if (
        prev.name !== name ||
        prev.fingerprint !== fingerprint ||
        prev.chromium !== summary.chromium ||
        prev.cycles !== cycles ||
        prev.pairs.length > cycles
      )
        throw Error('New build or configuration: choose a new run ID');
      summary.pairs = prev.pairs;
    }
    const { pairs } = summary;
    for (let i = pairs.length; i < cycles; i++) {
      const pair = {};
      const order = reference ? ['baseline', 'candidate'] : ['candidate'];
      if (i % 2) order.reverse();
      for (const label of order) pair[label] = await measure(browser, label, scenario);
      pairs.push(pair);
      await writeFile(results + '.tmp', JSON.stringify(summary));
      await rename(results + '.tmp', results);
      if ((i + 1) % 10 === 0) console.log(name, i + 1, 'pairs completed');
    }

    console.log(name, cycles, reference ? 'paired runs:' : 'runs:', JSON.stringify(pairs.at(-1)));
  }
} finally {
  await browser.close();
}
