// Compare independent, complete replay pairs, never individual animation frames.
// Supply one result file per batch for a single scenario.
import { readFile } from 'node:fs/promises';

const inputs = process.argv.slice(2);
if (!inputs.length) throw Error('Pass distinct result files for one scenario');
const batches = await Promise.all(
  inputs.map(async (path) => JSON.parse(await readFile(path, 'utf8')))
);
// Paths are not evidence of independent runs: aliases, copies and resumed
// batches can contain exactly the same observations.
const { name, fingerprint, chromium } = batches[0];
const seen = new Set();
for (const batch of batches) {
  if (
    batch.name !== name ||
    batch.fingerprint !== fingerprint ||
    !fingerprint ||
    !chromium ||
    batch.chromium !== chromium
  )
    throw Error('Incompatible replay inputs');
  if (
    !batch.pairs.length ||
    batch.pairs.length !== batch.cycles ||
    batch.pairs.some((p) => !p.baseline || !p.candidate)
  )
    throw Error('Incomplete comparison');
  for (const { baseline, candidate } of batch.pairs) {
    const pair = JSON.stringify([baseline, candidate]);
    if (seen.has(pair)) throw Error('Repeated replay pair');
    seen.add(pair);
    for (const { frames, slow, first, mid, done } of [baseline, candidate]) {
      // Validate raw samples before subtracting scheduled times: null would
      // otherwise become a negative latency and look like an improvement.
      const times = name.startsWith('nodes-') ? [first, mid, done] : [first, done];
      if (
        times.some(
          (time, i) => !Number.isFinite(time) || time < 0 || (i > 0 && time < times[i - 1])
        )
      )
        throw Error('Invalid replay milestones');
      if (
        !Number.isInteger(frames) ||
        frames <= 0 ||
        !Number.isInteger(slow) ||
        slow < 0 ||
        slow > frames
      )
        throw Error('Invalid frame counters');
    }
  }
}
const groups = batches.map((b) => b.pairs);
const pairs = groups.flat();
const [kind, size, blocks] = name.split('-');
const concurrent = Number(blocks) > 1;
const heavy = Number(size) >= 20000;
const progressive = kind === 'nodes' && Number(size) >= 10000;
const metrics = {
  first: 0.95,
  done: 0.95,
  peak: 0.95,
  load: 0.95,
  key: 0.95,
  cpu: 0.5,
  block: 0.5,
  slow: 0.95
};
if (progressive) metrics.visible = 0.95;
function quantile(values, q) {
  return values.sort((a, b) => a - b)[Math.ceil(q * values.length) - 1];
}
function measure(rows, label, key) {
  const samples = rows.map((r) => r[label]);
  if (key === 'slow')
    return samples.reduce((n, r) => n + r.slow, 0) / samples.reduce((n, r) => n + r.frames, 0);
  const values =
    key === 'visible'
      ? samples.flatMap((r) => [r.first, r.mid - 70, r.done - 240])
      : samples.map((r) => r[key]);
  if (!values.every(Number.isFinite)) throw Error(`Missing ${key} milestone`);
  return quantile(values, metrics[key]);
}
let seed = 2026;
function draw(group) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return group[Math.floor((seed / 2 ** 32) * group.length)];
}
function delta(rows, key) {
  const old = measure(rows, 'baseline', key),
    value = measure(rows, 'candidate', key);
  return old === 0 ? (value === 0 ? 0 : -Infinity) : 1 - value / old;
}
const goals = { first: -0.05, done: -0.05, peak: -0.05, slow: -0.05 };
if (concurrent) goals.key = -0.05;
if (heavy) {
  goals.cpu = 0.3;
  goals.block = 0.5;
}
if (concurrent && kind === 'nodes') goals.cpu = 0.25;
if (progressive) goals.visible = 0.25;
const failed = [];
const eligible = groups.length >= 3 && pairs.length >= 200;
for (const key of Object.keys(metrics)) {
  const base = measure(pairs, 'baseline', key),
    current = measure(pairs, 'candidate', key);
  const target = goals[key];
  let lower;
  if (target > 0 && base > 0) {
    // Resample within batches, keeping the A and B sides paired.
    lower = quantile(
      Array.from({ length: 1000 }, () =>
        delta(
          groups.flatMap((group) => group.map(() => draw(group))),
          key
        )
      ),
      0.025
    );
    if (lower < target || groups.some((group) => delta(group, key) <= 0)) failed.push(key);
  } else if (target !== undefined && current > base * (1 - target)) failed.push(key);
  if (
    key === 'block' &&
    base === 0 &&
    quantile(
      pairs.map((p) => p.candidate.block),
      0.95
    ) >
      quantile(
        pairs.map((p) => p.baseline.block),
        0.95
      )
  )
    failed.push('block tail');
  console.log(
    key,
    base.toFixed(4),
    current.toFixed(4),
    lower === undefined ? '' : `lower bound ${(lower * 100).toFixed(1)}%`
  );
}
console.log(
  name,
  pairs.length,
  'pairs',
  eligible ? '' : 'EXPLORATORY',
  failed.length ? `missed: ${failed.join(', ')}` : ''
);
if (failed.length || !eligible) process.exitCode = 1;
