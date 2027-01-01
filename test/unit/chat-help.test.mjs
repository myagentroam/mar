import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { stageChatHelp } from '../../scripts/stage-chat-help.mjs';

test('Chat stages a single-language tree per locale with rendered anchors and source ranges', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'chat-help-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const src = join(root, 'src'),
    dist = join(root, 'out');
  const file = 'guide/nested/topic.md';
  for (const prefix of ['', 'en-US/']) {
    await mkdir(join(src, prefix, 'guide/nested'), { recursive: true });
    await writeFile(
      join(src, prefix, file),
      '---\ntitle: Guide\n---\n# Guide\n\n## ' +
        (prefix ? 'English' : '中文') +
        ' {#stable}\n\n```\n## not a heading\n```\n### Child\nBody\n## End\nDone\n'
    );
  }
  await writeFile(join(src, 'private.txt'), 'ignored');
  if (process.platform !== 'win32')
    await symlink(join(src, 'private.txt'), join(src, 'outside.md'));
  await stageChatHelp(src, dist, '1');
  for (const [locale, prefix] of [
    ['zh-CN', ''],
    ['en-US', 'en-US/']
  ]) {
    const dir = join(dist, locale);
    const files = (await readdir(join(dir, 'references'), { recursive: true })).filter((x) =>
      x.endsWith('.md')
    );
    assert.deepEqual(files, [join('guide', 'nested', 'topic.md')]);
    assert.equal(
      await readFile(join(dir, 'references', file), 'utf8'),
      await readFile(join(src, prefix, file), 'utf8')
    );
    const rows = (await readFile(join(dir, 'sections.tsv'), 'utf8')).trim().split('\n');
    assert.equal(rows.length, 4);
    assert.ok(rows[1].includes('\t6-12\t/docs/' + prefix + 'guide/nested/topic#stable'));
    assert.ok(rows[3].includes('\t13-14\t'));
    assert.match(rows[1], prefix ? /English/ : /中文/);
  }
  await mkdir(join(src, 'workbench'));
  await writeFile(
    join(src, 'workbench/hosted-conversations.md'),
    '# Chat\n## Ask {#ask-chat}\nHello\n'
  );
  await rm(join(src, 'guide'), { recursive: true });
  await stageChatHelp(src, dist, '2');
  assert.doesNotMatch(await readFile(join(dist, 'zh-CN/pages.tsv'), 'utf8'), /topic\.md/u);
  assert.match(
    await readFile(join(dist, 'zh-CN/SKILL.md'), 'utf8'),
    /2-3 Ask \/docs\/workbench\/hosted-conversations#ask-chat/u
  );
  assert.doesNotMatch(await readFile(join(dist, 'en-US/SKILL.md'), 'utf8'), /ask-chat/u);
});
