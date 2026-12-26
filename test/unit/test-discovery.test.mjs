import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  discoverTests,
  parseCases,
  searchTests,
  selectTests
} from '../../scripts/discover-tests.mjs';
import { e2eOptions } from '../../scripts/test-e2e-policy.mjs';

test('literal suites, aliases, metadata and disabled cases are discovered without execution', () => {
  const parsed = parseCases(
    "import { test as check, describe } from 'vitest';\n// @test-contract session.queue\n// @test-covers src/queue.ts\nthrow new Error('must never execute');\ndescribe('queue', () => { check('cancel stops execution', () => {}); check.skip('offline', () => {}); check.each([1,2])('item %s', () => {}); });",
    'queue.test.ts'
  );
  assert.deepEqual(
    parsed.cases.map((c) => c.title),
    ['queue > cancel stops execution', 'queue > offline', 'queue > item %s']
  );
  assert.equal(parsed.cases[1].status, 'skip');
  assert.equal(parsed.cases[2].dynamic, true);
  assert.deepEqual(parsed.contracts, ['session.queue']);
  assert.deepEqual(parsed.covers, ['src/queue.ts']);
  assert.equal(parsed.runner, 'vitest');
});

test('comments are not declarations and dynamic suites remain explicitly unresolved', () => {
  const parsed = parseCases(
    "// test('fake', () => {});\ndescribe.each([1])('suite %s', () => { test(name, () => {}); });\ntest.todo('later');",
    'dynamic.test.ts'
  );
  assert.equal(parsed.cases.length, 2);
  assert.equal(parsed.cases[0].dynamic, true);
  assert.equal(parsed.cases[1].status, 'todo');
});

test('Playwright test.describe registers child cases rather than a fake suite case', () => {
  const parsed = parseCases(
    "import { test } from '@playwright/test'; test.describe.serial('queue', () => { test('resumes', () => {}); test.describe.skip('offline', () => { test('recovers', () => {}); }); });",
    'queue.spec.ts'
  );
  assert.deepEqual(
    parsed.cases.map((item) => item.title),
    ['queue > resumes', 'queue > offline > recovers']
  );
  assert.equal(parsed.cases[1].status, 'skip');
});

