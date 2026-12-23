import { checkMiniAppDocs } from './mini-app-help.mjs';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { inspectHelpMarkdown, missingHelpTargets } from './help-anchors.mjs';

const root = resolve(import.meta.dirname, '..');
const helpRoot = resolve(root, 'docs/help');

function markdownFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    return entry.isDirectory() ? markdownFiles(path) : extname(entry.name) === '.md' ? [path] : [];
  });
}

const errors = [];
const documents = markdownFiles(helpRoot);
const documentSet = new Set(documents);
const englishRoot = resolve(helpRoot, 'en-US');
const chineseDocuments = documents.filter((file) => !file.startsWith(`${englishRoot}${sep}`));
const englishDocuments = documents.filter((file) => file.startsWith(`${englishRoot}${sep}`));
const sources = new Map(
  documents.map((file) => [file, readFileSync(file, 'utf8').replaceAll('\r\n', '\n')])
);
const { pages, errors: anchorErrors } = await inspectHelpMarkdown(helpRoot, sources);
for (const file of documents) {
  const relative = file
    .slice(helpRoot.length + 1)
    .split(sep)
    .join('/');
  const source = sources.get(file);
  const frontmatter = /^---\n([\s\S]*?)\n---\n/u.exec(source)?.[1];
  if (frontmatter === undefined) {
    errors.push(`${relative}: missing frontmatter`);
    continue;
  }
  if (!/^title:\s*(?:"[^"]+"|'[^']+'|[^\s].*)$/mu.test(frontmatter))
    errors.push(`${relative}: missing title`);
  if (!/^lastUpdated:\s*(?:['"])?\d{4}-\d{2}-\d{2}(?:['"])?\s*$/mu.test(frontmatter))
    errors.push(`${relative}: lastUpdated must use YYYY-MM-DD`);
  if ((source.match(/^#\s+/gmu) ?? []).length !== 1)
    errors.push(`${relative}: exactly one level-one heading is required`);
  if (/\b(?:TODO|TBD)\b/u.test(source))
    errors.push(`${relative}: TODO/TBD placeholders are not allowed`);
  const internalTerms =
    /\b(?:nodeId|workspaceId|SessionLease|ConversationItem|JSONL|FIFO|Turn|Profile)\b/u;
  // Quick Start documents an on-disk configuration field users must preserve.
  let checkedSource = relative.endsWith('getting-started/npm-quick-start.md')
    ? source.replaceAll('`nodeId`', '')
    : source;
  // These two field names are part of the public reference syntax, not prose terminology.
  if (/^(?:en-US\/)?workbench\/conversation\.md$/u.test(relative))
    checkedSource = checkedSource.replace(/^```mar-session\n[\s\S]*?^```$/gmu, (fence) =>
      fence.replace(/"(?:nodeId|workspaceId)"(?=\s*:)/gu, '"field"')
    );
  const internalTerm = internalTerms.exec(checkedSource)?.[0];
  if (internalTerm !== undefined)
    errors.push(
      `${relative}: public help must not expose internal implementation terms ${internalTerm}`
    );

  errors.push(...missingHelpTargets(helpRoot, file, pages.get(file)));
}

errors.push(...anchorErrors);
const registry = readFileSync(
  resolve(root, 'packages/web-core/src/mini-apps/mini-app-ui.ts'),
  'utf8'
);
for (const folder of [helpRoot, englishRoot]) {
  const dir = resolve(folder, 'workbench/mini-apps');
  for (const issue of checkMiniAppDocs(registry, sources.get(resolve(dir, 'ui.md')) ?? ''))
    errors.push(`${dir}: ${issue}`);
}

if (existsSync(resolve(helpRoot, 'index.md')))
  errors.push('index.md: /docs/ must open the first help document, not a separate home page');
for (const chinese of chineseDocuments) {
  const english = resolve(englishRoot, chinese.slice(helpRoot.length + 1));
  if (!documentSet.has(english))
    errors.push(`${chinese.slice(helpRoot.length + 1)}: missing matching English document`);
}
for (const english of englishDocuments) {
  const chinese = resolve(helpRoot, english.slice(englishRoot.length + 1));
  if (!documentSet.has(chinese))
    errors.push(`${english.slice(helpRoot.length + 1)}: missing matching Chinese document`);
}

const docsConfig =
  readFileSync(resolve(root, 'mar-web-console/docs/.vitepress/navigation.zh-CN.ts'), 'utf8') +
  readFileSync(resolve(root, 'mar-web-console/docs/.vitepress/navigation.en-US.ts'), 'utf8');
const sidebarDocuments = new Set(
  [...docsConfig.matchAll(/link:\s*'\/([^']+)'/gu)].map((match) =>
    resolve(helpRoot, `${match[1]}.md`)
  )
);
for (const file of documents) {
  if (!sidebarDocuments.has(file))
    errors.push(`${file.slice(helpRoot.length + 1)}: not registered in the sidebar`);
}
for (const file of sidebarDocuments) {
  if (!documentSet.has(file))
    errors.push(`${file.slice(helpRoot.length + 1)}: missing sidebar target`);
}

if (errors.length > 0) {
  console.error(errors.join('\n'));
  process.exit(1);
}

console.log(`Help validation passed (${documents.length} documents)`);
