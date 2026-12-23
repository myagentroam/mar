import { checkMiniAppDocs } from '../../scripts/mini-app-help.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';

const root = resolve(import.meta.dirname, '../..');

const registry = "const components = { MarInput }; app.directive('mar-loading', vMarLoading);";
const catalog = '- [Forms](#forms): `MarInput`, `v-mar-loading`';
const forms = [
  '## Forms {#forms}',
  '### Fields',
  '| Name | Type |',
  '|---|---|',
  '| `MarInput` | string |',
  '| `v-mar-loading` | boolean |',
  '```html',
  '<mar-input v-mar-loading="busy"></mar-input>',
  '```'
].join('\n');

async function validateFixture(newline, includeEnglish = true) {
  const fixture = await mkdtemp(resolve(tmpdir(), 'mar-help-validation-'));
  try {
    for (const directory of [
      'scripts',
      'packages/web-core/src/mini-apps',
      'docs/help/getting-started',
      'docs/help/en-US/getting-started',
      'mar-web-console/docs/.vitepress'
    ]) {
      await mkdir(resolve(fixture, directory), { recursive: true });
    }
    for (const file of ['validate-help-docs.mjs', 'help-anchors.mjs', 'mini-app-help.mjs']) {
      await copyFile(resolve(root, 'scripts', file), resolve(fixture, 'scripts', file));
    }
    await writeFile(resolve(fixture, 'packages/web-core/src/mini-apps/mini-app-ui.ts'), registry);
    await symlink(resolve(root, 'node_modules'), resolve(fixture, 'node_modules'), 'junction');
    const source = [
      '---',
      'title: Quick Start',
      'lastUpdated: 2026-11-12',
      '---',
      '# Quick Start',
      ''
    ].join(newline);
    for (const language of ['', ...(includeEnglish ? ['en-US/'] : [])]) {
      await writeFile(
        resolve(fixture, `docs/help/${language}getting-started/npm-quick-start.md`),
        source + newline + 'Preserve the `nodeId` configuration field.'
      );
    }
    for (const [locale, prefix] of [
      ['zh-CN', ''],
      ['en-US', 'en-US/']
    ]) {
      const dir = resolve(fixture, `docs/help/${prefix}workbench/mini-apps`);
      await mkdir(dir, { recursive: true });
      await writeFile(
        resolve(dir, 'ui.md'),
        [source, catalog, forms.replaceAll('\n', newline)].join(newline)
      );
      await writeFile(
        resolve(fixture, `mar-web-console/docs/.vitepress/navigation.${locale}.ts`),
        `export default [{ link: '/${prefix}getting-started/npm-quick-start' }, { link: '/${prefix}workbench/mini-apps/ui' }];`
      );
    }
    return spawnSync(process.execPath, [resolve(fixture, 'scripts/validate-help-docs.mjs')], {
      encoding: 'utf8',
      timeout: 30_000
    });
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
}

for (const [name, newline] of [
  ['LF', '\n'],
  ['CRLF', '\r\n']
]) {
  test(`validates bilingual help with ${name} line endings on the host platform`, async () => {
    const result = await validateFixture(newline);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Help validation passed \(4 documents\)/u);
  });
}

test('still rejects a missing English counterpart', async () => {
  const result = await validateFixture('\n', false);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing matching English document/u);
});

test('checks the catalog example and each link against the controls in that chapter', () => {
  const page = catalog + '\n' + forms;
  const check = (source) => checkMiniAppDocs(registry, source).join();
  assert.equal(check(page), '');
  assert.match(
    check(catalog + '\n```html\n<mar-typo></mar-typo>\n```\n' + forms),
    /unregistered example MarTypo/u
  );
  assert.match(check(page.replace('#forms', '#data')), /MarInput/u);
  assert.match(
    check(page.replace('v-mar-loading="busy"', '')),
    /missing example for v-mar-loading/u
  );
});