test('compiled release suites are discoverable through their fixed runner on Linux and Windows', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mar-discovery-compiled-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    await mkdir(join(root, 'scripts'));
    await writeFile(join(root, 'scripts/test-e2e.mjs'), '');
    await mkdir(join(root, 'test/e2e'), { recursive: true });
    const suites = [
      ['release-smoke.spec.ts', 'test:smoke', 'smoke'],
      ['release-artifact-regression.spec.ts', 'test:e2e', 'artifact-regression']
    ];
    for (const [file] of suites) {
      await writeFile(
        join(root, 'test/e2e', file),
        "import { test } from '@playwright/test'; test('compiled release journey', () => {});"
      );
    }
    for (const platform of ['linux', 'win32']) {
      const index = await discoverTests(root, { platform });
      for (const [file, script, mode] of suites) {
        const asset = index.assets.find((item) => item.source === `test/e2e/${file}`);
        const [{ args }] = asset.commands;
        assert.equal(args[0], script);
        const runtimeArgs = script === 'test:smoke' ? ['--smoke', ...args.slice(1)] : args.slice(1);
        assert.deepEqual(e2eOptions(runtimeArgs, platform), {
          mode,
          list: true,
          arguments: ['--list']
        });
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('working tree discovery includes untracked additions, removes deleted files and resolves aggregate entries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mar-test-discovery-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    await mkdir(join(root, 'test/e2e'), { recursive: true });
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, '.gitignore'), 'test/runs/\n');
    await writeFile(join(root, 'src/queue.ts'), 'export const queue = 1;');
    await writeFile(
      join(root, 'test/e2e/queue.cases.ts'),
      "import { test } from '@playwright/test'; import '../../src/queue.js'; test('queue resumes', () => {});"
    );
    await writeFile(join(root, 'test/e2e/app.spec.ts'), "import './queue.cases.js';");
    await mkdir(join(root, 'test/runs'), { recursive: true });
    await writeFile(join(root, 'test/runs/ignored.test.ts'), "test('ignored', () => {});");
    let index = await discoverTests(root);
    const match = searchTests(index, { paths: ['src/queue.ts'] });
    assert.equal(match.length, 1);
    assert.deepEqual(match[0].entrypoints, ['test/e2e/app.spec.ts']);
    assert.equal(match[0].requiresRunnerConfirmation, true);
    assert.ok(!index.assets.some((a) => a.source.includes('ignored')));
    assert.equal(searchTests(index, { query: ['queue resumes'] }).length, 1);
    execFileSync('git', ['add', 'test/e2e/queue.cases.ts'], { cwd: root });
    await unlink(join(root, 'test/e2e/queue.cases.ts'));
    index = await discoverTests(root);
    assert.ok(!index.assets.some((a) => a.source.endsWith('queue.cases.ts')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('component fixture queries keep the real implementation searchable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mar-discovery-component-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    await writeFile(join(root, 'Widget.vue'), '<template><p>Fixture</p></template>');
    await writeFile(
      join(root, 'widget.test.ts'),
      "import { test } from 'vitest'; import Widget from './Widget.vue?unit-render'; test('renders the widget', () => {});"
    );
    const matches = searchTests(await discoverTests(root), { paths: ['Widget.vue'] });
    assert.equal(matches.length, 1);
    assert.ok(matches[0].implementationPaths.includes('Widget.vue'));
    assert.ok(matches[0].implementationPaths.every((path) => !path.includes('?')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('independent roots do not share discoveries and custom scripts stay visible', async () => {
  const roots = await Promise.all(
    [0, 1].map(() => mkdtemp(join(tmpdir(), 'mar-discovery-isolation-')))
  );
  try {
    for (const [index, root] of roots.entries()) {
      execFileSync('git', ['init', '-q'], { cwd: root });
      await mkdir(join(root, 'test/live'), { recursive: true });
      await writeFile(join(root, 'test/live/probe.mjs'), 'throw new Error("must not execute");');
      await writeFile(
        join(root, 'case.test.mjs'),
        "import test from 'node:test'; test('case " + index + "', () => {});"
      );
    }
    const indexes = await Promise.all(roots.map(discoverTests));
    assert.ok(indexes[0].assets.some((a) => a.title === 'case 0'));
    assert.ok(!indexes[0].assets.some((a) => a.title === 'case 1'));
    assert.ok(indexes[0].diagnostics.some((d) => d.path === 'test/live/probe.mjs'));
  } finally {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  }
});

test('registration under loops and conditions remains dynamic and fake metadata in strings is ignored', () => {
  const parsed = parseCases(
    "const fixture = '// @test-contract fake';\nfor (const value of data) { test('same title', () => {}); }\nif (enabled) test('conditional', () => {});",
    'loop.test.ts'
  );
  assert.deepEqual(parsed.contracts, []);
  assert.equal(parsed.cases.length, 2);
  assert.ok(parsed.cases.every((item) => item.dynamic));
});

test('discovered commands keep Node execution explicit and stable identities survive line changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mar-discovery-commands-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    const path = join(root, 'case.test.mjs');
    const content = "import test from 'node:test'; test('case is isolated', () => {});";
    await writeFile(path, content);
    const first = (await discoverTests(root)).assets[0];
    assert.deepEqual(first.commands[0], {
      kind: 'execute',
      cwd: '.',
      command: 'node',
      scope: 'title',
      args: ['--test', '--test-name-pattern', '^case is isolated$', 'case.test.mjs']
    });
    await writeFile(path, '\n\n' + content + "test('unrelated',()=>{throw Error('too broad')})");
    const second = (await discoverTests(root)).assets[0];
    assert.equal(first.id, second.id);
    assert.notEqual(first.line, second.line);
    // Execute exactly the returned focused argv in this isolated fixture.
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = execFileSync(second.commands[0].command, second.commands[0].args, {
      cwd: root,
      env,
      encoding: 'utf8'
    });
    assert.match(result, /pass 1/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runner hooks and conditional annotations are not mistaken for cases', () => {
  const parsed = parseCases(
    "import { test } from '@playwright/test'; test.beforeAll(() => {}); test.skip(true, 'offline'); test.slow(); test('real case', () => {});",
    'annotations.spec.ts'
  );
  assert.deepEqual(
    parsed.cases.map((item) => item.title),
    ['real case']
  );
});

test('aggregate discovery follows static re-exports and CommonJS TypeScript extensions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mar-discovery-exports-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    await writeFile(
      join(root, 'queue.cases.cts'),
      "import { test } from '@playwright/test'; test('resumes queued work', () => {});"
    );
    await writeFile(join(root, 'bridge.ts'), "export * from './queue.cases.cjs';");
    await writeFile(join(root, 'app.spec.ts'), "import './bridge.js';");
    await writeFile(
      join(root, 'type-import.spec.ts'),
      "import type * as Cases from './bridge.js';"
    );
    await writeFile(join(root, 'type-export.spec.ts'), "export { type Cases } from './bridge.js';");
    await writeFile(
      join(root, 'named-type-import.spec.ts'),
      "import { type Cases } from './bridge.js';"
    );
    const index = await discoverTests(root);
    assert.deepEqual(searchTests(index, { query: ['---'] }), []);
    assert.deepEqual(index.assets.find((asset) => asset.source === 'queue.cases.cts').entrypoints, [
      'app.spec.ts'
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('type-only imports remain searchable without becoming runtime registration edges', () => {
  const parsed = parseCases(
    "import type { Queue } from './queue.js'; export { type Item } from './item.js'; import './runtime.js';",
    'types.test.ts'
  );
  assert.deepEqual(parsed.imports, ['./queue.js', './item.js', './runtime.js']);
  assert.deepEqual(parsed.runtimeImports, ['./runtime.js']);
});

test('fixture imports and local extensions register through aggregates without treating skip policy as a test', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'mar-entries-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  await writeFile(
    join(root, 'helper.ts'),
    `import {test as base} from '@playwright/test'; export const wired=base.extend({}); throw Error('never import')`
  );
  await writeFile(join(root, 'app.spec.ts'), `import './actions.cases.js'`);
  await writeFile(
    join(root, 'actions.cases.ts'),
    `import {wired as start} from './helper.js'; start.skip(({browserName})=>browserName==='webkit','reason'); start('read',()=>{}); const local=start.extend({});local.skip('write',()=>{});`
  );
  const index = await discoverTests(root);
  assert.deepEqual(
    searchTests(index, { paths: ['app.spec.ts'] }).map((x) => [x.title, x.status, x.runner]),
    [
      ['read', 'declared', 'playwright'],
      ['write', 'skip', 'playwright']
    ]
  );
});

test('package-owned Vitest scripts override ancestors and keep special runtime flags', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'mar-modes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  for (const [p, s] of Object.entries({
    'vitest.config.ts': '',
    'nested/package.json': JSON.stringify({ scripts: { test: 'vitest run' } }),
    'mar-agent/vitest.memory.config.ts': '',
    'mar-agent/package.json': JSON.stringify({
      scripts: {
        'test:memory':
          'node --expose-gc ./node_modules/vitest/vitest.mjs run --config vitest.memory.config.ts'
      }
    }),
    'nested/a.test.ts': `import {it} from 'vitest';it('a+b',()=>{})`,
    'mar-agent/test/performance/a.memory.ts': `import {it} from 'vitest';it('gc',()=>{})`,
    'nested/test/runs/x.test.ts': ''
  })) {
    await mkdir(join(root, p, '..'), { recursive: true });
    await writeFile(join(root, p), s);
  }
  const { assets } = await discoverTests(root);
  assert.equal(assets.length, 2);
  const [gc, unit] = assets.map((x) => x.commands[0]);
  assert.equal(unit.cwd, 'nested');
  assert(!unit.args.includes('--config'));
  assert(unit.args.includes('^a\\+b$'));
  assert.equal(gc.command, 'node');
  assert(gc.args.includes('--expose-gc'));
  assert(gc.args.includes('vitest.memory.config.ts'));
});

test('query ranks by evidence and shows a second source before repeating the first', () => {
  const asset = (source, path) => ({ source, implementationPaths: [source, path] });
  const assets = [
    asset('other', 'pkg'),
    asset('a', 'pkg/x'),
    asset('a', 'pkg/x'),
    asset('b', 'pkg/x')
  ];
  const result = selectTests({ assets }, { paths: ['pkg/x'] });
  assert.deepEqual(
    result.assets.map((a) => [a.source, result.reasons.get(a)]),
    [
      ['a', 'direct'],
      ['b', 'direct'],
      ['a', 'direct'],
      ['other', 'package']
    ]
  );
});

test('support evidence stays weaker than direct imports and ambiguous titles list the file', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'mar-support-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  await mkdir(join(root, 'test/support'), { recursive: true });
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/service.ts'), 'export const ok=true');
  await writeFile(join(root, 'test/support/setup.ts'), "export {ok} from '../../src/service.js'");
  await writeFile(join(root, 'vitest.config.ts'), '');
  await writeFile(
    join(root, 'test/a.test.ts'),
    "import './support/setup.js';import {it} from 'vitest';it('same',()=>{});it('same',()=>{})"
  );
  await writeFile(
    join(root, 'test/b.test.ts'),
    "import '../src/service.js';import {it} from 'vitest';it('a > b',()=>{})"
  );
  const index = await discoverTests(root);
  const { assets, reasons } = selectTests(index, { paths: ['src/service.ts'] });
  assert.deepEqual(
    assets.map((x) => reasons.get(x)),
    ['direct', 'support', 'support']
  );
  assert.ok(assets[0].commands[0].args.includes('^a > b$'));
  assert.ok(!assets[1].implementationPaths.includes('src/service.ts'));
  for (const asset of assets.slice(1)) assert.equal(asset.commands[0].scope, 'file');
  assert.ok(index.diagnostics.some((d) => d.reason === 'duplicate-static-title'));
});

test('Node platform gates remain distinct from skipped and ordinary cases', () => {
  const { cases } = parseCases(
    `import test from 'node:test';
    test('desktop', {skip: enabled ? false : 'requires a desktop'}, () => {});
    test('disabled', {skip: true}, () => {});
    test('active', {skip: false, timeout: 50}, () => {});`,
    'platform.test.mjs'
  );
  assert.deepEqual(
    cases.map((c) => [c.status, Boolean(c.conditional)]),
    [
      ['declared', true],
      ['skip', false],
      ['declared', false]
    ]
  );
});

test('cyclic bridges retain each entry once and diagnose orphaned or malformed tests', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'mar-aggregate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  for (const [path, text] of Object.entries({
    'a.ts': "import './b.js';import './task.cases.js'",
    'b.ts': "import './a.js'",
    'task.cases.ts': "import {test} from '@playwright/test';test('task',()=>{})",
    'first.spec.ts': "import './a.js'",
    'second.spec.ts': "import './b.js';import {test} from '@playwright/test';test('own',()=>{})",
    'broken.test.ts': "import {it} from 'vitest';it('broken',()=>{"
  }))
    await writeFile(join(root, path), text);
  const index = await discoverTests(root);
  assert.deepEqual(index.assets.find((a) => a.title === 'task').entrypoints, [
    'first.spec.ts',
    'second.spec.ts'
  ]);
  assert.deepEqual(
    searchTests(index, { paths: ['second.spec.ts'] }).map((a) => a.title),
    ['own', 'task']
  );
  assert.deepEqual(index.diagnostics, [{ path: 'broken.test.ts', reason: 'parse-error' }]);
  for (const path of ['first.spec.ts', 'second.spec.ts']) await unlink(join(root, path));
  const orphan = await discoverTests(root);
  assert.ok(
    orphan.diagnostics.some(
      (d) => d.path === 'task.cases.ts' && d.reason === 'missing-aggregate-entrypoint'
    )
  );
  assert.deepEqual(orphan.assets.find((a) => a.title === 'task').commands, []);
});

