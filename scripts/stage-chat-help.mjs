import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspectHelpMarkdown, markdownFiles } from './help-anchors.mjs';

// Publish the same pages as Web, with offsets into the untouched Markdown, not rendered HTML.
export async function stageChatHelp(root, out, version) {
  const sources = new Map(
    await Promise.all(markdownFiles(root).map(async (file) => [file, await readFile(file, 'utf8')]))
  );
  const { pages, errors } = await inspectHelpMarkdown(root, sources);
  if (errors.length) throw new Error(errors.join('\n'));
  const skill = await readFile(
    new URL('../mar-node/src/hosting/mar-help.md', import.meta.url),
    'utf8'
  );
  await rm(out, { recursive: true, force: true });
  for (const locale of ['zh-CN', 'en-US']) {
    const dir = join(out, locale),
      prefix = locale === 'en-US' ? 'en-US/' : '';
    const titles = [],
      sections = [],
      chat = [];
    await mkdir(join(dir, 'references'), { recursive: true });
    for (const [file, { headings }] of pages) {
      const path = relative(root, file).split(sep).join('/');
      if (path.startsWith('en-US/') !== Boolean(prefix)) continue;
      const name = path.slice(prefix.length),
        dest = join(dir, 'references', name),
        source = sources.get(file);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, source);
      const url = '/docs/' + path.slice(0, -3);
      const lines = source.split('\n').length - Number(source.endsWith('\n'));
      const trail = [];
      for (const [i, h] of headings.entries()) {
        while (trail.length && trail.at(-1).level >= h.level) trail.pop();
        trail.push(h);
        const next = headings.slice(i + 1).find((other) => other.level <= h.level);
        const range = h.line + '-' + (next ? next.line - 1 : lines);
        if (h.level === 1) titles.push([name, h.title, url].join('\t'));
        const destination = h.id ? url + '#' + h.id : url;
        if (name === 'workbench/hosted-conversations.md' && h.level === 2)
          chat.push(range + ' ' + h.title + ' ' + destination);
        sections.push([name, trail.map((t) => t.title).join(' > '), range, destination].join('\t'));
      }
    }
    await writeFile(join(dir, 'pages.tsv'), titles.join('\n') + '\n');
    await writeFile(join(dir, 'sections.tsv'), sections.join('\n') + '\n');
    await writeFile(
      join(dir, 'SKILL.md'),
      skill
        .replace('{{edition}}', version + ' / ' + locale)
        .replace('{{chat}}', () => chat.join('\n'))
    );
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = resolve(import.meta.dirname, '..');
  await stageChatHelp(
    join(root, 'docs/help'),
    join(root, 'mar-node/dist/mar-help'),
    JSON.parse(await readFile(join(root, 'mar-node/package.json'), 'utf8')).version
  );
}
