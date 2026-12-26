// Run only while the owning journey's isolated fixture is alive. Use a fresh
// process per block: the FFI loader caches the first native library it loads.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

export async function benchmarkDesktop(title, env = process.env) {
  const output = env.MAR_CUA_BENCHMARK;
  if (!output) return;
  const roots = { candidate: env.MAR_TEST_COMPUTER_USE_RUNTIME, baseline: env.MAR_CUA_BASELINE };
  const order = roots.baseline
    ? [
        'baseline',
        'candidate',
        'candidate',
        'baseline',
        'baseline',
        'candidate',
        'candidate',
        'baseline'
      ]
    : Array(4).fill('candidate');
  const blocks = [];
  for (const [index, label] of order.entries()) {
    const path = join(output, `samples-${index}.json`);
    await promisify(execFile)(
      process.execPath,
      [join(import.meta.dirname, 'computer-use-samples.mjs'), roots[label], title, path],
      { env, timeout: 60000, killSignal: 'SIGKILL' }
    );
    const block = JSON.parse(await readFile(path, 'utf8'));
    if (index) {
      assert.deepEqual(block.screen, blocks[0].screen, 'Different desktop sizes');
      assert.deepEqual(Object.keys(block.samples), Object.keys(blocks[0].samples));
    }
    blocks.push({ label, ...block });
  }
  const metrics = {};
  for (const scenario of Object.keys(blocks[0].samples)) {
    const row = {};
    for (const label of new Set(order)) {
      const ms = blocks
        .filter((b) => b.label === label)
        .flatMap((b) => b.samples[scenario])
        .sort((a, b) => a - b);
      assert.equal(ms.length, 80);
      assert(ms.every((x) => Number.isFinite(x) && x > 0));
      row[label] = {
        n: ms.length,
        p50: (ms[ms.length / 2 - 1] + ms[ms.length / 2]) / 2,
        p95: ms[Math.ceil(ms.length * 0.95) - 1]
      };
    }
    if (row.baseline)
      row.changePercent = Object.fromEntries(
        ['p50', 'p95'].map((k) => [k, 100 * (row.candidate[k] / row.baseline[k] - 1)])
      );
    metrics[scenario] = row;
  }
  console.table(
    Object.entries(metrics).map(([scenario, r]) => ({
      scenario,
      p50: r.candidate.p50.toFixed(2),
      p95: r.candidate.p95.toFixed(2),
      'p50 %': r.changePercent?.p50.toFixed(1),
      'p95 %': r.changePercent?.p95.toFixed(1)
    }))
  );
  await writeFile(
    join(output, 'benchmark.json'),
    JSON.stringify({ unit: 'ms', warmupsPerBlock: 4, metrics, blocks }, null, 2)
  );
}