test('a complete identity selects only that occurrence while other fragments still contribute', () => {
  const id = 'direct.test.mjs::<dynamic title>';
  const assets = [id, id + '::occurrence-2', 'other.test.mjs::send'].map((id) => ({
    id,
    source: id.split('::')[0],
    implementationPaths: []
  }));
  assert.deepEqual(
    selectTests({ assets }, { ids: [id, 'other.test'] }).assets.map((a) => a.id),
    [id, assets[2].id]
  );
  assert.equal(selectTests({ assets }, { ids: ['dynamic title'] }).assets.length, 2);
});

test('Playwright runtime skips mark only their owning test without losing a static title filter', () => {
  const { cases } = parseCases(
    `import {test as check} from '@playwright/test';
    check('linux', async () => {check.skip(process.platform !== 'linux', 'Linux only')});
    check('normal', async () => {page.skip();check.skip(false,'enabled');});
    check.skip('disabled',async()=>{});`,
    'platform.spec.ts'
  );
  assert.deepEqual(
    cases.map((c) => [c.title, c.status, Boolean(c.conditional), c.dynamic]),
    [
      ['linux', 'declared', true, false],
      ['normal', 'declared', false, false],
      ['disabled', 'skip', false, false]
    ]
  );
});

test('Playwright file and suite skip policies stay scoped, including aliases and nested suites', () => {
  const parse = (source) =>
    parseCases(
      `import {test as check} from '@playwright/test';${source}`,
      'scope.spec.ts'
    ).cases.map((c) => [c.title, c.status, Boolean(c.conditional), c.dynamic]);
  assert.deepEqual(
    parse(
      `check.skip(({browserName})=>browserName!=='chromium','Blink only');check('file',()=>{});`
    ),
    [['file', 'declared', true, false]]
  );
  assert.deepEqual(
    parse(`check.describe('mobile',()=>{
    check.describe('touch',()=>{check('inside',()=>{})});
    check.skip(({browserName})=>browserName!=='chromium','touch');
  });check.skip('disabled',()=>{});check('desktop',()=>{});`),
    [
      ['mobile > touch > inside', 'declared', true, false],
      ['disabled', 'skip', false, false],
      ['desktop', 'declared', false, false]
    ]
  );
});

test('Node context skips mark the owning case without widening its title filter', () => {
  const { cases } = parseCases(
    `import { test } from 'node:test';
    test('platform',async (ctx)=>{if(disabled) return ctx.skip('unsupported')});
    test('normal',async (ctx)=>{other.skip();ctx.after(()=>{});});`,
    'native.test.mjs'
  );
  assert.deepEqual(
    cases.map((c) => [c.title, Boolean(c.conditional), c.dynamic]),
    [
      ['platform', true, false],
      ['normal', false, false]
    ]
  );
});

test('local fixture policies follow Playwright boolean and callback semantics', () => {
  const { cases } = parseCases(
    `import {test as base} from '@playwright/test';
const local=base.extend({});
local.describe('later',()=>{local('inside',()=>{});local.skip(true)});
local.describe('false',()=>{local.skip(false,'off');local('enabled',()=>{})});
local.describe('condition',()=>{local.skip(({browserName})=>browserName==='chromium','not chromium');local('inside',()=>{})});
local.skip('single',()=>{});local('outside',()=>{});`,
    'scope.spec.ts'
  );
  assert.deepEqual(
    cases.map((c) => [c.title, c.status, Boolean(c.conditional)]),
    [
      ['later > inside', 'skip', false],
      ['false > enabled', 'declared', false],
      ['condition > inside', 'declared', true],
      ['single', 'skip', false],
      ['outside', 'declared', false]
    ]
  );
  const file = parseCases(
    `import {test} from '@playwright/test'; const local=test.extend({}); local.skip(({browserName})=>browserName==='webkit');local('file',()=>{})`,
    'local.spec.ts'
  );
  assert.equal(file.cases[0].conditional, true);
});
